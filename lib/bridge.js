import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  EXTENSION_SOCKET_PATH,
  MAX_SOCKET_MESSAGE_BYTES,
  acceptExtensionSocket,
  rejectExtensionSocketUpgrade,
} from './extension-socket.js'

const PAIR_PATH = '/api/dsh-browser-extension/pair'
const PAIRING_SETTINGS_PATH = '/api/dsh-browser-extension/pairing'
const AUTHORIZE_PATH = '/dsh-browser-extension/authorize'
const CONNECT_PATH = '/dsh-browser-extension/connect'
const POLL_PATH = '/dsh-browser-extension/poll'
const RESPONSE_PATH = '/dsh-browser-extension/respond'
const DISCONNECT_PATH = '/dsh-browser-extension/disconnect'
const EXTENSION_PATHS = new Set([AUTHORIZE_PATH, CONNECT_PATH, POLL_PATH, RESPONSE_PATH, DISCONNECT_PATH])
const PAIR_LIFETIME_MS = 30_000
const SESSION_IDLE_MS = 60_000
const POLL_WAIT_MS = 15_000
const MAX_BODY_BYTES = 20 * 1024 * 1024
const MAX_PAIR_TOKENS = 16
const PAIRING_KEY = 'dsh-plugin-chrome-controller/pairing-code'
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{24}$/u
// Backlog cap. In-flight commands are handed to poll waiters and leave the queue,
// so the bridge accepts at least MAX_IN_FLIGHT + this many commands before
// rejecting. Queued commands are delivered FIFO unless cancelled or the session ends.
const MAX_QUEUED_COMMANDS = 256
// Commands delivered per poll response. Chrome allows only ~6 concurrent
// connections per host (HTTP/1.1), so the extension keeps just a few long-polls
// open; each poll is answered with a batch of queued commands instead.
const MAX_COMMANDS_PER_POLL = 8
// Wrong pairing codes tolerated per window before every attempt is refused.
// Counted globally: behind a relay or reverse proxy every peer looks local.
const PAIRING_FAILURE_LIMIT = { max: 10, windowMs: 60_000 }
// The Host fence is asked through whichever Connection method this DSH release
// exposes: isTrustedRequest() (0.2.3 and later) or requestRejection() (up to
// 0.2.2). A requestRejection() status of 403 is the fence refusing, 401 means
// the Host passed and only the browser cookie is missing, and undefined is no
// rejection; anything else is treated as a refusal.
const HOST_ACCEPTED_STATUSES = new Set([401, undefined])

// Protocol v2 reliability constants (see the implementation contract).
export const COMMAND_ACK_LEASE_MS = 5_000
export const OPERATION_TTL_MS = 10 * 60_000
export const OPERATION_MAX_RECORDS = 128
export const OPERATION_MAX_RESULT_CHARS = 32 * 1024 * 1024
export const DIAGNOSTICS_MAX_EVENTS = 300
export const WS_HEARTBEAT_MS = 20_000
export const WS_AUTH_TIMEOUT_MS = 5_000
export const WS_IDLE_MS = 75_000

const MAX_ACKNOWLEDGED_IDS = 512
const MAX_CANCELLED_IDS = 512
const MAX_DIAGNOSTIC_DETAIL_CHARS = 120
const DEFAULT_FAILURE_MESSAGE = 'Chrome browser operation failed'
const DISCONNECTED_MESSAGE = 'Chrome extension is disconnected. Check the saved DSH Web origin and pairing code, then click Connect in the extension popup.'

/** Count of recent failures; exceeded once `max` happen within `windowMs`. */
class FailureWindow {
  #times = []
  #max
  #windowMs

  constructor({ max, windowMs }) {
    this.#max = max
    this.#windowMs = windowMs
  }

  record() {
    this.#times.push(Date.now())
  }

  reset() {
    this.#times = []
  }

  exceeded() {
    const since = Date.now() - this.#windowMs
    this.#times = this.#times.filter(at => at > since)
    return this.#times.length >= this.#max
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isExtensionOrigin(value) {
  if (typeof value !== 'string') return false
  try {
    const origin = new URL(value)
    return origin.protocol === 'chrome-extension:' && /^[a-p]{32}$/u.test(origin.hostname)
      && value === 'chrome-extension://' + origin.hostname
  } catch {
    return false
  }
}

function isLoopbackRequest(request) {
  const address = request.socket?.remoteAddress?.toLowerCase()
  return address === '127.0.0.1' || address === '::1' || address?.startsWith('127.')
    || address?.startsWith('::ffff:127.') === true
}

function isLoopbackHost(value) {
  return typeof value === 'string'
    && /^(?:(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?|\[::1\](?::[0-9]{1,5})?)$/iu.test(value)
}

/**
 * Whether a request may reach the extension routes: a loopback Host on a
 * loopback socket, or a Host that DSH Web's own /api Host fence accepts
 * (the bind address or a configured trustedHosts authority). Only the Host
 * header is offered to the fence: the extension's Origin is not the page's.
 */
/** A request-shaped value offering the fence only the Host header. */
function hostOnlyRequest(host) {
  return {
    headers: { host },
    method: 'POST',
    transport: 'http',
    url: new URL('http://' + host + '/'),
  }
}

function isAdmittedAuthority(request, connection) {
  if (isLoopbackRequest(request) && isLoopbackHost(request.headers?.host)) return true
  const host = request.headers?.host
  if (typeof host !== 'string' || host === '' || connection === undefined) return false
  try {
    const probe = hostOnlyRequest(host)
    // DSH 0.2.3 replaced requestRejection() with isTrustedRequest(), which still
    // checks the Host first and then requires the Origin to be the listener's
    // own authority. The extension's Origin never is, so the probe carries no
    // Origin and only the Host decides.
    if (typeof connection.isTrustedRequest === 'function') return connection.isTrustedRequest(probe) === true
    if (typeof connection.requestRejection === 'function') {
      return HOST_ACCEPTED_STATUSES.has(connection.requestRejection(probe))
    }
    return false
  } catch {
    return false
  }
}

/** Encode a value for a double-quoted HTML attribute or text node. */
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/gu, character => `&#${character.charCodeAt(0)};`)
}

/** Best-effort origin the user browsed to, for display only; nothing trusts it. */
function displayedOrigin(request) {
  const host = request.headers.get('host') ?? ''
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
  const protocol = forwarded === 'https' || forwarded === 'http' ? forwarded : 'http'
  return host === '' ? '' : protocol + '://' + host
}

/** Whether the extension would refuse this origin for being plain HTTP on a non-loopback host. */
function needsHttpsHint(origin) {
  return origin.startsWith('http://') && !isLoopbackHost(origin.slice('http://'.length))
}

function pairingCodeFrom(record) {
  return record?.kind === 'api-key' && typeof record.key === 'string'
    && PAIRING_CODE_PATTERN.test(record.key) ? record.key : undefined
}

function writeJson(response, status, value, origin) {
  if (response.destroyed) return
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    ...(origin === undefined ? {} : {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
      vary: 'Origin',
    }),
  })
  response.end(JSON.stringify(value))
}

/** Answer a preflight; the caller has already admitted the request and its extension Origin. */
function writePreflight(request, response) {
  const origin = request.headers.origin
  response.writeHead(204, {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '60',
    'cache-control': 'no-store',
    vary: 'Origin',
  })
  response.end()
}

async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let bytes = 0
  let tooLarge = false
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBytes) {
      tooLarge = true
      continue
    }
    if (!tooLarge) chunks.push(chunk)
  }
  if (tooLarge) {
    const error = new Error('Request body is too large')
    error.statusCode = 413
    throw error
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text === '') return {}
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('Request body is not valid JSON')
  }
  if (!isRecord(value)) throw new Error('Request body must be a JSON object')
  return value
}

function pickPositiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function normalizeLimit(value, fallback, min, max) {
  const number = Number(value)
  if (value === undefined || value === null || !Number.isFinite(number)) return Math.min(Math.max(fallback, min), max)
  return Math.min(Math.max(Math.trunc(number), min), max)
}

function unrefTimer(timer) {
  try { timer?.unref?.() } catch {}
}

/** Estimated serialized size of a cached result, in characters. */
function estimateChars(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text.length : 0
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

function diagnosticDetail(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, MAX_DIAGNOSTIC_DETAIL_CHARS)
}

function resultErrorMessage(body) {
  return String(body?.error?.message ?? DEFAULT_FAILURE_MESSAGE)
}

function resultErrorCode(body) {
  return typeof body?.error?.code === 'string' ? body.error.code : undefined
}

/** Terminal state whose recorded outcome is final and never overwritten. */
function operationStateHoldsResult(state) {
  return state === 'completed' || state === 'failed'
}

/** Any state after which the operation is no longer queued or running. */
function operationStateIsTerminal(state) {
  return operationStateHoldsResult(state) || state === 'timed_out' || state === 'cancelled'
}

function cloneResult(value) {
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}

function errorFromRecord(errorRecord) {
  const error = new Error(errorRecord.message)
  if (errorRecord.operationId !== undefined) error.operationId = errorRecord.operationId
  if (errorRecord.code !== undefined) error.code = errorRecord.code
  return error
}

function compareOperationsNewestFirst(a, b) {
  const updated = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  if (updated !== 0) return updated
  const started = (b.startedAt ?? 0) - (a.startedAt ?? 0)
  if (started !== 0) return started
  return String(b.id).localeCompare(String(a.id))
}

function operationFields(record, includeResult) {
  return {
    id: record.id,
    operationId: record.id,
    method: record.method ?? null,
    tabId: Number.isInteger(record.tabId) ? record.tabId : null,
    state: record.state,
    startedAt: record.startedAt ?? null,
    ...(record.completedAt === undefined ? {} : { completedAt: record.completedAt }),
    updatedAt: record.updatedAt,
    timeoutMs: record.timeoutMs ?? null,
    delivery: record.delivery ?? null,
    acked: record.acked === true,
    attempts: record.attempts ?? 0,
    hasResult: record.result !== undefined,
    ...(record.resultDropped === true ? { resultDropped: true } : {}),
    ...(record.error === undefined ? {} : { error: { ...record.error } }),
    ...(includeResult && record.result !== undefined ? { result: cloneResult(record.result) } : {}),
  }
}

/** HTTP polling + WebSocket bridge between one DSH browser tool provider and the extension. */
export class BrowserExtensionBridge {
  #pairTokens = new Map()
  #pending = new Map()
  #queue = []
  #cancelled = new Set()
  #pollWaiters = new Set()
  #sessionToken
  #extensionOrigin
  #lastSeen = 0
  #nextRequestId = 0
  #operationTimeoutMs
  #timing
  #credentials
  #disposeFetch
  #disposeSettings
  #disposeAuthorize
  #disposeUpgrade
  #disposeRoutes = []
  #features = ['operation-recovery']
  #clientProtocol = 1
  #operations = new Map()
  #resultChars = 0
  #diagnostics = []
  #websocket = null
  #pendingSockets = new Set()
  #pairingGeneration = 0
  #pairingFailures = new FailureWindow(PAIRING_FAILURE_LIMIT)
  #connection
  #closed = false

  /** Load or create the durable code before accepting extension requests. */
  static async create(context, config) {
    const record = await context.credentials.modifyRecord(PAIRING_KEY, async current => {
      if (current === undefined) return { kind: 'api-key', key: randomBytes(18).toString('base64url') }
      if (pairingCodeFrom(current) === undefined) throw new Error('Chrome browser pairing code record is invalid')
      return undefined
    })
    if (pairingCodeFrom(record) === undefined) throw new Error('Chrome browser pairing code is unavailable')
    return new BrowserExtensionBridge(context, config)
  }

  /**
   * Register authenticated pairing and extension routes. Extension routes
   * accept loopback requests and requests whose Host DSH Web trusts.
   * @param {object} context - DSH plugin context with connection and webServer services.
   * @param {{ operationTimeoutMs: number }} config - resolved bridge settings.
   */
  constructor(context, config = {}) {
    this.#operationTimeoutMs = config.operationTimeoutMs
    this.#timing = {
      ackLeaseMs: pickPositiveInt(config.ackLeaseMs, COMMAND_ACK_LEASE_MS),
      wsHeartbeatMs: pickPositiveInt(config.wsHeartbeatMs, WS_HEARTBEAT_MS),
      wsAuthTimeoutMs: pickPositiveInt(config.wsAuthTimeoutMs, WS_AUTH_TIMEOUT_MS),
      wsIdleMs: pickPositiveInt(config.wsIdleMs, WS_IDLE_MS),
      pollWaitMs: pickPositiveInt(config.pollWaitMs, POLL_WAIT_MS),
      operationTtlMs: pickPositiveInt(config.operationTtlMs, OPERATION_TTL_MS),
      operationMax: pickPositiveInt(config.operationMax, OPERATION_MAX_RECORDS),
      resultCharCap: pickPositiveInt(config.resultCharCap, OPERATION_MAX_RESULT_CHARS),
      diagnosticsMax: pickPositiveInt(config.diagnosticsMax, DIAGNOSTICS_MAX_EVENTS),
    }
    this.#credentials = context.credentials
    this.#connection = context.connection
    try {
      this.#disposeFetch = context.connection.fetch.register({
        path: PAIR_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: request => this.#pair(request),
      })
      this.#disposeSettings = context.connection.fetch.register({
        path: PAIRING_SETTINGS_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: request => this.#pairingSettings(request),
      })
      // DSH's normal source check rejects extension origins before route handlers.
      // These exact routes authenticate their own requests in the handlers.
      this.#disposeAuthorize = context.on('webserver/authorize', (request, policy) => {
        const httpRoute = request.transport === 'http'
          && EXTENSION_PATHS.has(request.url?.pathname)
          && (request.method === 'POST' || request.method === 'OPTIONS')
        const socketUpgrade = request.transport === 'upgrade'
          && request.url?.pathname === EXTENSION_SOCKET_PATH
          && request.method === 'GET'
        if (this.#closed || policy !== 'anonymous' || (!httpRoute && !socketUpgrade)
          || !isExtensionOrigin(request.headers?.origin)
          || !isAdmittedAuthority(request, this.#connection)) return
        return { kind: 'allow' }
      }, { prepend: true })
      // Register exact routes so the extension handlers own only these paths.
      const extensionRoutes = [
        [AUTHORIZE_PATH, (request, response) => this.#authorizePairingCode(request, response)],
        [CONNECT_PATH, (request, response) => this.#connect(request, response)],
        [POLL_PATH, (request, response) => this.#poll(request, response)],
        [RESPONSE_PATH, (request, response) => this.#respond(request, response)],
        [DISCONNECT_PATH, (request, response) => this.#disconnectRequest(request, response)],
      ]
      for (const [path, handle] of extensionRoutes) {
        const dispose = context.webServer.register({
          kind: 'exact',
          path,
          auth: 'anonymous',
          handler: async (request, response) => {
            if (this.#closed) {
              response.writeHead(503, { 'cache-control': 'no-store' })
              response.end('Browser provider is unloading')
              return
            }
            await handle(request, response)
          },
        })
        context.effect(() => dispose, `dsh-plugin-chrome-controller: ${path}`)
        this.#disposeRoutes.push(dispose)
      }
      // WebSocket transport is optional: only this DSH release's upgrade table
      // can host it. Old extensions ignore the feature and keep polling. DSH's
      // cookie auth cannot authenticate a Chrome extension Origin, so the exact
      // upgrade is anonymous at this layer and authenticates in #handleUpgrade.
      if (typeof context.webServer.registerUpgrade === 'function') {
        const disposeUpgrade = context.webServer.registerUpgrade({
          path: EXTENSION_SOCKET_PATH,
          auth: 'anonymous',
          handler: (request, socket, head) => this.#handleUpgrade(request, socket, head),
        })
        context.effect(() => disposeUpgrade, `dsh-plugin-chrome-controller: ${EXTENSION_SOCKET_PATH}`)
        this.#disposeUpgrade = disposeUpgrade
        this.#features = ['websocket', 'operation-recovery']
      }
      context.on('credentials/record-updated', key => {
        if (key !== PAIRING_KEY || this.#closed) return
        this.#pairingGeneration += 1
        this.#clearSession(new Error('Chrome browser pairing code changed'), { clearOperations: true })
      })
    } catch (error) {
      this.#disposeFetch?.()
      this.#disposeSettings?.()
      this.#disposeAuthorize?.()
      this.#disposeUpgrade?.()
      for (const dispose of this.#disposeRoutes.splice(0)) dispose()
      throw error
    }
  }

  /** @returns whether an extension session is currently active. */
  get connected() {
    return this.#sessionToken !== undefined && Date.now() - this.#lastSeen <= SESSION_IDLE_MS
  }

  /**
   * Queue one browser operation and wait for the extension response.
   * @param {string} method - fixed browser operation name.
   * @param {object} params - JSON arguments for the operation.
   * @param {AbortSignal} signal - DSH tool cancellation signal.
   * @param {{ timeoutMs?: number }} [options] - per-request timeout overriding the configured one.
   * @returns {Promise<object>} extension result.
   */
  request(method, params, signal, options = {}) {
    const timeoutMs = options.timeoutMs ?? this.#operationTimeoutMs
    signal?.throwIfAborted()
    if (!this.#touchSession()) {
      return Promise.reject(new Error(DISCONNECTED_MESSAGE))
    }
    const id = 'chrome-' + String(++this.#nextRequestId)
    return new Promise((resolve, reject) => {
      const startedAt = performance.now()
      if (method === 'page.drag') {
        console.info('[dsh-browser-drag-trace]', JSON.stringify({ id, side: 'host', event: 'request-start', at: Date.now(), timeoutMs }))
      }
      const now = Date.now()
      const record = {
        id,
        method,
        tabId: Number.isInteger(params?.tabId) ? params.tabId : null,
        state: 'queued',
        startedAt: now,
        updatedAt: now,
        timeoutMs,
        delivery: null,
        acked: false,
        attempts: 0,
      }
      this.#operations.set(id, record)
      this.#pruneOperations(now)
      this.#recordDiag('request-start', { operationId: id, method })
      const timer = setTimeout(() => { this.#timeoutRequest(id) }, timeoutMs)
      const onAbort = () => { this.#abortRequest(id, signal) }
      const command = { id, method, params, timeoutMs }
      const pending = {
        id, method, command, resolve, reject, timer, signal, onAbort,
        delivered: false, transport: null, acked: false, ackTimer: undefined,
        attempts: 0, startedAt,
      }
      this.#pending.set(id, pending)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (this.#queue.length >= MAX_QUEUED_COMMANDS) {
        this.#failRequest(id, new Error('Chrome browser command queue is full'))
        return
      }
      const websocket = this.#websocket
      if (websocket !== null && websocket.authenticated) {
        if (this.#deliverOverWebsocket(pending)) return
      } else {
        const waiter = this.#currentWaiter()
        if (waiter !== undefined) {
          waiter.finish(command)
          return
        }
      }
      this.#enqueue(pending)
    })
  }

  /**
   * Look up one host operation record. Results stay cached for the operation TTL.
   * @param {string} id - operation id returned by a timeout error or operation list.
   * @returns {{ found: false, id: string } | object} public copy of the record.
   */
  getOperation(id) {
    this.#pruneOperations(Date.now())
    const record = typeof id === 'string' ? this.#operations.get(id) : undefined
    if (record === undefined) return { found: false, id }
    return { found: true, ...operationFields(record, true) }
  }

  /**
   * Summarize known host operations, newest updated first, without results.
   * @param {{ limit?: number }} [options]
   * @returns {object[]} summaries.
   */
  listOperations(options = {}) {
    const limit = normalizeLimit(options?.limit, 50, 1, Math.max(1, this.#timing.operationMax))
    this.#pruneOperations(Date.now())
    return [...this.#operations.values()]
      .sort(compareOperationsNewestFirst)
      .slice(0, limit)
      .map(record => operationFields(record, false))
  }

  /**
   * Read the newest bridge diagnostics, oldest first.
   * @param {{ limit?: number }} [options]
   * @returns {object[]} diagnostics entries.
   */
  getDiagnostics(options = {}) {
    const limit = normalizeLimit(options?.limit, 100, 1, this.#timing.diagnosticsMax)
    return this.#diagnostics.slice(-limit).map(entry => ({ ...entry }))
  }

  /** Remove HTTP routes and expire pending browser operations. */
  async close() {
    if (this.#closed) return
    this.#closed = true
    try {
      await Promise.all([
        this.#disposeFetch?.(),
        this.#disposeSettings?.(),
        this.#disposeAuthorize?.(),
        this.#disposeUpgrade?.(),
        ...this.#disposeRoutes.splice(0).map(dispose => Promise.resolve(dispose())),
      ])
    } finally {
      this.#clearSession(new Error('Chrome browser provider unloaded'))
      this.#forgetOperations()
      this.#diagnostics.length = 0
    }
  }

  #recordDiag(event, fields = {}) {
    const entry = { event, at: Date.now() }
    if (typeof fields.operationId === 'string') entry.operationId = fields.operationId
    if (typeof fields.method === 'string') entry.method = fields.method
    if (fields.detail !== undefined) entry.detail = diagnosticDetail(fields.detail)
    this.#diagnostics.push(entry)
    const max = this.#timing.diagnosticsMax
    if (this.#diagnostics.length > max) this.#diagnostics.splice(0, this.#diagnostics.length - max)
  }

  #forgetOperations() {
    this.#operations.clear()
    this.#resultChars = 0
  }

  #isValidIdList(value) {
    return Array.isArray(value) && value.length <= MAX_ACKNOWLEDGED_IDS
      && value.every(id => typeof id === 'string')
  }

  #currentWaiter() {
    for (const waiter of this.#pollWaiters) {
      if (waiter.token === this.#sessionToken) return waiter
    }
    return undefined
  }

  #wakeWaiter(force) {
    const websocket = this.#websocket
    if (websocket !== null && websocket.authenticated) {
      for (const waiter of [...this.#pollWaiters]) waiter.finish(null, true)
      return
    }
    if (!force && this.#queue.length === 0) return
    const waiter = this.#currentWaiter()
    if (waiter !== undefined) waiter.finish(null)
  }

  // ---- WebSocket transport ------------------------------------------------

  #handleUpgrade(request, socket, head) {
    if (this.#closed) {
      try { rejectExtensionSocketUpgrade(socket, 503, 'Browser provider is unloading') } catch {}
      return
    }
    const origin = request?.headers?.origin
    if (!isExtensionOrigin(origin) || !isAdmittedAuthority(request, this.#connection)) {
      this.#recordDiag('ws-error', { detail: 'upgrade-forbidden' })
      try { rejectExtensionSocketUpgrade(socket, 403, 'Forbidden') } catch {}
      return
    }
    const conn = {
      peer: null,
      origin,
      authenticated: false,
      protocol: 1,
      openedAt: Date.now(),
      lastSeen: Date.now(),
      authTimer: undefined,
      heartbeatTimer: undefined,
      buffered: [],
      closed: false,
    }
    const deliver = event => {
      if (conn.peer === null) {
        conn.buffered.push(event)
        return
      }
      if (event.type === 'message') this.#handleWsMessage(conn, event.value)
      else this.#handleWsClose(conn, event.info)
    }
    const safeDeliver = event => {
      try { deliver(event) } catch { this.#recordDiag('ws-error', { detail: 'callback-failure' }) }
    }
    let peer
    try {
      peer = acceptExtensionSocket(request, socket, head, {
        maxMessageBytes: MAX_SOCKET_MESSAGE_BYTES,
        onMessage: value => safeDeliver({ type: 'message', value }),
        onClose: info => safeDeliver({ type: 'close', info }),
      })
    } catch {
      this.#recordDiag('ws-error', { detail: 'upgrade-invalid' })
      return
    }
    conn.peer = peer
    try {
      this.#pendingSockets.add(conn)
      this.#recordDiag('ws-open', { detail: 'upgrade' })
      conn.authTimer = setTimeout(() => {
        conn.authTimer = undefined
        if (conn.authenticated || conn.closed) return
        this.#wsFail(conn, 'Authentication timeout', 'auth-timeout')
      }, this.#timing.wsAuthTimeoutMs)
      unrefTimer(conn.authTimer)
      for (const event of conn.buffered.splice(0)) safeDeliver(event)
    } catch {
      this.#recordDiag('ws-error', { detail: 'upgrade-setup-failed' })
      try { peer.close(1011, 'Internal error') } catch {}
      if (!conn.closed) this.#handleWsClose(conn, { code: 1011, reason: 'Internal error' })
    }
  }

  #clearWsTimers(conn) {
    if (conn.authTimer !== undefined) {
      clearTimeout(conn.authTimer)
      conn.authTimer = undefined
    }
    if (conn.heartbeatTimer !== undefined) {
      clearInterval(conn.heartbeatTimer)
      conn.heartbeatTimer = undefined
    }
  }

  #sendWs(conn, value) {
    if (conn === null || conn === undefined || conn.peer === null || conn.peer === undefined) return false
    try {
      return conn.peer.sendJson(value) === true
    } catch {
      return false
    }
  }

  #wsFail(conn, message, detail) {
    this.#recordDiag('ws-error', { detail: detail ?? message })
    this.#clearWsTimers(conn)
    this.#sendWs(conn, { type: 'error', error: message })
    try { conn.peer?.close(1008, message) } catch {}
    if (!conn.closed) this.#handleWsClose(conn, { code: 1008, reason: message })
  }

  #closeWebsocketConnection(conn, code, reason) {
    this.#clearWsTimers(conn)
    try { conn.peer?.close(code, reason) } catch {}
    if (!conn.closed) this.#handleWsClose(conn, { code, reason })
  }

  #handleWsMessage(conn, value) {
    try {
      if (conn.closed) return
      const now = Date.now()
      conn.lastSeen = now
      if (conn.authenticated && this.#websocket === conn) this.#lastSeen = now
      if (!isRecord(value)) {
        if (!conn.authenticated) this.#wsFail(conn, 'Authentication required', 'auth-required')
        return
      }
      if (!conn.authenticated) {
        this.#handleWsAuthenticate(conn, value)
        return
      }
      if (this.#websocket !== conn) return
      this.#handleWsAuthenticatedFrame(conn, value)
    } catch {
      this.#recordDiag('ws-error', { detail: 'message-failure' })
      if (!conn.closed) this.#closeWebsocketConnection(conn, 1011, 'Internal error')
    }
  }

  #handleWsAuthenticate(conn, value) {
    if (value.type !== 'authenticate') {
      this.#wsFail(conn, 'Authentication required', 'auth-required')
      return
    }
    if (value.protocol !== 2) {
      this.#wsFail(conn, 'Unsupported protocol', 'auth-protocol')
      return
    }
    const now = Date.now()
    const sessionActive = this.#sessionToken !== undefined && now - this.#lastSeen <= SESSION_IDLE_MS
    if (!sessionActive) {
      if (this.#sessionToken !== undefined) {
        // Keep the handshake socket open long enough to send the error frame.
        this.#pendingSockets.delete(conn)
        this.#clearSession(new Error('Chrome extension session expired'))
      }
      this.#wsFail(conn, 'Authentication failed', 'auth-session')
      return
    }
    if (typeof value.sessionToken !== 'string' || value.sessionToken !== this.#sessionToken
      || conn.origin !== this.#extensionOrigin) {
      this.#wsFail(conn, 'Authentication failed', 'auth-token')
      return
    }
    this.#clearWsTimers(conn)
    conn.authenticated = true
    conn.protocol = 2
    conn.lastSeen = now
    this.#pendingSockets.delete(conn)
    this.#clientProtocol = 2
    this.#lastSeen = now
    const previous = this.#websocket
    this.#websocket = conn
    this.#recordDiag('ws-authenticated')
    if (!this.#sendWs(conn, { type: 'ready', protocol: 2 })) {
      this.#recordDiag('ws-error', { detail: 'ready-send-failed' })
      this.#closeWebsocketConnection(conn, 1011, 'Send failed')
      return
    }
    if (previous !== null && previous !== conn) {
      this.#clearWsTimers(previous)
      try { previous.peer.close(1000, 'Replaced') } catch {}
      if (!previous.closed) this.#handleWsClose(previous, { code: 1000, reason: 'Replaced' })
    }
    // In-flight long-polls must return empty promptly; commands go over WS.
    this.#wakeWaiter(true)
    this.#startWsHeartbeat(conn)
    this.#deliverQueuedOverWebsocket()
  }

  #startWsHeartbeat(conn) {
    if (conn.heartbeatTimer !== undefined) clearInterval(conn.heartbeatTimer)
    conn.heartbeatTimer = setInterval(() => {
      if (conn.closed || this.#websocket !== conn) {
        this.#clearWsTimers(conn)
        return
      }
      if (Date.now() - conn.lastSeen >= this.#timing.wsIdleMs) {
        this.#recordDiag('ws-error', { detail: 'heartbeat-timeout' })
        this.#closeWebsocketConnection(conn, 1001, 'Idle timeout')
        return
      }
      if (!this.#sendWs(conn, { type: 'ping' })) {
        this.#recordDiag('ws-error', { detail: 'ping-send-failed' })
        this.#closeWebsocketConnection(conn, 1011, 'Send failed')
      }
    }, this.#timing.wsHeartbeatMs)
    unrefTimer(conn.heartbeatTimer)
  }

  #handleWsAuthenticatedFrame(conn, value) {
    switch (value.type) {
      case 'ack': {
        if (!this.#isValidIdList(value.ids)) {
          this.#recordDiag('ws-error', { detail: 'invalid-ack' })
          return
        }
        this.#applyAcknowledged(value.ids, 'websocket')
        return
      }
      case 'result': {
        if (typeof value.id !== 'string' || typeof value.ok !== 'boolean') {
          this.#recordDiag('ws-error', { detail: 'invalid-result' })
          this.#sendWs(conn, { type: 'error', error: 'Invalid result frame' })
          return
        }
        const status = this.#acceptResult(
          value.id,
          value.ok,
          value.result,
          { message: resultErrorMessage(value), ...(resultErrorCode(value) === undefined ? {} : { code: resultErrorCode(value) }) },
          'websocket',
        )
        this.#sendWs(conn, { type: 'result-accepted', id: value.id, status })
        return
      }
      case 'ping': {
        this.#sendWs(conn, { type: 'pong' })
        return
      }
      case 'pong':
      case 'authenticate':
      default:
        return
    }
  }

  #handleWsClose(conn, info = {}) {
    if (conn.closed) return
    conn.closed = true
    this.#clearWsTimers(conn)
    this.#pendingSockets.delete(conn)
    const code = Number.isInteger(info?.code) ? info.code : 1006
    const reason = typeof info?.reason === 'string' ? info.reason : ''
    if (this.#websocket === conn) {
      this.#websocket = null
      let requeued = 0
      for (const pending of [...this.#pending.values()]) {
        if (pending.delivered && pending.transport === 'websocket' && !pending.acked) {
          this.#requeuePending(pending, 'ws-close')
          requeued += 1
        }
      }
      if (requeued > 0) this.#wakeWaiter(false)
    }
    this.#recordDiag('ws-closed', { detail: 'code=' + String(code) + (reason === '' ? '' : ' ' + diagnosticDetail(reason)) })
  }

  #deliverOverWebsocket(pending) {
    const conn = this.#websocket
    if (conn === null || conn.authenticated !== true || conn.closed) return false
    if (!this.#sendWs(conn, { type: 'command', command: pending.command })) {
      this.#recordDiag('ws-error', { detail: 'command-send-failed' })
      this.#closeWebsocketConnection(conn, 1011, 'Send failed')
      return false
    }
    this.#markDelivered(pending.command, 'websocket')
    return true
  }

  #deliverQueuedOverWebsocket() {
    const websocket = this.#websocket
    if (websocket === null || !websocket.authenticated) return
    const commands = this.#queue.splice(0)
    for (let index = 0; index < commands.length; index += 1) {
      const command = commands[index]
      const pending = this.#pending.get(command.id)
      if (pending === undefined) continue
      if (!this.#deliverOverWebsocket(pending)) {
        this.#queue.unshift(...commands.slice(index))
        break
      }
    }
    if (this.#queue.length > 0) {
      const current = this.#websocket
      if (current === null || !current.authenticated) this.#wakeWaiter(false)
    }
  }

  // ---- Delivery, ack lease, requeue, results ------------------------------

  #enqueue(pending) {
    this.#queue.push(pending.command)
    const record = this.#operations.get(pending.id)
    if (record !== undefined && (record.state === 'queued' || record.state === 'running')) {
      record.state = 'queued'
      record.delivery = null
      record.updatedAt = Date.now()
    }
    this.#recordDiag('queued', { operationId: pending.id, method: pending.method })
    const websocket = this.#websocket
    if (websocket === null || !websocket.authenticated) this.#wakeWaiter(false)
  }

  #markDelivered(command, transport) {
    const pending = this.#pending.get(command.id)
    if (pending === undefined) return
    pending.delivered = true
    pending.transport = transport
    pending.acked = false
    pending.deliveredAt = Date.now()
    const record = this.#operations.get(command.id)
    if (record !== undefined && (record.state === 'queued' || record.state === 'running')) {
      record.state = 'running'
      record.delivery = transport
      record.acked = false
      record.updatedAt = Date.now()
    }
    this.#startAckLease(pending)
    this.#recordDiag('delivered', { operationId: command.id, method: pending.method, detail: transport })
  }

  #startAckLease(pending) {
    if (this.#clientProtocol < 2) return
    if (pending.ackTimer !== undefined) clearTimeout(pending.ackTimer)
    pending.ackTimer = setTimeout(() => { this.#onAckLeaseExpired(pending) }, this.#timing.ackLeaseMs)
    unrefTimer(pending.ackTimer)
  }

  #onAckLeaseExpired(pending) {
    pending.ackTimer = undefined
    if (this.#pending.get(pending.id) !== pending) return
    if (pending.acked || !pending.delivered) return
    if (this.#clientProtocol < 2) return
    this.#requeuePending(pending, 'ack-lease')
    const websocket = this.#websocket
    if (websocket !== null && websocket.authenticated) this.#deliverQueuedOverWebsocket()
    else this.#wakeWaiter(false)
  }

  #requeuePending(pending, reason) {
    if (pending.ackTimer !== undefined) {
      clearTimeout(pending.ackTimer)
      pending.ackTimer = undefined
    }
    pending.delivered = false
    pending.transport = null
    pending.acked = false
    pending.attempts += 1
    const record = this.#operations.get(pending.id)
    if (record !== undefined && !operationStateIsTerminal(record.state)) {
      record.state = 'queued'
      record.delivery = null
      record.acked = false
      record.attempts = pending.attempts
      record.updatedAt = Date.now()
    }
    if (!this.#queue.includes(pending.command)) this.#queue.push(pending.command)
    this.#recordDiag('requeue', { operationId: pending.id, method: pending.method, detail: reason })
  }

  #applyAcknowledged(ids, source) {
    for (const id of ids) {
      if (typeof id !== 'string') continue
      const pending = this.#pending.get(id)
      if (pending === undefined || !pending.delivered || pending.acked) continue
      pending.acked = true
      if (pending.ackTimer !== undefined) {
        clearTimeout(pending.ackTimer)
        pending.ackTimer = undefined
      }
      const record = this.#operations.get(id)
      if (record !== undefined) {
        record.acked = true
        record.updatedAt = Date.now()
      }
      this.#recordDiag('ack', { operationId: id, method: pending.method, detail: source })
    }
  }

  #acceptResult(id, ok, result, errorInfo, transport) {
    const now = Date.now()
    const record = this.#operations.get(id)
    const pending = this.#pending.get(id)
    const errorRecord = ok ? undefined : {
      message: errorInfo.message,
      ...(errorInfo.code === undefined ? {} : { code: errorInfo.code }),
      operationId: id,
    }
    if (record !== undefined) {
      if (operationStateHoldsResult(record.state)) {
        this.#recordDiag('result-duplicate', { operationId: id, method: record.method ?? undefined, detail: transport })
        return 'duplicate'
      }
      if (pending !== undefined && (record.state === 'queued' || record.state === 'running')) {
        this.#applyTerminalResult(record, ok, result, errorRecord, transport, now)
        this.#finishRequest(id, ok ? undefined : errorFromRecord(errorRecord), ok ? result : undefined)
        this.#recordDiag('result-resolved', { operationId: id, method: record.method ?? undefined, detail: transport })
        return 'resolved'
      }
      this.#applyTerminalResult(record, ok, result, errorRecord, transport, now)
      this.#pruneOperations(now)
      this.#recordDiag('result-cached', { operationId: id, method: record.method ?? undefined, detail: transport })
      return 'cached'
    }
    const minimal = {
      id,
      method: null,
      tabId: null,
      state: ok ? 'completed' : 'failed',
      startedAt: null,
      completedAt: now,
      updatedAt: now,
      timeoutMs: null,
      delivery: transport,
      acked: false,
      attempts: 0,
    }
    this.#operations.set(id, minimal)
    this.#applyTerminalResult(minimal, ok, result, errorRecord, transport, now)
    this.#pruneOperations(now)
    this.#recordDiag('result-cached', { operationId: id, detail: transport })
    return 'cached'
  }

  #applyTerminalResult(record, ok, result, errorRecord, transport, now) {
    record.state = ok ? 'completed' : 'failed'
    record.completedAt = now
    record.updatedAt = now
    // delivery names how the command reached the extension; a result arriving
    // over the other transport (for example a WS-closed HTTP fallback) keeps it.
    if ((record.delivery === null || record.delivery === undefined) && transport !== null && transport !== undefined) {
      record.delivery = transport
    }
    if (ok) {
      record.error = undefined
      if (result !== undefined) this.#cacheResult(record, result)
      else record.result = undefined
    } else {
      record.result = undefined
      record.error = errorRecord
    }
  }

  #cacheResult(record, result) {
    const chars = estimateChars(result)
    const cap = this.#timing.resultCharCap
    if (!Number.isFinite(chars) || chars > cap) {
      record.result = undefined
      record.resultDropped = true
      return
    }
    let guard = this.#operations.size + 2
    while (this.#resultChars + chars > cap && guard > 0) {
      guard -= 1
      const victim = this.#oldestCachedResult(record.id)
      if (victim === undefined) break
      this.#dropResult(victim)
    }
    if (this.#resultChars + chars > cap) {
      record.result = undefined
      record.resultDropped = true
      return
    }
    record.result = result
    record.resultChars = chars
    record.resultDropped = false
    this.#resultChars += chars
  }

  #oldestCachedResult(excludeId) {
    let victim
    for (const candidate of this.#operations.values()) {
      if (candidate.id === excludeId || candidate.result === undefined) continue
      if (!operationStateHoldsResult(candidate.state)) continue
      if (victim === undefined || (candidate.updatedAt ?? 0) < (victim.updatedAt ?? 0)) victim = candidate
    }
    return victim
  }

  #dropResult(record) {
    if (record.result === undefined) return
    const chars = record.resultChars ?? estimateChars(record.result)
    if (Number.isFinite(chars)) this.#resultChars = Math.max(0, this.#resultChars - chars)
    record.result = undefined
    delete record.resultChars
    record.resultDropped = true
  }

  #removeOperation(id) {
    const record = this.#operations.get(id)
    if (record === undefined) return
    if (record.result !== undefined) this.#dropResult(record)
    this.#operations.delete(id)
  }

  #pruneOperations(now = Date.now()) {
    const ttl = this.#timing.operationTtlMs
    for (const record of [...this.#operations.values()]) {
      if (this.#pending.has(record.id)) continue
      if (operationStateIsTerminal(record.state)) {
        const stamp = record.completedAt ?? record.updatedAt ?? now
        if (now - stamp > ttl) this.#removeOperation(record.id)
      } else {
        const stamp = record.updatedAt ?? record.startedAt ?? now
        if (now - stamp > ttl) this.#removeOperation(record.id)
      }
    }
    const max = this.#timing.operationMax
    while (this.#operations.size > max) {
      let victim
      for (const record of this.#operations.values()) {
        if (this.#pending.has(record.id) || !operationStateIsTerminal(record.state)) continue
        if (victim === undefined || (record.updatedAt ?? 0) < (victim.updatedAt ?? 0)) victim = record
      }
      if (victim === undefined) {
        for (const record of this.#operations.values()) {
          if (this.#pending.has(record.id)) continue
          if (victim === undefined || (record.updatedAt ?? 0) < (victim.updatedAt ?? 0)) victim = record
        }
      }
      if (victim === undefined) break
      this.#removeOperation(victim.id)
    }
  }

  // ---- Endpoint helpers ---------------------------------------------------

  async #currentPairingCode() {
    const code = pairingCodeFrom(await this.#credentials.readRecord(PAIRING_KEY))
    if (code === undefined) throw new Error('Chrome browser pairing code is unavailable')
    return code
  }

  async #pairingSettings(request) {
    if (this.#closed) return new Response('Browser provider is unloading', { status: 503 })
    const wantsJson = request.headers.get('accept')?.includes('application/json') === true
    if (request.method === 'POST') {
      let rotatedCode
      try {
        const record = await this.#credentials.modifyRecord(PAIRING_KEY, async () => ({
          kind: 'api-key', key: randomBytes(18).toString('base64url'),
        }))
        rotatedCode = pairingCodeFrom(record)
        if (rotatedCode === undefined) throw new Error('Rotated pairing code is unavailable')
        this.#pairingGeneration += 1
        this.#clearSession(new Error('Chrome browser pairing code changed'), { clearOperations: true })
      } catch {
        return wantsJson
          ? Response.json({ error: 'Could not rotate the Chrome browser pairing code' }, { status: 503 })
          : new Response('Could not rotate the Chrome browser pairing code', { status: 503 })
      }
      if (wantsJson) return Response.json({ pairingCode: rotatedCode }, {
        headers: { 'cache-control': 'no-store' },
      })
      return new Response(null, { status: 303, headers: {
        location: PAIRING_SETTINGS_PATH,
        'cache-control': 'no-store',
      } })
    }
    let code
    try { code = await this.#currentPairingCode() } catch {
      return wantsJson
        ? Response.json({ error: 'Chrome browser pairing code is unavailable' }, { status: 503 })
        : new Response('Chrome browser pairing code is unavailable', { status: 503 })
    }
    if (wantsJson) return Response.json({ pairingCode: code }, {
      headers: { 'cache-control': 'no-store' },
    })
    const shownOrigin = displayedOrigin(request)
    const html = '<!doctype html><html lang="en"><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>Chrome browser pairing</title><main><h1>Chrome browser pairing</h1>'
      + '<p>Copy this origin and code into the Chrome browser extension Settings page. After saving them, click Connect in the extension popup. The extension will not open a DSH tab.</p>'
      + '<p><label for="dsh-origin">DSH Web origin</label> '
      + '<input id="dsh-origin" type="text" size="48" readonly value="' + escapeHtml(shownOrigin) + '"></p>'
      + (needsHttpsHint(shownOrigin)
        ? '<p>The extension only accepts a non-loopback address over HTTPS. If you reach DSH Web over HTTPS (for example behind a TLS proxy), enter the <code>https://</code> form of this address.</p>'
        : '')
      + '<label for="pairing-code">Pairing code</label> '
      + '<input id="pairing-code" type="text" size="32" readonly value="' + code + '">'
      + '<p>Rotating the code disconnects the current extension. Save the new code in extension Settings to connect again.</p>'
      + '<form method="post" action="' + PAIRING_SETTINGS_PATH + '">'
      + '<button type="submit">Rotate pairing code</button></form></main></html>'
    return new Response(html, { status: 200, headers: {
      'cache-control': 'no-store',
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    } })
  }

  #issuePairToken() {
    this.#expirePairTokens()
    if (this.#pairTokens.size >= MAX_PAIR_TOKENS) return undefined
    const pairToken = randomBytes(32).toString('base64url')
    this.#pairTokens.set(pairToken, Date.now() + PAIR_LIFETIME_MS)
    return pairToken
  }

  async #pair(_request) {
    if (this.#closed) return new Response('Browser provider is unloading', { status: 503 })
    const pairToken = this.#issuePairToken()
    if (pairToken === undefined) {
      return new Response('Too many pending pairing requests', { status: 429 })
    }
    return new Response(JSON.stringify({ protocol: 1, pairToken }), {
      status: 200,
      headers: {
        'cache-control': 'no-store',
        'content-type': 'application/json; charset=utf-8',
      },
    })
  }

  #crossOriginRequest(request, response) {
    const origin = request.headers.origin
    if (!isExtensionOrigin(origin) || !isAdmittedAuthority(request, this.#connection)) {
      writeJson(response, 403, { error: 'Forbidden' })
      return undefined
    }
    if (request.method === 'OPTIONS') {
      writePreflight(request, response)
      return undefined
    }
    if (request.method !== 'POST') {
      writeJson(response, 405, { error: 'POST required' }, origin)
      return undefined
    }
    return origin
  }

  async #authorizePairingCode(request, response) {
    const origin = this.#crossOriginRequest(request, response)
    if (origin === undefined) return
    let body
    try { body = await readJsonBody(request, 1024) } catch (error) {
      writeJson(response, error.statusCode ?? 400, { error: error.message }, origin)
      return
    }
    if (this.#pairingFailures.exceeded()) {
      writeJson(response, 429, { error: 'Too many invalid pairing codes; wait a minute, then try again' }, origin)
      return
    }
    const candidate = body.pairingCode
    if (typeof candidate !== 'string' || !PAIRING_CODE_PATTERN.test(candidate)) {
      this.#pairingFailures.record()
      writeJson(response, 401, { error: 'Invalid pairing code' }, origin)
      return
    }
    const generation = this.#pairingGeneration
    let code
    try { code = await this.#currentPairingCode() } catch {
      writeJson(response, 503, { error: 'Pairing code unavailable' }, origin)
      return
    }
    if (generation !== this.#pairingGeneration
      || !timingSafeEqual(Buffer.from(candidate), Buffer.from(code))) {
      this.#pairingFailures.record()
      writeJson(response, 401, { error: 'Invalid pairing code' }, origin)
      return
    }
    this.#pairingFailures.reset()
    const pairToken = this.#issuePairToken()
    if (pairToken === undefined) {
      writeJson(response, 429, { error: 'Too many pending pairing requests' }, origin)
      return
    }
    writeJson(response, 200, { protocol: 1, pairToken }, origin)
  }

  async #connect(request, response) {
    const origin = this.#crossOriginRequest(request, response)
    if (origin === undefined) return
    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      writeJson(response, error.statusCode ?? 400, { error: error.message }, origin)
      return
    }
    const expiresAt = typeof body.pairToken === 'string' ? this.#pairTokens.get(body.pairToken) : undefined
    this.#pairTokens.delete(body.pairToken)
    if (expiresAt === undefined || expiresAt < Date.now()) {
      writeJson(response, 401, { error: 'Pairing token expired' }, origin)
      return
    }
    this.#clearSession(new Error('Chrome extension reconnected'))
    this.#sessionToken = randomBytes(32).toString('base64url')
    this.#extensionOrigin = origin
    this.#lastSeen = Date.now()
    writeJson(response, 200, {
      protocol: 1,
      sessionToken: this.#sessionToken,
      features: [...this.#features],
    }, origin)
  }

  async #poll(request, response) {
    const origin = this.#crossOriginRequest(request, response)
    if (origin === undefined) return
    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      writeJson(response, error.statusCode ?? 400, { error: error.message }, origin)
      return
    }
    if (!this.#authorizeSession(body.sessionToken, origin, response)) return
    let acknowledged
    if (body.acknowledged !== undefined) {
      if (!this.#isValidIdList(body.acknowledged)) {
        writeJson(response, 400, { error: 'Invalid acknowledged list' }, origin)
        return
      }
      acknowledged = body.acknowledged
    }
    if (body.protocol === 2) this.#clientProtocol = 2
    if (acknowledged !== undefined && acknowledged.length > 0) this.#applyAcknowledged(acknowledged, 'poll')
    let commands
    try {
      commands = await this.#nextCommands(response, body.sessionToken)
    } catch (error) {
      writeJson(response, 409, { error: error.message }, origin)
      return
    }
    if (response.destroyed) return
    this.#touchSession()
    if (commands.length === 0) {
      const websocket = this.#websocket
      this.#recordDiag('poll-empty', { detail: websocket !== null && websocket.authenticated ? 'websocket-active' : 'no-commands' })
    }
    const cancelled = [...this.#cancelled]
    this.#cancelled.clear()
    writeJson(response, 200, { commands, cancelled }, origin)
  }

  async #respond(request, response) {
    const origin = this.#crossOriginRequest(request, response)
    if (origin === undefined) return
    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      writeJson(response, error.statusCode ?? 400, { error: error.message }, origin)
      return
    }
    if (!this.#authorizeSession(body.sessionToken, origin, response)) return
    if (typeof body.id !== 'string' || typeof body.ok !== 'boolean') {
      writeJson(response, 400, { error: 'Invalid browser response' }, origin)
      return
    }
    const errorCode = resultErrorCode(body)
    const status = this.#acceptResult(
      body.id,
      body.ok,
      body.result,
      { message: resultErrorMessage(body), ...(errorCode === undefined ? {} : { code: errorCode }) },
      'poll',
    )
    writeJson(response, 200, { ok: true, status }, origin)
  }

  async #disconnectRequest(request, response) {
    const origin = this.#crossOriginRequest(request, response)
    if (origin === undefined) return
    let body
    try {
      body = await readJsonBody(request)
    } catch (error) {
      writeJson(response, error.statusCode ?? 400, { error: error.message }, origin)
      return
    }
    if (!this.#authorizeSession(body.sessionToken, origin, response)) return
    this.#clearSession(new Error('Chrome extension disconnected'), { clearOperations: true })
    writeJson(response, 200, { ok: true }, origin)
  }

  #authorizeSession(token, origin, response) {
    if (this.#sessionToken === undefined || Date.now() - this.#lastSeen > SESSION_IDLE_MS) {
      this.#clearSession(new Error('Chrome extension session expired'))
      writeJson(response, 401, { error: 'Chrome extension session expired' }, origin)
      return false
    }
    if (typeof token !== 'string' || token !== this.#sessionToken || origin !== this.#extensionOrigin) {
      writeJson(response, 401, { error: 'Chrome extension session expired' }, origin)
      return false
    }
    this.#lastSeen = Date.now()
    return true
  }

  #touchSession() {
    if (this.#sessionToken === undefined) return false
    if (Date.now() - this.#lastSeen > SESSION_IDLE_MS) {
      this.#clearSession(new Error('Chrome extension session expired'))
      return false
    }
    this.#lastSeen = Date.now()
    return true
  }

  #nextCommands(response, token) {
    const websocket = this.#websocket
    if (websocket !== null && websocket.authenticated) return Promise.resolve([])
    if (this.#queue.length > 0 || this.#cancelled.size > 0) {
      return Promise.resolve(this.#takeQueuedCommands(MAX_COMMANDS_PER_POLL))
    }
    // A handful of concurrent long-polls is fine (Chrome allows ~6 connections
    // per host); each waiting poll is answered with a batch of queued commands.
    return new Promise(resolve => {
      let finished = false
      let timer
      const waiter = {
        token,
        finish: (command, empty = false) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          response.removeListener('close', onClose)
          this.#pollWaiters.delete(waiter)
          let commands
          if (empty) commands = []
          else if (command === null || command === undefined) commands = this.#takeQueuedCommands(MAX_COMMANDS_PER_POLL)
          else {
            commands = [command, ...this.#takeQueuedCommands(MAX_COMMANDS_PER_POLL - 1)]
            this.#markDelivered(command, 'poll')
          }
          resolve(commands)
        },
      }
      const onClose = () => waiter.finish(null, true)
      timer = setTimeout(() => waiter.finish(null), this.#timing.pollWaitMs)
      this.#pollWaiters.add(waiter)
      response.once('close', onClose)
    })
  }

  #takeQueuedCommands(limit) {
    const commands = this.#queue.splice(0, limit)
    for (const command of commands) this.#markDelivered(command, 'poll')
    return commands
  }

  #timeoutRequest(id) {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    const timeoutMs = pending.command.timeoutMs ?? this.#operationTimeoutMs
    const message = 'Chrome browser operation timed out after ' + String(timeoutMs)
      + ' ms; the action may still complete. Operation id: ' + id
      + '. Call dsh_browser_operation with action "status" and this operationId before retrying.'
    const error = new Error(message)
    error.operationId = id
    error.code = 'operation-timeout'
    const record = this.#operations.get(id)
    if (record !== undefined && !operationStateHoldsResult(record.state)) {
      record.state = 'timed_out'
      record.error = { message, code: 'operation-timeout', operationId: id }
      record.updatedAt = Date.now()
    }
    this.#recordDiag('timeout', { operationId: id, method: pending.method, detail: String(timeoutMs) })
    this.#finishRequest(id, error, undefined, true)
  }

  #abortRequest(id, signal) {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    const reason = signal?.reason
    const error = reason instanceof Error ? reason : new Error('Browser operation cancelled')
    try {
      if (error.operationId === undefined) error.operationId = id
    } catch {}
    this.#markRecordCancelled(id, error)
    this.#recordDiag('cancelled', { operationId: id, method: pending.method })
    this.#finishRequest(id, error, undefined, true)
  }

  #failRequest(id, error) {
    const record = this.#operations.get(id)
    if (record !== undefined && !operationStateHoldsResult(record.state)) {
      record.state = 'failed'
      record.completedAt = Date.now()
      record.updatedAt = record.completedAt
      record.error = {
        message: String(error?.message ?? error),
        ...(typeof error?.code === 'string' ? { code: error.code } : {}),
        operationId: id,
      }
    }
    this.#finishRequest(id, error)
  }

  #markRecordCancelled(id, error) {
    const record = this.#operations.get(id)
    if (record === undefined || operationStateHoldsResult(record.state)) return
    record.state = 'cancelled'
    record.completedAt = Date.now()
    record.updatedAt = record.completedAt
    record.error = {
      message: String(error?.message ?? error),
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      operationId: id,
    }
  }

  #expirePairTokens() {
    const now = Date.now()
    for (const [token, expiresAt] of this.#pairTokens) {
      if (expiresAt < now) this.#pairTokens.delete(token)
    }
  }

  #finishRequest(id, error, value, cancelDelivered = false) {
    const pending = this.#pending.get(id)
    if (pending === undefined) return
    if (pending.method === 'page.drag') {
      console.info('[dsh-browser-drag-trace]', JSON.stringify({
        id,
        side: 'host',
        event: error === undefined ? 'request-resolved' : 'request-rejected',
        at: Date.now(),
        elapsedMs: Math.round(performance.now() - pending.startedAt),
        error: error === undefined ? undefined : String(error.message ?? error).slice(0, 200),
      }))
    }
    this.#pending.delete(id)
    clearTimeout(pending.timer)
    if (pending.ackTimer !== undefined) {
      clearTimeout(pending.ackTimer)
      pending.ackTimer = undefined
    }
    pending.signal?.removeEventListener('abort', pending.onAbort)
    this.#queue = this.#queue.filter(command => command.id !== id)
    if (cancelDelivered && pending.delivered) {
      this.#cancelled.add(id)
      if (this.#cancelled.size > MAX_CANCELLED_IDS) {
        const oldest = this.#cancelled.values().next().value
        this.#cancelled.delete(oldest)
      }
      const websocket = this.#websocket
      if (websocket !== null && websocket.authenticated) {
        this.#sendWs(websocket, { type: 'cancel', ids: [id] })
      }
      this.#wakeWaiter(true)
    }
    if (error !== undefined) pending.reject(error)
    else pending.resolve(value)
  }

  #clearSession(reason, { clearOperations = false } = {}) {
    const reasonError = reason instanceof Error ? reason : new Error(String(reason))
    const websocket = this.#websocket
    this.#websocket = null
    this.#pairTokens.clear()
    this.#sessionToken = undefined
    this.#extensionOrigin = undefined
    this.#lastSeen = 0
    this.#clientProtocol = 1
    this.#queue = []
    this.#cancelled.clear()
    const waiters = [...this.#pollWaiters]
    this.#pollWaiters.clear()
    for (const waiter of waiters) waiter.finish(null, true)
    for (const pending of [...this.#pending.values()]) {
      this.#markRecordCancelled(pending.id, reasonError)
      this.#finishRequest(pending.id, reasonError)
    }
    if (websocket !== null) {
      this.#clearWsTimers(websocket)
      try { websocket.peer.close(1000, 'Session cleared') } catch {}
      if (!websocket.closed) this.#handleWsClose(websocket, { code: 1000, reason: 'Session cleared' })
    }
    for (const socketConn of [...this.#pendingSockets]) {
      this.#pendingSockets.delete(socketConn)
      this.#clearWsTimers(socketConn)
      try { socketConn.peer?.close(1008, 'Session cleared') } catch {}
      if (!socketConn.closed) this.#handleWsClose(socketConn, { code: 1008, reason: 'Session cleared' })
    }
    if (clearOperations) this.#forgetOperations()
    this.#recordDiag('session-cleared', { detail: diagnosticDetail(reasonError.message ?? reasonError) })
  }
}
