// Durable operation ledger for the browser extension service worker.
//
// The ledger records each browser operation from receipt to result delivery so
// a completed action is not lost when the result POST times out, the worker is
// suspended, or the extension reloads. It is storage-agnostic: callers can use
// the in-memory backend for tests, the lazy IndexedDB backend for durability,
// or any object with the same async-friendly get/put/delete/list/clear shape.
//
// No chrome API or indexedDB global is touched at import time.

/** Retention window for terminal operation records (10 minutes). */
export const OPERATION_RETENTION_MS = 10 * 60_000
/** Maximum number of retained operation records. */
export const OPERATION_MAX_RECORDS = 200
/** Maximum serialized size of a single retained result, in characters. */
export const OPERATION_MAX_RESULT_CHARS = 20 * 1024 * 1024
/** Maximum serialized size of all retained results together, in characters. */
export const OPERATION_MAX_TOTAL_CHARS = 64 * 1024 * 1024

const OPERATION_STATES = new Set(['queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled'])
const TERMINAL_STATES = new Set(['completed', 'failed', 'interrupted', 'cancelled'])
const DELIVERY_STATES = new Set(['pending', 'delivered', 'unavailable'])
const TRANSPORTS = new Set(['poll', 'websocket'])
const MAX_STAGES = 40
const DEFAULT_INTERRUPT_MESSAGE = 'Operation interrupted: the extension restarted before the operation finished.'
const DEFAULT_DB_NAME = 'dsh-browser-operation-ledger'
const DEFAULT_STORE_NAME = 'operations'

function cloneValue(value) {
  if (value === undefined) return undefined
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value))
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalizeClock(now) {
  if (typeof now === 'function') return now
  if (typeof now === 'number' && Number.isFinite(now)) return () => now
  return Date.now
}

function resolveNow(value, clock) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const stamped = Number(clock())
  return Number.isFinite(stamped) ? stamped : Date.now()
}

function normalizeLimit(limit, fallback = 50) {
  if (limit === undefined || limit === null) return fallback
  if (limit === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  const numeric = Number(limit)
  if (!Number.isFinite(numeric)) return fallback
  return Math.max(0, Math.floor(numeric))
}

function compareNewest(first, second, orderOf) {
  const firstUpdated = Number(first.updatedAt) || 0
  const secondUpdated = Number(second.updatedAt) || 0
  if (firstUpdated !== secondUpdated) return secondUpdated - firstUpdated
  const firstCreated = Number(first.createdAt) || 0
  const secondCreated = Number(second.createdAt) || 0
  if (firstCreated !== secondCreated) return secondCreated - firstCreated
  const firstOrder = orderOf(first.id)
  const secondOrder = orderOf(second.id)
  if (firstOrder !== secondOrder) return secondOrder - firstOrder
  return first.id < second.id ? 1 : first.id > second.id ? -1 : 0
}

function compareOldest(first, second, orderOf) {
  const firstUpdated = Number(first.updatedAt) || 0
  const secondUpdated = Number(second.updatedAt) || 0
  if (firstUpdated !== secondUpdated) return firstUpdated - secondUpdated
  const firstCreated = Number(first.createdAt) || 0
  const secondCreated = Number(second.createdAt) || 0
  if (firstCreated !== secondCreated) return firstCreated - secondCreated
  const firstOrder = orderOf(first.id)
  const secondOrder = orderOf(second.id)
  if (firstOrder !== secondOrder) return firstOrder - secondOrder
  return first.id < second.id ? -1 : first.id > second.id ? 1 : 0
}

function isPendingDelivery(record) {
  return TERMINAL_STATES.has(record.state) && record.delivery?.state !== 'delivered' && record.resultDropped !== true
}

function operationError(id) {
  const error = new Error('Operation not found: ' + String(id))
  error.code = 'operation-not-found'
  return error
}

function normalizeError(value) {
  if (typeof value === 'string') return { message: value }
  if (!isPlainObject(value)) throw new TypeError('error must be an object with a message')
  const normalized = cloneValue(value)
  if (typeof normalized.message !== 'string') {
    normalized.message = normalized.message === undefined || normalized.message === null ? '' : String(normalized.message)
  }
  return normalized
}

function normalizeInterruptReason(reason) {
  if (reason instanceof Error && typeof reason.message === 'string' && reason.message !== '') return reason.message
  if (typeof reason === 'string' && reason !== '') return reason
  return DEFAULT_INTERRUPT_MESSAGE
}

function mergeDelivery(current, patch) {
  if (patch === undefined) {
    if (current && typeof current === 'object' && !Array.isArray(current)) return cloneValue(current)
    return { state: 'pending', attempts: 0 }
  }
  if (!isPlainObject(patch)) throw new TypeError('delivery must be a plain object')
  const base = current && typeof current === 'object' && !Array.isArray(current) ? cloneValue(current) : {}
  if (base.state === undefined) base.state = 'pending'
  if (base.attempts === undefined) base.attempts = 0
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete base[key]
    else base[key] = cloneValue(value)
  }
  if (!DELIVERY_STATES.has(base.state)) throw new TypeError('Invalid delivery state: ' + String(base.state))
  if (typeof base.attempts !== 'number' || !Number.isFinite(base.attempts) || base.attempts < 0) {
    throw new TypeError('delivery.attempts must be a non-negative number')
  }
  if (base.via !== undefined && base.via !== 'websocket' && base.via !== 'http') {
    throw new TypeError('delivery.via must be "websocket" or "http"')
  }
  return base
}

function normalizeDeliveryForRecord(delivery) {
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return { state: 'pending', attempts: 0 }
  if (
    DELIVERY_STATES.has(delivery.state)
    && typeof delivery.attempts === 'number'
    && Number.isFinite(delivery.attempts)
    && delivery.attempts >= 0
    && (delivery.via === undefined || delivery.via === 'websocket' || delivery.via === 'http')
  ) {
    return delivery
  }
  return mergeDelivery(delivery, {})
}

function resultCharsFor(record) {
  if (record.result === undefined) return 0
  if (typeof record.resultChars === 'number' && Number.isFinite(record.resultChars) && record.resultChars >= 0) {
    return record.resultChars
  }
  try {
    const serialized = JSON.stringify(record.result)
    return typeof serialized === 'string' ? serialized.length : 0
  } catch {
    return 0
  }
}

function applyResultLimits(record) {
  const hasResult = Object.prototype.hasOwnProperty.call(record, 'result') && record.result !== undefined
  if (!hasResult) {
    if (record.resultDropped === true) {
      if (record.resultChars !== undefined && (typeof record.resultChars !== 'number' || !Number.isFinite(record.resultChars))) {
        delete record.resultChars
      }
    } else {
      delete record.resultDropped
      delete record.resultChars
    }
    return record
  }
  let serialized
  try {
    serialized = JSON.stringify(record.result)
  } catch (error) {
    throw new TypeError('Operation result must be JSON-serializable: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (serialized === undefined) {
    delete record.result
    delete record.resultChars
    if (record.resultDropped !== true) delete record.resultDropped
    return record
  }
  const chars = serialized.length
  if (chars > OPERATION_MAX_RESULT_CHARS) {
    delete record.result
    record.resultDropped = true
    record.resultChars = chars
  } else {
    record.resultChars = chars
    delete record.resultDropped
  }
  return record
}

function finalizeRecord(record, { resultTouched = false } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw new TypeError('Operation record must be an object')
  if (!OPERATION_STATES.has(record.state)) throw new TypeError('Invalid operation state: ' + String(record.state))
  record.v = 1
  if (!Array.isArray(record.stages)) record.stages = []
  if (record.stages.length > MAX_STAGES) record.stages = record.stages.slice(-MAX_STAGES)
  record.delivery = normalizeDeliveryForRecord(record.delivery)
  if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) record.createdAt = record.updatedAt
  if (resultTouched || (record.result !== undefined && !Number.isFinite(record.resultChars))) {
    applyResultLimits(record)
  } else if (record.result === undefined && record.resultDropped !== true) {
    delete record.resultChars
  }
  return record
}

function assertStorableRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.id !== 'string' || record.id === '') {
    throw new TypeError('Ledger record must be an object with a non-empty string id')
  }
}

function isLedgerStorage(storage) {
  return Boolean(storage)
    && typeof storage.get === 'function'
    && typeof storage.put === 'function'
    && typeof storage.delete === 'function'
    && typeof storage.list === 'function'
    && typeof storage.clear === 'function'
}

/**
 * Create an in-memory ledger storage backend. Methods are synchronous; the
 * ledger awaits their return values so the same code path works with the async
 * IndexedDB backend. Records are cloned on the way in and out.
 */
export function createMemoryLedgerStorage() {
  const records = new Map()
  return {
    get(id) {
      const record = records.get(id)
      return record === undefined ? undefined : cloneValue(record)
    },
    put(record) {
      assertStorableRecord(record)
      records.set(record.id, cloneValue(record))
    },
    delete(id) {
      records.delete(id)
    },
    list() {
      return [...records.values()].map(cloneValue)
    },
    clear() {
      records.clear()
    },
  }
}

function wrapIndexedDbError(operation, error) {
  const detail = error && typeof error.message === 'string' && error.message !== '' ? ': ' + error.message : ''
  const wrapped = new Error('Operation ledger IndexedDB ' + operation + ' failed' + detail)
  if (error !== undefined) wrapped.cause = error
  return wrapped
}

/**
 * Create a lazy IndexedDB ledger storage backend. The database is not opened
 * until the first operation. When IndexedDB is unavailable every method
 * rejects with a clear error so callers can fall back to memory.
 *
 * @param {{ indexedDBImpl?: IDBFactory, dbName?: string, storeName?: string }} [options]
 */
export function createIndexedDbLedgerStorage({
  indexedDBImpl = globalThis.indexedDB,
  dbName = DEFAULT_DB_NAME,
  storeName = DEFAULT_STORE_NAME,
} = {}) {
  if (!indexedDBImpl || typeof indexedDBImpl.open !== 'function') {
    const unavailable = () => Promise.reject(new Error('IndexedDB is unavailable in this context; operation ledger cannot open its durable store.'))
    return {
      get: unavailable,
      put: unavailable,
      delete: unavailable,
      list: unavailable,
      clear: unavailable,
    }
  }

  let dbPromise = null
  let dbHandle = null

  const openDb = () => {
    if (dbPromise) return dbPromise
    dbPromise = new Promise((resolve, reject) => {
      let request
      try {
        request = indexedDBImpl.open(dbName, 1)
      } catch (error) {
        reject(wrapIndexedDbError('open', error))
        return
      }
      if (!request || typeof request !== 'object') {
        reject(wrapIndexedDbError('open', new Error('open() did not return a request')))
        return
      }
      request.onupgradeneeded = () => {
        try {
          const db = request.result
          if (db && db.objectStoreNames && !db.objectStoreNames.contains(storeName)) {
            db.createObjectStore(storeName, { keyPath: 'id' })
          }
        } catch (error) {
          // The request error/abort handler reports the failure.
        }
      }
      request.onsuccess = () => {
        const db = request.result
        if (!db || !db.objectStoreNames || typeof db.objectStoreNames.contains !== 'function' || !db.objectStoreNames.contains(storeName)) {
          try {
            db?.close?.()
          } catch {
            // ignore close failure on a bad handle
          }
          reject(new Error('IndexedDB database "' + dbName + '" is missing object store "' + storeName + '".'))
          return
        }
        dbHandle = db
        try {
          db.onversionchange = () => {
            try {
              db.close()
            } catch {
              // ignore
            }
            if (dbHandle === db) {
              dbHandle = null
              dbPromise = null
            }
          }
        } catch {
          // onversionchange is best-effort
        }
        resolve(db)
      }
      request.onerror = () => reject(wrapIndexedDbError('open', request.error))
      request.onblocked = () => {
        // Another connection holds the old version; wait for it to close.
      }
    }).catch((error) => {
      dbPromise = null
      throw error
    })
    return dbPromise
  }

  const withStore = (mode, run) => openDb().then((db) => new Promise((resolve, reject) => {
    let transaction
    try {
      transaction = db.transaction(storeName, mode)
    } catch (error) {
      reject(wrapIndexedDbError(mode, error))
      return
    }
    let result
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(wrapIndexedDbError(mode, error))
    }
    try {
      const store = transaction.objectStore(storeName)
      const request = run(store)
      if (request && typeof request === 'object') {
        request.onsuccess = () => {
          result = request.result
        }
        request.onerror = () => fail(request.error)
      }
    } catch (error) {
      fail(error)
      return
    }
    transaction.oncomplete = () => {
      if (settled) return
      settled = true
      resolve(result)
    }
    transaction.onerror = () => fail(transaction.error)
    transaction.onabort = () => fail(transaction.error || new Error('transaction aborted'))
  }))

  const close = async () => {
    const pending = dbPromise
    dbPromise = null
    const handle = dbHandle
    dbHandle = null
    if (pending) {
      try {
        const db = await pending
        try {
          db?.close?.()
        } catch {
          // ignore close failure
        }
        return
      } catch {
        return
      }
    }
    if (handle) {
      try {
        handle.close?.()
      } catch {
        // ignore close failure
      }
    }
  }

  const storage = {
    async get(id) {
      return withStore('readonly', (store) => store.get(id))
    },
    async put(record) {
      assertStorableRecord(record)
      await withStore('readwrite', (store) => store.put(record))
    },
    async delete(id) {
      await withStore('readwrite', (store) => store.delete(id))
    },
    async list() {
      const rows = await withStore('readonly', (store) => store.getAll())
      return Array.isArray(rows) ? rows : []
    },
    async clear() {
      await withStore('readwrite', (store) => store.clear())
    },
  }
  // Not part of the documented storage shape; the ledger uses it on close() to
  // release the database connection without widening the public object keys.
  Object.defineProperty(storage, 'close', { value: close, enumerable: false })
  return storage
}

/**
 * Durable, serialized operation ledger.
 */
export class OperationLedger {
  /**
   * @param {{ storage?: object, now?: (() => number) | number }} [options]
   */
  constructor({ storage = createMemoryLedgerStorage(), now = Date.now } = {}) {
    if (!isLedgerStorage(storage)) {
      throw new TypeError('OperationLedger requires storage with get, put, delete, list, and clear methods')
    }
    this.storage = storage
    this.now = normalizeClock(now)
    this._records = new Map()
    this._order = new Map()
    this._orderCounter = 0
    this._queue = Promise.resolve()
    this._initPromise = null
    this._ready = false
    this._closed = false
  }

  /** Load persisted records once. Safe to call repeatedly; returns the ledger. */
  init() {
    if (this._closed) return Promise.reject(new Error('Operation ledger is closed.'))
    if (this._initPromise) return this._initPromise
    const loading = this._enqueue(async () => {
      const loaded = await this.storage.list()
      const records = new Map()
      const orders = new Map()
      let counter = 0
      if (Array.isArray(loaded)) {
        for (const candidate of loaded) {
          if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string' || candidate.id === '') continue
          const record = cloneValue(candidate)
          records.set(record.id, record)
          counter += 1
          orders.set(record.id, counter)
        }
      }
      this._records = records
      this._order = orders
      this._orderCounter = counter
      this._ready = true
      return this
    })
    this._initPromise = loading.catch((error) => {
      this._initPromise = null
      throw error
    })
    return this._initPromise
  }

  async _ensureReady() {
    if (this._closed) throw new Error('Operation ledger is closed.')
    if (!this._initPromise) this.init()
    await this._initPromise
    if (this._closed) throw new Error('Operation ledger is closed.')
  }

  _enqueue(task) {
    const run = this._queue.then(() => task())
    this._queue = run.then(() => undefined, () => undefined)
    return run
  }

  _run(task) {
    if (this._closed) return Promise.reject(new Error('Operation ledger is closed.'))
    if (this._ready) return this._enqueue(task)
    return this._ensureReady().then(() => {
      if (this._closed) throw new Error('Operation ledger is closed.')
      return this._enqueue(task)
    })
  }

  _timestamp() {
    const stamped = Number(this.now())
    return Number.isFinite(stamped) ? stamped : Date.now()
  }

  _setOrder(id) {
    this._orderCounter += 1
    this._order.set(id, this._orderCounter)
  }

  _orderOf(id) {
    return this._order.get(id) || 0
  }

  /** Create a queued operation record. A duplicate id returns the existing record unchanged. */
  async create(input = {}) {
    const options = input === null || input === undefined ? {} : input
    if (typeof options !== 'object') throw new TypeError('create() expects an options object')
    const { id, method, tabId, timeoutMs, now } = options
    if (typeof id !== 'string' || id === '') throw new TypeError('Operation id must be a non-empty string')
    if (method !== undefined && method !== null && typeof method !== 'string') throw new TypeError('Operation method must be a string')
    if (tabId !== undefined && tabId !== null && (typeof tabId !== 'number' || !Number.isFinite(tabId))) {
      throw new TypeError('tabId must be a finite number')
    }
    if (timeoutMs !== undefined && timeoutMs !== null && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
      throw new TypeError('timeoutMs must be a finite number')
    }
    return this._run(async () => {
      const existing = this._records.get(id)
      if (existing) return cloneValue(existing)
      const stamped = resolveNow(now, this.now)
      const record = {
        v: 1,
        id,
        method: method === undefined || method === null ? '' : method,
        ...(tabId !== undefined && tabId !== null ? { tabId } : {}),
        ...(timeoutMs !== undefined && timeoutMs !== null ? { timeoutMs } : {}),
        state: 'queued',
        createdAt: stamped,
        updatedAt: stamped,
        stages: [],
        delivery: { state: 'pending', attempts: 0 },
      }
      finalizeRecord(record)
      await this.storage.put(record)
      this._records.set(id, record)
      this._setOrder(id)
      return cloneValue(record)
    })
  }

  /** Read a record clone, or undefined when absent. */
  async get(id) {
    return this._run(() => {
      if (typeof id !== 'string') return undefined
      const record = this._records.get(id)
      return record === undefined ? undefined : cloneValue(record)
    })
  }

  /**
   * Apply a shallow patch object or a synchronous updater function to a record.
   * The updater receives a clone and may return a patch, a full record, or
   * nothing after mutating the clone. Returns the updated record clone.
   */
  async update(id, patchOrUpdater) {
    if (typeof id !== 'string' || id === '') throw new TypeError('Operation id must be a non-empty string')
    if (typeof patchOrUpdater !== 'function' && !isPlainObject(patchOrUpdater)) {
      throw new TypeError('update() requires a patch object or updater function')
    }
    return this._run(async () => {
      const current = this._records.get(id)
      if (!current) throw operationError(id)
      let patch
      if (typeof patchOrUpdater === 'function') {
        const draft = cloneValue(current)
        const returned = patchOrUpdater(draft)
        if (returned && typeof returned.then === 'function') {
          returned.then(undefined, () => {})
          throw new TypeError('Operation ledger updater must be synchronous')
        }
        if (returned === undefined || returned === null) patch = draft
        else if (isPlainObject(returned)) patch = returned
        else throw new TypeError('Operation updater must return a record or patch object')
      } else {
        patch = patchOrUpdater
      }
      const stamped = this._timestamp()
      const next = this._mergeUpdate(current, patch, stamped)
      await this.storage.put(next)
      this._records.set(id, next)
      this._setOrder(id)
      return cloneValue(next)
    })
  }

  _mergeUpdate(current, patch, stamped) {
    const next = { ...current }
    let resultTouched = false
    for (const [key, value] of Object.entries(patch)) {
      switch (key) {
        case 'v':
        case 'createdAt':
        case 'updatedAt':
          break
        case 'id':
          if (value !== undefined && value !== current.id) throw new Error('Cannot change operation id')
          break
        case 'state':
          if (!OPERATION_STATES.has(value)) throw new TypeError('Invalid operation state: ' + String(value))
          next.state = value
          break
        case 'delivery':
          if (value === undefined) break
          if (!isPlainObject(value)) throw new TypeError('delivery must be a plain object')
          next.delivery = mergeDelivery(current.delivery, value)
          break
        case 'error':
          if (value === undefined || value === null) delete next.error
          else next.error = normalizeError(value)
          break
        case 'result':
          resultTouched = true
          if (value === undefined) delete next.result
          else next.result = cloneValue(value)
          break
        case 'resultDropped':
          resultTouched = true
          if (value === undefined) delete next.resultDropped
          else if (typeof value === 'boolean') next.resultDropped = value
          else throw new TypeError('resultDropped must be a boolean')
          break
        case 'resultChars':
          resultTouched = true
          if (value === undefined) delete next.resultChars
          else if (typeof value === 'number' && Number.isFinite(value)) next.resultChars = value
          else throw new TypeError('resultChars must be a finite number')
          break
        case 'stages':
          if (value === undefined) break
          if (!Array.isArray(value)) throw new TypeError('stages must be an array')
          next.stages = cloneValue(value)
          break
        case 'transport':
          if (value === undefined || value === null) {
            delete next.transport
            break
          }
          if (!TRANSPORTS.has(value)) throw new TypeError('Invalid transport: ' + String(value))
          next.transport = value
          break
        case 'startedAt':
        case 'completedAt':
        case 'tabId':
        case 'timeoutMs':
          if (value === undefined || value === null) {
            delete next[key]
            break
          }
          if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(key + ' must be a finite number')
          next[key] = value
          break
        case 'method':
          if (value === undefined || value === null) {
            next.method = ''
            break
          }
          if (typeof value !== 'string') throw new TypeError('method must be a string')
          next.method = value
          break
        default:
          if (value === undefined) delete next[key]
          else next[key] = cloneValue(value)
      }
    }
    next.v = 1
    next.id = current.id
    next.createdAt = current.createdAt
    next.updatedAt = stamped
    if (next.state === 'running' && next.startedAt === undefined) next.startedAt = stamped
    if (TERMINAL_STATES.has(next.state) && next.completedAt === undefined) next.completedAt = stamped
    if (patch.resultDropped === true) {
      resultTouched = true
      if (next.result !== undefined) {
        let chars = 0
        try {
          const serialized = JSON.stringify(next.result)
          chars = typeof serialized === 'string' ? serialized.length : 0
        } catch {
          chars = 0
        }
        delete next.result
        next.resultChars = chars
      }
      next.resultDropped = true
    }
    if (!Array.isArray(next.stages)) next.stages = []
    if (next.stages.length > MAX_STAGES) next.stages = next.stages.slice(-MAX_STAGES)
    return finalizeRecord(next, { resultTouched })
  }

  /** List records newest updatedAt first, returned as clones. */
  async list({ limit = 50 } = {}) {
    return this._run(() => {
      const size = normalizeLimit(limit, 50)
      const sorted = [...this._records.values()].sort((first, second) => compareNewest(first, second, (id) => this._orderOf(id)))
      const selected = size === Number.POSITIVE_INFINITY ? sorted : sorted.slice(0, size)
      return selected.map(cloneValue)
    })
  }

  /** Terminal records sorted oldest updatedAt first. */
  async terminal(now) {
    void now
    return this._run(() => {
      return [...this._records.values()]
        .filter((record) => TERMINAL_STATES.has(record.state))
        .sort((first, second) => compareOldest(first, second, (id) => this._orderOf(id)))
        .map(cloneValue)
    })
  }

  /** Terminal records whose result still needs delivery, oldest updatedAt first. */
  async pendingDeliveries() {
    return this._run(() => {
      return [...this._records.values()]
        .filter(isPendingDelivery)
        .sort((first, second) => compareOldest(first, second, (id) => this._orderOf(id)))
        .map(cloneValue)
    })
  }

  /** Mark queued/running records interrupted after a restart; returns the changed records. */
  async markStaleInterrupted({ now, reason } = {}) {
    const stamped = resolveNow(now, this.now)
    const message = normalizeInterruptReason(reason)
    return this._run(async () => {
      const stale = [...this._records.values()]
        .filter((record) => record.state === 'queued' || record.state === 'running')
        .sort((first, second) => compareOldest(first, second, (id) => this._orderOf(id)))
      const updated = []
      for (const current of stale) {
        const next = { ...current }
        next.state = 'interrupted'
        next.error = { message }
        next.completedAt = stamped
        next.updatedAt = stamped
        next.delivery = mergeDelivery(current.delivery, { state: 'pending' })
        const finalized = finalizeRecord(next, {
          resultTouched: current.result !== undefined && !Number.isFinite(current.resultChars),
        })
        await this.storage.put(finalized)
        this._records.set(finalized.id, finalized)
        this._setOrder(finalized.id)
        updated.push(cloneValue(finalized))
      }
      return updated
    })
  }

  /**
   * Apply retention, record-count, and result-size limits. Pending-delivery
   * records are kept for the outbox; the total result cap evicts oldest
   * delivered results first, then oldest pending terminal results, and never
   * queued/running results. Returns the number of deleted records.
   */
  async cleanup({ now } = {}) {
    const stamped = resolveNow(now, this.now)
    return this._run(async () => {
      let removed = 0
      const orderOf = (id) => this._orderOf(id)

      const expired = [...this._records.values()]
        .filter((record) => TERMINAL_STATES.has(record.state)
          && !isPendingDelivery(record)
          && stamped - (Number(record.updatedAt) || 0) >= OPERATION_RETENTION_MS)
        .sort((first, second) => compareOldest(first, second, orderOf))
      for (const record of expired) {
        await this.storage.delete(record.id)
        this._records.delete(record.id)
        this._order.delete(record.id)
        removed += 1
      }

      if (this._records.size > OPERATION_MAX_RECORDS) {
        const candidates = [...this._records.values()]
          .filter((record) => TERMINAL_STATES.has(record.state) && !isPendingDelivery(record))
          .sort((first, second) => compareOldest(first, second, orderOf))
        for (const record of candidates) {
          if (this._records.size <= OPERATION_MAX_RECORDS) break
          await this.storage.delete(record.id)
          this._records.delete(record.id)
          this._order.delete(record.id)
          removed += 1
        }
      }

      const resultRecords = [...this._records.values()].filter((record) => record.result !== undefined)
      let total = 0
      for (const record of resultRecords) total += resultCharsFor(record)
      if (total > OPERATION_MAX_TOTAL_CHARS) {
        const candidates = resultRecords
          .filter((record) => TERMINAL_STATES.has(record.state))
          .sort((first, second) => {
            const firstDelivered = first.delivery?.state === 'delivered' ? 0 : 1
            const secondDelivered = second.delivery?.state === 'delivered' ? 0 : 1
            if (firstDelivered !== secondDelivered) return firstDelivered - secondDelivered
            return compareOldest(first, second, orderOf)
          })
        for (const record of candidates) {
          if (total <= OPERATION_MAX_TOTAL_CHARS) break
          const chars = resultCharsFor(record)
          const next = { ...record, resultDropped: true, resultChars: chars }
          delete next.result
          await this.storage.put(next)
          this._records.set(next.id, next)
          total -= chars
        }
      }

      return removed
    })
  }

  /** Remove all records from memory and storage. */
  async clear() {
    return this._run(async () => {
      if (typeof this.storage.clear === 'function') {
        await this.storage.clear()
      } else {
        for (const id of [...this._records.keys()]) await this.storage.delete(id)
      }
      this._records.clear()
      this._order.clear()
      this._orderCounter = 0
    })
  }

  /** Flush pending work, release storage, and reject further use. */
  async close() {
    if (this._closed) {
      await this._queue.catch(() => undefined)
      return
    }
    this._closed = true
    await this._queue.catch(() => undefined)
    if (typeof this.storage.close === 'function') {
      try {
        await this.storage.close()
      } catch {
        // Closing the backing store must not fail ledger shutdown.
      }
    }
    this._records.clear()
    this._order.clear()
  }
}

/**
 * Open and initialize an operation ledger. When storage is omitted the lazy
 * IndexedDB backend is probed first and the memory backend is used if
 * IndexedDB is unavailable or its initialization fails.
 */
export async function openOperationLedger({ storage, now = Date.now } = {}) {
  if (storage !== undefined && storage !== null) {
    if (!isLedgerStorage(storage)) {
      throw new TypeError('Operation ledger storage must provide get, put, delete, list, and clear methods')
    }
    const ledger = new OperationLedger({ storage, now })
    await ledger.init()
    return ledger
  }
  try {
    const idbLedger = new OperationLedger({ storage: createIndexedDbLedgerStorage(), now })
    await idbLedger.init()
    return idbLedger
  } catch {
    const memoryLedger = new OperationLedger({ storage: createMemoryLedgerStorage(), now })
    await memoryLedger.init()
    return memoryLedger
  }
}
