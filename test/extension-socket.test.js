import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import net from 'node:net'
import { describe, it } from 'node:test'
import {
  EXTENSION_SOCKET_PATH,
  MAX_SOCKET_MESSAGE_BYTES,
  acceptExtensionSocket,
  rejectExtensionSocketUpgrade,
} from '../lib/extension-socket.js'

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitUntil(predicate, description = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description)
    await delay(5)
  }
}

function parseResponseHead(raw) {
  const lines = raw.split('\r\n')
  const match = /^HTTP\/1\.1 (\d{3}) ?(.*)$/u.exec(lines[0] ?? '')
  const headers = {}
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
  }
  return {
    status: match ? Number(match[1]) : 0,
    statusText: match ? match[2] : '',
    headers,
    raw,
  }
}

class TestClient {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.frames = []
    this.waiters = new Set()
    this.header = null
    this.closed = false
    socket.on('data', chunk => this.receive(chunk))
    socket.on('close', () => {
      this.closed = true
      this.wake()
    })
    socket.on('end', () => {
      this.closed = true
      this.wake()
    })
  }

  receive(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    if (this.header === null) {
      const index = this.buffer.indexOf('\r\n\r\n')
      if (index !== -1) {
        this.header = parseResponseHead(this.buffer.subarray(0, index).toString('utf8'))
        this.buffer = this.buffer.subarray(index + 4)
      }
    }
    if (this.header !== null && this.header.status === 101) this.drainFrames()
    this.wake()
  }

  drainFrames() {
    for (;;) {
      if (this.buffer.length < 2) return
      const first = this.buffer[0]
      const second = this.buffer[1]
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        length = Number(this.buffer.readBigUInt64BE(2))
        offset = 10
      }
      if (this.buffer.length < offset + length) return
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length))
      this.frames.push({
        fin: (first & 0x80) !== 0,
        rsv: first & 0x70,
        opcode: first & 0x0f,
        masked: (second & 0x80) !== 0,
        payload,
      })
      this.buffer = this.buffer.subarray(offset + length)
    }
  }

  wake() {
    for (const waiter of [...this.waiters]) waiter()
  }

  async waitFor(predicate, description, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (predicate()) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out waiting for ' + description + ' (closed=' + this.closed + ')')
      await new Promise(resolve => {
        const done = () => {
          this.waiters.delete(done)
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(done, remaining)
        this.waiters.add(done)
      })
    }
  }

  async waitHeader(timeoutMs = 3000) {
    await this.waitFor(() => this.header !== null || this.closed, 'HTTP response header', timeoutMs)
    if (this.header === null) throw new Error('Socket closed before HTTP response: ' + this.buffer.toString('utf8'))
    return this.header
  }

  async waitClosed(timeoutMs = 3000) {
    await this.waitFor(() => this.closed, 'socket close', timeoutMs)
  }

  async nextFrame(predicate = () => true, timeoutMs = 3000) {
    let found
    await this.waitFor(() => {
      const index = this.frames.findIndex(predicate)
      if (index === -1) return false
      found = this.frames.splice(index, 1)[0]
      return true
    }, 'WebSocket frame', timeoutMs)
    return found
  }

  bodyText() {
    return this.buffer.toString('utf8')
  }

  close() {
    try { this.socket.destroy() } catch {}
  }
}

function connectSocket(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1')
    let connected = false
    socket.once('connect', () => {
      connected = true
      resolve(socket)
    })
    socket.once('error', error => {
      if (!connected) reject(error)
    })
    socket.on('error', () => {})
  })
}

function upgradeRequest({
  key = randomBytes(16).toString('base64'),
  path = EXTENSION_SOCKET_PATH,
  method = 'GET',
  headers = {},
} = {}) {
  const merged = {
    Host: '127.0.0.1',
    Upgrade: 'websocket',
    Connection: 'Upgrade',
    'Sec-WebSocket-Key': key,
    'Sec-WebSocket-Version': '13',
    ...headers,
  }
  const lines = [method + ' ' + path + ' HTTP/1.1']
  for (const [name, value] of Object.entries(merged)) {
    if (value === null || value === undefined) continue
    lines.push(name + ': ' + value)
  }
  return { text: lines.join('\r\n') + '\r\n\r\n', key }
}

function encodeClientFrame({
  fin = true,
  opcode = 1,
  payload = Buffer.alloc(0),
  masked = true,
  mask = randomBytes(4),
  rsv = 0,
} = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const length = data.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = (fin ? 0x80 : 0) | (rsv & 0x70) | (opcode & 0x0f)
  if (!masked) return Buffer.concat([header, data])
  header[1] |= 0x80
  const encoded = Buffer.allocUnsafe(length)
  for (let index = 0; index < length; index += 1) encoded[index] = data[index] ^ mask[index & 3]
  return Buffer.concat([header, mask, encoded])
}

function nonMinimalLengthFrame() {
  const mask = Buffer.alloc(4, 1)
  const data = Buffer.from('hello', 'utf8')
  const payload = Buffer.allocUnsafe(data.length)
  for (let index = 0; index < data.length; index += 1) payload[index] = data[index] ^ mask[index & 3]
  return Buffer.concat([Buffer.from([0x81, 0x80 | 126, 0x00, 0x05]), mask, payload])
}

async function startTestServer(t, options = {}) {
  const messages = []
  const closes = []
  const peers = []
  const handshakeErrors = []
  const sockets = new Set()
  const server = http.createServer((request, response) => {
    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end('not found')
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {})
    if (typeof options.upgrade === 'function') {
      options.upgrade(request, socket, head)
      return
    }
    try {
      const peer = acceptExtensionSocket(request, socket, head, {
        ...(options.maxMessageBytes === undefined ? {} : { maxMessageBytes: options.maxMessageBytes }),
        onMessage: value => {
          messages.push(value)
          options.onMessage?.(value)
        },
        onClose: info => {
          closes.push(info)
          options.onClose?.(info)
        },
      })
      peers.push(peer)
    } catch (error) {
      handshakeErrors.push(error)
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    server.closeAllConnections?.()
    await new Promise(resolve => server.close(() => resolve()))
  })
  return {
    server,
    messages,
    closes,
    peers,
    handshakeErrors,
    get port() {
      return server.address().port
    },
  }
}

async function openRawClient(t, port, data) {
  const socket = await connectSocket(port)
  const client = new TestClient(socket)
  t.after(() => client.close())
  socket.write(data)
  return { client, socket }
}

async function openClient(t, port, requestOptions = {}) {
  const { text, key } = upgradeRequest(requestOptions)
  const opened = await openRawClient(t, port, text)
  return { ...opened, key }
}

async function openPeer(t, srv, requestOptions = {}) {
  const before = srv.peers.length
  const opened = await openClient(t, srv.port, requestOptions)
  const header = await opened.client.waitHeader()
  assert.equal(header.status, 101)
  await waitUntil(() => srv.peers.length > before, 'accepted peer')
  return { ...opened, header, peer: srv.peers[before] }
}

async function readCloseFrame(client) {
  const frame = await client.nextFrame(f => f.opcode === 8)
  assert.equal(frame.masked, false, 'server frames must be unmasked')
  assert.equal(frame.fin, true, 'close frame must be final')
  const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1005
  const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : ''
  return { frame, code, reason }
}

describe('extension-socket exports', () => {
  it('exposes the contract constants and helpers', () => {
    assert.equal(EXTENSION_SOCKET_PATH, '/dsh-browser-extension/socket')
    assert.equal(MAX_SOCKET_MESSAGE_BYTES, 21 * 1024 * 1024)
    assert.equal(typeof acceptExtensionSocket, 'function')
    assert.equal(typeof rejectExtensionSocketUpgrade, 'function')
  })
})

describe('extension-socket handshake', () => {
  it('accepts a valid upgrade and returns an open peer', async t => {
    const srv = await startTestServer(t)
    const key = randomBytes(16).toString('base64')
    const { header, peer } = await openPeer(t, srv, { key })
    assert.equal(header.status, 101)
    assert.equal(header.statusText, 'Switching Protocols')
    assert.equal(header.headers.upgrade.toLowerCase(), 'websocket')
    assert.equal(header.headers.connection.toLowerCase(), 'upgrade')
    const expected = createHash('sha1').update(key + WEBSOCKET_GUID).digest('base64')
    assert.equal(header.headers['sec-websocket-accept'], expected)
    assert.equal(peer.isOpen(), true)
    assert.equal(typeof peer.sendJson, 'function')
    assert.equal(typeof peer.close, 'function')
    assert.equal(srv.handshakeErrors.length, 0)
  })

  it('accepts header names and token lists case-insensitively', async t => {
    const srv = await startTestServer(t)
    const { header, peer } = await openPeer(t, srv, {
      headers: { Upgrade: 'WebSocket', Connection: 'keep-alive, Upgrade' },
    })
    assert.equal(header.status, 101)
    assert.equal(peer.isOpen(), true)
  })

  it('rejects malformed upgrade requests with HTTP 400, closes and throws', async t => {
    const srv = await startTestServer(t)
    const cases = [
      { name: 'non-GET method', options: { method: 'POST' }, pattern: /GET/u },
      { name: 'wrong Upgrade', options: { headers: { Upgrade: 'h2c' } }, pattern: /Upgrade/u },
      { name: 'wrong version', options: { headers: { 'Sec-WebSocket-Version': '12' } }, pattern: /Version/u },
      { name: 'missing key', options: { headers: { 'Sec-WebSocket-Key': null } }, pattern: /Sec-WebSocket-Key/u },
      { name: 'short key', options: { headers: { 'Sec-WebSocket-Key': Buffer.alloc(15).toString('base64') } }, pattern: /Sec-WebSocket-Key/u },
      { name: 'non-base64 key', options: { headers: { 'Sec-WebSocket-Key': 'not a valid key!!!!!!!!' } }, pattern: /Sec-WebSocket-Key/u },
    ]
    for (const testCase of cases) {
      const errorsBefore = srv.handshakeErrors.length
      const { client } = await openClient(t, srv.port, testCase.options)
      const header = await client.waitHeader()
      assert.equal(header.status, 400, testCase.name)
      assert.match(header.statusText, /Bad Request/u, testCase.name)
      await client.waitClosed()
      assert.match(client.bodyText(), testCase.pattern, testCase.name)
      await waitUntil(() => srv.handshakeErrors.length > errorsBefore, testCase.name + ' throw')
      assert.match(srv.handshakeErrors[errorsBefore].message, testCase.pattern, testCase.name)
    }
    assert.equal(srv.peers.length, 0)
    assert.equal(srv.closes.length, 0, 'onClose must not fire for a refused handshake')
  })

  it('rejects requests lacking Upgrade or Connection headers', () => {
    const key = randomBytes(16).toString('base64')
    const cases = [
      {
        name: 'missing Upgrade',
        headers: { Connection: 'Upgrade', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
        pattern: /Upgrade/u,
      },
      {
        name: 'missing Connection token',
        headers: { Upgrade: 'websocket', Connection: 'keep-alive', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
        pattern: /Connection/u,
      },
    ]
    for (const testCase of cases) {
      const written = []
      let destroyed = 0
      const socket = {
        write(data) {
          written.push(Buffer.from(data))
        },
        end() {},
        destroy() {
          destroyed += 1
        },
      }
      const request = { method: 'GET', headers: testCase.headers }
      assert.throws(
        () => acceptExtensionSocket(request, socket, Buffer.alloc(0), {}),
        testCase.pattern,
        testCase.name,
      )
      assert.match(Buffer.concat(written).toString('utf8'), /^HTTP\/1\.1 400 Bad Request\r\n/u, testCase.name)
      assert.equal(destroyed, 1, testCase.name)
    }
  })

  it('refuses upgrades through rejectExtensionSocketUpgrade with an HTTP error', async t => {
    const srv = await startTestServer(t, {
      upgrade: (_request, socket) => {
        rejectExtensionSocketUpgrade(socket, 403, 'Forbidden extension origin')
      },
    })
    const { client } = await openClient(t, srv.port)
    const header = await client.waitHeader()
    assert.equal(header.status, 403)
    assert.equal(header.headers.connection, 'close')
    assert.equal(header.headers['content-type'], 'text/plain; charset=utf-8')
    assert.equal(Number(header.headers['content-length']), Buffer.byteLength('Forbidden extension origin'))
    await client.waitClosed()
    assert.equal(client.bodyText(), 'Forbidden extension origin')
  })

  it('writes an error response and destroys bare sockets without throwing', () => {
    const writes = []
    let destroyed = 0
    const socket = {
      write(data) {
        writes.push(Buffer.from(data))
      },
      destroy() {
        destroyed += 1
      },
    }
    rejectExtensionSocketUpgrade(socket, 403, 'Nope')
    const response = Buffer.concat(writes).toString('utf8')
    assert.match(response, /^HTTP\/1\.1 403 Forbidden\r\n/u)
    assert.match(response, /\r\nConnection: close\r\n/u)
    assert.match(response, /\r\n\r\nNope$/u)
    assert.equal(destroyed, 1)

    const streamWrites = []
    let streamEnded = 0
    let streamDestroyed = 0
    const streamSocket = {
      write(data) {
        streamWrites.push(Buffer.from(data))
      },
      end() {
        streamEnded += 1
      },
      destroy() {
        streamDestroyed += 1
      },
      on() {},
      removeListener() {},
    }
    rejectExtensionSocketUpgrade(streamSocket, 400, 'Bad handshake')
    assert.match(Buffer.concat(streamWrites).toString('utf8'), /^HTTP\/1\.1 400 Bad Request\r\n/u)
    assert.equal(streamEnded, 1)
    assert.equal(streamDestroyed, 1)

    const dead = {
      destroyed: true,
      write() {
        throw new Error('must not write')
      },
      destroy() {
        throw new Error('must not destroy')
      },
    }
    assert.doesNotThrow(() => rejectExtensionSocketUpgrade(dead, 500, 'ignored'))
  })
})

describe('extension-socket frames', () => {
  it('round-trips JSON text and sends unmasked server frames', async t => {
    const srv = await startTestServer(t)
    const { client, socket, peer } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ opcode: 1, payload: JSON.stringify({ type: 'ack', ids: ['a'] }) }))
    await waitUntil(() => srv.messages.length === 1, 'onMessage')
    assert.deepEqual(srv.messages[0], { type: 'ack', ids: ['a'] })
    assert.equal(peer.sendJson({ type: 'ready', protocol: 2, note: 'héllo 🚀' }), true)
    const frame = await client.nextFrame(f => f.opcode === 1)
    assert.equal(frame.masked, false)
    assert.equal(frame.fin, true)
    assert.equal(frame.rsv, 0)
    assert.deepEqual(JSON.parse(frame.payload.toString('utf8')), { type: 'ready', protocol: 2, note: 'héllo 🚀' })
    assert.equal(peer.isOpen(), true)
  })

  it('handles multiple frames in one chunk and partial frames across chunks', async t => {
    const srv = await startTestServer(t)
    const { socket } = await openPeer(t, srv)
    socket.write(Buffer.concat([
      encodeClientFrame({ payload: '{"n":1}' }),
      encodeClientFrame({ payload: '{"n":2}' }),
    ]))
    await waitUntil(() => srv.messages.length === 2, 'two messages')
    assert.deepEqual(srv.messages, [{ n: 1 }, { n: 2 }])

    const third = encodeClientFrame({ payload: '{"n":3,"text":"partial"}' })
    socket.write(third.subarray(0, 1))
    await delay(15)
    socket.write(third.subarray(1, 7))
    await delay(15)
    assert.equal(srv.messages.length, 2)
    socket.write(third.subarray(7))
    await waitUntil(() => srv.messages.length === 3, 'partial message')
    assert.deepEqual(srv.messages[2], { n: 3, text: 'partial' })
  })

  it('processes complete frames delivered in the upgrade head bytes', async t => {
    const srv = await startTestServer(t)
    const { text } = upgradeRequest({})
    const frame = encodeClientFrame({ payload: JSON.stringify({ from: 'head' }) })
    const { client } = await openRawClient(t, srv.port, Buffer.concat([Buffer.from(text, 'utf8'), frame]))
    const header = await client.waitHeader()
    assert.equal(header.status, 101)
    await waitUntil(() => srv.messages.length === 1, 'head message')
    assert.deepEqual(srv.messages[0], { from: 'head' })
    assert.equal(srv.peers.length, 1)
    assert.equal(srv.peers[0].isOpen(), true)
  })

  it('buffers a partial frame from the upgrade head and completes it later', async t => {
    const srv = await startTestServer(t)
    const { text } = upgradeRequest({})
    const frame = encodeClientFrame({ payload: JSON.stringify({ from: 'head-partial' }) })
    const { client, socket } = await openRawClient(t, srv.port, Buffer.concat([Buffer.from(text, 'utf8'), frame.subarray(0, 4)]))
    const header = await client.waitHeader()
    assert.equal(header.status, 101)
    await delay(15)
    assert.equal(srv.messages.length, 0)
    socket.write(frame.subarray(4))
    await waitUntil(() => srv.messages.length === 1, 'head partial message')
    assert.deepEqual(srv.messages[0], { from: 'head-partial' })
  })

  it('answers masked ping with unmasked pong and ignores pong', async t => {
    const srv = await startTestServer(t)
    const { client, socket, peer } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ opcode: 9, payload: Buffer.from('hello', 'utf8') }))
    const pong = await client.nextFrame(f => f.opcode === 10)
    assert.equal(pong.masked, false)
    assert.equal(pong.fin, true)
    assert.equal(pong.payload.toString('utf8'), 'hello')
    assert.equal(srv.messages.length, 0)

    socket.write(encodeClientFrame({ opcode: 10, payload: Buffer.from('ignored', 'utf8') }))
    socket.write(encodeClientFrame({ payload: JSON.stringify({ still: 'open' }) }))
    await waitUntil(() => srv.messages.length === 1, 'message after pong')
    assert.deepEqual(srv.messages[0], { still: 'open' })
    assert.equal(peer.isOpen(), true)
  })

  it('reassembles fragmented text across frames and UTF-8 boundaries', async t => {
    const srv = await startTestServer(t)
    const { client, socket, peer } = await openPeer(t, srv)
    const payload = Buffer.from(JSON.stringify({ text: 'héllo 🚀', n: 7 }), 'utf8')
    const cuts = [
      payload.indexOf(Buffer.from('é', 'utf8')) + 1,
      payload.indexOf(Buffer.from('🚀', 'utf8')) + 2,
      payload.length - 3,
    ]
    const parts = []
    let start = 0
    for (const cut of [...cuts, payload.length]) {
      parts.push(payload.subarray(start, cut))
      start = cut
    }
    assert.equal(parts.length, 4)
    socket.write(encodeClientFrame({ opcode: 1, fin: false, payload: parts[0] }))
    socket.write(encodeClientFrame({ opcode: 0, fin: false, payload: parts[1] }))
    socket.write(encodeClientFrame({ opcode: 9, payload: Buffer.from('between', 'utf8') }))
    const pong = await client.nextFrame(f => f.opcode === 10)
    assert.equal(pong.payload.toString('utf8'), 'between')
    assert.equal(srv.messages.length, 0)

    socket.write(encodeClientFrame({ opcode: 0, fin: false, payload: parts[2] }))
    socket.write(encodeClientFrame({ opcode: 0, fin: true, payload: parts[3] }))
    await waitUntil(() => srv.messages.length === 1, 'fragmented message')
    assert.deepEqual(srv.messages[0], { text: 'héllo 🚀', n: 7 })
    assert.equal(peer.isOpen(), true)
  })

  it('keeps processing after an onMessage exception', async t => {
    const srv = await startTestServer(t, {
      onMessage: value => {
        if (value && value.bad) throw new Error('boom')
      },
    })
    const { socket, peer } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ payload: '{"bad":true}' }))
    socket.write(encodeClientFrame({ payload: '{"ok":true}' }))
    await waitUntil(() => srv.messages.length === 2, 'second message')
    assert.deepEqual(srv.messages, [{ bad: true }, { ok: true }])
    assert.equal(peer.isOpen(), true)
  })

  it('returns false from sendJson for unserializable values and post-close sends', async t => {
    const srv = await startTestServer(t)
    const { socket, peer } = await openPeer(t, srv)
    const circular = {}
    circular.self = circular
    assert.equal(peer.sendJson(circular), false)
    assert.equal(peer.sendJson(undefined), false)
    assert.equal(peer.sendJson({ ok: true }), true)
    socket.destroy()
    await waitUntil(() => srv.closes.length === 1, 'abrupt close')
    assert.equal(peer.sendJson({ after: 'destroy' }), false)
  })
})

describe('extension-socket close handling', () => {
  it('echoes a client close frame and calls onClose exactly once', async t => {
    const srv = await startTestServer(t)
    const { client, socket, peer } = await openPeer(t, srv)
    const payload = Buffer.alloc(2 + Buffer.byteLength('bye', 'utf8'))
    payload.writeUInt16BE(1000, 0)
    payload.write('bye', 2, 'utf8')
    socket.write(encodeClientFrame({ opcode: 8, payload }))
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1000)
    assert.equal(closeFrame.reason, 'bye')
    assert.equal(closeFrame.frame.payload.equals(payload), true)
    await waitUntil(() => srv.closes.length === 1, 'onClose')
    assert.deepEqual(srv.closes[0], { code: 1000, reason: 'bye' })
    assert.equal(peer.isOpen(), false)
    assert.equal(peer.sendJson({ after: 'close' }), false)
    await client.waitClosed()
    await delay(10)
    assert.equal(srv.closes.length, 1)
  })

  it('reports an empty close frame as code 1005 and echoes it', async t => {
    const srv = await startTestServer(t)
    const { client, socket } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ opcode: 8, payload: Buffer.alloc(0) }))
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.frame.payload.length, 0)
    assert.equal(closeFrame.code, 1005)
    assert.equal(closeFrame.reason, '')
    await waitUntil(() => srv.closes.length === 1, 'onClose')
    assert.deepEqual(srv.closes[0], { code: 1005, reason: '' })
    await client.waitClosed()
  })

  it('lets the server initiate close with a code and reason', async t => {
    const srv = await startTestServer(t)
    const { client, peer } = await openPeer(t, srv)
    peer.close(1001, 'going away')
    assert.equal(peer.isOpen(), false)
    assert.equal(peer.sendJson({ x: 1 }), false)
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1001)
    assert.equal(closeFrame.reason, 'going away')
    peer.close(1000, 'again')
    await waitUntil(() => srv.closes.length === 1, 'onClose')
    assert.deepEqual(srv.closes[0], { code: 1001, reason: 'going away' })
    await client.waitClosed()
    await delay(10)
    assert.equal(srv.closes.length, 1)
    assert.equal(srv.messages.length, 0)
  })

  it('defaults server close to 1000 and truncates long UTF-8 reasons', async t => {
    const srv = await startTestServer(t)
    const first = await openPeer(t, srv)
    first.peer.close()
    const defaultClose = await readCloseFrame(first.client)
    assert.equal(defaultClose.code, 1000)
    assert.equal(defaultClose.reason, '')
    await first.client.waitClosed()

    const second = await openPeer(t, srv)
    second.peer.close(1000, 'é'.repeat(100))
    const longClose = await readCloseFrame(second.client)
    assert.equal(longClose.code, 1000)
    assert.equal(longClose.reason, 'é'.repeat(61))
    assert.equal(Buffer.byteLength(longClose.reason, 'utf8'), 122)
    await waitUntil(() => srv.closes.length === 2, 'both closes')
    assert.equal(srv.closes[1].reason, 'é'.repeat(61))
  })

  it('calls onClose once with 1006 when the socket drops without a close frame', async t => {
    const srv = await startTestServer(t)
    const { socket, peer } = await openPeer(t, srv)
    socket.destroy()
    await waitUntil(() => srv.closes.length === 1, 'onClose')
    assert.deepEqual(srv.closes[0], { code: 1006, reason: '' })
    assert.equal(peer.isOpen(), false)
    await delay(10)
    assert.equal(srv.closes.length, 1)
  })

  it('echoes close frames from the server after a client close', async t => {
    const srv = await startTestServer(t)
    const { client, peer } = await openPeer(t, srv)
    peer.close(1000, 'bye')
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1000)
    assert.equal(closeFrame.reason, 'bye')
    await waitUntil(() => srv.closes.length === 1, 'onClose')
    assert.deepEqual(srv.closes[0], { code: 1000, reason: 'bye' })
    await client.waitClosed()
  })
})

describe('extension-socket frame validation and limits', () => {
  it('closes with 1002/1003/1007 for malformed frames and reports onClose once', async t => {
    const srv = await startTestServer(t)
    const cases = [
      { name: 'unmasked client frame', frames: [encodeClientFrame({ masked: false, payload: '{"a":1}' })], code: 1002 },
      { name: 'reserved bits', frames: [encodeClientFrame({ rsv: 0x40, payload: '{}' })], code: 1002 },
      { name: 'reserved opcode', frames: [encodeClientFrame({ opcode: 3, payload: 'x' })], code: 1002 },
      { name: 'unexpected continuation', frames: [encodeClientFrame({ opcode: 0, payload: 'x' })], code: 1002 },
      {
        name: 'data frame during fragmented message',
        frames: [encodeClientFrame({ fin: false, payload: '{"a":' }), encodeClientFrame({ fin: true, payload: '1}' })],
        code: 1002,
      },
      { name: 'fragmented control frame', frames: [encodeClientFrame({ opcode: 9, fin: false, payload: 'x' })], code: 1002 },
      { name: 'control payload over 125 bytes', frames: [encodeClientFrame({ opcode: 9, payload: Buffer.alloc(126) })], code: 1002 },
      { name: 'binary frame', frames: [encodeClientFrame({ opcode: 2, payload: '{}' })], code: 1003 },
      { name: 'invalid UTF-8 text', frames: [encodeClientFrame({ opcode: 1, payload: Buffer.from([0xff, 0xfe]) })], code: 1007 },
      { name: 'invalid JSON text', frames: [encodeClientFrame({ opcode: 1, payload: '{bad' })], code: 1007 },
      { name: 'invalid UTF-8 close reason', frames: [encodeClientFrame({ opcode: 8, payload: Buffer.from([0x03, 0xe8, 0xff]) })], code: 1007 },
      { name: 'close payload of one byte', frames: [encodeClientFrame({ opcode: 8, payload: Buffer.from([0x03]) })], code: 1002 },
      { name: 'reserved close code', frames: [encodeClientFrame({ opcode: 8, payload: Buffer.from([0x03, 0xed]) })], code: 1002 },
      { name: 'non-minimal frame length', frames: [nonMinimalLengthFrame()], code: 1002 },
    ]
    for (const testCase of cases) {
      const closesBefore = srv.closes.length
      const { client, socket, peer } = await openPeer(t, srv)
      socket.write(Buffer.concat(testCase.frames))
      const closeFrame = await readCloseFrame(client)
      assert.equal(closeFrame.code, testCase.code, testCase.name)
      await waitUntil(() => srv.closes.length > closesBefore, testCase.name + ' onClose')
      assert.equal(srv.closes[closesBefore].code, testCase.code, testCase.name)
      assert.equal(peer.isOpen(), false, testCase.name)
      await client.waitClosed()
      await delay(5)
      assert.equal(srv.closes.length, closesBefore + 1, testCase.name + ' one onClose')
    }
  })

  it('closes with 1009 when a frame payload exceeds maxMessageBytes', async t => {
    const srv = await startTestServer(t, { maxMessageBytes: 8 })
    const { client, socket, peer } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ payload: '{"a":1}' }))
    await waitUntil(() => srv.messages.length === 1, 'small message accepted')
    socket.write(encodeClientFrame({ payload: '{"a":123}' }))
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1009)
    await waitUntil(() => srv.closes.length === 1, 'oversize onClose')
    assert.equal(srv.closes[0].code, 1009)
    assert.equal(peer.isOpen(), false)
    await client.waitClosed()
  })

  it('closes with 1009 when fragmented frames exceed maxMessageBytes', async t => {
    const srv = await startTestServer(t, { maxMessageBytes: 10 })
    const { client, socket, peer } = await openPeer(t, srv)
    socket.write(encodeClientFrame({ fin: false, payload: Buffer.from('{"a":1', 'utf8') }))
    socket.write(encodeClientFrame({ fin: true, opcode: 0, payload: Buffer.from('2345678}', 'utf8') }))
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1009)
    await waitUntil(() => srv.closes.length === 1, 'fragmented oversize onClose')
    assert.equal(srv.closes[0].code, 1009)
    assert.equal(peer.isOpen(), false)
    await client.waitClosed()
  })

  it('rejects a huge declared 64-bit frame length without waiting for its payload', async t => {
    const srv = await startTestServer(t, { maxMessageBytes: 64 })
    const { client, socket, peer } = await openPeer(t, srv)
    const header = Buffer.alloc(14)
    header[0] = 0x81
    header[1] = 0xff
    header.writeUInt32BE(0x00000100, 2)
    header.writeUInt32BE(0, 6)
    socket.write(header)
    const closeFrame = await readCloseFrame(client)
    assert.equal(closeFrame.code, 1009)
    await waitUntil(() => srv.closes.length === 1, 'huge length onClose')
    assert.equal(srv.closes[0].code, 1009)
    assert.equal(peer.isOpen(), false)
    await client.waitClosed()
  })
})

describe('extension-socket interop', () => {
  it('interoperates with the platform WebSocket client', { skip: typeof globalThis.WebSocket !== 'function' }, async t => {
    let srv
    srv = await startTestServer(t, {
      onMessage: value => {
        if (value && value.type === 'hello') srv.peers.at(-1)?.sendJson({ type: 'welcome', echo: value.text })
      },
    })
    const ws = new WebSocket('ws://127.0.0.1:' + srv.port + EXTENSION_SOCKET_PATH)
    t.after(() => {
      try { ws.close() } catch {}
    })
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error('platform WebSocket failed to open')), { once: true })
    })
    const reply = new Promise(resolve => {
      ws.addEventListener('message', event => resolve(event.data), { once: true })
    })
    ws.send(JSON.stringify({ type: 'hello', text: 'héllo 🚀' }))
    assert.deepEqual(JSON.parse(await reply), { type: 'welcome', echo: 'héllo 🚀' })
    await waitUntil(() => srv.messages.length === 1, 'server message')
    assert.deepEqual(srv.messages[0], { type: 'hello', text: 'héllo 🚀' })

    const closed = new Promise(resolve => {
      ws.addEventListener('close', event => resolve({ code: event.code, reason: event.reason }), { once: true })
    })
    await waitUntil(() => srv.peers.length === 1, 'accepted peer')
    srv.peers[0].close(1001, 'bye')
    assert.deepEqual(await closed, { code: 1001, reason: 'bye' })
    await waitUntil(() => srv.closes.length === 1, 'server onClose')
    assert.deepEqual(srv.closes[0], { code: 1001, reason: 'bye' })
  })
})
