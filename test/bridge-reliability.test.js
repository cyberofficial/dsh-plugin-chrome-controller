import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { afterEach, describe, it } from 'node:test'
import {
  BrowserExtensionBridge,
  COMMAND_ACK_LEASE_MS,
  DIAGNOSTICS_MAX_EVENTS,
  OPERATION_MAX_RECORDS,
  OPERATION_MAX_RESULT_CHARS,
  OPERATION_TTL_MS,
  WS_AUTH_TIMEOUT_MS,
  WS_HEARTBEAT_MS,
  WS_IDLE_MS,
} from '../lib/bridge.js'
import { EXTENSION_SOCKET_PATH, MAX_SOCKET_MESSAGE_BYTES } from '../lib/extension-socket.js'

const EXTENSION_ORIGIN = 'chrome-extension://' + 'a'.repeat(32)
const PAIRING_KEY = 'dsh-plugin-chrome-controller/pairing-code'
const LOOPBACK_HOST = '127.0.0.1:3080'
const SOCKET_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function settle(promise) {
  return promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }))
}

async function waitUntil(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(5)
  }
  assert.fail('Timed out waiting for ' + label)
}

function fakeContext({ withUpgrade = true } = {}) {
  const routes = new Map()
  const upgradeRoutes = new Map()
  const upgradeRouteOptions = new Map()
  const records = new Map()
  const handlers = new Map()
  const context = {
    routes,
    upgradeRoutes,
    upgradeRouteOptions,
    webServer: {
      host: '127.0.0.1',
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      ...(withUpgrade
        ? {
            registerUpgrade(route) {
              upgradeRoutes.set(route.path, route.handler)
              upgradeRouteOptions.set(route.path, route)
              return () => {
                upgradeRoutes.delete(route.path)
                upgradeRouteOptions.delete(route.path)
              }
            },
          }
        : {}),
    },
    connection: {
      fetch: { register: () => () => {} },
      isTrustedRequest: () => false,
      requestRejection: request => (request.headers.host === LOOPBACK_HOST ? 401 : 403),
    },
    credentials: {
      async readRecord(key) { return records.get(key) },
      async modifyRecord(key, update) {
        const next = await update(records.get(key))
        if (next !== undefined) records.set(key, next)
        return records.get(key)
      },
    },
    handlers,
    on(event, handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return () => handlers.delete(event)
    },
    effect: () => {},
  }
  return context
}

async function call(context, path, { method = 'POST', host = LOOPBACK_HOST, origin = EXTENSION_ORIGIN, remoteAddress = '127.0.0.1', body } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  request.method = method
  request.headers = { host, ...(origin === null ? {} : { origin }) }
  request.socket = { remoteAddress }
  let status
  let headers = {}
  let text = ''
  const listeners = new Map()
  const response = {
    destroyed: false,
    writeHead(code, values) { status = code; headers = values ?? {} },
    end(chunk) {
      if (chunk !== undefined) text += String(chunk)
      response.destroyed = true
    },
    once(event, listener) { listeners.set(event, listener) },
    removeListener(event) { listeners.delete(event) },
    emitClose() {
      response.destroyed = true
      listeners.get('close')?.()
    },
  }
  const handler = context.routes.get('/dsh-browser-extension/' + path)
  assert.ok(handler, 'route ' + path + ' is registered')
  await handler(request, response)
  return { status, headers, json: text === '' ? undefined : JSON.parse(text) }
}

/** Start a poll handler without awaiting it, so the test can close the client. */
function openPoll(context, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))])
  request.method = 'POST'
  request.headers = { host: LOOPBACK_HOST, origin: EXTENSION_ORIGIN }
  request.socket = { remoteAddress: '127.0.0.1' }
  let closeListener
  let status
  let text = ''
  const response = {
    destroyed: false,
    writeHead(code) { status = code },
    end(chunk) {
      if (chunk !== undefined) text += String(chunk)
      response.destroyed = true
    },
    once(event, listener) { if (event === 'close') closeListener = listener },
    removeListener(event) { if (event === 'close') closeListener = undefined },
    close() {
      response.destroyed = true
      closeListener?.()
    },
  }
  const handler = context.routes.get('/dsh-browser-extension/poll')
  assert.ok(handler, 'poll route is registered')
  const promise = handler(request, response)
  return {
    promise,
    close() { response.close() },
    result() { return { status, json: text === '' ? undefined : JSON.parse(text) } },
  }
}

async function pairingCode(context) {
  return (await context.credentials.readRecord(PAIRING_KEY)).key
}

async function connectSession(context, options = {}) {
  const code = await pairingCode(context)
  const authorized = await call(context, 'authorize', { ...options, body: { pairingCode: code } })
  assert.equal(authorized.status, 200)
  const connected = await call(context, 'connect', { ...options, body: { pairToken: authorized.json.pairToken } })
  assert.equal(connected.status, 200)
  return connected.json
}

async function connect(context) {
  return (await connectSession(context)).sessionToken
}

function bridgeConfig(overrides = {}) {
  return {
    operationTimeoutMs: 5000,
    pollWaitMs: 40,
    ackLeaseMs: 5000,
    wsHeartbeatMs: 5000,
    wsIdleMs: 10000,
    wsAuthTimeoutMs: 100,
    ...overrides,
  }
}

async function createBridge(context, overrides = {}) {
  return BrowserExtensionBridge.create(context, bridgeConfig(overrides))
}

async function roundTrip(context, bridge, sessionToken, { method = 'tabs.list', params = {}, result = { ok: true }, protocol } = {}) {
  const pending = bridge.request(method, params, undefined, { timeoutMs: 5000 })
  const polled = await call(context, 'poll', {
    body: { sessionToken, ...(protocol === undefined ? {} : { protocol }) },
  })
  assert.equal(polled.status, 200)
  const [command] = polled.json.commands
  assert.ok(command, 'poll returned a command')
  const responded = await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result } })
  assert.equal(responded.status, 200)
  assert.equal(responded.json.status, 'resolved')
  return { id: command.id, command, result: await pending }
}

function diagnosticEvents(bridge, event) {
  return bridge.getDiagnostics({ limit: 300 }).filter(entry => event === undefined || entry.event === event)
}

// ---- WebSocket test doubles -------------------------------------------------

function encodeClientFrame(opcode, payload) {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = 0x80 | length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  const masked = Buffer.alloc(length)
  for (let index = 0; index < length; index += 1) masked[index] = payload[index] ^ mask[index & 3]
  return Buffer.concat([header, mask, masked])
}

function createFakeSocketPair() {
  const listeners = new Map()
  const frames = []
  let handshake = ''
  let handshakeDone = false
  let handshakeBuffer = Buffer.alloc(0)
  let frameBuffer = Buffer.alloc(0)

  const decodeFrames = chunk => {
    frameBuffer = Buffer.concat([frameBuffer, chunk])
    for (;;) {
      if (frameBuffer.length < 2) return
      const first = frameBuffer[0]
      const second = frameBuffer[1]
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (frameBuffer.length < 4) return
        length = frameBuffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (frameBuffer.length < 10) return
        length = Number(frameBuffer.readBigUInt64BE(2))
        offset = 10
      }
      if (masked) offset += 4
      if (frameBuffer.length < offset + length) return
      const payload = Buffer.from(frameBuffer.subarray(offset, offset + length))
      frameBuffer = frameBuffer.subarray(offset + length)
      if (opcode === 0x1) {
        const text = payload.toString('utf8')
        let value
        try { value = JSON.parse(text) } catch { value = undefined }
        frames.push({ opcode, text, value })
      } else if (opcode === 0x8) {
        frames.push({
          opcode,
          closeCode: payload.length >= 2 ? payload.readUInt16BE(0) : undefined,
          reason: payload.subarray(2).toString('utf8'),
        })
      } else {
        frames.push({ opcode, payload })
      }
    }
  }

  const socket = {
    destroyed: false,
    write(chunk) {
      if (socket.destroyed) return false
      const buffer = Buffer.from(chunk)
      if (!handshakeDone) {
        handshakeBuffer = Buffer.concat([handshakeBuffer, buffer])
        const end = handshakeBuffer.indexOf('\r\n\r\n')
        if (end === -1) return true
        handshakeDone = true
        handshake = handshakeBuffer.subarray(0, end + 4).toString('utf8')
        const rest = handshakeBuffer.subarray(end + 4)
        if (rest.length > 0) decodeFrames(rest)
        return true
      }
      decodeFrames(buffer)
      return true
    },
    end() { socket.destroyed = true },
    destroy() { socket.destroyed = true },
    on(event, listener) {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return socket
    },
    removeListener(event, listener) {
      const list = listeners.get(event)
      if (list !== undefined) listeners.set(event, list.filter(item => item !== listener))
      return socket
    },
    emit(event, ...args) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
    },
    emitData(buffer) {
      socket.emit('data', buffer)
    },
  }

  return {
    socket,
    frames,
    handshake: () => handshake,
    sendClient(value) {
      socket.emitData(encodeClientFrame(0x1, Buffer.from(JSON.stringify(value), 'utf8')))
    },
    sendRawText(text) {
      socket.emitData(encodeClientFrame(0x1, Buffer.from(text, 'utf8')))
    },
    async nextFrame(predicate = () => true, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        const index = frames.findIndex(predicate)
        if (index !== -1) return frames.splice(index, 1)[0]
        if (Date.now() >= deadline) {
          assert.fail('Timed out waiting for WebSocket frame; buffered: ' + JSON.stringify(frames.map(frame => frame.value ?? { opcode: frame.opcode, closeCode: frame.closeCode })))
        }
        await delay(5)
      }
    },
    async expectNoFrame(predicate = () => true, durationMs = 60) {
      await delay(durationMs)
      const match = frames.find(predicate)
      assert.equal(match, undefined, 'unexpected WebSocket frame: ' + JSON.stringify(match?.value ?? match))
    },
    closeWithFrame(code = 1000, reason = '') {
      const reasonBytes = Buffer.from(reason, 'utf8')
      const payload = Buffer.alloc(2 + reasonBytes.length)
      payload.writeUInt16BE(code, 0)
      reasonBytes.copy(payload, 2)
      socket.emitData(encodeClientFrame(0x8, payload))
    },
    abruptClose() {
      socket.destroyed = true
      socket.emit('close')
    },
  }
}

async function startUpgrade(context, { origin = EXTENSION_ORIGIN, host = LOOPBACK_HOST, remoteAddress = '127.0.0.1', headers = {}, method = 'GET', head } = {}) {
  const handler = context.upgradeRoutes.get(EXTENSION_SOCKET_PATH)
  assert.ok(handler, 'upgrade route is registered')
  const client = createFakeSocketPair()
  const request = {
    method,
    headers: {
      host,
      origin,
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-version': '13',
      'sec-websocket-key': SOCKET_KEY,
      ...headers,
    },
    socket: { remoteAddress },
  }
  await handler(request, client.socket, head ?? Buffer.alloc(0))
  return client
}

function webSocketAuthRequest({
  method = 'GET', pathname = EXTENSION_SOCKET_PATH, origin = EXTENSION_ORIGIN,
  host = LOOPBACK_HOST, remoteAddress = '127.0.0.1',
} = {}) {
  return {
    method,
    transport: 'upgrade',
    url: new URL('http://' + host + pathname),
    headers: { host, ...(origin === null ? {} : { origin }) },
    socket: { remoteAddress, destroyed: false },
  }
}

/** Model HostConnectionService's normal listener for a loopback authority. */
function loopbackConnectionAdmission(request, policy) {
  const host = request.headers.host
  if (host !== LOOPBACK_HOST) return { kind: 'deny', status: 403 }
  if (request.headers.origin !== undefined) {
    let origin
    try { origin = new URL(request.headers.origin) } catch { return { kind: 'deny', status: 403 } }
    if ((origin.protocol !== 'http:' && origin.protocol !== 'https:') || origin.host !== host) {
      return { kind: 'deny', status: 403 }
    }
  }
  return policy === 'anonymous'
    ? { kind: 'allow' }
    : { kind: 'deny', status: 401 }
}

async function openSocket(context, sessionToken, options = {}) {
  const client = await startUpgrade(context, options)
  assert.match(client.handshake(), /^HTTP\/1\.1 101 /)
  client.sendClient({ type: 'authenticate', protocol: 2, sessionToken })
  const ready = await client.nextFrame(frame => frame.value?.type === 'ready')
  assert.deepEqual(ready.value, { type: 'ready', protocol: 2 })
  return client
}

describe('bridge reliability constants', () => {
  it('match the implementation contract', () => {
    assert.equal(COMMAND_ACK_LEASE_MS, 5000)
    assert.equal(OPERATION_TTL_MS, 10 * 60_000)
    assert.equal(OPERATION_MAX_RECORDS, 128)
    assert.equal(OPERATION_MAX_RESULT_CHARS, 32 * 1024 * 1024)
    assert.equal(DIAGNOSTICS_MAX_EVENTS, 300)
    assert.equal(WS_HEARTBEAT_MS, 20_000)
    assert.equal(WS_AUTH_TIMEOUT_MS, 5000)
    assert.equal(WS_IDLE_MS, 75_000)
    assert.equal(MAX_SOCKET_MESSAGE_BYTES, 21 * 1024 * 1024)
    assert.equal(EXTENSION_SOCKET_PATH, '/dsh-browser-extension/socket')
  })
})

describe('protocol v2 connect and poll', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('advertises websocket only when registerUpgrade exists and keeps protocol 1', async () => {
    const withUpgrade = fakeContext({ withUpgrade: true })
    bridge = await createBridge(withUpgrade)
    const session = await connectSession(withUpgrade)
    assert.equal(session.protocol, 1)
    assert.deepEqual(session.features, ['websocket', 'operation-recovery'])
    assert.equal(withUpgrade.upgradeRoutes.has(EXTENSION_SOCKET_PATH), true)
    await bridge.close()
    const withoutUpgrade = fakeContext({ withUpgrade: false })
    bridge = await createBridge(withoutUpgrade)
    const legacy = await connectSession(withoutUpgrade)
    assert.equal(legacy.protocol, 1)
    assert.deepEqual(legacy.features, ['operation-recovery'])
    assert.equal(withoutUpgrade.upgradeRoutes.has(EXTENSION_SOCKET_PATH), false)
    assert.equal(withoutUpgrade.routes.has('/dsh-browser-extension/poll'), true)
  })

  it('validates acknowledged lists and applies known acks before delivering commands', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 30 })
    const sessionToken = await connect(context)
    const first = settle(bridge.request('tabs.list', { tabId: 1 }))
    for (const bad of ['nope', [1, 2], new Array(513).fill('id'), null]) {
      const rejected = await call(context, 'poll', { body: { sessionToken, protocol: 2, acknowledged: bad } })
      assert.equal(rejected.status, 400, 'acknowledged ' + JSON.stringify(bad?.length ?? bad))
      assert.equal(rejected.json.error, 'Invalid acknowledged list')
    }
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2, acknowledged: [] } })
    assert.equal(polled.status, 200)
    const [firstCommand] = polled.json.commands
    assert.equal(firstCommand.method, 'tabs.list')

    const second = settle(bridge.request('tabs.list', { tabId: 2 }))
    const acked = await call(context, 'poll', {
      body: { sessionToken, protocol: 2, acknowledged: [firstCommand.id, 'chrome-unknown'] },
    })
    assert.equal(acked.status, 200)
    const [secondCommand] = acked.json.commands
    assert.notEqual(secondCommand.id, firstCommand.id)
    assert.equal(bridge.getOperation(firstCommand.id).acked, true)
    assert.equal(bridge.getOperation(firstCommand.id).state, 'running')
    assert.equal(bridge.getOperation(secondCommand.id).acked, false)
    const acks = diagnosticEvents(bridge, 'ack')
    assert.equal(acks.length, 1)
    assert.equal(acks[0].operationId, firstCommand.id)
    assert.equal(acks[0].detail, 'poll')

    await call(context, 'respond', { body: { sessionToken, id: firstCommand.id, ok: true, result: { one: 1 } } })
    await call(context, 'respond', { body: { sessionToken, id: secondCommand.id, ok: true, result: { two: 2 } } })
    assert.equal((await first).ok, true)
    assert.equal((await second).ok, true)
  })

  it('accepts a 512-entry acknowledged list and returns at most 8 commands per poll', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 30 })
    const sessionToken = await connect(context)
    const many = await call(context, 'poll', {
      body: { sessionToken, protocol: 2, acknowledged: new Array(512).fill('chrome-unknown') },
    })
    assert.equal(many.status, 200)
    assert.deepEqual(many.json, { commands: [], cancelled: [] })

    const pendings = Array.from({ length: 10 }, (_, index) =>
      settle(bridge.request('tabs.list', { tabId: index })))
    const firstBatch = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.equal(firstBatch.json.commands.length, 8)
    const secondBatch = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.equal(secondBatch.json.commands.length, 2)
    for (const command of [...firstBatch.json.commands, ...secondBatch.json.commands]) {
      await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { id: command.id } } })
    }
    for (const pending of pendings) assert.equal((await pending).ok, true)
  })

  it('sets the command timeoutMs envelope from request options and the configured default', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { operationTimeoutMs: 5000 })
    const sessionToken = await connect(context)
    const first = settle(bridge.request('tabs.list', {}, undefined, { timeoutMs: 1234 }))
    const polled = await call(context, 'poll', { body: { sessionToken } })
    const [command] = polled.json.commands
    assert.equal(command.timeoutMs, 1234)
    await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { ok: 1 } } })
    await first

    const second = settle(bridge.request('tabs.list', {}))
    const polledAgain = await call(context, 'poll', { body: { sessionToken } })
    const [defaultCommand] = polledAgain.json.commands
    assert.equal(defaultCommand.timeoutMs, 5000)
    await call(context, 'respond', { body: { sessionToken, id: defaultCommand.id, ok: true, result: { ok: 2 } } })
    await second
  })

  it('keeps clientProtocol 2 sticky for the session and resets it on reconnect', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 25, pollWaitMs: 25, operationTimeoutMs: 2000 })
    const firstSession = await connect(context)
    // Observing protocol 2 on an empty poll enables the ack lease for the session.
    const empty = await call(context, 'poll', { body: { sessionToken: firstSession, protocol: 2 } })
    assert.deepEqual(empty.json.commands, [])
    const first = settle(bridge.request('tabs.list', { tabId: 1 }))
    const firstPoll = await call(context, 'poll', { body: { sessionToken: firstSession } })
    const [firstCommand] = firstPoll.json.commands
    await waitUntil(() => bridge.getOperation(firstCommand.id).attempts === 1, 1500, 'sticky protocol requeue')
    const secondPoll = await call(context, 'poll', { body: { sessionToken: firstSession } })
    assert.equal(secondPoll.json.commands[0].id, firstCommand.id)
    await call(context, 'respond', { body: { sessionToken: firstSession, id: firstCommand.id, ok: true, result: { ok: 1 } } })
    assert.equal((await first).ok, true)

    // A new session starts at clientProtocol 1: a poll without protocol:2 gets no lease.
    const secondSession = await connect(context)
    const second = settle(bridge.request('tabs.list', { tabId: 2 }))
    const legacyPoll = await call(context, 'poll', { body: { sessionToken: secondSession } })
    const [legacyCommand] = legacyPoll.json.commands
    await delay(80)
    const idlePoll = await call(context, 'poll', { body: { sessionToken: secondSession } })
    assert.deepEqual(idlePoll.json.commands, [])
    assert.equal(bridge.getOperation(legacyCommand.id).attempts, 0)
    assert.equal(bridge.getOperation(legacyCommand.id).state, 'running')
    await call(context, 'respond', { body: { sessionToken: secondSession, id: legacyCommand.id, ok: true, result: { ok: 2 } } })
    assert.equal((await second).ok, true)
  })
})

describe('operation records, result cache, and timeouts', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('reports a timeout with operation id and recovery hint, then caches the late result', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { operationTimeoutMs: 40, pollWaitMs: 30 })
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('page.click', { tabId: 7 }, undefined, { timeoutMs: 40 }))
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [command] = polled.json.commands
    const outcome = await pending
    assert.equal(outcome.ok, false)
    const { error } = outcome
    const expected = 'Chrome browser operation timed out after 40 ms; the action may still complete. Operation id: '
      + command.id + '. Call dsh_browser_operation with action "status" and this operationId before retrying.'
    assert.equal(error.message, expected)
    assert.ok(error.message.startsWith('Chrome browser operation timed out'))
    assert.equal(error.operationId, command.id)
    assert.equal(error.code, 'operation-timeout')

    const timedOut = bridge.getOperation(command.id)
    assert.equal(timedOut.found, true)
    assert.equal(timedOut.operationId, command.id)
    assert.equal(timedOut.state, 'timed_out')
    assert.equal(timedOut.method, 'page.click')
    assert.equal(timedOut.tabId, 7)
    assert.equal(typeof timedOut.startedAt, 'number')
    assert.equal(timedOut.completedAt, undefined)
    assert.equal(timedOut.hasResult, false)
    assert.equal(timedOut.delivery, 'poll')
    assert.equal(timedOut.error.message, expected)
    assert.equal(timedOut.error.code, 'operation-timeout')
    assert.equal(timedOut.error.operationId, command.id)
    const [summary] = bridge.listOperations()
    assert.equal(summary.state, 'timed_out')
    assert.equal('result' in summary, false)
    assert.equal(summary.hasResult, false)

    const late = await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { clicked: true } } })
    assert.equal(late.status, 200)
    assert.deepEqual(late.json, { ok: true, status: 'cached' })
    const completed = bridge.getOperation(command.id)
    assert.equal(completed.state, 'completed')
    assert.deepEqual(completed.result, { clicked: true })
    assert.equal(completed.hasResult, true)
    assert.equal(completed.error, undefined)
    assert.equal(typeof completed.completedAt, 'number')
    assert.equal(completed.delivery, 'poll')
    const copy = bridge.getOperation(command.id)
    copy.result.clicked = false
    assert.deepEqual(bridge.getOperation(command.id).result, { clicked: true })

    const duplicate = await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { clicked: false } } })
    assert.deepEqual(duplicate.json, { ok: true, status: 'duplicate' })
    assert.deepEqual(bridge.getOperation(command.id).result, { clicked: true })

    const events = bridge.getDiagnostics({ limit: 300 }).map(entry => entry.event)
    assert.ok(events.includes('timeout'))
    assert.ok(events.includes('result-cached'))
    assert.ok(events.includes('result-duplicate'))
    const timeoutEvent = diagnosticEvents(bridge, 'timeout')[0]
    assert.equal(timeoutEvent.operationId, command.id)
    assert.equal(timeoutEvent.method, 'page.click')
    assert.equal(timeoutEvent.detail, '40')
  })

  it('keeps the abort reason on cancellation and caches a late error result', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { operationTimeoutMs: 2000, pollWaitMs: 30 })
    const sessionToken = await connect(context)
    const controller = new AbortController()
    const pending = settle(bridge.request('page.click', { tabId: 3 }, controller.signal))
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [command] = polled.json.commands
    controller.abort(new Error('Harness deadline reached'))
    const outcome = await pending
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.message, 'Harness deadline reached')
    assert.equal(outcome.error.operationId, command.id)

    const cancelled = bridge.getOperation(command.id)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.error.message, 'Harness deadline reached')
    assert.equal(cancelled.error.operationId, command.id)
    assert.equal(typeof cancelled.completedAt, 'number')

    const nextPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(nextPoll.json.cancelled, [command.id])
    const afterPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(afterPoll.json.cancelled, [])

    const late = await call(context, 'respond', {
      body: { sessionToken, id: command.id, ok: false, error: { message: 'Clicked but dialog opened' } },
    })
    assert.deepEqual(late.json, { ok: true, status: 'cached' })
    const failed = bridge.getOperation(command.id)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.error.message, 'Clicked but dialog opened')
    assert.equal(failed.error.operationId, command.id)
    assert.equal(failed.hasResult, false)
    assert.equal(typeof failed.completedAt, 'number')
    assert.ok(diagnosticEvents(bridge, 'cancelled').some(entry => entry.operationId === command.id))

    const queuedController = new AbortController()
    const queuedPending = settle(bridge.request('tabs.list', { tabId: 4 }, queuedController.signal))
    queuedController.abort(new Error('Cancelled before delivery'))
    const queuedOutcome = await queuedPending
    assert.equal(queuedOutcome.ok, false)
    assert.equal(queuedOutcome.error.message, 'Cancelled before delivery')
    const queuedId = queuedOutcome.error.operationId
    assert.equal(typeof queuedId, 'string')
    assert.equal(bridge.getOperation(queuedId).state, 'cancelled')
    const pollAfterQueuedAbort = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(pollAfterQueuedAbort.json, { commands: [], cancelled: [] })
  })

  it('resolves live pending requests, propagates extension error fields, and never overwrites a result', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('page.click', { tabId: 9 }))
    const polled = await call(context, 'poll', { body: { sessionToken } })
    const [command] = polled.json.commands
    const responded = await call(context, 'respond', {
      body: { sessionToken, id: command.id, ok: false, error: { message: 'Element not found', code: 'not-found' } },
    })
    assert.deepEqual(responded.json, { ok: true, status: 'resolved' })
    const outcome = await pending
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.message, 'Element not found')
    assert.equal(outcome.error.operationId, command.id)
    assert.equal(outcome.error.code, 'not-found')

    const failed = bridge.getOperation(command.id)
    assert.equal(failed.state, 'failed')
    assert.equal(failed.error.message, 'Element not found')
    assert.equal(failed.error.code, 'not-found')
    assert.equal(failed.error.operationId, command.id)
    assert.equal(failed.hasResult, false)

    const duplicate = await call(context, 'respond', {
      body: { sessionToken, id: command.id, ok: true, result: { recovered: true } },
    })
    assert.deepEqual(duplicate.json, { ok: true, status: 'duplicate' })
    const stillFailed = bridge.getOperation(command.id)
    assert.equal(stillFailed.state, 'failed')
    assert.equal(stillFailed.hasResult, false)
    assert.equal(stillFailed.result, undefined)
    assert.equal(bridge.listOperations()[0].error.message, 'Element not found')
  })

  it('caches results for unknown operation ids as minimal records', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const cached = await call(context, 'respond', {
      body: { sessionToken, id: 'chrome-ghost', ok: true, result: { tabs: [] } },
    })
    assert.deepEqual(cached.json, { ok: true, status: 'cached' })
    const ghost = bridge.getOperation('chrome-ghost')
    assert.equal(ghost.found, true)
    assert.equal(ghost.id, 'chrome-ghost')
    assert.equal(ghost.operationId, 'chrome-ghost')
    assert.equal(ghost.method, null)
    assert.equal(ghost.tabId, null)
    assert.equal(ghost.startedAt, null)
    assert.equal(ghost.timeoutMs, null)
    assert.equal(ghost.state, 'completed')
    assert.equal(typeof ghost.completedAt, 'number')
    assert.equal(ghost.delivery, 'poll')
    assert.deepEqual(ghost.result, { tabs: [] })
    assert.equal(ghost.hasResult, true)

    const duplicate = await call(context, 'respond', {
      body: { sessionToken, id: 'chrome-ghost', ok: false, error: { message: 'late failure' } },
    })
    assert.deepEqual(duplicate.json, { ok: true, status: 'duplicate' })
    assert.equal(bridge.getOperation('chrome-ghost').state, 'completed')
    assert.deepEqual(bridge.getOperation('chrome-ghost').result, { tabs: [] })

    const failed = await call(context, 'respond', {
      body: { sessionToken, id: 'chrome-ghost-2', ok: false, error: { message: 'Boom' } },
    })
    assert.deepEqual(failed.json, { ok: true, status: 'cached' })
    const ghostFailed = bridge.getOperation('chrome-ghost-2')
    assert.equal(ghostFailed.state, 'failed')
    assert.equal(ghostFailed.error.message, 'Boom')
    assert.equal(ghostFailed.error.operationId, 'chrome-ghost-2')
    assert.equal(ghostFailed.hasResult, false)
  })

  it('expires terminal operation records after the operation TTL', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { operationTtlMs: 40 })
    const sessionToken = await connect(context)
    const { id } = await roundTrip(context, bridge, sessionToken, { result: { ok: 1 } })
    assert.equal(bridge.getOperation(id).found, true)
    await delay(90)
    assert.deepEqual(bridge.getOperation(id), { found: false, id })
    assert.deepEqual(bridge.listOperations(), [])
  })

  it('prunes the oldest terminal operation records beyond the maximum count', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { operationMax: 2, operationTtlMs: 60_000 })
    const sessionToken = await connect(context)
    const first = await roundTrip(context, bridge, sessionToken, { params: { tabId: 1 }, result: { n: 1 } })
    const second = await roundTrip(context, bridge, sessionToken, { params: { tabId: 2 }, result: { n: 2 } })
    const third = await roundTrip(context, bridge, sessionToken, { params: { tabId: 3 }, result: { n: 3 } })
    assert.equal(bridge.getOperation(first.id).found, false)
    assert.equal(bridge.getOperation(second.id).found, true)
    assert.equal(bridge.getOperation(third.id).found, true)
    const listed = bridge.listOperations()
    assert.deepEqual(listed.map(entry => entry.id), [third.id, second.id])
    assert.deepEqual(bridge.listOperations({ limit: 1 }).map(entry => entry.id), [third.id])
    assert.deepEqual(bridge.listOperations({ limit: 0 }).map(entry => entry.id), [third.id])
    assert.deepEqual(bridge.listOperations({ limit: 99 }).map(entry => entry.id), [third.id, second.id])
  })

  it('drops cached results past the character cap and evicts the oldest cached result first', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { resultCharCap: 30 })
    const sessionToken = await connect(context)
    const first = await roundTrip(context, bridge, sessionToken, { result: 'aaaaaaaaaa' })
    const second = await roundTrip(context, bridge, sessionToken, { result: 'bbbbbbbbbb' })
    assert.equal(bridge.getOperation(first.id).result, 'aaaaaaaaaa')
    assert.equal(bridge.getOperation(second.id).result, 'bbbbbbbbbb')
    const third = await roundTrip(context, bridge, sessionToken, { result: 'cccccccccc' })
    const evicted = bridge.getOperation(first.id)
    assert.equal(evicted.hasResult, false)
    assert.equal(evicted.result, undefined)
    assert.equal(evicted.resultDropped, true)
    assert.equal(bridge.getOperation(second.id).result, 'bbbbbbbbbb')
    assert.equal(bridge.getOperation(third.id).result, 'cccccccccc')
    const oversized = await roundTrip(context, bridge, sessionToken, { result: 'd'.repeat(40) })
    const dropped = bridge.getOperation(oversized.id)
    assert.equal(dropped.hasResult, false)
    assert.equal(dropped.resultDropped, true)
    assert.equal(bridge.getOperation(second.id).result, 'bbbbbbbbbb')
    assert.equal(bridge.getOperation(third.id).result, 'cccccccccc')
    const summaries = bridge.listOperations()
    assert.equal(summaries.find(entry => entry.id === first.id).hasResult, false)
    assert.equal(summaries.find(entry => entry.id === first.id).resultDropped, true)
    assert.equal(summaries.find(entry => entry.id === second.id).hasResult, true)
  })

  it('keeps a bounded diagnostics ring without parameters or results', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { diagnosticsMax: 5 })
    const sessionToken = await connect(context)
    await roundTrip(context, bridge, sessionToken, { params: { token: 'SECRET_PARAM' }, result: { secret: 'SECRET_RESULT' } })
    await roundTrip(context, bridge, sessionToken, { params: { tabId: 2 }, result: { ok: 2 } })
    const diagnostics = bridge.getDiagnostics({ limit: 100 })
    assert.equal(diagnostics.length, 5)
    assert.equal(diagnostics.at(-1).event, 'result-resolved')
    for (const entry of diagnostics) {
      assert.equal(typeof entry.event, 'string')
      assert.equal(typeof entry.at, 'number')
      for (const key of Object.keys(entry)) {
        assert.ok(['event', 'at', 'operationId', 'method', 'detail'].includes(key), 'unexpected diagnostic key ' + key)
      }
    }
    const serialized = JSON.stringify(diagnostics)
    assert.equal(serialized.includes('SECRET_PARAM'), false)
    assert.equal(serialized.includes('SECRET_RESULT'), false)
    const newestTwo = bridge.getDiagnostics({ limit: 2 })
    assert.deepEqual(newestTwo.map(entry => entry.event), diagnostics.slice(-2).map(entry => entry.event))
    assert.equal(bridge.getDiagnostics({ limit: 0 }).length, 1)
    assert.equal(bridge.getDiagnostics().length, 5)
    newestTwo[0].event = 'mutated'
    assert.notEqual(bridge.getDiagnostics({ limit: 2 })[0].event, 'mutated')
  })
})

describe('ack lease and requeue', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('requeues an unacknowledged protocol 2 command after the lease and stops once acked', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 30, pollWaitMs: 20, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('tabs.list', { tabId: 4 }))
    const firstPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [command] = firstPoll.json.commands
    assert.equal(bridge.getOperation(command.id).state, 'running')
    assert.equal(bridge.getOperation(command.id).delivery, 'poll')
    assert.equal(bridge.getOperation(command.id).acked, false)
    assert.equal(bridge.getOperation(command.id).attempts, 0)

    await waitUntil(() => bridge.getOperation(command.id).attempts === 1, 2000, 'ack lease requeue')
    const requeuedRecord = bridge.getOperation(command.id)
    assert.equal(requeuedRecord.state, 'queued')
    assert.equal(requeuedRecord.delivery, null)
    assert.equal(requeuedRecord.acked, false)
    const requeueEvent = diagnosticEvents(bridge, 'requeue')
    assert.equal(requeueEvent.length, 1)
    assert.equal(requeueEvent[0].operationId, command.id)
    assert.equal(requeueEvent[0].detail, 'ack-lease')

    const secondPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [redelivered] = secondPoll.json.commands
    assert.equal(redelivered.id, command.id)
    assert.equal(bridge.getOperation(command.id).state, 'running')
    assert.equal(bridge.getOperation(command.id).attempts, 1)

    const ackPoll = await call(context, 'poll', {
      body: { sessionToken, protocol: 2, acknowledged: [command.id] },
    })
    assert.deepEqual(ackPoll.json.commands, [])
    assert.equal(bridge.getOperation(command.id).acked, true)
    await delay(90)
    const afterAck = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(afterAck.json.commands, [])
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 1)
    assert.equal(diagnosticEvents(bridge, 'delivered').length, 2)
    assert.equal(diagnosticEvents(bridge, 'ack').length, 1)

    await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { ok: true } } })
    const outcome = await pending
    assert.equal(outcome.ok, true)
    const completed = bridge.getOperation(command.id)
    assert.equal(completed.state, 'completed')
    assert.equal(completed.acked, true)
    assert.equal(completed.attempts, 1)
  })

  it('clears the ack lease when the acknowledgement arrives in the next poll body', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 25, pollWaitMs: 20, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('tabs.list', {}))
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [command] = polled.json.commands
    const ackPoll = await call(context, 'poll', {
      body: { sessionToken, protocol: 2, acknowledged: [command.id] },
    })
    assert.deepEqual(ackPoll.json.commands, [])
    assert.equal(bridge.getOperation(command.id).acked, true)
    await delay(75)
    assert.equal(bridge.getOperation(command.id).attempts, 0)
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 0)
    const idle = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(idle.json.commands, [])
    await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { ok: true } } })
    assert.equal((await pending).ok, true)
  })

  it('never requeues or requires acks for protocol 1 clients', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 25, pollWaitMs: 20, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('tabs.list', {}))
    const polled = await call(context, 'poll', { body: { sessionToken } })
    const [command] = polled.json.commands
    await delay(85)
    const idle = await call(context, 'poll', { body: { sessionToken } })
    assert.deepEqual(idle.json.commands, [])
    const record = bridge.getOperation(command.id)
    assert.equal(record.state, 'running')
    assert.equal(record.delivery, 'poll')
    assert.equal(record.acked, false)
    assert.equal(record.attempts, 0)
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 0)
    assert.equal(diagnosticEvents(bridge, 'ack').length, 0)
    assert.equal(diagnosticEvents(bridge, 'delivered').length, 1)
    await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { ok: true } } })
    assert.equal((await pending).ok, true)
  })

  it('keeps queued commands after a long-poll client closes and delivers them to the next poll', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 5000, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)
    const inFlight = openPoll(context, { sessionToken, protocol: 2 })
    await delay(15)
    inFlight.close()
    await inFlight.promise
    assert.equal(inFlight.result().status, undefined, 'closed poll writes no response')

    const pending = settle(bridge.request('tabs.list', { tabId: 5 }))
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    const [command] = polled.json.commands
    assert.equal(command.method, 'tabs.list')
    assert.equal(command.params.tabId, 5)
    await call(context, 'respond', { body: { sessionToken, id: command.id, ok: true, result: { ok: true } } })
    assert.equal((await pending).ok, true)
    assert.equal(bridge.getOperation(command.id).state, 'completed')
  })
})

describe('WebSocket transport', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  it('admits the exact extension upgrade before the normal connection fence', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const route = context.upgradeRouteOptions.get(EXTENSION_SOCKET_PATH)
    assert.ok(route, 'upgrade route options are registered')
    assert.equal(route.auth, 'anonymous')

    const request = webSocketAuthRequest()
    const [pluginHook] = context.handlers.get('webserver/authorize')
    assert.ok(pluginHook, 'extension authorization hook is registered')
    const pluginDecision = pluginHook(request, route.auth)
    const connectionDecision = loopbackConnectionAdmission(request, route.auth)

    // DSH would reject this Origin itself. The prepend plugin decision must win
    // before that listener, just as ctx.bail() orders the live authorization hooks.
    assert.deepEqual(connectionDecision, { kind: 'deny', status: 403 })
    assert.deepEqual(pluginDecision, { kind: 'allow' })
    assert.deepEqual(pluginDecision ?? connectionDecision, { kind: 'allow' })
  })

  it('authenticates, delivers commands with timeoutMs, and accepts acks, results, and pings', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 40, ackLeaseMs: 5000 })
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)
    const pending = settle(bridge.request('tabs.list', { tabId: 7 }, undefined, { timeoutMs: 4321 }))
    const frame = await client.nextFrame(entry => entry.value?.type === 'command')
    assert.equal(frame.value.command.method, 'tabs.list')
    assert.deepEqual(frame.value.command.params, { tabId: 7 })
    assert.equal(frame.value.command.timeoutMs, 4321)
    const commandId = frame.value.command.id
    assert.equal(bridge.getOperation(commandId).state, 'running')
    assert.equal(bridge.getOperation(commandId).delivery, 'websocket')

    client.sendClient({ type: 'ack', ids: [commandId] })
    await waitUntil(() => bridge.getOperation(commandId).acked === true, 1000, 'websocket ack')
    const ackEvent = diagnosticEvents(bridge, 'ack')[0]
    assert.equal(ackEvent.operationId, commandId)
    assert.equal(ackEvent.detail, 'websocket')

    client.sendClient({ type: 'ping' })
    assert.deepEqual((await client.nextFrame(entry => entry.value?.type === 'pong')).value, { type: 'pong' })

    client.sendClient({ type: 'result', id: commandId, ok: true, result: { tabs: [1] } })
    const accepted = await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.deepEqual(accepted.value, { type: 'result-accepted', id: commandId, status: 'resolved' })
    const outcome = await pending
    assert.equal(outcome.ok, true)
    assert.deepEqual(outcome.value, { tabs: [1] })
    const completed = bridge.getOperation(commandId)
    assert.equal(completed.state, 'completed')
    assert.deepEqual(completed.result, { tabs: [1] })
    assert.equal(completed.acked, true)
    assert.equal(completed.delivery, 'websocket')

    client.sendClient({ type: 'result', id: commandId, ok: true, result: { tabs: [2] } })
    const duplicate = await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.deepEqual(duplicate.value, { type: 'result-accepted', id: commandId, status: 'duplicate' })
    assert.deepEqual(bridge.getOperation(commandId).result, { tabs: [1] })

    client.sendClient({ type: 'result', id: 'chrome-ghost', ok: true, result: { ghost: true } })
    const cached = await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.deepEqual(cached.value, { type: 'result-accepted', id: 'chrome-ghost', status: 'cached' })
    assert.deepEqual(bridge.getOperation('chrome-ghost').result, { ghost: true })

    client.closeWithFrame(1000, 'bye')
    await waitUntil(() => diagnosticEvents(bridge, 'ws-closed').length === 1, 1000, 'ws-closed diagnostic')
    const events = bridge.getDiagnostics({ limit: 300 })
    assert.ok(events.some(entry => entry.event === 'ws-open'))
    assert.ok(events.some(entry => entry.event === 'ws-authenticated'))
    assert.ok(events.some(entry => entry.event === 'delivered' && entry.detail === 'websocket'))
    assert.ok(events.some(entry => entry.event === 'result-resolved'))
    assert.ok(events.some(entry => entry.event === 'result-duplicate'))
    assert.ok(events.some(entry => entry.event === 'result-cached'))
  })

  it('delivers queued commands over WebSocket on authentication and answers polls empty promptly', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 5000 })
    const sessionToken = await connect(context)
    const pending = settle(bridge.request('tabs.list', { tabId: 1 }))
    const queued = bridge.listOperations()[0]
    assert.equal(queued.state, 'queued')
    assert.equal(queued.delivery, null)

    const client = await openSocket(context, sessionToken)
    const frame = await client.nextFrame(entry => entry.value?.type === 'command')
    assert.equal(frame.value.command.id, queued.id)
    assert.equal(bridge.getOperation(queued.id).state, 'running')
    assert.equal(bridge.getOperation(queued.id).delivery, 'websocket')

    const started = Date.now()
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.ok(Date.now() - started < 1000, 'poll while WebSocket is active returns promptly')
    assert.deepEqual(polled.json, { commands: [], cancelled: [] })

    client.sendClient({ type: 'result', id: queued.id, ok: true, result: { ok: true } })
    await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal((await pending).ok, true)
  })

  it('wakes in-flight long-polls empty when a WebSocket authenticates', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { pollWaitMs: 5000 })
    const sessionToken = await connect(context)
    const inFlight = call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    await delay(20)
    const started = Date.now()
    const client = await openSocket(context, sessionToken)
    const polled = await inFlight
    assert.ok(Date.now() - started < 1000, 'in-flight poll woke promptly')
    assert.deepEqual(polled.json, { commands: [], cancelled: [] })

    const pending = settle(bridge.request('page.click', { tabId: 2 }))
    const frame = await client.nextFrame(entry => entry.value?.type === 'command')
    assert.equal(frame.value.command.method, 'page.click')
    const again = Date.now()
    const emptyPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.ok(Date.now() - again < 1000)
    assert.deepEqual(emptyPoll.json, { commands: [], cancelled: [] })
    client.sendClient({ type: 'result', id: frame.value.command.id, ok: true, result: { ok: true } })
    await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal((await pending).ok, true)
  })

  it('replaces an existing WebSocket connection for the session', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const first = await openSocket(context, sessionToken)
    const second = await openSocket(context, sessionToken)
    const closed = await first.nextFrame(entry => entry.opcode === 0x8)
    assert.equal(closed.closeCode, 1000)
    assert.equal(first.socket.destroyed, true)

    const pending = settle(bridge.request('tabs.list', {}))
    const frame = await second.nextFrame(entry => entry.value?.type === 'command')
    assert.deepEqual(first.frames.filter(entry => entry.value?.type === 'command'), [])
    second.sendClient({ type: 'result', id: frame.value.command.id, ok: true, result: { ok: true } })
    await second.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal((await pending).ok, true)
    assert.equal(diagnosticEvents(bridge, 'ws-authenticated').length, 2)
    assert.equal(diagnosticEvents(bridge, 'ws-closed').length, 1)
  })

  it('rejects bad WebSocket authentication with an error frame and close 1008', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { wsAuthTimeoutMs: 100 })
    const sessionToken = await connect(context)

    const wrongToken = await startUpgrade(context)
    assert.match(wrongToken.handshake(), /^HTTP\/1\.1 101 /)
    wrongToken.sendClient({ type: 'authenticate', protocol: 2, sessionToken: 'wrong-token' })
    const tokenError = await wrongToken.nextFrame(entry => entry.value?.type === 'error')
    assert.equal(tokenError.value.error, 'Authentication failed')
    const tokenClose = await wrongToken.nextFrame(entry => entry.opcode === 0x8)
    assert.equal(tokenClose.closeCode, 1008)
    assert.equal(wrongToken.socket.destroyed, true)

    const wrongProtocol = await startUpgrade(context)
    wrongProtocol.sendClient({ type: 'authenticate', protocol: 1, sessionToken })
    const protocolError = await wrongProtocol.nextFrame(entry => entry.value?.type === 'error')
    assert.equal(protocolError.value.error, 'Unsupported protocol')
    assert.equal((await wrongProtocol.nextFrame(entry => entry.opcode === 0x8)).closeCode, 1008)

    const wrongFirst = await startUpgrade(context)
    wrongFirst.sendClient({ type: 'ack', ids: [] })
    const firstError = await wrongFirst.nextFrame(entry => entry.value?.type === 'error')
    assert.equal(firstError.value.error, 'Authentication required')
    assert.equal((await wrongFirst.nextFrame(entry => entry.opcode === 0x8)).closeCode, 1008)

    const silent = await startUpgrade(context)
    const timeoutError = await silent.nextFrame(entry => entry.value?.type === 'error', 1500)
    assert.equal(timeoutError.value.error, 'Authentication timeout')
    assert.equal((await silent.nextFrame(entry => entry.opcode === 0x8)).closeCode, 1008)

    assert.ok(diagnosticEvents(bridge, 'ws-error').some(entry => entry.detail === 'auth-timeout'))
    assert.ok(diagnosticEvents(bridge, 'ws-error').some(entry => entry.detail === 'auth-token'))
    // The valid session is unaffected by failed handshakes.
    const polled = await call(context, 'poll', { body: { sessionToken } })
    assert.equal(polled.status, 200)
  })

  it('rejects non-extension origins, unadmitted hosts, and invalid handshakes', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const badOrigin = await startUpgrade(context, { origin: 'https://evil.example' })
    assert.match(badOrigin.handshake(), /^HTTP\/1\.1 403 Forbidden/)
    assert.equal(badOrigin.socket.destroyed, true)

    const badHost = await startUpgrade(context, { host: 'evil.example', remoteAddress: '100.64.0.7' })
    assert.match(badHost.handshake(), /^HTTP\/1\.1 403 Forbidden/)
    assert.equal(badHost.socket.destroyed, true)

    const badHandshake = await startUpgrade(context, { headers: { 'sec-websocket-key': 'not-valid' } })
    assert.match(badHandshake.handshake(), /^HTTP\/1\.1 400 Bad Request/)
    assert.equal(badHandshake.socket.destroyed, true)

    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)
    assert.ok(client.socket.destroyed === false)

    const handler = context.upgradeRoutes.get(EXTENSION_SOCKET_PATH)
    await bridge.close()
    const afterClose = createFakeSocketPair()
    await handler({
      method: 'GET',
      headers: {
        host: LOOPBACK_HOST,
        origin: EXTENSION_ORIGIN,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
        'sec-websocket-key': SOCKET_KEY,
      },
      socket: { remoteAddress: '127.0.0.1' },
    }, afterClose.socket, Buffer.alloc(0))
    assert.match(afterClose.handshake(), /^HTTP\/1\.1 503 Service Unavailable/)
    assert.equal(context.upgradeRoutes.has(EXTENSION_SOCKET_PATH), false)
  })

  it('accepts an authenticate frame already present in the upgrade head', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const head = encodeClientFrame(0x1, Buffer.from(JSON.stringify({
      type: 'authenticate', protocol: 2, sessionToken,
    }), 'utf8'))
    const client = await startUpgrade(context, { head })
    assert.match(client.handshake(), /^HTTP\/1\.1 101 /)
    const ready = await client.nextFrame(entry => entry.value?.type === 'ready')
    assert.deepEqual(ready.value, { type: 'ready', protocol: 2 })
    const pending = settle(bridge.request('tabs.list', {}))
    const frame = await client.nextFrame(entry => entry.value?.type === 'command')
    client.sendClient({ type: 'result', id: frame.value.command.id, ok: true, result: { ok: true } })
    await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal((await pending).ok, true)
  })

  it('admits a trusted remote Host for the upgrade and rejects untrusted remote Hosts', async () => {
    const context = fakeContext()
    const remote = { host: 'dsh.example.ts.net', remoteAddress: '100.64.0.7' }
    context.connection = {
      fetch: { register: () => () => {} },
      requestRejection: request => (request.headers.host === remote.host ? 401 : 403),
    }
    bridge = await createBridge(context)
    const sessionToken = await connectSession(context, remote).then(session => session.sessionToken)
    const trusted = await startUpgrade(context, remote)
    assert.match(trusted.handshake(), /^HTTP\/1\.1 101 /)
    trusted.sendClient({ type: 'authenticate', protocol: 2, sessionToken })
    assert.deepEqual((await trusted.nextFrame(entry => entry.value?.type === 'ready')).value, {
      type: 'ready', protocol: 2,
    })

    const untrusted = await startUpgrade(context, { host: 'evil.example', remoteAddress: '100.64.0.7' })
    assert.match(untrusted.handshake(), /^HTTP\/1\.1 403 Forbidden/)
    assert.equal(untrusted.socket.destroyed, true)

    const wrongOrigin = await startUpgrade(context, { ...remote, origin: 'https://evil.example' })
    assert.match(wrongOrigin.handshake(), /^HTTP\/1\.1 403 Forbidden/)
  })

  it('requeues unacknowledged WebSocket commands after the ack lease and stops once acked', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 30, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)
    const pending = settle(bridge.request('tabs.list', { tabId: 6 }))
    const first = await client.nextFrame(entry => entry.value?.type === 'command')
    const second = await client.nextFrame(entry => entry.value?.type === 'command', 2000)
    assert.equal(second.value.command.id, first.value.command.id)
    assert.equal(bridge.getOperation(first.value.command.id).attempts, 1)
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 1)
    assert.equal(diagnosticEvents(bridge, 'requeue')[0].detail, 'ack-lease')

    client.sendClient({ type: 'ack', ids: [first.value.command.id] })
    await waitUntil(() => bridge.getOperation(first.value.command.id).acked === true, 1000, 'websocket ack')
    await client.expectNoFrame(entry => entry.value?.type === 'command', 90)
    assert.equal(bridge.getOperation(first.value.command.id).attempts, 1)
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 1)
    client.sendClient({ type: 'result', id: first.value.command.id, ok: true, result: { ok: true } })
    const accepted = await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal(accepted.value.status, 'resolved')
    assert.equal((await pending).ok, true)
  })

  it('requeues unacked WebSocket deliveries on close for poll fallback but keeps acked pending', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 5000, pollWaitMs: 30, operationTimeoutMs: 3000 })
    const sessionToken = await connect(context)

    const firstSocket = await openSocket(context, sessionToken)
    const firstPending = settle(bridge.request('tabs.list', { tabId: 8 }))
    const firstCommand = await firstSocket.nextFrame(entry => entry.value?.type === 'command')
    firstSocket.abruptClose()
    await waitUntil(() => bridge.getOperation(firstCommand.value.command.id).attempts === 1, 1000, 'ws-close requeue')
    const requeued = bridge.getOperation(firstCommand.value.command.id)
    assert.equal(requeued.state, 'queued')
    assert.equal(requeued.delivery, null)
    assert.equal(diagnosticEvents(bridge, 'requeue')[0].detail, 'ws-close')
    const polled = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.equal(polled.json.commands.length, 1)
    assert.equal(polled.json.commands[0].id, firstCommand.value.command.id)
    assert.equal(bridge.getOperation(firstCommand.value.command.id).delivery, 'poll')
    await call(context, 'respond', {
      body: { sessionToken, id: firstCommand.value.command.id, ok: true, result: { one: 1 } },
    })
    assert.equal((await firstPending).ok, true)

    const secondSocket = await openSocket(context, sessionToken)
    const secondPending = settle(bridge.request('tabs.list', { tabId: 9 }))
    const secondCommand = await secondSocket.nextFrame(entry => entry.value?.type === 'command')
    secondSocket.sendClient({ type: 'ack', ids: [secondCommand.value.command.id] })
    await waitUntil(() => bridge.getOperation(secondCommand.value.command.id).acked === true, 1000, 'websocket ack')
    secondSocket.abruptClose()
    await delay(20)
    const idlePoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(idlePoll.json.commands, [])
    const kept = bridge.getOperation(secondCommand.value.command.id)
    assert.equal(kept.state, 'running')
    assert.equal(kept.delivery, 'websocket')
    assert.equal(kept.acked, true)
    assert.equal(kept.attempts, 0)
    assert.equal(diagnosticEvents(bridge, 'requeue').length, 1)
    const late = await call(context, 'respond', {
      body: { sessionToken, id: secondCommand.value.command.id, ok: true, result: { two: 2 } },
    })
    assert.deepEqual(late.json, { ok: true, status: 'resolved' })
    assert.equal((await secondPending).ok, true)
    const completedAfterLate = bridge.getOperation(secondCommand.value.command.id)
    assert.equal(completedAfterLate.state, 'completed')
    assert.equal(completedAfterLate.delivery, 'websocket', 'command delivery transport is kept')
  })

  it('sends cancel frames immediately and keeps the poll cancelled list', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 5000, pollWaitMs: 30, operationTimeoutMs: 80 })
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)

    const controller = new AbortController()
    const aborted = settle(bridge.request('page.click', { tabId: 1 }, controller.signal, { timeoutMs: 3000 }))
    const firstCommand = await client.nextFrame(entry => entry.value?.type === 'command')
    controller.abort(new Error('Harness cancelled'))
    const abortOutcome = await aborted
    assert.equal(abortOutcome.ok, false)
    assert.equal(abortOutcome.error.message, 'Harness cancelled')
    assert.equal(abortOutcome.error.operationId, firstCommand.value.command.id)
    const cancelFrame = await client.nextFrame(entry => entry.value?.type === 'cancel')
    assert.deepEqual(cancelFrame.value, { type: 'cancel', ids: [firstCommand.value.command.id] })
    assert.equal(bridge.getOperation(firstCommand.value.command.id).state, 'cancelled')
    const cancelledPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(cancelledPoll.json, { commands: [], cancelled: [firstCommand.value.command.id] })
    const clearedPoll = await call(context, 'poll', { body: { sessionToken, protocol: 2 } })
    assert.deepEqual(clearedPoll.json, { commands: [], cancelled: [] })

    const timedOut = settle(bridge.request('tabs.list', {}))
    const secondCommand = await client.nextFrame(entry => entry.value?.type === 'command')
    const timeoutOutcome = await timedOut
    assert.equal(timeoutOutcome.ok, false)
    assert.equal(timeoutOutcome.error.code, 'operation-timeout')
    assert.equal(timeoutOutcome.error.operationId, secondCommand.value.command.id)
    const timeoutCancel = await client.nextFrame(entry => entry.value?.type === 'cancel')
    assert.deepEqual(timeoutCancel.value, { type: 'cancel', ids: [secondCommand.value.command.id] })
    assert.equal(bridge.getOperation(secondCommand.value.command.id).state, 'timed_out')

    client.sendClient({ type: 'result', id: secondCommand.value.command.id, ok: true, result: { late: true } })
    const accepted = await client.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.deepEqual(accepted.value, {
      type: 'result-accepted', id: secondCommand.value.command.id, status: 'cached',
    })
    assert.deepEqual(bridge.getOperation(secondCommand.value.command.id).result, { late: true })
  })

  it('sends heartbeat pings and closes connections after idle silence', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { wsHeartbeatMs: 30, wsIdleMs: 80, wsAuthTimeoutMs: 100 })
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)
    const ping = await client.nextFrame(entry => entry.value?.type === 'ping', 1500)
    assert.deepEqual(ping.value, { type: 'ping' })
    client.sendClient({ type: 'pong' })
    const secondPing = await client.nextFrame(entry => entry.value?.type === 'ping', 1500)
    assert.deepEqual(secondPing.value, { type: 'ping' })
    client.sendClient({ type: 'pong' })
    await client.expectNoFrame(entry => entry.opcode === 0x8, 25)
    const closeFrame = await client.nextFrame(entry => entry.opcode === 0x8, 1500)
    assert.equal(closeFrame.closeCode, 1001)
    await waitUntil(() => diagnosticEvents(bridge, 'ws-closed').length === 1, 1000, 'idle ws-closed')
    assert.ok(diagnosticEvents(bridge, 'ws-error').some(entry => entry.detail === 'heartbeat-timeout'))
  })

  it('ignores malformed frames without crashing and still serves new connections', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)

    client.sendClient({ type: 'ack', ids: 'not-an-array' })
    await client.expectNoFrame(() => true, 30)
    assert.ok(diagnosticEvents(bridge, 'ws-error').some(entry => entry.detail === 'invalid-ack'))

    client.sendClient({ type: 'result', id: 7, ok: true })
    const invalidResult = await client.nextFrame(entry => entry.value?.type === 'error')
    assert.equal(invalidResult.value.error, 'Invalid result frame')
    client.sendClient({ type: 'ping' })
    assert.deepEqual((await client.nextFrame(entry => entry.value?.type === 'pong')).value, { type: 'pong' })

    client.sendRawText('{not json')
    const closed = await client.nextFrame(entry => entry.opcode === 0x8)
    assert.equal(closed.closeCode, 1007)
    await waitUntil(() => diagnosticEvents(bridge, 'ws-closed').length === 1, 1000, 'invalid json close')

    const replacement = await openSocket(context, sessionToken)
    const pending = settle(bridge.request('tabs.list', {}))
    const command = await replacement.nextFrame(entry => entry.value?.type === 'command')
    replacement.sendClient({ type: 'result', id: command.value.command.id, ok: true, result: { ok: true } })
    await replacement.nextFrame(entry => entry.value?.type === 'result-accepted')
    assert.equal((await pending).ok, true)
  })

  it('keeps operation records across reconnect, clears them on disconnect, and clears diagnostics on close', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, { ackLeaseMs: 5000, pollWaitMs: 30, operationTimeoutMs: 3000 })
    const firstSession = await connect(context)
    const first = await roundTrip(context, bridge, firstSession, { params: { tabId: 1 }, result: { a: 1 } })
    const socket = await openSocket(context, firstSession)
    const pending = settle(bridge.request('tabs.list', { tabId: 2 }))
    const command = await socket.nextFrame(entry => entry.value?.type === 'command')

    const secondSession = await connect(context)
    const rejected = await pending
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.message, 'Chrome extension reconnected')
    const closed = await socket.nextFrame(entry => entry.opcode === 0x8)
    assert.equal(closed.closeCode, 1000)
    assert.equal((await call(context, 'poll', { body: { sessionToken: firstSession } })).status, 401)

    assert.equal(bridge.getOperation(first.id).state, 'completed')
    assert.deepEqual(bridge.getOperation(first.id).result, { a: 1 })
    const cancelled = bridge.getOperation(command.value.command.id)
    assert.equal(cancelled.found, true)
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.error.message, 'Chrome extension reconnected')

    const lateResult = await call(context, 'respond', {
      body: { sessionToken: secondSession, id: command.value.command.id, ok: true, result: { a: 2 } },
    })
    assert.deepEqual(lateResult.json, { ok: true, status: 'cached' })
    const recovered = bridge.getOperation(command.value.command.id)
    assert.equal(recovered.state, 'completed')
    assert.deepEqual(recovered.result, { a: 2 })
    const duplicate = await call(context, 'respond', {
      body: { sessionToken: secondSession, id: first.id, ok: true, result: { a: 3 } },
    })
    assert.deepEqual(duplicate.json, { ok: true, status: 'duplicate' })
    assert.deepEqual(bridge.getOperation(first.id).result, { a: 1 })

    const disconnected = await call(context, 'disconnect', { body: { sessionToken: secondSession } })
    assert.equal(disconnected.status, 200)
    assert.deepEqual(bridge.listOperations(), [])
    assert.equal(bridge.getOperation(first.id).found, false)
    assert.ok(diagnosticEvents(bridge, 'session-cleared').length >= 1)

    await bridge.close()
    assert.deepEqual(bridge.getDiagnostics(), [])
    assert.equal(bridge.getOperation(first.id).found, false)
  })

  it('clears operation records when the pairing code changes', async () => {
    const context = fakeContext()
    bridge = await createBridge(context)
    const sessionToken = await connect(context)
    const { id } = await roundTrip(context, bridge, sessionToken, { result: { ok: true } })
    assert.equal(bridge.getOperation(id).found, true)
    const [onRecordUpdated] = context.handlers.get('credentials/record-updated')
    onRecordUpdated(PAIRING_KEY)
    assert.deepEqual(bridge.listOperations(), [])
    assert.equal(bridge.getOperation(id).found, false)
    assert.equal((await call(context, 'poll', { body: { sessionToken } })).status, 401)
    assert.ok(diagnosticEvents(bridge, 'session-cleared').some(entry => entry.detail === 'Chrome browser pairing code changed'))
  })

  it('rejects pending requests, closes sockets, clears timers, and removes records on close', async () => {
    const context = fakeContext()
    bridge = await createBridge(context, {
      operationTimeoutMs: 5000, ackLeaseMs: 25, wsHeartbeatMs: 25, wsIdleMs: 60, pollWaitMs: 30,
    })
    const sessionToken = await connect(context)
    const client = await openSocket(context, sessionToken)
    const pending = settle(bridge.request('tabs.list', {}))
    const command = await client.nextFrame(entry => entry.value?.type === 'command')
    assert.equal(bridge.getOperation(command.value.command.id).state, 'running')

    await bridge.close()
    const outcome = await pending
    assert.equal(outcome.ok, false)
    assert.equal(outcome.error.message, 'Chrome browser provider unloaded')
    const closed = await client.nextFrame(entry => entry.opcode === 0x8, 500)
    assert.equal(closed.closeCode, 1000)
    assert.equal(client.socket.destroyed, true)
    assert.deepEqual(bridge.getDiagnostics(), [])
    assert.deepEqual(bridge.listOperations(), [])
    assert.equal(bridge.getOperation(command.value.command.id).found, false)
    assert.equal(context.routes.has('/dsh-browser-extension/poll'), false)
    assert.equal(context.upgradeRoutes.has(EXTENSION_SOCKET_PATH), false)
    const framesAfterClose = client.frames.length
    await delay(140)
    assert.equal(client.frames.length, framesAfterClose)
    await bridge.close()
  })
})
