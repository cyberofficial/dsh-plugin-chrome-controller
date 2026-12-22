import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as ledgerModule from '../extension/operation-ledger.js'
import {
  OPERATION_MAX_RECORDS,
  OPERATION_MAX_RESULT_CHARS,
  OPERATION_MAX_TOTAL_CHARS,
  OPERATION_RETENTION_MS,
  OperationLedger,
  createIndexedDbLedgerStorage,
  createMemoryLedgerStorage,
  openOperationLedger,
} from '../extension/operation-ledger.js'

function makeClock(start = 1_700_000_000_000) {
  let value = start
  return {
    now: () => value,
    current: () => value,
    set(next) {
      value = next
      return value
    },
    advance(ms) {
      value += ms
      return value
    },
  }
}

async function openLedger({ clock = makeClock(), storage = createMemoryLedgerStorage() } = {}) {
  const ledger = await openOperationLedger({ storage, now: clock.now })
  return { ledger, storage, clock }
}

function restoreGlobal(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor)
  else delete globalThis[name]
}

function createDelayedStorage(base, delayMs = 1) {
  let puts = 0
  const timers = []
  const delay = (run) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(run())
      } catch (error) {
        reject(error)
      }
    }, delayMs)
    timers.push(timer)
  })
  return {
    timers,
    getPuts: () => puts,
    get: (id) => base.get(id),
    put: (record) => {
      puts += 1
      return delay(() => base.put(record))
    },
    delete: (id) => base.delete(id),
    list: () => base.list(),
    clear: () => base.clear(),
  }
}

function createFakeIndexedDB() {
  const databases = new Map()
  const createdStores = []
  const factory = {
    openCalls: 0,
    databases,
    createdStores,
    open(name, version = 1) {
      factory.openCalls += 1
      const request = {
        result: undefined,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      }
      queueMicrotask(() => {
        const existing = databases.get(name)
        const created = existing === undefined
        if (created) databases.set(name, { stores: new Map() })
        const database = databases.get(name)
        let connection
        connection = {
          name,
          version,
          closed: false,
          objectStoreNames: {
            contains(storeName) {
              return database.stores.has(storeName)
            },
          },
          createObjectStore(storeName, options = {}) {
            const records = new Map()
            database.stores.set(storeName, { keyPath: options.keyPath, records })
            createdStores.push({ name, storeName, keyPath: options.keyPath })
            return { name: storeName, keyPath: options.keyPath }
          },
          close() {
            connection.closed = true
          },
          transaction(storeName, mode) {
            if (connection.closed) throw new Error('database connection is closed')
            const entry = database.stores.get(storeName)
            if (!entry) throw new Error('object store not found: ' + storeName)
            if (mode !== 'readonly' && mode !== 'readwrite') throw new Error('invalid transaction mode')
            const keyPath = entry.keyPath
            const records = entry.records
            const transaction = {
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore(requestedName) {
                if (requestedName !== storeName) throw new Error('unexpected object store: ' + requestedName)
                const succeedLater = (request, fill) => {
                  queueMicrotask(() => {
                    fill(request)
                    request.onsuccess?.()
                    queueMicrotask(() => transaction.oncomplete?.())
                  })
                  return request
                }
                const failLater = (request, error) => {
                  queueMicrotask(() => {
                    request.error = error
                    request.onerror?.()
                    transaction.error = error
                    transaction.onerror?.()
                  })
                  return request
                }
                return {
                  get(key) {
                    const request = { result: undefined, error: null, onsuccess: null, onerror: null }
                    return succeedLater(request, () => {
                      request.result = records.has(key) ? structuredClone(records.get(key)) : undefined
                    })
                  },
                  put(record) {
                    const request = { result: undefined, error: null, onsuccess: null, onerror: null }
                    const key = record ? record[keyPath] : undefined
                    if (key === undefined) return failLater(request, new Error('DataError: missing key path ' + keyPath))
                    return succeedLater(request, () => {
                      records.set(key, structuredClone(record))
                      request.result = key
                    })
                  },
                  delete(key) {
                    const request = { result: undefined, error: null, onsuccess: null, onerror: null }
                    return succeedLater(request, () => {
                      records.delete(key)
                    })
                  },
                  getAll() {
                    const request = { result: undefined, error: null, onsuccess: null, onerror: null }
                    return succeedLater(request, () => {
                      request.result = [...records.values()].map((record) => structuredClone(record))
                    })
                  },
                  clear() {
                    const request = { result: undefined, error: null, onsuccess: null, onerror: null }
                    return succeedLater(request, () => {
                      records.clear()
                    })
                  },
                }
              },
            }
            return transaction
          },
        }
        request.result = connection
        if (created) {
          try {
            request.onupgradeneeded?.()
          } catch (error) {
            request.error = error
            request.onerror?.()
            return
          }
        }
        request.onsuccess?.()
      })
      return request
    },
  }
  return factory
}

describe('operation ledger constants and exports', () => {
  it('exposes the contract constants', () => {
    assert.equal(OPERATION_RETENTION_MS, 10 * 60_000)
    assert.equal(OPERATION_MAX_RECORDS, 200)
    assert.equal(OPERATION_MAX_RESULT_CHARS, 20 * 1024 * 1024)
    assert.equal(OPERATION_MAX_TOTAL_CHARS, 64 * 1024 * 1024)
  })

  it('exports the contract surface', () => {
    assert.deepEqual(Object.keys(ledgerModule).sort(), [
      'OPERATION_MAX_RECORDS',
      'OPERATION_MAX_RESULT_CHARS',
      'OPERATION_MAX_TOTAL_CHARS',
      'OPERATION_RETENTION_MS',
      'OperationLedger',
      'createIndexedDbLedgerStorage',
      'createMemoryLedgerStorage',
      'openOperationLedger',
    ])
    assert.equal(typeof ledgerModule.OperationLedger, 'function')
  })
})

describe('createMemoryLedgerStorage', () => {
  it('supports CRUD, list, clear, and clones records in and out', () => {
    const storage = createMemoryLedgerStorage()
    assert.equal(storage.get('missing'), undefined)
    assert.deepEqual(storage.list(), [])

    const record = { id: 'one', state: 'queued', nested: { count: 1 } }
    storage.put(record)
    record.nested.count = 99
    assert.equal(storage.get('one').nested.count, 1)

    const listed = storage.list()
    listed[0].state = 'changed'
    assert.equal(storage.get('one').state, 'queued')
    assert.equal(storage.list().length, 1)

    storage.put({ id: 'two', state: 'running' })
    storage.delete('one')
    assert.equal(storage.get('one'), undefined)
    assert.deepEqual(storage.list().map((item) => item.id), ['two'])

    storage.clear()
    assert.deepEqual(storage.list(), [])
  })

  it('rejects records without a string id', () => {
    const storage = createMemoryLedgerStorage()
    assert.throws(() => storage.put({ state: 'queued' }), /string id/)
    assert.throws(() => storage.put(null), /string id/)
  })
})

describe('openOperationLedger and create', () => {
  it('auto-initializes and creates the exact queued schema', async () => {
    const clock = makeClock(5000)
    const storage = createMemoryLedgerStorage()
    const ledger = await openOperationLedger({ storage, now: clock.now })
    await ledger.init()
    const created = await ledger.create({ id: 'op-1', method: 'page.navigate', tabId: 7, timeoutMs: 15000 })
    assert.deepEqual(created, {
      v: 1,
      id: 'op-1',
      method: 'page.navigate',
      tabId: 7,
      timeoutMs: 15000,
      state: 'queued',
      createdAt: 5000,
      updatedAt: 5000,
      stages: [],
      delivery: { state: 'pending', attempts: 0 },
    })
    assert.deepEqual(storage.get('op-1'), created)
    assert.deepEqual(await ledger.list(), [created])
    await ledger.close()
  })

  it('duplicate create returns the existing record without overwriting', async () => {
    const clock = makeClock(1000)
    const { ledger, storage } = await openLedger({ clock })
    const first = await ledger.create({ id: 'dup', method: 'page.navigate', tabId: 1 })
    clock.advance(1000)
    const second = await ledger.create({ id: 'dup', method: 'page.click', tabId: 2 })
    assert.deepEqual(second, first)
    assert.equal(storage.list().length, 1)
    second.method = 'mutated'
    assert.equal((await ledger.get('dup')).method, 'page.navigate')
    assert.equal((await ledger.get('dup')).updatedAt, first.updatedAt)
  })

  it('validates ids and numeric options', async () => {
    const { ledger } = await openLedger()
    await assert.rejects(() => ledger.create({ id: '' }), /non-empty string/)
    await assert.rejects(() => ledger.create({ method: 'm' }), /non-empty string/)
    await assert.rejects(() => ledger.create({ id: 'x', method: 5 }), /method must be a string/)
    await assert.rejects(() => ledger.create({ id: 'x', tabId: 'one' }), /tabId/)
    await assert.rejects(() => ledger.create({ id: 'x', timeoutMs: Number.NaN }), /timeoutMs/)
  })

  it('loads persisted records from storage on open and exposes missing as undefined', async () => {
    const storage = createMemoryLedgerStorage()
    const clock = makeClock(100)
    const first = await openOperationLedger({ storage, now: clock.now })
    await first.create({ id: 'persisted', method: 'page.navigate' })
    await first.close()
    const second = await openOperationLedger({ storage, now: clock.now })
    const loaded = await second.get('persisted')
    assert.equal(loaded.state, 'queued')
    loaded.state = 'mutated'
    assert.equal((await second.get('persisted')).state, 'queued')
    assert.equal(await second.get('missing'), undefined)
    await second.close()
  })

  it('can be constructed directly and initializes lazily', async () => {
    const storage = createMemoryLedgerStorage()
    const clock = makeClock(42)
    const seed = await openOperationLedger({ storage, now: clock.now })
    await seed.create({ id: 'seed', method: 'm' })
    await seed.close()
    const direct = new OperationLedger({ storage, now: clock.now })
    assert.equal((await direct.get('seed')).id, 'seed')
    assert.equal((await direct.update('seed', { state: 'running' })).state, 'running')
    await direct.close()
    const defaults = new OperationLedger({ now: clock.now })
    await defaults.create({ id: 'default-backend', method: 'm' })
    assert.equal((await defaults.get('default-backend')).state, 'queued')
    await defaults.close()
    assert.throws(() => new OperationLedger({ storage: {} }), /storage with get/)
  })

  it('rejects when an explicitly supplied storage cannot initialize', async () => {
    const broken = {
      get() {},
      put() {},
      delete() {},
      list: async () => {
        throw new Error('storage offline')
      },
      clear() {},
    }
    await assert.rejects(() => openOperationLedger({ storage: broken, now: 1 }), /storage offline/)
    await assert.rejects(() => openOperationLedger({ storage: { get() {} }, now: 1 }), /storage must provide/)
  })
})

describe('OperationLedger.update', () => {
  it('merges patches, stamps updatedAt, and auto-stamps startedAt/completedAt', async () => {
    const clock = makeClock(10_000)
    const { ledger, storage } = await openLedger({ clock })
    await ledger.create({ id: 'op', method: 'page.navigate' })
    clock.advance(100)
    const running = await ledger.update('op', { state: 'running' })
    assert.equal(running.state, 'running')
    assert.equal(running.startedAt, 10_100)
    assert.equal(running.updatedAt, 10_100)
    assert.equal(running.createdAt, 10_000)
    clock.advance(200)
    const done = await ledger.update('op', { state: 'completed', result: { ok: true } })
    assert.equal(done.completedAt, 10_300)
    assert.equal(done.updatedAt, 10_300)
    assert.equal(done.startedAt, 10_100)
    assert.deepEqual(done.result, { ok: true })
    assert.equal(done.resultChars, JSON.stringify({ ok: true }).length)
    assert.equal('resultDropped' in done, false)
    assert.deepEqual(storage.get('op'), done)
  })

  it('supports updater functions returning patches, records, or mutating the draft', async () => {
    const clock = makeClock(2000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'mutate', method: 'm' })
    clock.advance(10)
    const mutated = await ledger.update('mutate', (record) => {
      assert.equal(record.state, 'queued')
      record.state = 'running'
      record.stages.push({ name: 'started', at: 2010 })
    })
    assert.equal(mutated.state, 'running')
    assert.deepEqual(mutated.stages, [{ name: 'started', at: 2010 }])
    assert.equal(mutated.startedAt, 2010)

    clock.advance(10)
    const full = await ledger.update('mutate', (record) => ({
      ...record,
      state: 'completed',
      result: 'done',
      delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: 2020 },
    }))
    assert.equal(full.state, 'completed')
    assert.equal(full.result, 'done')
    assert.equal(full.delivery.state, 'delivered')
    assert.equal(full.delivery.attempts, 1)
    assert.equal(full.completedAt, 2020)

    const patched = await ledger.update('mutate', () => ({ error: { message: 'late warning' } }))
    assert.deepEqual(patched.error, { message: 'late warning' })
    assert.equal(patched.state, 'completed')
    assert.equal(patched.result, 'done')
    assert.equal(patched.stages.length, 1)
  })

  it('merges delivery patches key-wise and clears keys set to undefined', async () => {
    const clock = makeClock(3000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'op', method: 'm' })
    const first = await ledger.update('op', {
      state: 'completed',
      result: 'ok',
      delivery: { attempts: 1, lastError: 'network down', nextAttemptAt: 3500 },
    })
    assert.deepEqual(first.delivery, { state: 'pending', attempts: 1, lastError: 'network down', nextAttemptAt: 3500 })
    const firstCompletedAt = first.completedAt
    clock.advance(50)
    const second = await ledger.update('op', {
      delivery: {
        state: 'delivered',
        attempts: 2,
        deliveredAt: 3050,
        via: 'http',
        lastError: undefined,
        nextAttemptAt: undefined,
      },
    })
    assert.deepEqual(second.delivery, { state: 'delivered', attempts: 2, deliveredAt: 3050, via: 'http' })
    assert.equal(second.updatedAt, 3050)
    assert.equal(second.completedAt, firstCompletedAt)
    assert.equal(second.result, 'ok')
  })

  it('normalizes errors and supports clearing them', async () => {
    const { ledger } = await openLedger()
    await ledger.create({ id: 'op', method: 'm' })
    const stringError = await ledger.update('op', { error: 'plain failure' })
    assert.deepEqual(stringError.error, { message: 'plain failure' })
    const objectError = await ledger.update('op', { error: { message: 'object failure' } })
    assert.deepEqual(objectError.error, { message: 'object failure' })
    const cleared = await ledger.update('op', { error: null })
    assert.equal('error' in cleared, false)
    await assert.rejects(() => ledger.update('op', { error: 12 }), /error must be an object/)
  })

  it('caps stages at 40, keeping the newest entries', async () => {
    const { ledger } = await openLedger()
    await ledger.create({ id: 'op', method: 'm' })
    const stages = Array.from({ length: 45 }, (_, index) => ({ name: 'stage-' + index, at: index }))
    const capped = await ledger.update('op', { stages })
    assert.equal(capped.stages.length, 40)
    assert.equal(capped.stages[0].name, 'stage-5')
    assert.equal(capped.stages[39].name, 'stage-44')
    const appended = await ledger.update('op', (record) => ({
      ...record,
      stages: [...record.stages, { name: 'stage-45', at: 45 }],
    }))
    assert.equal(appended.stages.length, 40)
    assert.equal(appended.stages[0].name, 'stage-6')
    assert.equal(appended.stages[39].name, 'stage-45')
  })

  it('protects immutable fields and rejects invalid patches', async () => {
    const clock = makeClock(4000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'op', method: 'm' })
    await assert.rejects(() => ledger.update('op', { id: 'other' }), /Cannot change operation id/)
    await assert.rejects(() => ledger.update('op', { state: 'bogus' }), /Invalid operation state/)
    await assert.rejects(() => ledger.update('op', { delivery: { state: 'bogus' } }), /Invalid delivery state/)
    await assert.rejects(() => ledger.update('op', { delivery: { attempts: -1 } }), /non-negative/)
    await assert.rejects(() => ledger.update('op', { stages: 'nope' }), /stages must be an array/)
    await assert.rejects(() => ledger.update('op', { transport: 'carrier-pigeon' }), /Invalid transport/)
    await assert.rejects(() => ledger.update('missing', { state: 'running' }), (error) => error.code === 'operation-not-found' && /missing/.test(error.message))
    await assert.rejects(() => ledger.update('op', 'not-a-patch'), /patch object or updater/)
    await assert.rejects(() => ledger.update('op', async () => ({ state: 'completed' })), /synchronous/)
    assert.equal((await ledger.get('op')).state, 'queued')
    assert.equal((await ledger.get('op')).updatedAt, 4000)

    clock.advance(10)
    const patched = await ledger.update('op', { id: 'op', createdAt: 1, updatedAt: 2, v: 9, method: 'page.click' })
    assert.equal(patched.id, 'op')
    assert.equal(patched.createdAt, 4000)
    assert.equal(patched.updatedAt, 4010)
    assert.equal(patched.v, 1)
    assert.equal(patched.method, 'page.click')
  })

  it('propagates storage errors without corrupting memory', async () => {
    const clock = makeClock(1000)
    const base = createMemoryLedgerStorage()
    let failNextPut = false
    const flaky = {
      get: (id) => base.get(id),
      put: (record) => {
        if (failNextPut) {
          failNextPut = false
          throw new Error('disk full')
        }
        base.put(record)
      },
      delete: (id) => base.delete(id),
      list: () => base.list(),
      clear: () => base.clear(),
    }
    const ledger = await openOperationLedger({ storage: flaky, now: clock.now })
    await ledger.create({ id: 'op', method: 'm' })
    failNextPut = true
    await assert.rejects(() => ledger.update('op', { state: 'running' }), /disk full/)
    assert.equal((await ledger.get('op')).state, 'queued')
    assert.equal(base.get('op').state, 'queued')
    const ok = await ledger.update('op', { state: 'running' })
    assert.equal(ok.state, 'running')
    assert.equal(base.get('op').state, 'running')
  })

  it('serializes concurrent mutations and preserves every update', async () => {
    const clock = makeClock(5000)
    const base = createMemoryLedgerStorage()
    const delayed = createDelayedStorage(base, 1)
    const { ledger } = await openLedger({ clock, storage: delayed })
    await ledger.create({ id: 'op', method: 'm' })
    const updates = Array.from({ length: 25 }, (_, index) => ledger.update('op', (record) => ({
      ...record,
      stages: [...record.stages, { name: 'update-' + index, at: index }],
    })))
    await Promise.all(updates)
    const final = await ledger.get('op')
    assert.equal(final.stages.length, 25)
    assert.deepEqual(final.stages.map((stage) => stage.name), Array.from({ length: 25 }, (_, index) => 'update-' + index))
    assert.deepEqual(base.get('op').stages, final.stages)
    assert.deepEqual(await ledger.list(), [final])
    await ledger.close()
  })

  it('deduplicates concurrent creates for the same id', async () => {
    const clock = makeClock(6000)
    const base = createMemoryLedgerStorage()
    const delayed = createDelayedStorage(base, 1)
    const { ledger } = await openLedger({ clock, storage: delayed })
    const [first, second] = await Promise.all([
      ledger.create({ id: 'same', method: 'm' }),
      ledger.create({ id: 'same', method: 'm' }),
    ])
    assert.equal(first.id, 'same')
    assert.deepEqual(second, first)
    assert.equal(delayed.getPuts(), 1)
    assert.equal(base.list().length, 1)
    await ledger.close()
  })

  it('serializes reads behind pending writes', async () => {
    const clock = makeClock(6500)
    const base = createMemoryLedgerStorage()
    const delayed = createDelayedStorage(base, 5)
    const { ledger } = await openLedger({ clock, storage: delayed })
    await ledger.create({ id: 'op', method: 'm' })
    const updatePromise = ledger.update('op', { state: 'running' })
    const read = await ledger.get('op')
    await updatePromise
    assert.equal(read.state, 'running')
    await ledger.close()
  })
})

describe('OperationLedger.list', () => {
  it('returns newest updatedAt first, honors limit, and returns clones', async () => {
    const clock = makeClock(1000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'a', method: 'm' })
    await ledger.create({ id: 'b', method: 'm' })
    assert.deepEqual((await ledger.list()).map((record) => record.id), ['b', 'a'])
    clock.advance(500)
    await ledger.update('a', { state: 'running' })
    assert.deepEqual((await ledger.list()).map((record) => record.id), ['a', 'b'])
    assert.deepEqual((await ledger.list({ limit: 1 })).map((record) => record.id), ['a'])
    assert.deepEqual(await ledger.list({ limit: 0 }), [])
    const listed = await ledger.list()
    listed[0].method = 'mutated'
    assert.equal((await ledger.get('a')).method, 'm')
  })

  it('defaults to 50 records and breaks timestamp ties by recency', async () => {
    const clock = makeClock(2000)
    const { ledger } = await openLedger({ clock })
    for (let index = 0; index < 55; index += 1) {
      await ledger.create({ id: 'op-' + index, method: 'm' })
    }
    const listed = await ledger.list()
    assert.equal(listed.length, 50)
    assert.equal(listed[0].id, 'op-54')
    assert.equal(listed[49].id, 'op-5')
    assert.equal((await ledger.list({ limit: 1000 })).length, 55)
  })
})

describe('terminal and pendingDeliveries', () => {
  it('selects terminal records and pending deliveries oldest-first without implicit TTL', async () => {
    const clock = makeClock(1000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'queued', method: 'm' })
    clock.set(1100)
    await ledger.create({ id: 'running', method: 'm' })
    await ledger.update('running', { state: 'running' })
    clock.set(1200)
    await ledger.create({ id: 'delivered', method: 'm' })
    await ledger.update('delivered', {
      state: 'completed',
      result: 'ok',
      delivery: { state: 'delivered', attempts: 1, deliveredAt: 1200 },
    })
    clock.set(1300)
    await ledger.create({ id: 'pending', method: 'm' })
    await ledger.update('pending', { state: 'completed', result: 'late' })
    clock.set(1400)
    await ledger.create({ id: 'cancelled', method: 'm' })
    await ledger.update('cancelled', { state: 'cancelled' })

    assert.deepEqual((await ledger.terminal(clock.now())).map((record) => record.id), ['delivered', 'pending', 'cancelled'])
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['pending', 'cancelled'])
    assert.deepEqual((await ledger.terminal()).map((record) => record.id), ['delivered', 'pending', 'cancelled'])

    clock.advance(OPERATION_RETENTION_MS + 1)
    assert.deepEqual((await ledger.terminal(clock.now())).map((record) => record.id), ['delivered', 'pending', 'cancelled'])
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['pending', 'cancelled'])
  })

  it('excludes resultDropped records from pending deliveries while keeping unavailable ones', async () => {
    const clock = makeClock(2000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'dropped', method: 'm' })
    await ledger.update('dropped', {
      state: 'completed',
      result: 'value',
      resultDropped: true,
      delivery: { state: 'pending', attempts: 0 },
    })
    const dropped = await ledger.get('dropped')
    assert.equal(dropped.resultDropped, true)
    assert.equal('result' in dropped, false)
    assert.equal(dropped.resultChars, JSON.stringify('value').length)

    await ledger.create({ id: 'unavailable', method: 'm' })
    await ledger.update('unavailable', {
      state: 'failed',
      error: { message: 'boom' },
      delivery: { state: 'unavailable', attempts: 2, lastError: 'offline' },
    })
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['unavailable'])
    assert.deepEqual((await ledger.terminal(clock.now())).map((record) => record.id), ['dropped', 'unavailable'])
  })
})

describe('OperationLedger.markStaleInterrupted', () => {
  it('marks queued and running records interrupted with a pending delivery', async () => {
    const clock = makeClock(5000)
    const { ledger, storage } = await openLedger({ clock })
    await ledger.create({ id: 'queued', method: 'm' })
    clock.set(5100)
    await ledger.create({ id: 'running', method: 'm' })
    await ledger.update('running', {
      state: 'running',
      delivery: { attempts: 2, lastError: 'old' },
      stages: [{ name: 'started', at: 5100 }],
    })
    clock.set(5200)
    await ledger.create({ id: 'done', method: 'm' })
    await ledger.update('done', {
      state: 'completed',
      result: 'ok',
      delivery: { state: 'delivered', attempts: 1, deliveredAt: 5200 },
    })
    clock.set(6000)
    const interrupted = await ledger.markStaleInterrupted({ now: 6000, reason: 'extension worker restarted' })
    assert.deepEqual(interrupted.map((record) => record.id), ['queued', 'running'])
    for (const record of interrupted) {
      assert.equal(record.state, 'interrupted')
      assert.deepEqual(record.error, { message: 'extension worker restarted' })
      assert.equal(record.completedAt, 6000)
      assert.equal(record.updatedAt, 6000)
      assert.equal(record.delivery.state, 'pending')
    }
    assert.equal(interrupted[1].delivery.attempts, 2)
    assert.equal(interrupted[1].delivery.lastError, 'old')
    assert.deepEqual(interrupted[1].stages, [{ name: 'started', at: 5100 }])
    assert.equal((await ledger.get('done')).state, 'completed')
    assert.equal((await ledger.get('done')).delivery.state, 'delivered')
    assert.deepEqual(storage.get('queued'), interrupted[0])
    assert.deepEqual(storage.get('running'), interrupted[1])
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['queued', 'running'])
    assert.deepEqual(await ledger.markStaleInterrupted({ now: 7000 }), [])
    await ledger.close()
  })

  it('uses a default error message and persists across reopen', async () => {
    const storage = createMemoryLedgerStorage()
    const clock = makeClock(100)
    const first = await openOperationLedger({ storage, now: clock.now })
    await first.create({ id: 'op', method: 'm' })
    await first.update('op', { state: 'running' })
    const interrupted = await first.markStaleInterrupted({ now: 200 })
    assert.equal(interrupted.length, 1)
    assert.match(interrupted[0].error.message, /interrupted/i)
    assert.equal(interrupted[0].completedAt, 200)
    await first.close()
    const second = await openOperationLedger({ storage, now: clock.now })
    const loaded = await second.get('op')
    assert.equal(loaded.state, 'interrupted')
    assert.equal(loaded.completedAt, 200)
    assert.equal(loaded.delivery.state, 'pending')
    assert.deepEqual((await second.pendingDeliveries()).map((record) => record.id), ['op'])
    await second.close()
  })
})

describe('OperationLedger.cleanup', () => {
  it('removes expired delivered terminal records while protecting pending, queued, and running records', async () => {
    const clock = makeClock(1_000_000)
    const { ledger, storage } = await openLedger({ clock })
    await ledger.create({ id: 'old-delivered', method: 'm' })
    await ledger.update('old-delivered', {
      state: 'completed',
      result: 'delivered',
      delivery: { state: 'delivered', attempts: 1, deliveredAt: clock.now() },
    })
    await ledger.create({ id: 'old-dropped', method: 'm' })
    await ledger.update('old-dropped', {
      state: 'completed',
      result: 'gone',
      resultDropped: true,
      delivery: { state: 'delivered', attempts: 1, deliveredAt: clock.now() },
    })
    await ledger.create({ id: 'old-pending', method: 'm' })
    await ledger.update('old-pending', {
      state: 'completed',
      result: 'late',
      delivery: { state: 'pending', attempts: 3, lastError: 'offline' },
    })
    await ledger.create({ id: 'old-running', method: 'm' })
    await ledger.update('old-running', { state: 'running' })
    await ledger.create({ id: 'old-queued', method: 'm' })
    const oldTime = clock.now()
    clock.set(oldTime + OPERATION_RETENTION_MS + 1)
    await ledger.create({ id: 'recent-delivered', method: 'm' })
    await ledger.update('recent-delivered', {
      state: 'completed',
      result: 'fresh',
      delivery: { state: 'delivered', attempts: 1, deliveredAt: clock.now() },
    })
    const removed = await ledger.cleanup({ now: clock.now() })
    assert.equal(removed, 2)
    assert.equal(await ledger.get('old-delivered'), undefined)
    assert.equal(await ledger.get('old-dropped'), undefined)
    for (const id of ['old-pending', 'old-running', 'old-queued', 'recent-delivered']) {
      assert.ok(await ledger.get(id), id + ' should survive')
    }
    assert.equal(storage.get('old-delivered'), undefined)
    assert.equal(storage.get('old-dropped'), undefined)
    assert.ok(storage.get('old-pending'))
    await ledger.close()
  })

  it('prunes the oldest delivered terminal records to the max record count while protecting pending and running', async () => {
    const clock = makeClock(2_000_000)
    const { ledger } = await openLedger({ clock })
    for (let index = 0; index < 3; index += 1) {
      const id = 'pending-' + index
      await ledger.create({ id, method: 'm' })
      clock.advance(1)
      await ledger.update(id, { state: 'completed', result: 'r' + index })
    }
    for (let index = 0; index < 2; index += 1) {
      const id = 'running-' + index
      await ledger.create({ id, method: 'm' })
      clock.advance(1)
      await ledger.update(id, { state: 'running' })
    }
    const delivered = []
    for (let index = 0; index < OPERATION_MAX_RECORDS; index += 1) {
      const id = 'delivered-' + String(index).padStart(3, '0')
      delivered.push(id)
      await ledger.create({ id, method: 'm' })
      clock.advance(1)
      await ledger.update(id, {
        state: 'completed',
        result: index,
        delivery: { state: 'delivered', attempts: 1, deliveredAt: clock.now() },
      })
    }
    assert.equal((await ledger.list({ limit: 1000 })).length, OPERATION_MAX_RECORDS + 5)
    const removed = await ledger.cleanup({ now: clock.now() })
    assert.equal(removed, 5)
    const remaining = await ledger.list({ limit: 1000 })
    assert.equal(remaining.length, OPERATION_MAX_RECORDS)
    const remainingIds = new Set(remaining.map((record) => record.id))
    for (const id of ['pending-0', 'pending-1', 'pending-2', 'running-0', 'running-1']) {
      assert.ok(remainingIds.has(id), id + ' should survive')
    }
    for (let index = 0; index < 5; index += 1) {
      assert.equal(remainingIds.has(delivered[index]), false, delivered[index] + ' should be pruned')
    }
    for (let index = 5; index < OPERATION_MAX_RECORDS; index += 1) {
      assert.ok(remainingIds.has(delivered[index]), delivered[index] + ' should remain')
    }
    await ledger.close()
  })

  it('keeps pending-delivery records beyond the max record count rather than dropping their results', async () => {
    const clock = makeClock(2_500_000)
    const { ledger } = await openLedger({ clock })
    for (let index = 0; index < OPERATION_MAX_RECORDS + 1; index += 1) {
      const id = 'pending-' + index
      await ledger.create({ id, method: 'm' })
      clock.advance(1)
      await ledger.update(id, { state: 'completed', result: index })
    }
    const removed = await ledger.cleanup({ now: clock.now() })
    assert.equal(removed, 0)
    assert.equal((await ledger.list({ limit: 1000 })).length, OPERATION_MAX_RECORDS + 1)
    assert.equal((await ledger.pendingDeliveries()).length, OPERATION_MAX_RECORDS + 1)
    await ledger.close()
  })

  it('drops an oversized single result but keeps result metadata', async () => {
    const clock = makeClock(3_000_000)
    const { ledger, storage } = await openLedger({ clock })
    await ledger.create({ id: 'big', method: 'm' })
    const big = 'x'.repeat(OPERATION_MAX_RESULT_CHARS + 5)
    const expectedChars = JSON.stringify(big).length
    const updated = await ledger.update('big', { state: 'completed', result: big })
    assert.equal('result' in updated, false)
    assert.equal(updated.resultDropped, true)
    assert.equal(updated.resultChars, expectedChars)
    assert.equal(updated.state, 'completed')
    assert.equal(updated.completedAt, clock.now())
    const stored = storage.get('big')
    assert.equal('result' in stored, false)
    assert.equal(stored.resultDropped, true)
    assert.equal(stored.resultChars, expectedChars)
    assert.equal((await ledger.get('big')).resultDropped, true)
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), [])
    await ledger.close()
  })

  it('keeps a result exactly at the per-result limit', async () => {
    const clock = makeClock(3_500_000)
    const { ledger } = await openLedger({ clock })
    await ledger.create({ id: 'edge', method: 'm' })
    const boundary = 'y'.repeat(OPERATION_MAX_RESULT_CHARS - 2)
    const updated = await ledger.update('edge', { state: 'completed', result: boundary })
    assert.equal(JSON.stringify(updated.result).length, OPERATION_MAX_RESULT_CHARS)
    assert.equal(updated.resultChars, OPERATION_MAX_RESULT_CHARS)
    assert.equal('resultDropped' in updated, false)
    assert.equal(updated.result.length, OPERATION_MAX_RESULT_CHARS - 2)
    await ledger.close()
  })
})

describe('cleanup total result cap', () => {
  const bigResult = 'r'.repeat(17 * 1024 * 1024)
  const bigChars = JSON.stringify(bigResult).length

  async function seedBig(ledger, clock, id, { state = 'completed', delivered = false } = {}) {
    await ledger.create({ id, method: 'm' })
    await ledger.update(id, {
      state,
      result: bigResult,
      delivery: delivered
        ? { state: 'delivered', attempts: 1, deliveredAt: clock.now() }
        : { state: 'pending', attempts: 1 },
    })
    clock.advance(10)
  }

  it('evicts oldest delivered results before pending results and never running results', async () => {
    const clock = makeClock(4_000_000)
    const { ledger } = await openLedger({ clock })
    await seedBig(ledger, clock, 'pending-0')
    await seedBig(ledger, clock, 'delivered-0', { delivered: true })
    await seedBig(ledger, clock, 'pending-1')
    await seedBig(ledger, clock, 'running-0', { state: 'running' })
    assert.ok(bigChars * 4 > OPERATION_MAX_TOTAL_CHARS)
    assert.ok(bigChars * 3 <= OPERATION_MAX_TOTAL_CHARS)
    const removed = await ledger.cleanup({ now: clock.now() })
    assert.equal(removed, 0)
    const delivered = await ledger.get('delivered-0')
    assert.equal(delivered.resultDropped, true)
    assert.equal('result' in delivered, false)
    assert.equal(delivered.resultChars, bigChars)
    for (const id of ['pending-0', 'pending-1', 'running-0']) {
      const record = await ledger.get(id)
      assert.ok(record.result !== undefined, id + ' keeps its result')
      assert.notEqual(record.resultDropped, true, id)
      assert.equal(record.resultChars, bigChars)
    }
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['pending-0', 'pending-1'])
    assert.equal((await ledger.list({ limit: 100 })).length, 4)
    await ledger.close()
  })

  it('evicts oldest pending-delivery results only when still over the total cap', async () => {
    const clock = makeClock(4_100_000)
    const { ledger } = await openLedger({ clock })
    for (const id of ['p0', 'p1', 'p2', 'p3']) await seedBig(ledger, clock, id)
    assert.ok(bigChars * 4 > OPERATION_MAX_TOTAL_CHARS)
    const removed = await ledger.cleanup({ now: clock.now() })
    assert.equal(removed, 0)
    const p0 = await ledger.get('p0')
    assert.equal(p0.resultDropped, true)
    assert.equal('result' in p0, false)
    assert.equal(p0.resultChars, bigChars)
    for (const id of ['p1', 'p2', 'p3']) {
      const record = await ledger.get(id)
      assert.ok(record.result !== undefined, id + ' keeps its result')
      assert.notEqual(record.resultDropped, true, id)
    }
    assert.deepEqual((await ledger.pendingDeliveries()).map((record) => record.id), ['p1', 'p2', 'p3'])
    assert.equal(await ledger.cleanup({ now: clock.now() }), 0)
    for (const id of ['p1', 'p2', 'p3']) {
      assert.ok((await ledger.get(id)).result !== undefined)
    }
    await ledger.close()
  })
})

describe('OperationLedger.clear and close', () => {
  it('clear removes records from memory and storage and allows id reuse', async () => {
    const clock = makeClock(1)
    const { ledger, storage } = await openLedger({ clock })
    await ledger.create({ id: 'keep', method: 'm' })
    await ledger.update('keep', { state: 'completed', result: 'x' })
    assert.equal(storage.list().length, 1)
    assert.equal(await ledger.clear(), undefined)
    assert.equal(await ledger.get('keep'), undefined)
    assert.deepEqual(await ledger.list(), [])
    assert.deepEqual(await ledger.pendingDeliveries(), [])
    assert.deepEqual(await ledger.terminal(clock.now()), [])
    assert.deepEqual(storage.list(), [])
    const recreated = await ledger.create({ id: 'keep', method: 'page.click' })
    assert.equal(recreated.state, 'queued')
    assert.equal(recreated.method, 'page.click')
    await ledger.close()
  })

  it('close waits for queued writes, releases storage, and rejects later use', async () => {
    const clock = makeClock(1000)
    const base = createMemoryLedgerStorage()
    let closeCalls = 0
    const storage = {
      get: (id) => base.get(id),
      put: (record) => new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            base.put(record)
            resolve()
          } catch (error) {
            reject(error)
          }
        }, 5)
      }),
      delete: (id) => base.delete(id),
      list: () => base.list(),
      clear: () => base.clear(),
      close: async () => {
        closeCalls += 1
      },
    }
    const ledger = await openOperationLedger({ storage, now: clock.now })
    await ledger.create({ id: 'op', method: 'm' })
    const updatePromise = ledger.update('op', { state: 'completed', result: { done: true } })
    const closePromise = ledger.close()
    const [updated] = await Promise.all([updatePromise, closePromise])
    assert.equal(updated.state, 'completed')
    assert.deepEqual(base.get('op').result, { done: true })
    assert.equal(closeCalls, 1)
    await assert.rejects(() => ledger.get('op'), /closed/i)
    await assert.rejects(() => ledger.update('op', { state: 'running' }), /closed/i)
    await assert.rejects(() => ledger.create({ id: 'new', method: 'm' }), /closed/i)
    await assert.rejects(() => ledger.list(), /closed/i)
    await assert.rejects(() => ledger.terminal(clock.now()), /closed/i)
    await assert.rejects(() => ledger.pendingDeliveries(), /closed/i)
    await assert.rejects(() => ledger.markStaleInterrupted({ now: 1 }), /closed/i)
    await assert.rejects(() => ledger.cleanup({ now: 1 }), /closed/i)
    await assert.rejects(() => ledger.clear(), /closed/i)
    await assert.rejects(() => ledger.init(), /closed/i)
    await ledger.close()
    assert.equal(closeCalls, 1)
    const reopened = await openOperationLedger({ storage: base, now: clock.now })
    assert.equal((await reopened.get('op')).state, 'completed')
    await reopened.close()
  })
})

describe('createIndexedDbLedgerStorage', () => {
  it('rejects clearly when IndexedDB is unavailable', async () => {
    const storage = createIndexedDbLedgerStorage({ indexedDBImpl: null })
    await assert.rejects(() => storage.get('a'), /IndexedDB.*unavailable/i)
    await assert.rejects(() => storage.list(), /IndexedDB.*unavailable/i)
    await assert.rejects(() => storage.put({ id: 'a', state: 'queued' }), /IndexedDB.*unavailable/i)
    await assert.rejects(() => storage.delete('a'), /IndexedDB.*unavailable/i)
    await assert.rejects(() => storage.clear(), /IndexedDB.*unavailable/i)
  })

  it('opens lazily and supports get/put/list/delete/clear in an object store keyed by id', async () => {
    const fake = createFakeIndexedDB()
    const storage = createIndexedDbLedgerStorage({ indexedDBImpl: fake, dbName: 'ledger-test', storeName: 'ops' })
    assert.equal(fake.openCalls, 0)
    assert.deepEqual(await storage.list(), [])
    assert.equal(fake.openCalls, 1)
    assert.deepEqual(fake.createdStores, [{ name: 'ledger-test', storeName: 'ops', keyPath: 'id' }])

    const record = { id: 'a', v: 1, state: 'queued', nested: { value: 1 } }
    await storage.put(record)
    record.nested.value = 2
    const loaded = await storage.get('a')
    assert.equal(loaded.nested.value, 1)
    loaded.nested.value = 3
    assert.equal((await storage.get('a')).nested.value, 1)
    await storage.put({ id: 'b', state: 'running' })
    assert.deepEqual((await storage.list()).map((item) => item.id).sort(), ['a', 'b'])
    await storage.delete('a')
    assert.equal(await storage.get('a'), undefined)
    await storage.clear()
    assert.deepEqual(await storage.list(), [])
    assert.equal(fake.openCalls, 1)

    await storage.close()
    await storage.put({ id: 'after-close', state: 'queued' })
    assert.equal((await storage.get('after-close')).id, 'after-close')
    await storage.close()
  })

  it('rejects unsupported records and wraps request errors', async () => {
    const fake = createFakeIndexedDB()
    const storage = createIndexedDbLedgerStorage({ indexedDBImpl: fake })
    await assert.rejects(() => storage.put({ state: 'queued' }), /string id/)
    await assert.rejects(() => storage.put(null), /string id/)

    const seeded = createIndexedDbLedgerStorage({ indexedDBImpl: fake, dbName: 'ledger-test', storeName: 'ops' })
    await seeded.list()
    const missingStore = createIndexedDbLedgerStorage({ indexedDBImpl: fake, dbName: 'ledger-test', storeName: 'absent' })
    await assert.rejects(() => missingStore.list(), /missing object store "absent"/)
  })

  it('persists ledger records across separate IndexedDB connections', async () => {
    const fake = createFakeIndexedDB()
    const clock = makeClock(7000)
    const first = await openOperationLedger({
      storage: createIndexedDbLedgerStorage({ indexedDBImpl: fake }),
      now: clock.now,
    })
    await first.create({ id: 'idb-op', method: 'page.navigate', tabId: 2 })
    await first.update('idb-op', {
      state: 'completed',
      result: { ok: true },
      delivery: { state: 'pending', attempts: 1 },
    })
    await first.close()
    const second = await openOperationLedger({
      storage: createIndexedDbLedgerStorage({ indexedDBImpl: fake }),
      now: clock.now,
    })
    const loaded = await second.get('idb-op')
    assert.equal(loaded.state, 'completed')
    assert.deepEqual(loaded.result, { ok: true })
    assert.equal(loaded.delivery.attempts, 1)
    assert.equal(loaded.tabId, 2)
    assert.deepEqual((await second.pendingDeliveries()).map((record) => record.id), ['idb-op'])
    await second.close()
  })
})

describe('openOperationLedger backend selection', () => {
  it('falls back to memory when no storage is supplied and IndexedDB is unavailable', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    try {
      Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true })
      const clock = makeClock(9000)
      const ledger = await openOperationLedger({ now: clock.now })
      const created = await ledger.create({ id: 'mem-op', method: 'm' })
      assert.equal(created.state, 'queued')
      assert.equal((await ledger.get('mem-op')).id, 'mem-op')
      await ledger.close()
    } finally {
      restoreGlobal('indexedDB', original)
    }
  })

  it('uses IndexedDB when available and falls back to memory when opening it fails', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB')
    try {
      const fake = createFakeIndexedDB()
      Object.defineProperty(globalThis, 'indexedDB', { value: fake, configurable: true, writable: true })
      const clock = makeClock(9500)
      const first = await openOperationLedger({ now: clock.now })
      await first.create({ id: 'idb-selected', method: 'm' })
      await first.close()
      assert.ok(fake.openCalls >= 1)
      const second = await openOperationLedger({ now: clock.now })
      assert.equal((await second.get('idb-selected')).id, 'idb-selected')
      await second.close()

      Object.defineProperty(globalThis, 'indexedDB', {
        value: {
          open() {
            throw new Error('idb blocked')
          },
        },
        configurable: true,
        writable: true,
      })
      const fallback = await openOperationLedger({ now: clock.now })
      await fallback.create({ id: 'fallback-op', method: 'm' })
      assert.equal((await fallback.get('fallback-op')).id, 'fallback-op')
      await fallback.close()

      Object.defineProperty(globalThis, 'indexedDB', {
        value: {
          open() {
            const request = {
              result: undefined,
              error: null,
              onupgradeneeded: null,
              onsuccess: null,
              onerror: null,
              onblocked: null,
            }
            queueMicrotask(() => {
              request.error = new Error('open denied')
              request.onerror?.()
            })
            return request
          },
        },
        configurable: true,
        writable: true,
      })
      const fallbackAsync = await openOperationLedger({ now: clock.now })
      await fallbackAsync.create({ id: 'fallback-async', method: 'm' })
      assert.equal((await fallbackAsync.get('fallback-async')).id, 'fallback-async')
      await fallbackAsync.close()
    } finally {
      restoreGlobal('indexedDB', original)
    }
  })
})
