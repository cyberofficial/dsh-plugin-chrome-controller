// Bounded, index-addressable history of network and console capture records.
//
// A window capture observes one short interval; this module backs a persistent
// capture that a caller starts explicitly, keeps across several tool calls, and
// then reads incrementally with sinceIndex. One buffer exists per started
// capture, and it is metadata only: response and request bodies are never
// stored here, and the network records go through the same redaction the window
// capture uses. The buffer itself lives in the service worker, so a debugger
// detach, a tab close, a disconnect, or a worker restart discards it; every
// read reports the retained index range so a caller can tell a fresh buffer
// from a continued one.

/** Most request records one network capture buffer keeps. */
export const MAX_CAPTURE_REQUESTS = 200
/** Most entries one console capture buffer keeps. */
export const MAX_CAPTURE_CONSOLE_ENTRIES = 200

// The Network events a capture records. The window capture handles the same
// set, so a buffered record and a window record have the same shape.
const NETWORK_CAPTURE_METHODS = new Set([
  'Network.requestWillBeSent',
  'Network.requestWillBeSentExtraInfo',
  'Network.responseReceived',
  'Network.responseReceivedExtraInfo',
  'Network.loadingFinished',
  'Network.loadingFailed',
])

const CONSOLE_CAPTURE_METHODS = new Set([
  'Runtime.consoleAPICalled',
  'Runtime.exceptionThrown',
  'Log.entryAdded',
])

/** Whether one debugger event belongs to the network capture. */
export function isNetworkCaptureEvent(method) {
  return NETWORK_CAPTURE_METHODS.has(method)
}

/** Whether one debugger event belongs to the console capture. */
export function isConsoleCaptureEvent(method) {
  return CONSOLE_CAPTURE_METHODS.has(method)
}

/** A fresh network request record, the shape a window capture and the buffer share. */
export function createNetworkRecord() {
  return { redirects: [], finished: false }
}

/** Hard limit on the JSON characters one stored network record may take. */
export const MAX_CAPTURE_RECORD_CHARS = 32_000

/**
 * Keep one stored network record under a hard character bound. Every retained
 * string is sliced and every optional block is dropped when the record starts
 * over budget, and the result is re-measured after each step; the last resort
 * is a fixed, tiny envelope that cannot exceed the budget. This mutates the
 * live record the buffer holds, because a page-controlled HTTP method or URL
 * must not pin arbitrary service-worker memory.
 * @param {object} record - a live record built by {@link applyNetworkEvent}.
 * @param {number} [maxChars] - the serialized-character budget.
 * @returns {object} the same record, trimmed when it is over budget.
 */
export function boundNetworkRecord(record, maxChars = MAX_CAPTURE_RECORD_CHARS) {
  const over = () => JSON.stringify(record).length > maxChars
  if (!over()) return record
  // Step 1: keep the diagnostic shape but slice every retained string and drop
  // the blocks that can be rebuilt or are not needed to read the request.
  const compact = {
    redirects: (Array.isArray(record.redirects) ? record.redirects : []).slice(0, 3).map(redirect => ({
      url: String(redirect?.url ?? '').slice(0, 256),
      status: redirect?.status,
    })),
    finished: record.finished === true,
    url: String(record.url ?? '').slice(0, 1_024),
    method: String(record.method ?? '').slice(0, 64),
    resourceType: String(record.resourceType ?? '').slice(0, 32),
    initiatorType: String(record.initiatorType ?? '').slice(0, 32),
    startedAt: record.startedAt,
    hasPostData: record.hasPostData,
    truncatedForSize: true,
  }
  if (isRecord(record.response)) {
    compact.response = {
      url: String(record.response.url ?? '').slice(0, 1_024),
      status: record.response.status,
      statusText: String(record.response.statusText ?? '').slice(0, 100),
      mimeType: String(record.response.mimeType ?? '').slice(0, 100),
      protocol: String(record.response.protocol ?? '').slice(0, 32),
      fromCache: record.response.fromCache,
      fromServiceWorker: record.response.fromServiceWorker,
      headersOmitted: true,
    }
  }
  if (record.failed !== undefined) compact.failed = String(record.failed).slice(0, 100)
  if (record.cancelled !== undefined) compact.cancelled = record.cancelled
  if (record.encodedDataLength !== undefined) compact.encodedDataLength = record.encodedDataLength
  for (const key of Object.keys(record)) delete record[key]
  Object.assign(record, compact)
  if (!over()) return record
  // Step 2: drop the redirect chain and shorten the URLs.
  delete record.redirects
  record.url = record.url.slice(0, 256)
  if (record.response !== undefined) record.response.url = record.response.url.slice(0, 256)
  if (!over()) return record
  // Step 3: last resort, a fixed envelope of bounded fields. Re-measured once
  // more so the budget holds even for an unusual record shape.
  for (const key of Object.keys(record)) delete record[key]
  Object.assign(record, {
    truncatedForSize: true,
    url: String(compact.url).slice(0, 64),
    method: String(compact.method).slice(0, 16),
    finished: compact.finished,
    ...(compact.response === undefined
      ? {}
      : { response: { url: String(compact.response.url).slice(0, 64), status: compact.response.status } }),
  })
  return record
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Bounds a stored record's header and redirect data. The window capture uses
// the redactors' own limits; the persistent buffer passes smaller caps so one
// armed tab cannot pin tens of MB of headers in the service worker.
const DEFAULT_MAX_HEADER_ENTRIES = 100
const DEFAULT_MAX_HEADER_CHARS = 1_000
const DEFAULT_MAX_REDIRECTS = 100

/** Bound a redacted header map to an entry count and a value length. */
function boundHeaders(headers, maxEntries, maxChars) {
  if (!isRecord(headers)) return headers
  const bounded = {}
  for (const [name, value] of Object.entries(headers).slice(0, maxEntries)) {
    bounded[name] = typeof value === 'string' ? value.slice(0, maxChars) : value
  }
  return bounded
}

/** Accept an optional positive-integer bound, else fall back to the shared default. */
function boundedInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * Apply one Network debugger event to a request record. The window capture and
 * the persistent buffer both call this, so both paths report the same fields
 * and the same redaction. Request post data is not copied here: the window
 * capture adds it only for its explicit includeSensitiveData opt-in, and the
 * buffer never keeps a body.
 * @param {object} record - a record from {@link createNetworkRecord}.
 * @param {string} method - the CDP method name.
 * @param {object} eventParams - the event parameters.
 * @param {{ includeSensitiveData?: boolean, redactUrl: Function, redactHeaders: Function,
 *   maxHeaderEntries?: number, maxHeaderChars?: number, maxRedirects?: number }} options -
 *   the redactors to use; the plugin passes the same functions both capture paths use.
 */
export function applyNetworkEvent(record, method, eventParams = {}, options = {}) {
  const includeSensitiveData = options.includeSensitiveData === true
  const redactUrl = options.redactUrl
  const redactHeaders = options.redactHeaders
  if (typeof redactUrl !== 'function' || typeof redactHeaders !== 'function') {
    throw new Error('A network capture record needs URL and header redactors')
  }
  const maxHeaderEntries = boundedInteger(options.maxHeaderEntries, DEFAULT_MAX_HEADER_ENTRIES)
  const maxHeaderChars = boundedInteger(options.maxHeaderChars, DEFAULT_MAX_HEADER_CHARS)
  const maxRedirects = boundedInteger(options.maxRedirects, DEFAULT_MAX_REDIRECTS)
  const boundedHeaders = (headers, baseUrl) =>
    boundHeaders(redactHeaders(headers, includeSensitiveData, baseUrl), maxHeaderEntries, maxHeaderChars)
  if (method === 'Network.requestWillBeSent') {
    const request = eventParams.request ?? {}
    if (eventParams.redirectResponse && record.redirects.length < maxRedirects) {
      record.redirects.push({
        url: redactUrl(eventParams.redirectResponse.url, includeSensitiveData),
        status: eventParams.redirectResponse.status,
      })
    }
    record.url = redactUrl(request.url, includeSensitiveData)
    record.method = String(request.method ?? '')
    record.resourceType = String(eventParams.type ?? '')
    record.initiatorType = String(eventParams.initiator?.type ?? '')
    record.startedAt = Number.isFinite(eventParams.wallTime)
      ? new Date(eventParams.wallTime * 1_000).toISOString()
      : undefined
    record.requestHeaders = boundedHeaders(request.headers, record.url)
    record.hasPostData = request.hasPostData === true
    return
  }
  if (method === 'Network.requestWillBeSentExtraInfo') {
    record.requestHeaders = boundedHeaders(eventParams.headers, record.url)
    return
  }
  if (method === 'Network.responseReceived') {
    const response = eventParams.response ?? {}
    record.response = {
      url: redactUrl(response.url, includeSensitiveData),
      status: response.status,
      statusText: String(response.statusText ?? ''),
      mimeType: String(response.mimeType ?? ''),
      protocol: String(response.protocol ?? ''),
      timing: isRecord(response.timing) ? response.timing : undefined,
      fromCache: response.fromDiskCache === true || response.fromPrefetchCache === true,
      fromServiceWorker: response.fromServiceWorker === true,
      headers: boundedHeaders(response.headers, response.url),
    }
    if (record.pendingResponseExtraHeaders !== undefined) {
      record.response.extraHeaders = record.pendingResponseExtraHeaders
      delete record.pendingResponseExtraHeaders
    }
    if (record.pendingBlockedCookieCount !== undefined) {
      record.response.blockedCookieCount = record.pendingBlockedCookieCount
      delete record.pendingBlockedCookieCount
    }
    return
  }
  if (method === 'Network.responseReceivedExtraInfo') {
    const extraHeaders = boundedHeaders(eventParams.headers, record.response?.url ?? record.url)
    const blockedCookieCount = eventParams.blockedCookies?.length
    if (record.response) {
      record.response.extraHeaders = extraHeaders
      if (blockedCookieCount) record.response.blockedCookieCount = blockedCookieCount
    } else {
      // The extra-info event commonly precedes responseReceived, so the count
      // waits with the headers instead of being dropped.
      record.pendingResponseExtraHeaders = extraHeaders
      if (blockedCookieCount) record.pendingBlockedCookieCount = blockedCookieCount
    }
    return
  }
  if (method === 'Network.loadingFinished') {
    record.finished = true
    record.encodedDataLength = Number(eventParams.encodedDataLength) || 0
    return
  }
  if (method === 'Network.loadingFailed') {
    record.failed = String(eventParams.errorText ?? 'Network request failed').slice(0, 300)
    record.cancelled = eventParams.canceled === true
  }
}

/** Format one console argument value for a bounded result. */
export function formatConsoleArgument(argument) {
  const value = argument?.value
  if (typeof value === 'string') return value.slice(0, 1_000)
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value
  if (typeof argument?.unserializableValue === 'string') return argument.unserializableValue.slice(0, 1_000)
  return String(argument?.description ?? argument?.type ?? 'unknown').slice(0, 1_000)
}

/**
 * Build the console entry for one Runtime or Log event, or undefined when the
 * method is not a console event. The window capture and the persistent buffer
 * both call this, so both report the same entry shape.
 * @param {string} method - the CDP method name.
 * @param {object} eventParams - the event parameters.
 * @returns {object | undefined}
 */
export function buildConsoleEntry(method, eventParams = {}) {
  if (method === 'Runtime.consoleAPICalled') {
    const callFrames = eventParams.stackTrace?.callFrames ?? []
    return {
      kind: 'console',
      level: String(eventParams.type ?? 'log'),
      timestamp: Number.isFinite(eventParams.timestamp) ? eventParams.timestamp : undefined,
      url: String(callFrames[0]?.url ?? '').slice(0, 2_000),
      line: Number.isInteger(callFrames[0]?.lineNumber) ? callFrames[0].lineNumber + 1 : undefined,
      arguments: (eventParams.args ?? []).slice(0, 10).map(formatConsoleArgument),
      argumentsTruncated: (eventParams.args?.length ?? 0) > 10,
    }
  }
  if (method === 'Runtime.exceptionThrown') {
    const details = eventParams.exceptionDetails ?? {}
    const exception = details.exception ?? {}
    return {
      kind: 'exception',
      level: 'error',
      text: String(exception.description ?? details.text ?? 'Uncaught page exception').slice(0, 2_000),
      url: String(details.url ?? '').slice(0, 2_000),
      line: Number.isInteger(details.lineNumber) ? details.lineNumber + 1 : undefined,
      column: Number.isInteger(details.columnNumber) ? details.columnNumber + 1 : undefined,
    }
  }
  if (method === 'Log.entryAdded' && isRecord(eventParams.entry)) {
    const entry = eventParams.entry
    return {
      kind: 'browser-log',
      level: String(entry.level ?? 'info'),
      text: String(entry.text ?? '').slice(0, 2_000),
      source: String(entry.source ?? '').slice(0, 100),
      url: String(entry.url ?? '').slice(0, 2_000),
      line: Number.isInteger(entry.lineNumber) ? entry.lineNumber : undefined,
    }
  }
  return undefined
}

/** Validate a buffer limit the same way for both record kinds. */
function requireBufferLimit(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('A capture buffer limit must be a positive integer')
  }
  return limit
}

/** Validate an optional sinceIndex for a read. */
function requireSinceIndex(value) {
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('sinceIndex must be a non-negative integer')
  }
  return value
}

/** A fresh id for one buffer, so a caller can tell a continued buffer from a replaced one. */
function createBufferId() {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return 'capture-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/** Validate the generation id a read may name. */
function requireBufferId(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length < 1 || value.length > 100) {
    throw new Error('bufferId must be a non-empty string of at most 100 characters')
  }
  return value
}

/**
 * Read one slice of a bounded, indexed record list.
 *
 * The result always carries the retained index range and the buffer id so a
 * caller can continue with sinceIndex. `reset` means the caller named a
 * different buffer (a different bufferId, or a sinceIndex past this buffer's
 * end), so its index cannot be continued. `skipped` counts the requested
 * records the buffer already evicted. Returned records are deep copies, so a
 * later buffer update cannot change a result the caller is still holding.
 * @param {{ bufferId: string, firstIndex: number, nextIndex: number, dropped: number }} range
 * @param {object[]} records - the retained records, oldest first; each carries index.
 * @param {{ sinceIndex?: number, bufferId?: string }} options
 */
function readIndexedRange(range, records, { sinceIndex, bufferId } = {}) {
  const requested = requireSinceIndex(sinceIndex)
  const requestedId = requireBufferId(bufferId)
  const base = {
    bufferId: range.bufferId,
    firstIndex: range.firstIndex,
    nextIndex: range.nextIndex,
    dropped: range.dropped,
    retainedCount: records.length,
  }
  if (requestedId !== undefined && requestedId !== range.bufferId) {
    return { ...base, entries: [], skipped: 0, reset: true }
  }
  if (requested !== undefined && requested > range.nextIndex) {
    return { ...base, entries: [], skipped: 0, reset: true }
  }
  const start = requested === undefined ? range.firstIndex : Math.max(requested, range.firstIndex)
  const skipped = requested === undefined ? 0 : Math.max(0, range.firstIndex - requested)
  const offset = start - range.firstIndex
  const entries = records.slice(offset).map(record => structuredClone(record))
  return { ...base, entries, skipped, reset: false }
}

/**
 * Shared bounded-history bookkeeping for both capture kinds: the limit and
 * generation id, the retained size and first index, and the status object.
 * Subclasses supply how many records they hold and the oldest index.
 */
class IndexedHistory {
  constructor(limit, id) {
    this.limit = requireBufferLimit(limit)
    this.id = requireBufferId(id) ?? createBufferId()
    this.nextIndex = 0
    this.dropped = 0
  }

  /** How many records are retained; subclasses override. */
  retainedCount() {
    return 0
  }

  /** The index of the oldest retained record; subclasses override. */
  oldestIndex() {
    return this.nextIndex
  }

  /** Number of retained records. */
  get size() {
    return this.retainedCount()
  }

  /** The index of the oldest retained record, or the next index when empty. */
  get firstIndex() {
    return this.size === 0 ? this.nextIndex : this.oldestIndex()
  }

  /** A small status object for start, stop, and status replies. */
  status() {
    return {
      bufferId: this.id,
      entryCount: this.size,
      firstIndex: this.firstIndex,
      nextIndex: this.nextIndex,
      dropped: this.dropped,
      limit: this.limit,
    }
  }
}

/**
 * A bounded history of network request records, addressed by a monotonic index
 * and keyed by CDP requestId. Request events update one record in place, so a
 * redirect chain and a response stay attached to the request that started them.
 * Once the limit is reached, the oldest record is evicted.
 */
export class NetworkCaptureBuffer extends IndexedHistory {
  /**
   * @param {number} [limit] - most request records kept; older ones are evicted.
   * @param {string} [id] - the generation id a read can name; defaults to a fresh id.
   */
  constructor(limit = MAX_CAPTURE_REQUESTS, id = createBufferId()) {
    super(limit, id)
    /** @type {Map<string, { index: number, requestId: string, record: object }>} */
    this.byId = new Map()
    /** @type {{ index: number, requestId: string, record: object }[]} */
    this.order = []
  }

  /** @internal */
  retainedCount() {
    return this.order.length
  }

  /** @internal */
  oldestIndex() {
    return this.order[0].index
  }

  /**
   * Return the record for one requestId, creating it with the next index when
   * it is new. A redirect reuses the same record, so it is not a new entry.
   * @param {string} requestId
   * @returns {object} the live record the caller mutates with {@link applyNetworkEvent}.
   */
  ensure(requestId) {
    const existing = this.byId.get(requestId)
    if (existing !== undefined) return existing.record
    const wrapper = { index: this.nextIndex, requestId, record: createNetworkRecord() }
    this.nextIndex++
    this.byId.set(requestId, wrapper)
    this.order.push(wrapper)
    while (this.order.length > this.limit) {
      const evicted = this.order.shift()
      this.byId.delete(evicted.requestId)
      this.dropped++
    }
    return wrapper.record
  }

  /** The live record for one requestId, or undefined when it is not retained. */
  get(requestId) {
    return this.byId.get(requestId)?.record
  }

  /**
   * The retained record at one absolute index, copied for a result.
   * @param {number} index
   * @returns {{ index: number, requestId: string, record: object } | undefined}
   */
  getByIndex(index) {
    if (!Number.isSafeInteger(index) || index < 0) return undefined
    const offset = index - this.firstIndex
    const wrapper = offset >= 0 && offset < this.order.length ? this.order[offset] : undefined
    if (wrapper === undefined) return undefined
    return { index: wrapper.index, requestId: wrapper.requestId, record: structuredClone(wrapper.record) }
  }

  /**
   * Read retained records at or after sinceIndex, with the range metadata a
   * caller needs to continue.
   * @param {{ sinceIndex?: number, bufferId?: string }} [options]
   */
  read({ sinceIndex, bufferId } = {}) {
    return readIndexedRange(
      { bufferId: this.id, firstIndex: this.firstIndex, nextIndex: this.nextIndex, dropped: this.dropped },
      this.order.map(wrapper => ({ ...wrapper.record, index: wrapper.index })),
      { sinceIndex, bufferId },
    )
  }
}

/**
 * A bounded, append-only history of console entries. Unlike network records
 * there is no per-entry update, so every captured event is one indexed entry.
 */
export class ConsoleCaptureBuffer extends IndexedHistory {
  /**
   * @param {number} [limit] - most entries kept; older ones are evicted.
   * @param {string} [id] - the generation id a read can name; defaults to a fresh id.
   */
  constructor(limit = MAX_CAPTURE_CONSOLE_ENTRIES, id = createBufferId()) {
    super(limit, id)
    /** @type {object[]} */
    this.entries = []
  }

  /** @internal */
  retainedCount() {
    return this.entries.length
  }

  /** @internal */
  oldestIndex() {
    return this.entries[0].index
  }

  /**
   * Append one console entry and return the stored copy.
   * @param {object} entry - a record from {@link buildConsoleEntry}.
   */
  append(entry) {
    const stored = { ...structuredClone(entry), index: this.nextIndex }
    this.nextIndex++
    this.entries.push(stored)
    while (this.entries.length > this.limit) {
      this.entries.shift()
      this.dropped++
    }
    return structuredClone(stored)
  }

  /**
   * Read retained entries at or after sinceIndex, with the range metadata a
   * caller needs to continue.
   * @param {{ sinceIndex?: number, bufferId?: string }} [options]
   */
  read({ sinceIndex, bufferId } = {}) {
    return readIndexedRange(
      { bufferId: this.id, firstIndex: this.firstIndex, nextIndex: this.nextIndex, dropped: this.dropped },
      this.entries,
      { sinceIndex, bufferId },
    )
  }
}
