import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  EXTENSION_SOCKET_PATH,
  connectExtensionSocket,
  extensionSocketUrl,
} from '../extension/extension-socket-client.js'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitUntil(predicate, description = 'condition', timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description)
    await delay(5)
  }
}

class FakeWebSocket {
  static instances = []

  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.closeCalls = []
    this.listeners = new Map()
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
    FakeWebSocket.instances.push(this)
  }

  addEventListener(type, handler) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(handler)
  }

  removeEventListener(type, handler) {
    this.listeners.get(type)?.delete(handler)
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('FakeWebSocket is not open')
    this.sent.push(data)
  }

  close(...args) {
    this.closeCalls.push(args)
    if (args.length > 0) {
      const [code, reason = ''] = args
      if (!(code === 1000 || (code >= 3000 && code <= 4999))) {
        throw new Error('Invalid WebSocket close code: ' + String(code))
      }
      if (Buffer.byteLength(String(reason), 'utf8') > 123) throw new Error('Close reason too long')
    }
    if (this.readyState === 0 || this.readyState === 1) this.readyState = 2
  }

  emit(type, event) {
    const property = this['on' + type]
    const listeners = [...(this.listeners.get(type) ?? [])]
    if (typeof property === 'function') property.call(this, event)
    for (const listener of listeners) listener.call(this, event)
  }

  open() {
    this.readyState = 1
    this.emit('open', { type: 'open' })
  }

  receiveRaw(data) {
    this.emit('message', { type: 'message', data })
  }

  receive(value) {
    this.receiveRaw(JSON.stringify(value))
  }

  serverClose(code = 1000, reason = '') {
    this.readyState = 3
    this.emit('close', { type: 'close', code, reason, wasClean: true })
  }

  serverError() {
    this.emit('error', { type: 'error' })
  }

  jsonSent() {
    return this.sent.map(text => JSON.parse(text))
  }
}

function useFakeWebSocket(t) {
  FakeWebSocket.instances.length = 0
  t.after(() => {
    for (const fake of FakeWebSocket.instances) {
      if (fake.readyState === 3) continue
      try {
        fake.readyState = 3
        fake.emit('close', { type: 'close', code: 1000, reason: 'test cleanup', wasClean: true })
      } catch {}
    }
  })
}

function startConnect(t, options = {}) {
  useFakeWebSocket(t)
  const promise = connectExtensionSocket({
    origin: 'http://127.0.0.1:3080',
    sessionToken: 'session-token',
    WebSocketImpl: FakeWebSocket,
    timeoutMs: 5000,
    heartbeatMs: 60_000,
    ...options,
  })
  promise.catch(() => {})
  const fake = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  return { promise, fake }
}

async function openConnection(t, options = {}) {
  const { promise, fake } = startConnect(t, options)
  fake.open()
  fake.receive({ type: 'ready', protocol: 2 })
  const peer = await promise
  return { peer, fake }
}

describe('extension-socket-client exports and URL', () => {
  it('exposes the path and maps http(s) origins to ws(s) URLs', () => {
    assert.equal(EXTENSION_SOCKET_PATH, '/dsh-browser-extension/socket')
    assert.equal(typeof connectExtensionSocket, 'function')
    assert.equal(typeof extensionSocketUrl, 'function')
    assert.equal(extensionSocketUrl('http://127.0.0.1:3080'), 'ws://127.0.0.1:3080' + EXTENSION_SOCKET_PATH)
    assert.equal(extensionSocketUrl('http://127.0.0.1:3080/'), 'ws://127.0.0.1:3080' + EXTENSION_SOCKET_PATH)
    assert.equal(extensionSocketUrl('https://dsh.example.com'), 'wss://dsh.example.com' + EXTENSION_SOCKET_PATH)
    assert.equal(extensionSocketUrl(' https://dsh.example.com:8443/base?x=1 '), 'wss://dsh.example.com:8443' + EXTENSION_SOCKET_PATH)
    assert.equal(extensionSocketUrl('http://[::1]:3080'), 'ws://[::1]:3080' + EXTENSION_SOCKET_PATH)
    assert.equal(extensionSocketUrl('http://user:pass@127.0.0.1:3080'), 'ws://127.0.0.1:3080' + EXTENSION_SOCKET_PATH)
  })

  it('throws on invalid or non-http(s) origins', () => {
    for (const value of ['', 'not-a-url', 'ws://127.0.0.1:3080', 'wss://example.test', 'ftp://example.test', 'http://', null, undefined]) {
      assert.throws(() => extensionSocketUrl(value), undefined, 'origin ' + String(value))
    }
  })
})

describe('connectExtensionSocket handshake', () => {
  it('opens, authenticates, and resolves only after a protocol 2 ready frame', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { onClose: info => closes.push(info) })
    assert.equal(fake.url, 'ws://127.0.0.1:3080' + EXTENSION_SOCKET_PATH)
    assert.equal(fake.sent.length, 0)
    fake.open()
    assert.deepEqual(fake.jsonSent(), [{ type: 'authenticate', protocol: 2, sessionToken: 'session-token' }])

    let resolved = false
    const settled = promise.then(peer => {
      resolved = true
      return peer
    })
    await delay(15)
    assert.equal(resolved, false)
    fake.receive({ type: 'ready', protocol: 2 })
    const peer = await settled
    assert.equal(resolved, true)
    assert.equal(peer.isReady(), true)
    assert.equal(closes.length, 0)
    assert.equal(peer.sendJson({ type: 'ack', ids: ['op-1'] }), true)
    assert.deepEqual(fake.jsonSent().at(-1), { type: 'ack', ids: ['op-1'] })

    peer.close(1000, 'done')
    assert.equal(peer.isReady(), false)
    assert.equal(peer.sendJson({ late: true }), false)
    assert.deepEqual(fake.closeCalls[0], [1000, 'done'])
    fake.serverClose(1000, 'done')
    await waitUntil(() => closes.length === 1, 'onClose')
    assert.deepEqual(closes[0], { code: 1000, reason: 'done', wasReady: true })
  })

  it('rejects a ready frame whose protocol is not 2', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { onClose: info => closes.push(info) })
    fake.open()
    fake.receive({ type: 'ready', protocol: 1 })
    await assert.rejects(promise, /Unsupported WebSocket protocol 1; expected 2/u)
    assert.equal(fake.closeCalls.length, 1)
    assert.deepEqual(closes, [{ code: 1002, reason: 'unsupported protocol', wasReady: false }])
    await delay(15)
    assert.equal(closes.length, 1)
  })

  it('rejects and closes when the host sends an error frame before ready', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { onClose: info => closes.push(info) })
    fake.open()
    fake.receive({ type: 'error', error: 'Invalid session token' })
    await assert.rejects(promise, /Invalid session token/u)
    assert.deepEqual(fake.closeCalls, [[]])
    assert.deepEqual(closes, [{ code: 1008, reason: 'Invalid session token', wasReady: false }])
    await delay(15)
    assert.equal(closes.length, 1)
  })

  it('rejects a close before ready and clears the ready timeout', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { timeoutMs: 25, onClose: info => closes.push(info) })
    fake.open()
    fake.serverClose(1001, 'going away')
    await assert.rejects(promise, /closed before ready \(code 1001: going away\)/u)
    assert.deepEqual(closes, [{ code: 1001, reason: 'going away', wasReady: false }])
    await delay(45)
    assert.equal(closes.length, 1, 'ready timeout must not fire after close')
    assert.equal(fake.closeCalls.length, 0)
  })

  it('rejects on a socket error before ready, closes the socket and notifies once', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { timeoutMs: 25, onClose: info => closes.push(info) })
    fake.serverError()
    await assert.rejects(promise, /WebSocket connection failed before ready/u)
    assert.deepEqual(fake.closeCalls, [[]])
    assert.deepEqual(closes, [{ code: 1006, reason: 'WebSocket error', wasReady: false }])
    await delay(45)
    assert.equal(closes.length, 1, 'ready timeout must not fire after error')
    assert.equal(fake.closeCalls.length, 1)
  })

  it('rejects with a timeout, closes the socket and notifies once', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { timeoutMs: 20, onClose: info => closes.push(info) })
    await assert.rejects(promise, /timed out after 20 ms/u)
    assert.deepEqual(fake.closeCalls, [[]])
    assert.deepEqual(closes, [{ code: 1006, reason: 'timeout', wasReady: false }])
    await delay(40)
    assert.equal(closes.length, 1)
    assert.equal(fake.closeCalls.length, 1)
  })

  it('does not time out after ready', async t => {
    const closes = []
    const { promise, fake } = startConnect(t, { timeoutMs: 25, onClose: info => closes.push(info) })
    fake.open()
    fake.receive({ type: 'ready', protocol: 2 })
    const peer = await promise
    await delay(45)
    assert.equal(peer.isReady(), true)
    assert.equal(fake.closeCalls.length, 0)
    assert.equal(closes.length, 0)
    fake.serverClose(1000, '')
    await delay(10)
  })

  it('rejects invalid origins, missing WebSocket implementations and constructors that throw', async t => {
    useFakeWebSocket(t)
    await assert.rejects(
      connectExtensionSocket({ origin: 'ftp://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: FakeWebSocket }),
      /http:\/\/ or https:\/\//u,
    )
    assert.equal(FakeWebSocket.instances.length, 0)
    await assert.rejects(
      connectExtensionSocket({ origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: null }),
      /WebSocket is not available/u,
    )
    await assert.rejects(
      connectExtensionSocket({ origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: {} }),
      /WebSocket is not available/u,
    )
    class ThrowingWebSocket {
      constructor() {
        throw new Error('ctor boom')
      }
    }
    await assert.rejects(
      connectExtensionSocket({ origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: ThrowingWebSocket }),
      /ctor boom/u,
    )
  })

  it('rejects invalid or unexpected frames before ready', async t => {
    const cases = [
      {
        name: 'invalid JSON',
        deliver: fake => fake.receiveRaw('{bad json'),
        code: 1007,
        pattern: /Invalid JSON frame before WebSocket ready/u,
      },
      {
        name: 'binary data',
        deliver: fake => fake.receiveRaw(Buffer.from('x', 'utf8')),
        code: 1002,
        pattern: /binary WebSocket frame before ready/u,
      },
      {
        name: 'non-object JSON',
        deliver: fake => fake.receiveRaw(JSON.stringify('hello')),
        code: 1007,
        pattern: /Invalid WebSocket frame before ready/u,
      },
      {
        name: 'unexpected command frame',
        deliver: fake => fake.receive({ type: 'command', command: { id: 'op-1' } }),
        code: 1002,
        pattern: /Unexpected WebSocket frame before ready: command/u,
      },
    ]
    for (const testCase of cases) {
      const closes = []
      const { promise, fake } = startConnect(t, { timeoutMs: 500, onClose: info => closes.push(info) })
      fake.open()
      testCase.deliver(fake)
      await assert.rejects(promise, testCase.pattern, testCase.name)
      assert.equal(fake.closeCalls.length, 1, testCase.name)
      assert.equal(closes.length, 1, testCase.name)
      assert.equal(closes[0].code, testCase.code, testCase.name)
      assert.equal(closes[0].wasReady, false, testCase.name)
      await delay(5)
    }
  })
})

describe('connectExtensionSocket messaging', () => {
  it('dispatches command, cancel, result-accepted and error frames after ready', async t => {
    const received = []
    const { fake } = await openConnection(t, { onMessage: frame => received.push(frame) })
    const frames = [
      { type: 'command', command: { id: 'op-1', method: 'tabs.list', params: {}, timeoutMs: 1000 } },
      { type: 'cancel', ids: ['op-1'] },
      { type: 'result-accepted', id: 'op-1', status: 'resolved' },
      { type: 'error', error: 'late result rejected' },
    ]
    for (const frame of frames) fake.receive(frame)
    await waitUntil(() => received.length === frames.length, 'dispatched frames')
    assert.deepEqual(received, frames)
    fake.serverClose(1000, '')
  })

  it('auto-replies to host ping with pong and never dispatches ping, pong or ready', async t => {
    const received = []
    const { promise, fake } = startConnect(t, { onMessage: frame => received.push(frame) })
    fake.open()
    fake.receive({ type: 'ping' })
    assert.deepEqual(fake.jsonSent(), [
      { type: 'authenticate', protocol: 2, sessionToken: 'session-token' },
      { type: 'pong' },
    ])
    fake.receive({ type: 'ready', protocol: 2 })
    const peer = await promise
    fake.receive({ type: 'ping' })
    await waitUntil(() => fake.jsonSent().filter(frame => frame.type === 'pong').length === 2, 'pong after ready')
    fake.receive({ type: 'pong' })
    fake.receive({ type: 'ready', protocol: 2 })
    assert.equal(received.length, 0)
    assert.equal(peer.isReady(), true)
    fake.serverClose(1000, '')
  })

  it('survives synchronous and asynchronous onMessage exceptions', async t => {
    const goodIds = []
    let calls = 0
    const { peer, fake } = await openConnection(t, {
      onMessage: frame => {
        calls += 1
        if (frame.type === 'command' && frame.command.id === 'sync-bad') throw new Error('sync boom')
        if (frame.type === 'command' && frame.command.id === 'async-bad') return Promise.reject(new Error('async boom'))
        if (frame.type === 'command') goodIds.push(frame.command.id)
      },
    })
    fake.receive({ type: 'command', command: { id: 'sync-bad' } })
    fake.receive({ type: 'command', command: { id: 'async-bad' } })
    fake.receive({ type: 'command', command: { id: 'good' } })
    await waitUntil(() => calls === 3 && goodIds.length === 1, 'third command')
    assert.deepEqual(goodIds, ['good'])
    await delay(10)
    assert.equal(peer.isReady(), true)
    fake.serverClose(1000, '')
  })

  it('ignores malformed frames after ready and keeps dispatching', async t => {
    const received = []
    const { peer, fake } = await openConnection(t, { onMessage: frame => received.push(frame) })
    fake.receiveRaw('{not json')
    fake.receiveRaw(Buffer.from('{}', 'utf8'))
    fake.receiveRaw(JSON.stringify('just a string'))
    fake.receiveRaw(JSON.stringify([]))
    assert.equal(received.length, 0)
    assert.equal(peer.isReady(), true)
    fake.receive({ type: 'command', command: { id: 'after-bad' } })
    await waitUntil(() => received.length === 1, 'dispatch after malformed frames')
    assert.deepEqual(received[0], { type: 'command', command: { id: 'after-bad' } })
    fake.serverClose(1000, '')
  })
})

describe('connectExtensionSocket heartbeat and close', () => {
  it('sends heartbeat pings before close and stops them afterwards', async t => {
    const closes = []
    const received = []
    const { promise, fake } = startConnect(t, {
      timeoutMs: 5000,
      heartbeatMs: 10,
      onMessage: frame => received.push(frame),
      onClose: info => closes.push(info),
    })
    fake.open()
    fake.receive({ type: 'ready', protocol: 2 })
    const peer = await promise
    const pings = () => fake.jsonSent().filter(frame => frame.type === 'ping').length
    await waitUntil(() => pings() >= 2, 'heartbeat pings')
    assert.equal(received.length, 0)
    assert.equal(peer.isReady(), true)

    peer.close(1000, 'bye')
    assert.equal(peer.isReady(), false)
    const sentAtClose = fake.sent.length
    await delay(35)
    assert.equal(fake.sent.length, sentAtClose, 'heartbeat must stop after peer.close')
    fake.serverClose(1000, 'bye')
    await waitUntil(() => closes.length === 1, 'onClose')
    assert.deepEqual(closes[0], { code: 1000, reason: 'bye', wasReady: true })
    const sentAfterClose = fake.sent.length
    await delay(35)
    assert.equal(fake.sent.length, sentAfterClose, 'heartbeat must stop after close event')
  })

  it('peer.close forwards code and reason, falls back for browser-invalid codes, and defaults to no code', async t => {
    const closes = []
    const { peer, fake } = await openConnection(t, { onClose: info => closes.push(info) })
    peer.close(1008, 'policy violation')
    assert.equal(fake.closeCalls.length, 2)
    assert.deepEqual(fake.closeCalls[0], [1008, 'policy violation'])
    assert.deepEqual(fake.closeCalls[1], [])
    assert.equal(closes.length, 0, 'onClose waits for the close event')
    fake.serverClose(1000, '')
    await waitUntil(() => closes.length === 1, 'onClose')
    assert.equal(closes[0].wasReady, true)
    assert.equal(closes[0].code, 1000)

    const second = await openConnection(t, { onClose: info => closes.push(info) })
    second.peer.close()
    assert.deepEqual(second.fake.closeCalls[0], [])
    second.fake.serverClose(1005, '')
    await waitUntil(() => closes.length === 2, 'second onClose')
    assert.deepEqual(closes[1], { code: 1005, reason: '', wasReady: true })
  })

  it('peer.sendJson returns false for unserializable values, send errors and after close', async t => {
    const { peer, fake } = await openConnection(t)
    const circular = {}
    circular.self = circular
    assert.equal(peer.sendJson(circular), false)
    assert.equal(peer.sendJson(undefined), false)
    fake.send = () => {
      throw new Error('send failed')
    }
    assert.equal(peer.sendJson({ ok: true }), false)
    assert.equal(peer.isReady(), true)
    fake.serverClose(1000, '')
    await delay(10)
    assert.equal(peer.sendJson({ late: true }), false)
    assert.equal(peer.isReady(), false)
    assert.equal(peer.sendJson({ still: 'closed' }), false)
  })

  it('fires onClose once for error and following close, swallowing onClose exceptions', async t => {
    const closes = []
    let first = true
    const { peer, fake } = await openConnection(t, {
      heartbeatMs: 10,
      onClose: info => {
        closes.push(info)
        if (first) {
          first = false
          throw new Error('onClose boom')
        }
      },
    })
    assert.equal(peer.isReady(), true)
    fake.serverError()
    await waitUntil(() => closes.length === 1, 'error onClose')
    assert.deepEqual(closes[0], { code: 1006, reason: 'WebSocket error', wasReady: true })
    assert.equal(fake.closeCalls.length, 1)
    const sentAfterError = fake.sent.length
    fake.serverClose(1000, '')
    await delay(35)
    assert.equal(closes.length, 1)
    assert.equal(fake.sent.length, sentAfterError, 'heartbeat must stop after error')
    assert.equal(peer.isReady(), false)
  })

  it('works with a property-only WebSocket implementation', async t => {
    let socket
    const closes = []
    class PropertyOnlySocket {
      constructor(url) {
        this.url = url
        this.readyState = 0
        this.sent = []
        this.closeCalls = []
        socket = this
      }

      send(data) {
        if (this.readyState !== 1) throw new Error('not open')
        this.sent.push(data)
      }

      close(...args) {
        this.closeCalls.push(args)
        this.readyState = 2
      }

      open() {
        this.readyState = 1
        this.onopen?.({ type: 'open' })
      }

      message(data) {
        this.onmessage?.({ type: 'message', data })
      }

      closeEvent(code, reason) {
        this.readyState = 3
        this.onclose?.({ type: 'close', code, reason })
      }
    }
    const promise = connectExtensionSocket({
      origin: 'http://127.0.0.1:3080',
      sessionToken: 'tok',
      WebSocketImpl: PropertyOnlySocket,
      timeoutMs: 500,
      heartbeatMs: 60_000,
      onClose: info => closes.push(info),
    })
    socket.open()
    assert.deepEqual(socket.sent.map(text => JSON.parse(text)), [{ type: 'authenticate', protocol: 2, sessionToken: 'tok' }])
    socket.message(JSON.stringify({ type: 'ready', protocol: 2 }))
    const peer = await promise
    assert.equal(peer.isReady(), true)
    socket.message(JSON.stringify({ type: 'ping' }))
    assert.deepEqual(JSON.parse(socket.sent.at(-1)), { type: 'pong' })
    socket.closeEvent(1000, 'done')
    await delay(10)
    assert.deepEqual(closes, [{ code: 1000, reason: 'done', wasReady: true }])
    assert.equal(peer.isReady(), false)
  })
})
