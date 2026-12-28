// Independent reliability acceptance tests for dsh-plugin-chrome-controller.
//
// These tests are written against /tmp/dsh-reliability-contract.md only: they
// drive public HTTP routes, public module exports, the registered plugin tools,
// the service worker as a black box, and raw sockets. They deliberately avoid
// reusing implementation helpers or implementer-owned tests, so a green suite
// here is independent evidence that the contract is met.

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect as netConnect, createServer as createNetServer } from 'node:net'
import { Readable } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createContext, runInContext } from 'node:vm'

import { apply } from '../lib/index.js'
import {
  EXTENSION_ORIGIN as PLUGIN_ORIGIN,
  PAIRING_KEY as PLUGIN_PAIRING_KEY,
  call as pluginCall,
  dispose as pluginDispose,
  fakePluginContext,
} from './helpers/plugin-harness.js'

const EXTENSION_ORIGIN = 'chrome-extension://' + 'c'.repeat(32)
const PAIRING_KEY = 'dsh-plugin-chrome-controller/pairing-code'
const SOCKET_PATH = '/dsh-browser-extension/socket'
const ACK_LEASE_MS = 5000
const CRLF2 = Buffer.from('\r\n\r\n')
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

// ---------------------------------------------------------------------------
// Raw RFC6455 client. Used to drive the host WebSocket upgrade without relying
// on the extension client helper under test (and because Node's global
// WebSocket cannot send an Origin header, which the bridge requires).
// ---------------------------------------------------------------------------

function readHttpUpgradeResponse(socket) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => { cleanup(); reject(new Error('handshake timeout')) }, 4000)
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    const onData = chunk => {
      buffer = Buffer.concat([buffer, chunk])
      const index = buffer.indexOf(CRLF2)
      if (index < 0) return
      cleanup()
      const head = buffer.subarray(0, index).toString('utf8')
      const remainder = buffer.subarray(index + 4)
      const [statusLine, ...headerLines] = head.split('\r\n')
      const status = Number((/^HTTP\/1\.1 (\d{3})/u.exec(statusLine) ?? [])[1] ?? 0)
      const headers = {}
      for (const line of headerLines) {
        const colon = line.indexOf(':')
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim()
      }
      resolve({ status, statusLine, headers, remainder })
    }
    const onError = error => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error('socket closed during handshake')) }
    socket.on('data', onData)
    socket.once('error', onError)
    socket.once('close', onClose)
  })
}

function encodeClientFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const mask = randomBytes(4)
  let header
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | data.length])
  } else if (data.length < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(data.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(data.length), 2)
  }
  const masked = Buffer.alloc(data.length)
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4]
  return Buffer.concat([header, mask, masked])
}

function parseServerFrame(buffer) {
  if (buffer.length < 2) return undefined
  const first = buffer[0]
  const second = buffer[1]
  const fin = (first & 0x80) !== 0
  const opcode = first & 0x0f
  const masked = (second & 0x80) !== 0
  let length = second & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return undefined
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return undefined
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  let mask
  if (masked) {
    if (buffer.length < offset + 4) return undefined
    mask = buffer.subarray(offset, offset + 4)
    offset += 4
  }
  if (buffer.length < offset + length) return undefined
  let payload = buffer.subarray(offset, offset + length)
  if (masked) {
    const unmasked = Buffer.alloc(length)
    for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ mask[i % 4]
    payload = unmasked
  }
  return { fin, opcode, payload, rest: buffer.subarray(offset + length) }
}

class RawWebSocket {
  constructor(socket, remainder = Buffer.alloc(0)) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.messages = []
    this.waiters = []
    this.pongs = []
    this.fragment = null
    this.closeInfo = undefined
    this.closed = false
    this.closeWaiters = []
    this.closeTimer = undefined
    this.protocolError = undefined
    socket.setNoDelay(true)
    socket.on('data', chunk => this.#onData(chunk))
    socket.on('close', () => this.#markClosed())
    socket.on('error', () => this.#markClosed())
    socket.on('end', () => this.#markClosed())
    if (remainder.length > 0) this.#onData(remainder)
  }

  static async connect(port, path, { origin, host, headers = {}, initial = null, key } = {}) {
    const socket = netConnect(port, '127.0.0.1')
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('error', reject)
    })
    const wsKey = key ?? randomBytes(16).toString('base64')
    const lines = [
      'GET ' + path + ' HTTP/1.1',
      'Host: ' + (host ?? '127.0.0.1:' + port),
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: ' + wsKey,
      'Sec-WebSocket-Version: 13',
      ...(origin === undefined ? [] : ['Origin: ' + origin]),
      ...Object.entries(headers).map(([name, value]) => name + ': ' + value),
      '',
      '',
    ]
    socket.write(Buffer.concat([Buffer.from(lines.join('\r\n')), initial ?? Buffer.alloc(0)]))
    const response = await readHttpUpgradeResponse(socket)
    if (response.status !== 101) {
      socket.destroy()
      const error = new Error('WebSocket upgrade failed with HTTP ' + response.status)
      error.status = response.status
      error.statusLine = response.statusLine
      error.head = response.headers
      throw error
    }
    const expectedAccept = createHash('sha1').update(wsKey + WS_GUID).digest('base64')
    if (response.headers['sec-websocket-accept'] !== expectedAccept) {
      socket.destroy()
      throw new Error('WebSocket handshake had a wrong Sec-WebSocket-Accept')
    }
    return new RawWebSocket(socket, response.remainder)
  }

  #onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const frame = parseServerFrame(this.buffer)
      if (frame === undefined) break
      this.buffer = frame.rest
      this.#onFrame(frame)
      if (this.closed) break
    }
  }

  #onFrame(frame) {
    const { fin, opcode, payload } = frame
    if (opcode === 0x9) {
      this.#send(0xa, payload)
      return
    }
    if (opcode === 0xa) {
      this.pongs.push(payload.toString('utf8'))
      return
    }
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
      this.closeInfo = { code, reason }
      clearTimeout(this.closeTimer)
      this.#endClose()
      return
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (this.fragment !== null) {
        this.protocolError = 'unexpected data frame during fragmentation'
      }
      if (fin) {
        this.#deliver(opcode, payload)
      } else {
        this.fragment = { opcode, chunks: [payload] }
      }
      return
    }
    if (opcode === 0x0) {
      if (this.fragment === null) {
        this.protocolError = 'unexpected continuation frame'
        return
      }
      this.fragment.chunks.push(payload)
      if (fin) {
        const { opcode: original, chunks } = this.fragment
        this.fragment = null
        this.#deliver(original, Buffer.concat(chunks))
      }
      return
    }
    this.protocolError = 'unknown server opcode ' + opcode
  }

  #deliver(opcode, payload) {
    if (opcode !== 0x1) {
      this.messages.push({ binary: true, payload })
    } else {
      const text = payload.toString('utf8')
      try {
        this.messages.push(JSON.parse(text))
      } catch {
        this.messages.push({ unparsed: text })
      }
    }
    this.#flushWaiters()
  }

  #flushWaiters() {
    for (let w = 0; w < this.waiters.length;) {
      const waiter = this.waiters[w]
      const index = this.messages.findIndex(waiter.predicate)
      if (index < 0) {
        w++
        continue
      }
      const [message] = this.messages.splice(index, 1)
      this.waiters.splice(w, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    }
  }

  #send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false
    try {
      this.socket.write(encodeClientFrame(opcode, payload))
      return true
    } catch {
      return false
    }
  }

  sendJson(value) {
    return this.#send(0x1, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  sendText(text) {
    return this.#send(0x1, Buffer.from(text, 'utf8'))
  }

  sendPing(payload = '') {
    return this.#send(0x9, Buffer.from(payload, 'utf8'))
  }

  sendBinary(payload = Buffer.alloc(0)) {
    return this.#send(0x2, payload)
  }

  #endClose() {
    if (this.socket.destroyed) {
      this.#markClosed()
      return
    }
    try { this.socket.end() } catch {}
    setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy()
      this.#markClosed()
    }, 50)
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'))
    body.writeUInt16BE(code, 0)
    body.write(reason, 2, 'utf8')
    this.#send(0x8, body)
    this.closeTimer = setTimeout(() => {
      if (!this.socket.destroyed) this.socket.destroy()
      this.#markClosed()
    }, 750)
  }

  destroy() {
    this.socket.destroy()
    this.#markClosed()
  }

  #markClosed() {
    if (this.closed) return
    this.closed = true
    this.closeInfo ??= { code: 1006, reason: '' }
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('WebSocket closed (code ' + this.closeInfo.code + ') before expected message'))
    }
    for (const resolve of this.closeWaiters.splice(0)) resolve(this.closeInfo)
  }

  waitForMessage(predicate = () => true, timeoutMs = 4000) {
    const index = this.messages.findIndex(predicate)
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0])
    if (this.closed) {
      return Promise.reject(new Error('WebSocket closed (code ' + this.closeInfo.code + ') before expected message'))
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index >= 0) this.waiters.splice(index, 1)
        reject(new Error('Timed out waiting for WebSocket message; queued=' + JSON.stringify(this.messages)))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  async waitForPong(timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    while (this.pongs.length === 0 && Date.now() < deadline) await sleep(10)
    if (this.pongs.length === 0) throw new Error('Timed out waiting for WebSocket pong')
    return this.pongs.shift()
  }

  waitForClose(timeoutMs = 4000) {
    if (this.closed) return Promise.resolve(this.closeInfo)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WebSocket close')), timeoutMs)
      this.closeWaiters.push(info => { clearTimeout(timer); resolve(info) })
    })
  }
}

// ---------------------------------------------------------------------------
// Plugin HTTP route harness for the bridge (loopback admitted, trusted host
// optional). Independent of test/bridge.test.js helpers.
// ---------------------------------------------------------------------------

function fakeBridgeContext({ withUpgrade = false } = {}) {
  const routes = new Map()
  const upgrades = new Map()
  const records = new Map()
  const handlers = new Map()
  const context = {
    routes,
    upgrades,
    webServer: {
      host: '127.0.0.1',
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      ...(withUpgrade
        ? {
            registerUpgrade(route) {
              upgrades.set(route.path, route.handler)
              return () => upgrades.delete(route.path)
            },
          }
        : {}),
    },
    connection: {
      fetch: { register: () => () => {} },
      requestRejection: request => (request.headers?.host === 'evil.example' ? 403 : 401),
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
      return () => {}
    },
    effect: () => {},
  }
  return context
}

async function bridgeCall(context, path, { method = 'POST', host = '127.0.0.1:3080', origin = EXTENSION_ORIGIN, remoteAddress = '127.0.0.1', body } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  request.method = method
  request.headers = { host, ...(origin === null ? {} : { origin }) }
  request.socket = { remoteAddress }
  let status
  let headers = {}
  let text = ''
  let closeListener
  const response = {
    destroyed: false,
    writableEnded: false,
    writeHead(code, values) { status = code; headers = values ?? {} },
    end(chunk) {
      if (chunk !== undefined) text += String(chunk)
      this.writableEnded = true
    },
    once(event, listener) { if (event === 'close') closeListener = listener },
    removeListener() { closeListener = undefined },
  }
  const handler = context.routes.get(path.startsWith('/') ? path : '/dsh-browser-extension/' + path)
  assert.ok(handler, 'route ' + path + ' is registered')
  await handler(request, response)
  return { status, headers, json: text === '' ? undefined : JSON.parse(text) }
}

async function bridgeConnect(context, extra = {}) {
  const code = (await context.credentials.readRecord(PAIRING_KEY)).key
  const authorized = await bridgeCall(context, 'authorize', { body: { pairingCode: code } })
  assert.equal(authorized.status, 200)
  const connected = await bridgeCall(context, 'connect', { body: { pairToken: authorized.json.pairToken }, ...extra })
  assert.equal(connected.status, 200)
  return { token: connected.json.sessionToken, connect: connected.json }
}

async function startUpgradeServer(context) {
  const server = createServer((request, response) => {
    response.writeHead(404)
    response.end('not found')
  })
  server.on('upgrade', (request, socket, head) => {
    let pathname
    try { pathname = new URL(request.url, 'http://127.0.0.1').pathname } catch { socket.destroy(); return }
    const handler = context.upgrades.get(pathname)
    if (handler === undefined) { socket.destroy(); return }
    Promise.resolve(handler(request, socket, head)).catch(() => socket.destroy())
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    port,
    close: () => new Promise(resolve => {
      try { server.closeAllConnections?.() } catch {}
      server.close(() => resolve())
    }),
  }
}

async function importModule(path) {
  try {
    return await import(path)
  } catch (error) {
    assert.fail('Required module ' + path + ' is not importable: ' + error.message)
  }
}

// ---------------------------------------------------------------------------
// 1. Operation ledger (extension/operation-ledger.js)
// ---------------------------------------------------------------------------

describe('operation ledger contract', () => {
  it('exports the exact constants and schema states', async () => {
    const ledger = await importModule('../extension/operation-ledger.js')
    assert.equal(ledger.OPERATION_RETENTION_MS, 10 * 60_000)
    assert.equal(ledger.OPERATION_MAX_RECORDS, 200)
    assert.equal(ledger.OPERATION_MAX_RESULT_CHARS, 20 * 1024 * 1024)
    assert.equal(ledger.OPERATION_MAX_TOTAL_CHARS, 64 * 1024 * 1024)
    assert.equal(typeof ledger.openOperationLedger, 'function')
    assert.equal(typeof ledger.createMemoryLedgerStorage, 'function')
    assert.equal(typeof ledger.createIndexedDbLedgerStorage, 'function')
    assert.equal(typeof ledger.OperationLedger, 'function')
  })

  it('creates queued records, keeps duplicate ids, lists newest first, and caps stages at 40', async () => {
    const { openOperationLedger, createMemoryLedgerStorage } = await importModule('../extension/operation-ledger.js')
    const storage = createMemoryLedgerStorage()
    const ledger = await openOperationLedger({ storage, now: () => 1000 })
    await ledger.init()
    const created = await ledger.create({ id: 'op-1', method: 'tabs.list', tabId: 3, timeoutMs: 500, now: 1000 })
    assert.equal(created.id, 'op-1')
    assert.equal(created.state, 'queued')
    assert.equal(created.v, 1)
    assert.equal(created.method, 'tabs.list')
    assert.equal(created.tabId, 3)
    assert.equal(created.timeoutMs, 500)
    assert.equal(created.delivery.state, 'pending')
    assert.equal(created.delivery.attempts, 0)

    const duplicate = await ledger.create({ id: 'op-1', method: 'page.navigate', tabId: 9, now: 2000 })
    assert.equal(duplicate.method, 'tabs.list')
    assert.equal(duplicate.tabId, 3)
    assert.equal((await ledger.list()).length, 1)

    await ledger.create({ id: 'op-2', method: 'tabs.list', now: 1500 })
    const listed = await ledger.list()
    assert.deepEqual(listed.map(record => record.id), ['op-2', 'op-1'], 'newest updatedAt first')

    for (let i = 0; i < 45; i++) {
      await ledger.update('op-1', record => ({
        ...record,
        stages: [...record.stages, { name: 'stage-' + i, at: 3000 + i }],
      }))
    }
    const updated = await ledger.get('op-1')
    assert.equal(updated.stages.length, 40)
    assert.equal(updated.stages[0].name, 'stage-5')
    assert.equal(updated.stages[39].name, 'stage-44')
    await ledger.close()
  })

  it('serializes concurrent updates without losing any', async () => {
    const { openOperationLedger, createMemoryLedgerStorage } = await importModule('../extension/operation-ledger.js')
    const ledger = await openOperationLedger({ storage: createMemoryLedgerStorage(), now: () => 5000 })
    await ledger.create({ id: 'race', method: 'tabs.list', now: 5000 })
    await Promise.all(Array.from({ length: 30 }, (_, index) => ledger.update('race', record => ({
      stages: [...record.stages, { name: 's' + index, at: 5000 + index }],
    }))))
    const record = await ledger.get('race')
    assert.equal(record.stages.length, 30)
    assert.deepEqual(new Set(record.stages.map(stage => stage.name)), new Set(Array.from({ length: 30 }, (_, i) => 's' + i)))
    await ledger.close()
  })

  it('marks stale queued/running records interrupted with pending delivery, exposes terminal and pendingDeliveries', async () => {
    const { openOperationLedger, createMemoryLedgerStorage } = await importModule('../extension/operation-ledger.js')
    const ledger = await openOperationLedger({ storage: createMemoryLedgerStorage(), now: () => 1000 })
    await ledger.create({ id: 'queued', method: 'a', now: 1000 })
    await ledger.create({ id: 'running', method: 'b', now: 1000 })
    await ledger.update('running', { state: 'running', startedAt: 1100 }, )
    await ledger.update('queued', { state: 'running', startedAt: 1200 })
    await ledger.update('queued', { state: 'completed', completedAt: 1300 })
    await ledger.update('queued', record => ({ delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: 1400 } }))

    const interrupted = await ledger.markStaleInterrupted({ now: 2000, reason: 'service worker restarted' })
    assert.equal(interrupted.length, 1, 'only the stale running record is interrupted')
    assert.equal(interrupted[0].id, 'running')
    assert.equal(interrupted[0].state, 'interrupted')
    assert.match(String(interrupted[0].error?.message), /service worker restarted/u)
    assert.equal(interrupted[0].completedAt, 2000)
    assert.equal(interrupted[0].delivery.state, 'pending')

    const pending = await ledger.pendingDeliveries()
    assert.deepEqual(pending.map(record => record.id), ['running'], 'delivered terminal record is excluded')
    assert.deepEqual((await ledger.terminal(2000)).map(record => record.id).sort(), ['queued', 'running'])

    await ledger.update('running', record => ({ delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: 2100 } }))
    assert.deepEqual(await ledger.pendingDeliveries(), [])
    await ledger.close()
  })

  it('drops a result larger than OPERATION_MAX_RESULT_CHARS and persists resultDropped', async () => {
    const { openOperationLedger, createMemoryLedgerStorage, OPERATION_MAX_RESULT_CHARS } = await importModule('../extension/operation-ledger.js')
    const storage = createMemoryLedgerStorage()
    const ledger = await openOperationLedger({ storage, now: () => 1000 })
    await ledger.create({ id: 'big', method: 'page.evaluate', now: 1000 })
    const huge = 'x'.repeat(OPERATION_MAX_RESULT_CHARS + 16)
    await ledger.update('big', record => ({ ...record, state: 'completed', completedAt: 1100, result: { data: huge } }))
    const stored = await ledger.get('big')
    assert.equal(stored.result, undefined)
    assert.equal(stored.resultDropped, true)
    assert.ok(stored.resultChars > OPERATION_MAX_RESULT_CHARS)
    const pending = await ledger.pendingDeliveries()
    assert.deepEqual(pending, [], 'resultDropped record is not pending delivery')
    await ledger.close()
  })

  it('evicts results under OPERATION_MAX_TOTAL_CHARS without dropping active records', async () => {
    const { openOperationLedger, createMemoryLedgerStorage, OPERATION_MAX_RESULT_CHARS } = await importModule('../extension/operation-ledger.js')
    const ledger = await openOperationLedger({ storage: createMemoryLedgerStorage(), now: () => 1000 })
    await ledger.create({ id: 'running', method: 'page.wait', now: 1000 })
    await ledger.update('running', { state: 'running', startedAt: 1000 })
    const chunk = 'y'.repeat(17 * 1024 * 1024)
    for (let i = 0; i < 4; i++) {
      const id = 'big-' + i
      await ledger.create({ id, method: 'page.evaluate', now: 1000 + i })
      await ledger.update(id, record => ({
        ...record,
        state: 'completed',
        completedAt: 2000 + i,
        result: { chunk },
        delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: 2100 + i },
      }))
    }
    await ledger.cleanup({ now: 3000 })
    const records = await ledger.list({ limit: 100 })
    const active = records.find(record => record.id === 'running')
    assert.ok(active !== undefined, 'running record must never be evicted')
    const terminal = records.filter(record => record.id.startsWith('big-'))
    assert.ok(terminal.some(record => record.resultDropped === true), 'oldest terminal results are evicted under the total cap')
    assert.ok(terminal.some(record => record.result !== undefined), 'newest result is kept')
    assert.ok(active.resultDropped !== true)
    await ledger.close()
  })

  it('cleans up expired records and enforces the record cap', async () => {
    const { openOperationLedger, createMemoryLedgerStorage, OPERATION_RETENTION_MS, OPERATION_MAX_RECORDS } = await importModule('../extension/operation-ledger.js')
    let clock = 1000
    const ledger = await openOperationLedger({ storage: createMemoryLedgerStorage(), now: () => clock })
    await ledger.create({ id: 'old', method: 'tabs.list', now: 1000 })
    await ledger.update('old', record => ({
      ...record,
      state: 'completed',
      completedAt: 1000,
      delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: 1000 },
    }))
    await ledger.create({ id: 'fresh', method: 'tabs.list', now: 1000 + OPERATION_RETENTION_MS })
    await ledger.cleanup({ now: 1000 + OPERATION_RETENTION_MS + 1 })
    assert.deepEqual((await ledger.list()).map(record => record.id), ['fresh'])

    const base = 1000 + OPERATION_RETENTION_MS
    for (let i = 0; i < OPERATION_MAX_RECORDS + 5; i++) {
      const id = 'cap-' + i
      clock = base + i
      await ledger.create({ id, method: 'tabs.list', now: clock })
      await ledger.update(id, record => ({
        ...record,
        state: 'completed',
        completedAt: base + i,
        delivery: { ...record.delivery, state: 'delivered', attempts: 1, deliveredAt: base + i },
      }))
    }
    clock = base + OPERATION_MAX_RECORDS + 100
    await ledger.cleanup({ now: clock })
    const records = await ledger.list({ limit: 500 })
    assert.ok(records.length <= OPERATION_MAX_RECORDS, 'record cap enforced, got ' + records.length)
    assert.equal(records.length, OPERATION_MAX_RECORDS)
    assert.ok(records.some(record => record.id === 'cap-' + (OPERATION_MAX_RECORDS + 4)), 'newest record kept')
    assert.ok(!records.some(record => record.id === 'cap-0'), 'oldest record evicted')
    await ledger.close()
  })

  it('rejects clearly when IndexedDB is unavailable and falls back to memory', async () => {
    const { openOperationLedger, createIndexedDbLedgerStorage } = await importModule('../extension/operation-ledger.js')
    let rejected = false
    try {
      const storage = createIndexedDbLedgerStorage({ indexedDBImpl: undefined })
      await storage.get('x')
    } catch (error) {
      rejected = true
      assert.match(String(error?.message), /indexed|unavailable|not available/iu)
    }
    assert.ok(rejected, 'IDB storage must reject clearly without indexedDB')
    const ledger = await openOperationLedger({ now: () => 1000 })
    await ledger.init()
    await ledger.create({ id: 'memory-op', method: 'tabs.list', now: 1000 })
    assert.equal((await ledger.get('memory-op')).id, 'memory-op')
    await ledger.close()
  })
})

// ---------------------------------------------------------------------------
// 2. Extension WebSocket modules
// ---------------------------------------------------------------------------

describe('extension socket server module', () => {
  it('exports the contract constants and accepts a real upgrade with frames, fragmentation, ping/pong, and close', async () => {
    const sock = await importModule('../lib/extension-socket.js')
    assert.equal(sock.EXTENSION_SOCKET_PATH, SOCKET_PATH)
    assert.equal(sock.MAX_SOCKET_MESSAGE_BYTES, 21 * 1024 * 1024)
    assert.equal(typeof sock.acceptExtensionSocket, 'function')
    assert.equal(typeof sock.rejectExtensionSocketUpgrade, 'function')

    const messages = []
    const closes = []
    let peer
    const server = createServer((request, response) => { response.writeHead(404); response.end() })
    server.on('upgrade', (request, socket, head) => {
      try {
        peer = sock.acceptExtensionSocket(request, socket, head, {
          onMessage(message) {
            messages.push(message)
            if (message.type === 'hello') peer.sendJson({ type: 'welcome', echo: message.n })
          },
          onClose(info) { closes.push(info) },
        })
      } catch (error) {
        closes.push({ handshakeError: error.message })
        socket.destroy()
      }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      const ws = await RawWebSocket.connect(port, SOCKET_PATH)
      ws.sendPing('abc')
      assert.equal(await ws.waitForPong(), 'abc')

      // Fragmented JSON message: two continuation frames plus an interleaved ping.
      const payload = Buffer.from(JSON.stringify({ type: 'hello', n: 7 }), 'utf8')
      const cut = Math.floor(payload.length / 2)
      const first = encodeClientFrame(0x1, payload.subarray(0, cut))
      first[0] &= 0x7f // FIN off
      const second = encodeClientFrame(0x0, payload.subarray(cut))
      ws.socket.write(Buffer.concat([first, second]))
      const welcome = await ws.waitForMessage(message => message.type === 'welcome')
      assert.equal(welcome.echo, 7)
      assert.deepEqual(messages.at(-1), { type: 'hello', n: 7 })
      assert.equal(peer.isOpen(), true)
      assert.equal(peer.sendJson({ type: 'direct' }), true)
      assert.deepEqual(await ws.waitForMessage(message => message.type === 'direct'), { type: 'direct' })

      ws.close(1000, 'done')
      const closeInfo = await ws.waitForClose()
      assert.equal(closeInfo.code, 1000)
      await sleep(60)
      assert.equal(closes.length, 1, 'onClose fires exactly once')
      assert.equal(closes[0].code, 1000)
      assert.equal(peer.isOpen(), false)
      assert.equal(peer.sendJson({ type: 'after-close' }), false)
    } finally {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('handles a frame that arrives in the same packet as the handshake', async () => {
    const sock = await importModule('../lib/extension-socket.js')
    const received = []
    let peer
    const server = createServer((request, response) => { response.writeHead(404); response.end() })
    server.on('upgrade', (request, socket, head) => {
      peer = sock.acceptExtensionSocket(request, socket, head, { onMessage(message) { received.push(message) } })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      const frame = encodeClientFrame(0x1, Buffer.from(JSON.stringify({ type: 'head-frame' }), 'utf8'))
      const ws = await RawWebSocket.connect(port, SOCKET_PATH, { initial: frame })
      await sleep(80)
      assert.deepEqual(received, [{ type: 'head-frame' }])
      assert.ok(peer !== undefined)
      ws.destroy()
    } finally {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('rejects invalid handshakes with 400 and closes binary/invalid JSON/oversized frames with standard codes', async () => {
    const sock = await importModule('../lib/extension-socket.js')
    const serverErrors = []
    const closes = []
    const server = createServer((request, response) => { response.writeHead(404); response.end() })
    server.on('upgrade', (request, socket, head) => {
      try {
        sock.acceptExtensionSocket(request, socket, head, {
          maxMessageBytes: 64,
          onMessage() {},
          onClose(info) { closes.push(info) },
        })
      } catch (error) {
        serverErrors.push(error)
        socket.destroy()
      }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      // Missing Sec-WebSocket-Key: raw HTTP 400 then close.
      const raw = netConnect(port, '127.0.0.1')
      await new Promise(resolve => raw.once('connect', resolve))
      raw.write('GET ' + SOCKET_PATH + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n')
      let response = ''
      raw.on('data', chunk => { response += chunk.toString('utf8') })
      await new Promise(resolve => raw.once('close', resolve))
      assert.match(response, /^HTTP\/1\.1 400/u)
      assert.ok(serverErrors.length >= 1, 'invalid handshake throws')

      // Binary frame -> close 1003.
      const binaryWs = await RawWebSocket.connect(port, SOCKET_PATH)
      binaryWs.sendBinary(Buffer.from([1, 2, 3]))
      assert.equal((await binaryWs.waitForClose()).code, 1003)

      // Invalid JSON text -> close 1007.
      const jsonWs = await RawWebSocket.connect(port, SOCKET_PATH)
      jsonWs.sendText('{not json')
      assert.equal((await jsonWs.waitForClose()).code, 1007)

      // Oversized payload (> 64) -> close 1009.
      const bigWs = await RawWebSocket.connect(port, SOCKET_PATH)
      bigWs.sendText('z'.repeat(100))
      assert.equal((await bigWs.waitForClose()).code, 1009)
    } finally {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('writes an HTTP error and destroys the socket from rejectExtensionSocketUpgrade', async () => {
    const sock = await importModule('../lib/extension-socket.js')
    const server = createNetServer(socket => {
      sock.rejectExtensionSocketUpgrade(socket, 403, 'Forbidden')
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    try {
      const socket = netConnect(port, '127.0.0.1')
      await new Promise(resolve => socket.once('connect', resolve))
      let text = ''
      socket.on('data', chunk => { text += chunk.toString('utf8') })
      await new Promise(resolve => socket.once('close', resolve))
      assert.match(text, /^HTTP\/1\.1 403/u)
      assert.match(text, /Forbidden/u)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('extension WebSocket client module', () => {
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
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(listener)
    }
    removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }
    send(data) {
      if (this.readyState !== 1) throw new Error('FakeWebSocket not open')
      this.sent.push(JSON.parse(String(data)))
    }
    close(code = 1000, reason = '') {
      this.closeCalls.push({ code, reason })
      if (this.readyState === 3 || this.readyState === 2) return
      this.readyState = 2
    }
    #emit(type, event) {
      const handler = this['on' + type]
      if (typeof handler === 'function') handler(event)
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
    open() { this.readyState = 1; this.#emit('open', {}) }
    message(value) { this.#emit('message', { data: JSON.stringify(value) }) }
    rawMessage(data) { this.#emit('message', { data }) }
    serverClose(code = 1000, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      this.#emit('close', { code, reason })
    }
    error() { this.#emit('error', {}) }
  }

  it('maps HTTP(S) origins to WS(S) socket URLs and throws for invalid origins', async () => {
    const client = await importModule('../extension/extension-socket-client.js')
    assert.equal(client.EXTENSION_SOCKET_PATH, SOCKET_PATH)
    assert.equal(client.extensionSocketUrl('http://127.0.0.1:3080'), 'ws://127.0.0.1:3080' + SOCKET_PATH)
    assert.equal(client.extensionSocketUrl('https://dsh.example.ts.net'), 'wss://dsh.example.ts.net' + SOCKET_PATH)
    assert.equal(client.extensionSocketUrl('http://localhost:3080/'), 'ws://localhost:3080' + SOCKET_PATH)
    for (const invalid of ['ftp://example.test', 'file:///tmp/x', 'not a url', '', null, undefined]) {
      assert.throws(() => client.extensionSocketUrl(invalid), /origin|http|invalid/iu, String(invalid))
    }
  })

  it('resolves only after ready, authenticates protocol 2, dispatches frames, heartbeats, and cleans up once', async () => {
    const client = await importModule('../extension/extension-socket-client.js')
    FakeWebSocket.instances = []
    const received = []
    const closes = []
    const connecting = client.connectExtensionSocket({
      origin: 'http://127.0.0.1:3080',
      sessionToken: 'session-token-1',
      WebSocketImpl: FakeWebSocket,
      timeoutMs: 2000,
      heartbeatMs: 40,
      onMessage(value) { received.push(value) },
      onClose(info) { closes.push(info) },
    })
    const socket = FakeWebSocket.instances[0]
    assert.equal(socket.url, 'ws://127.0.0.1:3080' + SOCKET_PATH)
    socket.open()
    assert.deepEqual(socket.sent[0], { type: 'authenticate', protocol: 2, sessionToken: 'session-token-1' })

    // A non-ready frame must not resolve the promise.
    socket.message({ type: 'ping' })
    await sleep(30)
    assert.equal(socket.sent[1]?.type, 'pong')
    let resolved = false
    connecting.then(() => { resolved = true })
    await sleep(20)
    assert.equal(resolved, false, 'must resolve only on ready protocol 2')

    socket.message({ type: 'ready', protocol: 2 })
    const peer = await connecting
    assert.equal(peer.isReady(), true)
    assert.equal(peer.sendJson({ type: 'ack', ids: ['x'] }), true)
    assert.deepEqual(socket.sent.at(-1), { type: 'ack', ids: ['x'] })

    socket.message({ type: 'command', command: { id: 'cmd-1', method: 'tabs.list' } })
    assert.deepEqual(received, [{ type: 'command', command: { id: 'cmd-1', method: 'tabs.list' } }])

    // Heartbeat ping is sent periodically and answered host pings with pong.
    await sleep(90)
    assert.ok(socket.sent.some(frame => frame.type === 'ping'), 'client sends heartbeat ping')
    socket.message({ type: 'ping' })
    await sleep(20)
    assert.ok(socket.sent.filter(frame => frame.type === 'pong').length >= 2)

    // A throwing onMessage handler must not break dispatch.
    const unhandled = []
    const onUnhandled = reason => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const throwing = client.connectExtensionSocket({
        origin: 'http://127.0.0.1:3080',
        sessionToken: 't',
        WebSocketImpl: FakeWebSocket,
        timeoutMs: 2000,
        heartbeatMs: 50,
        onMessage() { throw new Error('handler boom') },
      })
      const second = FakeWebSocket.instances.at(-1)
      second.open()
      second.message({ type: 'ready', protocol: 2 })
      const secondPeer = await throwing
      const before = second.sent.length
      second.message({ type: 'command', command: { id: 'x' } })
      await sleep(20)
      assert.equal(secondPeer.isReady(), true)
      assert.equal(second.sent.length >= before, true)
      secondPeer.close(1000, 'done')
      second.serverClose(1000, 'done')
      await sleep(20)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    assert.deepEqual(unhandled, [], 'onMessage exceptions must not become unhandled rejections')

    socket.serverClose(1000, 'bye')
    await sleep(40)
    assert.equal(closes.length, 1)
    assert.equal(closes[0].wasReady, true)
    assert.equal(closes[0].code, 1000)
    assert.equal(peer.isReady(), false)
    assert.equal(peer.sendJson({ type: 'late' }), false)
    socket.serverClose(1000, 'again')
    socket.error()
    await sleep(70)
    assert.equal(closes.length, 1, 'onClose fires exactly once')
  })

  it('rejects before ready on wrong protocol, close, error, and timeout while cleaning up timers', async () => {
    const client = await importModule('../extension/extension-socket-client.js')
    FakeWebSocket.instances = []

    // Wrong ready protocol.
    const badProtocol = client.connectExtensionSocket({
      origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: FakeWebSocket, timeoutMs: 1000, heartbeatMs: 20,
      onMessage() {}, onClose() {},
    })
    const wrong = FakeWebSocket.instances.at(-1)
    wrong.open()
    wrong.message({ type: 'ready', protocol: 1 })
    await assert.rejects(badProtocol, /ready|protocol/iu)

    // Closed before ready.
    const closedEarly = client.connectExtensionSocket({
      origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: FakeWebSocket, timeoutMs: 1000, heartbeatMs: 20,
      onMessage() {}, onClose() {},
    })
    const early = FakeWebSocket.instances.at(-1)
    early.open()
    early.serverClose(1006, 'lost')
    await assert.rejects(closedEarly, /close|ready|connect/iu)

    // Timeout with no response.
    let timedOutCloses = 0
    const timed = client.connectExtensionSocket({
      origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: FakeWebSocket, timeoutMs: 40, heartbeatMs: 20,
      onMessage() {}, onClose() { timedOutCloses++ },
    })
    const slow = FakeWebSocket.instances.at(-1)
    slow.open()
    await assert.rejects(timed, /tim(e|ed) out|timeout/iu)
    assert.ok(slow.closeCalls.length >= 1, 'timeout closes the socket')
    await sleep(90)
    const sentAfterTimeout = slow.sent.length
    await sleep(70)
    assert.equal(slow.sent.length, sentAfterTimeout, 'no heartbeat timer survives timeout')
    assert.ok(timedOutCloses <= 1)
  })

  it('rejects pre-ready error events and closes the socket', async () => {
    const client = await importModule('../extension/extension-socket-client.js')
    FakeWebSocket.instances = []
    const failed = client.connectExtensionSocket({
      origin: 'http://127.0.0.1:3080', sessionToken: 't', WebSocketImpl: FakeWebSocket, timeoutMs: 1000, heartbeatMs: 20,
      onMessage() {}, onClose() {},
    })
    const socket = FakeWebSocket.instances.at(-1)
    socket.open()
    socket.error()
    await assert.rejects(failed, /error|connect|closed/iu)
    assert.ok(socket.closeCalls.length >= 1)
  })
})
// ---------------------------------------------------------------------------
// 3. Host bridge protocol v2 reliability (lib/bridge.js)
// ---------------------------------------------------------------------------

async function waitForDiag(bridge, predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  let last = []
  while (Date.now() < deadline) {
    last = bridge.getDiagnostics({ limit: 300 })
    const found = last.find(predicate)
    if (found !== undefined) return found
    await sleep(10)
  }
  throw new Error('Timed out waiting for bridge diagnostic; newest=' + JSON.stringify(last.slice(-8)))
}

describe('bridge protocol v2 contract', () => {
  const bridges = new Set()
  const servers = new Set()

  afterEach(async () => {
    for (const server of servers) await server.close().catch(() => {})
    servers.clear()
    for (const bridge of bridges) await bridge.close().catch(() => {})
    bridges.clear()
  })

  async function makeBridge(context, config = {}) {
    const { BrowserExtensionBridge } = await importModule('../lib/bridge.js')
    const bridge = await BrowserExtensionBridge.create(context, { operationTimeoutMs: 5000, ...config })
    bridges.add(bridge)
    return bridge
  }

  it('exports the contract timing/limit constants', async () => {
    const bridge = await importModule('../lib/bridge.js')
    assert.equal(bridge.COMMAND_ACK_LEASE_MS, 5000)
    assert.equal(bridge.OPERATION_TTL_MS, 10 * 60_000)
    assert.equal(bridge.OPERATION_MAX_RECORDS, 128)
    assert.equal(bridge.OPERATION_MAX_RESULT_CHARS, 32 * 1024 * 1024)
    assert.equal(bridge.DIAGNOSTICS_MAX_EVENTS, 300)
    assert.equal(bridge.WS_HEARTBEAT_MS, 20_000)
    assert.equal(bridge.WS_AUTH_TIMEOUT_MS, 5_000)
    assert.equal(bridge.WS_IDLE_MS, 75_000)
  })

  it('advertises protocol 1 + features and gates ack requeue on protocol 2', { timeout: 15_000 }, async () => {
    // A host without registerUpgrade must not advertise websocket.
    const noUpgradeContext = fakeBridgeContext({ withUpgrade: false })
    const noUpgradeBridge = await makeBridge(noUpgradeContext, { operationTimeoutMs: 2000, ackLeaseMs: 100, pollWaitMs: 250 })
    const noUpgrade = await bridgeConnect(noUpgradeContext)
    assert.equal(noUpgrade.connect.protocol, 1)
    assert.ok(Array.isArray(noUpgrade.connect.features))
    assert.ok(noUpgrade.connect.features.includes('operation-recovery'))
    assert.ok(!noUpgrade.connect.features.includes('websocket'), 'no websocket feature without registerUpgrade')

    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 2000, ackLeaseMs: 100, pollWaitMs: 250 })
    const { token, connect: connected } = await bridgeConnect(context)
    assert.equal(connected.protocol, 1)
    assert.deepEqual([...connected.features].sort(), ['operation-recovery', 'websocket'])

    // Old client: no protocol:2 -> no ack requirement and no requeue after the lease.
    const r1 = bridge.request('tabs.list', { tag: 'old-1' })
    const poll1 = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    assert.equal(poll1.status, 200)
    assert.equal(poll1.json.commands.length, 1)
    const [cmd1] = poll1.json.commands
    assert.equal(cmd1.method, 'tabs.list')
    assert.equal(cmd1.timeoutMs, 2000, 'bridge sets command.timeoutMs to the request timeout')
    await sleep(220)
    const r2 = bridge.request('tabs.list', { tag: 'old-2' })
    const poll2 = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    assert.deepEqual(poll2.json.commands.map(command => command.id), [poll2.json.commands[0].id], 'old client got no requeued command')
    assert.notEqual(poll2.json.commands[0].id, cmd1.id, 'old client must not be requeued without protocol 2')
    assert.equal(poll2.json.commands[0].params.tag, 'old-2')
    const [cmd2] = poll2.json.commands
    const resp1 = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd1.id, ok: true, result: { old: 1 } } })
    assert.equal(resp1.json.status, 'resolved')
    const resp2 = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd2.id, ok: true, result: { old: 2 } } })
    assert.equal(resp2.json.status, 'resolved')
    assert.deepEqual(await r1, { old: 1 })
    assert.deepEqual(await r2, { old: 2 })
  })

  it('requeues unacked protocol-2 commands, delivers the same id, and stops on poll acknowledged', { timeout: 15_000 }, async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 5000, ackLeaseMs: 100, pollWaitMs: 400 })
    const { token } = await bridgeConnect(context)

    const r1 = bridge.request('tabs.list', { tag: 'one' })
    const p1 = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    const [cmd1] = p1.json.commands
    assert.equal(p1.json.commands.length, 1)

    // Do not ack: after the lease the same command is delivered again.
    await sleep(180)
    const p2 = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.equal(p2.json.commands.length, 1, 'unacked command is redelivered')
    assert.equal(p2.json.commands[0].id, cmd1.id, 'duplicate delivery keeps the operation id')
    assert.equal(p2.json.commands[0].params.tag, 'one')
    await waitForDiag(bridge, entry => entry.event === 'requeue' && entry.operationId === cmd1.id)

    // Ack in the next poll body; a new request unblocks that poll immediately.
    const firstAckPoll = bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2, acknowledged: [cmd1.id] } })
    await sleep(20)
    const r2 = bridge.request('tabs.list', { tag: 'two' })
    const p3 = await firstAckPoll
    assert.deepEqual(p3.json.commands.map(command => command.params.tag), ['two'])
    const [cmd2] = p3.json.commands
    assert.ok(p3.json.commands.every(command => command.id !== cmd1.id), 'acked command is not redelivered')
    await waitForDiag(bridge, entry => entry.event === 'ack' && entry.operationId === cmd1.id && entry.detail === 'poll')

    // cmd2 is unacked: after the lease it is redelivered with the same id.
    await sleep(180)
    const p4 = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.deepEqual(p4.json.commands.map(command => command.id), [cmd2.id], 'unacked cmd2 is redelivered')
    await waitForDiag(bridge, entry => entry.event === 'requeue' && entry.operationId === cmd2.id)

    // Acknowledge the delivered cmd2 in a poll whose delivery is unblocked by a new request.
    const secondAckPoll = bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2, acknowledged: [cmd2.id] } })
    await sleep(20)
    const r3 = bridge.request('tabs.list', { tag: 'three' })
    const p5 = await secondAckPoll
    assert.deepEqual(p5.json.commands.map(command => command.params.tag), ['three'], 'only the new command is delivered')
    const [cmd3] = p5.json.commands
    assert.ok(cmd3.id !== cmd1.id && cmd3.id !== cmd2.id)
    await waitForDiag(bridge, entry => entry.event === 'ack' && entry.operationId === cmd2.id && entry.detail === 'poll')

    // Acked cmd1/cmd2 are not requeued after another full lease; unacked cmd3 is.
    await sleep(180)
    const p6 = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.deepEqual(p6.json.commands.map(command => command.id), [cmd3.id], 'only unacked cmd3 is requeued')

    for (const [id, result] of [[cmd1.id, { one: true }], [cmd2.id, { two: true }], [cmd3.id, { three: true }]]) {
      const response = await bridgeCall(context, 'respond', { body: { sessionToken: token, id, ok: true, result } })
      assert.equal(response.json.status, 'resolved')
    }
    assert.deepEqual(await r1, { one: true })
    assert.deepEqual(await r2, { two: true })
    assert.deepEqual(await r3, { three: true })
  })

  it('rejects malformed acknowledged lists on /poll', async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    await makeBridge(context, { operationTimeoutMs: 1000, pollWaitMs: 100 })
    const { token } = await bridgeConnect(context)
    for (const bad of ['not-an-array', [1], [null], Array.from({ length: 513 }, (_, i) => 'id-' + i)]) {
      const response = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2, acknowledged: bad } })
      assert.equal(response.status, 400, 'acknowledged=' + JSON.stringify(bad).slice(0, 40))
    }
  })

  it('reports timeout with operation id/hint, caches late/duplicate/unknown results, and records cancel', { timeout: 10_000 }, async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 80, ackLeaseMs: 5000, pollWaitMs: 500 })
    const { token } = await bridgeConnect(context)

    // Timeout.
    const req1 = bridge.request('page.navigate', { tabId: 5, url: 'https://example.test/a', secret: 'SECRET-PARAM-1' })
    const poll1 = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    const [cmd1] = poll1.json.commands
    assert.equal(cmd1.timeoutMs, 80)
    assert.equal(cmd1.params.secret, 'SECRET-PARAM-1')
    const error = await req1.then(() => { throw new Error('expected timeout rejection') }, caught => caught)
    assert.match(error.message, /^Chrome browser operation timed out/u)
    assert.ok(error.message.includes('Chrome browser operation timed out after 80 ms'), 'message names timeoutMs: ' + error.message)
    assert.ok(error.message.includes('Operation id: ' + cmd1.id), 'message names operation id')
    assert.ok(error.message.includes('dsh_browser_operation'), 'message includes recovery hint tool')
    assert.match(error.message, /action "status"/u)
    assert.ok(error.message.includes(cmd1.id))
    assert.equal(error.operationId, cmd1.id)
    assert.equal(error.code, 'operation-timeout')
    const timedOut = bridge.getOperation(cmd1.id)
    assert.equal(timedOut.found, true)
    assert.equal(timedOut.state, 'timed_out')
    assert.equal(timedOut.operationId, cmd1.id)
    assert.match(timedOut.error.message, /timed out/u)

    // Late success for a timed-out operation is cached and updates the record.
    const late = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd1.id, ok: true, result: { late: true, secret: 'SECRET-RESULT-1' } } })
    assert.equal(late.status, 200)
    assert.deepEqual(late.json, { ok: true, status: 'cached' })
    const cached = bridge.getOperation(cmd1.id)
    assert.equal(cached.state, 'completed')
    assert.deepEqual(cached.result, { late: true, secret: 'SECRET-RESULT-1' })
    // First terminal result wins: a later error result is a duplicate.
    const dup = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd1.id, ok: false, error: { message: 'overwrite attempt' } } })
    assert.deepEqual(dup.json, { ok: true, status: 'duplicate' })
    const cachedAfter = bridge.getOperation(cmd1.id)
    assert.equal(cachedAfter.state, 'completed')
    assert.deepEqual(cachedAfter.result, { late: true, secret: 'SECRET-RESULT-1' })
    assert.equal(cachedAfter.error, undefined)

    // Unknown id creates a minimal cached record; first terminal result wins there too.
    const unknown = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: 'chrome-unknown-77', ok: false, error: { message: 'late failure', code: 'x' } } })
    assert.deepEqual(unknown.json, { ok: true, status: 'cached' })
    const minimal = bridge.getOperation('chrome-unknown-77')
    assert.equal(minimal.found, true)
    assert.equal(minimal.state, 'failed')
    assert.equal(minimal.method, null)
    assert.equal(minimal.tabId, null)
    assert.equal(minimal.startedAt, null)
    assert.equal(minimal.error.message, 'late failure')
    const unknownDup = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: 'chrome-unknown-77', ok: true, result: { overwrite: true } } })
    assert.deepEqual(unknownDup.json, { ok: true, status: 'duplicate' })
    assert.equal(bridge.getOperation('chrome-unknown-77').state, 'failed')

    // Live result resolves and is recorded once.
    const req2 = bridge.request('tabs.list', { secret: 'SECRET-PARAM-2' })
    const poll2 = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    const [cmd2] = poll2.json.commands
    const live = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd2.id, ok: true, result: { tabs: [{ id: 1 }] } } })
    assert.deepEqual(live.json, { ok: true, status: 'resolved' })
    assert.deepEqual(await req2, { tabs: [{ id: 1 }] })
    const resolved = bridge.getOperation(cmd2.id)
    assert.equal(resolved.state, 'completed')
    assert.deepEqual(resolved.result, { tabs: [{ id: 1 }] })
    const liveDup = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd2.id, ok: false, error: { message: 'changed' } } })
    assert.deepEqual(liveDup.json, { ok: true, status: 'duplicate' })
    assert.deepEqual((await bridge.getOperation(cmd2.id)).result, { tabs: [{ id: 1 }] })

    // External abort marks cancelled; a late result upgrades it to completed (cached).
    const controller = new AbortController()
    const req3 = bridge.request('tabs.list', {}, controller.signal)
    const poll3 = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    const [cmd3] = poll3.json.commands
    controller.abort(new Error('Verifier cancelled'))
    await assert.rejects(req3, /Verifier cancelled/u)
    const cancelled = bridge.getOperation(cmd3.id)
    assert.equal(cancelled.state, 'cancelled')
    const lateCancel = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd3.id, ok: true, result: { afterCancel: true } } })
    assert.deepEqual(lateCancel.json, { ok: true, status: 'cached' })
    const upgraded = bridge.getOperation(cmd3.id)
    assert.equal(upgraded.state, 'completed')
    assert.deepEqual(upgraded.result, { afterCancel: true })

    // listOperations: newest first, summaries omit results.
    const listed = bridge.listOperations({ limit: 10 })
    assert.ok(listed.length >= 4)
    for (const summary of listed) {
      assert.equal(typeof summary.operationId, 'string')
      assert.equal('result' in summary, false, 'summaries omit result')
      assert.equal(summary.hasResult, summary.hasResult === true)
    }
    const listedIds = listed.map(summary => summary.operationId)
    assert.ok(listedIds.includes(cmd1.id) && listedIds.includes(cmd2.id) && listedIds.includes(cmd3.id))
    for (let i = 1; i < listed.length; i++) {
      assert.ok((listed[i - 1].updatedAt ?? 0) >= (listed[i].updatedAt ?? 0), 'listOperations newest updatedAt first')
    }
    const limited = bridge.listOperations({ limit: 1 })
    assert.equal(limited.length, 1)
    assert.equal(limited[0].operationId, listed[0].operationId)

    // Diagnostics capture the lifecycle, leak no params/results, and keep only allowed fields.
    const diagnostics = bridge.getDiagnostics({ limit: 300 })
    const events = new Set(diagnostics.map(entry => entry.event))
    for (const required of ['request-start', 'queued', 'delivered', 'timeout', 'result-cached', 'result-duplicate', 'result-resolved', 'cancelled']) {
      assert.ok(events.has(required), 'diagnostics include ' + required + '; got ' + [...events].join(','))
    }
    const allowedKeys = new Set(['event', 'at', 'operationId', 'method', 'detail'])
    for (const entry of diagnostics) {
      for (const key of Object.keys(entry)) assert.ok(allowedKeys.has(key), 'unexpected diagnostic field ' + key)
      assert.equal(typeof entry.at, 'number')
    }
    const diagText = JSON.stringify(diagnostics)
    assert.ok(!diagText.includes('SECRET-PARAM'), 'params must not leak into diagnostics')
    assert.ok(!diagText.includes('SECRET-RESULT'), 'results must not leak into diagnostics')
    assert.ok(!diagText.includes('{"tabs"'), 'result payload must not leak into diagnostics')
    // Diagnostics are ordered oldest -> newest.
    for (let i = 1; i < diagnostics.length; i++) assert.ok(diagnostics[i].at >= diagnostics[i - 1].at)
  })

  it('caps diagnostics at 300 events and operation records at the configured max/TTL', { timeout: 15_000 }, async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 1000, diagnosticsMax: 300, operationMax: 3, operationTtlMs: 120, pollWaitMs: 100 })
    const { token } = await bridgeConnect(context)
    for (let i = 0; i < 90; i++) {
      const pending = bridge.request('tabs.list', { i })
      const polled = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
      const [command] = polled.json.commands
      await bridgeCall(context, 'respond', { body: { sessionToken: token, id: command.id, ok: true, result: { i } } })
      assert.deepEqual(await pending, { i })
    }
    const diagnostics = bridge.getDiagnostics({ limit: 500 })
    assert.equal(diagnostics.length, 300, 'diagnostics ring capped at 300')
    assert.equal(diagnostics.at(-1).event, 'result-resolved')
    const opsLimited = bridge.listOperations({ limit: 500 })
    assert.ok(opsLimited.length <= 3, 'operation records capped at operationMax, got ' + opsLimited.length)
    await sleep(180)
    const newestId = opsLimited[0].operationId
    assert.equal(bridge.getOperation(newestId).found, false, 'terminal records expire after the operation TTL')
  })

  it('drops oversized cached results and reports resultDropped', async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 1000, resultCharCap: 64, pollWaitMs: 100 })
    const { token } = await bridgeConnect(context)
    const pending = bridge.request('page.evaluate', {})
    const polled = await bridgeCall(context, 'poll', { body: { sessionToken: token } })
    const [command] = polled.json.commands
    await bridgeCall(context, 'respond', { body: { sessionToken: token, id: command.id, ok: true, result: { data: 'x'.repeat(200) } } })
    await pending
    const record = bridge.getOperation(command.id)
    assert.equal(record.state, 'completed')
    assert.equal(record.result, undefined)
    assert.equal(record.resultDropped, true)
    assert.equal(record.hasResult, false)
  })

  it('serves the WebSocket transport: auth, command delivery, ack/cancel, late/duplicate results, requeue, and replacement', { timeout: 20_000 }, async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, {
      operationTimeoutMs: 5000,
      ackLeaseMs: 120,
      pollWaitMs: 250,
      wsHeartbeatMs: 80,
      wsIdleMs: 600,
      wsAuthTimeoutMs: 300,
    })
    const server = await startUpgradeServer(context)
    servers.add(server)
    const { token, connect: connected } = await bridgeConnect(context)
    assert.ok(connected.features.includes('websocket'))

    // Origin mismatch is rejected at the HTTP upgrade with 403.
    await assert.rejects(
      RawWebSocket.connect(server.port, SOCKET_PATH, { origin: 'https://evil.example', host: '127.0.0.1:' + server.port }),
      error => error.status === 403,
    )
    // Wrong token: error frame then close 1008.
    const badTokenWs = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    badTokenWs.sendJson({ type: 'authenticate', protocol: 2, sessionToken: 'wrong-token' })
    const authError = await badTokenWs.waitForMessage(message => message.type === 'error')
    assert.match(String(authError.error), /auth/iu)
    assert.equal((await badTokenWs.waitForClose()).code, 1008)
    // Wrong protocol: error then close 1008.
    const badProtocolWs = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    badProtocolWs.sendJson({ type: 'authenticate', protocol: 1, sessionToken: token })
    assert.equal((await badProtocolWs.waitForMessage(message => message.type === 'error')).type, 'error')
    assert.equal((await badProtocolWs.waitForClose()).code, 1008)
    // First frame not authenticate: error then close 1008.
    const badFirstWs = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    badFirstWs.sendJson({ type: 'ack', ids: [] })
    assert.equal((await badFirstWs.waitForMessage(message => message.type === 'error')).type, 'error')
    assert.equal((await badFirstWs.waitForClose()).code, 1008)
    // No authenticate within wsAuthTimeoutMs: error then close 1008.
    const silentWs = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    assert.equal((await silentWs.waitForMessage(message => message.type === 'error', 1500)).type, 'error')
    assert.equal((await silentWs.waitForClose(1500)).code, 1008)

    // Authenticate and receive ready.
    const ws = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    ws.sendJson({ type: 'authenticate', protocol: 2, sessionToken: token })
    const ready = await ws.waitForMessage(message => message.type === 'ready')
    assert.deepEqual(ready, { type: 'ready', protocol: 2 })

    // Command delivery over WS, ack, result, result-accepted.
    const r1 = bridge.request('tabs.list', { tag: 'ws-one' })
    const commandMsg = await ws.waitForMessage(message => message.type === 'command')
    const cmd1 = commandMsg.command
    assert.equal(cmd1.method, 'tabs.list')
    assert.equal(cmd1.timeoutMs, 5000)
    assert.match(cmd1.id, /^chrome-/u)
    ws.sendJson({ type: 'ack', ids: [cmd1.id] })
    await waitForDiag(bridge, entry => entry.event === 'ack' && entry.operationId === cmd1.id && entry.detail === 'websocket')
    ws.sendJson({ type: 'result', id: cmd1.id, ok: true, result: { ws: 1 } })
    const accepted1 = await ws.waitForMessage(message => message.type === 'result-accepted' && message.id === cmd1.id)
    assert.deepEqual(accepted1, { type: 'result-accepted', id: cmd1.id, status: 'resolved' })
    assert.deepEqual(await r1, { ws: 1 })
    assert.equal(bridge.getOperation(cmd1.id).state, 'completed')
    assert.equal(bridge.getOperation(cmd1.id).delivery, 'websocket')

    // While WS is active, poll returns empty promptly and does not consume the queue.
    const pollStarted = Date.now()
    const polled = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.ok(Date.now() - pollStarted < 200, 'poll returns promptly while WS is active')
    assert.deepEqual(polled.json.commands, [])

    // Timeout over WS, then late result cached and duplicate rejected.
    const r2 = bridge.request('page.navigate', { tabId: 7, url: 'https://example.test' }, undefined, { timeoutMs: 120 })
    const cmd2Msg = await ws.waitForMessage(message => message.type === 'command' && message.command.method === 'page.navigate')
    const cmd2 = cmd2Msg.command
    const timeoutError = await r2.then(() => { throw new Error('expected timeout') }, caught => caught)
    assert.match(timeoutError.message, /^Chrome browser operation timed out/u)
    assert.equal(timeoutError.operationId, cmd2.id)
    assert.equal(timeoutError.code, 'operation-timeout')
    ws.sendJson({ type: 'result', id: cmd2.id, ok: true, result: { late: 'ws' } })
    const accepted2 = await ws.waitForMessage(message => message.type === 'result-accepted' && message.id === cmd2.id)
    assert.equal(accepted2.status, 'cached')
    assert.equal(bridge.getOperation(cmd2.id).state, 'completed')
    assert.deepEqual(bridge.getOperation(cmd2.id).result, { late: 'ws' })
    ws.sendJson({ type: 'result', id: cmd2.id, ok: true, result: { overwrite: true } })
    const accepted2Dup = await ws.waitForMessage(message => message.type === 'result-accepted' && message.id === cmd2.id)
    assert.equal(accepted2Dup.status, 'duplicate')
    assert.deepEqual(bridge.getOperation(cmd2.id).result, { late: 'ws' })

    // Cancel over WS: abort sends {type:'cancel', ids:[...]} immediately and records cancelled.
    const controller = new AbortController()
    const r3 = bridge.request('tabs.list', { tag: 'ws-cancel' }, controller.signal)
    const cmd3Msg = await ws.waitForMessage(message => message.type === 'command' && message.command.method === 'tabs.list')
    const cmd3 = cmd3Msg.command
    controller.abort(new Error('Verifier WS cancel'))
    await assert.rejects(r3, /Verifier WS cancel/u)
    const cancelFrame = await ws.waitForMessage(message => message.type === 'cancel' && message.ids.includes(cmd3.id))
    assert.deepEqual(cancelFrame.ids, [cmd3.id])
    assert.equal(bridge.getOperation(cmd3.id).state, 'cancelled')

    // Acked WS command survives WS close without requeue; HTTP result still resolves it.
    const r4 = bridge.request('tabs.list', { tag: 'ws-acked-close' })
    const cmd4Msg = await ws.waitForMessage(message => message.type === 'command')
    const cmd4 = cmd4Msg.command
    ws.sendJson({ type: 'ack', ids: [cmd4.id] })
    await waitForDiag(bridge, entry => entry.event === 'ack' && entry.operationId === cmd4.id && entry.detail === 'websocket')
    ws.close(1000, 'client done')
    await ws.waitForClose()
    await waitForDiag(bridge, entry => entry.event === 'ws-closed')
    const afterClosePoll = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.ok(afterClosePoll.json.commands.every(command => command.id !== cmd4.id), 'acked WS command is not requeued on close')
    const httpResult = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd4.id, ok: true, result: { afterClose: true } } })
    assert.equal(httpResult.json.status, 'resolved')
    assert.deepEqual(await r4, { afterClose: true })

    // Unacked WS command is requeued on WS close and delivered by poll.
    const ws2 = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    ws2.sendJson({ type: 'authenticate', protocol: 2, sessionToken: token })
    assert.equal((await ws2.waitForMessage(message => message.type === 'ready')).protocol, 2)
    const r5 = bridge.request('tabs.list', { tag: 'ws-unacked-close' })
    const cmd5Msg = await ws2.waitForMessage(message => message.type === 'command')
    const cmd5 = cmd5Msg.command
    ws2.destroy()
    await waitForDiag(bridge, entry => entry.event === 'requeue' && entry.operationId === cmd5.id)
    const redelivered = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2 } })
    assert.deepEqual(redelivered.json.commands.map(command => command.id), [cmd5.id], 'unacked WS command requeued on close')
    const ackPoll = await bridgeCall(context, 'poll', { body: { sessionToken: token, protocol: 2, acknowledged: [cmd5.id] } })
    assert.ok(ackPoll.json.commands.every(command => command.id !== cmd5.id))
    const resp5 = await bridgeCall(context, 'respond', { body: { sessionToken: token, id: cmd5.id, ok: true, result: { redelivered: true } } })
    assert.equal(resp5.json.status, 'resolved')
    assert.deepEqual(await r5, { redelivered: true })

    // A second authenticated WS replaces the first (old closes 1000) and receives commands.
    const ws3 = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    ws3.sendJson({ type: 'authenticate', protocol: 2, sessionToken: token })
    await ws3.waitForMessage(message => message.type === 'ready')
    const ws4 = await RawWebSocket.connect(server.port, SOCKET_PATH, { origin: EXTENSION_ORIGIN })
    ws4.sendJson({ type: 'authenticate', protocol: 2, sessionToken: token })
    await ws4.waitForMessage(message => message.type === 'ready')
    assert.equal((await ws3.waitForClose()).code, 1000)
    const r6 = bridge.request('tabs.list', { tag: 'ws-replaced' })
    const cmd6Msg = await ws4.waitForMessage(message => message.type === 'command')
    ws4.sendJson({ type: 'ack', ids: [cmd6Msg.command.id] })
    ws4.sendJson({ type: 'result', id: cmd6Msg.command.id, ok: true, result: { replaced: true } })
    assert.equal((await ws4.waitForMessage(message => message.type === 'result-accepted' && message.id === cmd6Msg.command.id)).status, 'resolved')
    assert.deepEqual(await r6, { replaced: true })

    // Diagnostics cover WS lifecycle.
    const wsEvents = new Set(bridge.getDiagnostics({ limit: 300 }).map(entry => entry.event))
    for (const required of ['ws-open', 'ws-authenticated', 'ws-closed', 'ws-error']) {
      assert.ok(wsEvents.has(required), 'diagnostics include ' + required)
    }

    // Explicit disconnect clears operation records and closes the WS.
    ws4.close(1000, 'bye')
    await ws4.waitForClose()
    const disconnected = await bridgeCall(context, 'disconnect', { body: { sessionToken: token } })
    assert.equal(disconnected.status, 200)
    assert.equal(bridge.getOperation(cmd1.id).found, false, 'disconnect clears operation records')
    assert.equal(bridge.getOperation(cmd2.id).found, false)
  })

  it('keeps operation records across reconnect and clears them on close()', async () => {
    const context = fakeBridgeContext({ withUpgrade: true })
    const bridge = await makeBridge(context, { operationTimeoutMs: 1000, pollWaitMs: 100 })
    const first = await bridgeConnect(context)
    const pending = bridge.request('tabs.list', {})
    const polled = await bridgeCall(context, 'poll', { body: { sessionToken: first.token } })
    const [command] = polled.json.commands
    await bridgeCall(context, 'respond', { body: { sessionToken: first.token, id: command.id, ok: true, result: { kept: true } } })
    await pending
    assert.equal(bridge.getOperation(command.id).found, true)

    // A new connect/reconnect must not wipe cached results.
    const second = await bridgeConnect(context)
    assert.notEqual(second.token, first.token)
    assert.equal(bridge.getOperation(command.id).found, true)
    assert.deepEqual(bridge.getOperation(command.id).result, { kept: true })
    assert.equal((await bridgeCall(context, 'poll', { body: { sessionToken: first.token } })).status, 401)

    // Explicit close() clears records and diagnostics.
    await bridge.close()
    bridges.delete(bridge)
    assert.equal(bridge.getOperation(command.id).found, false)
    assert.deepEqual(bridge.getDiagnostics(), [])
  })
})
// ---------------------------------------------------------------------------
// 4. dsh_browser_operation tool (lib/index.js) through the plugin harness
// ---------------------------------------------------------------------------

describe('dsh_browser_operation tool contract', () => {
  const pluginContexts = []
  const pluginServers = []

  afterEach(async () => {
    for (const server of pluginServers) await server.close().catch(() => {})
    pluginServers.length = 0
    for (const context of pluginContexts.splice(0)) await pluginDispose(context)
  })

  async function launchPlugin(config = {}) {
    const context = fakePluginContext()
    pluginContexts.push(context)
    await apply(context, config)
    return { context, tools: context.registered }
  }

  async function pairPlugin(context) {
    const pairing = (await context.credentials.readRecord(PLUGIN_PAIRING_KEY)).key
    const authorized = await bridgeCall(context, 'authorize', { origin: PLUGIN_ORIGIN, body: { pairingCode: pairing } })
    assert.equal(authorized.status, 200)
    const connected = await bridgeCall(context, 'connect', { origin: PLUGIN_ORIGIN, body: { pairToken: authorized.json.pairToken } })
    assert.equal(connected.status, 200)
    return { token: connected.json.sessionToken, connected: connected.json }
  }

  async function pollPlugin(context, token, { acknowledged, timeoutMs = 2000 } = {}) {
    return Promise.race([
      bridgeCall(context, 'poll', {
        origin: PLUGIN_ORIGIN,
        host: '127.0.0.1:3080',
        body: { sessionToken: token, protocol: 2, ...(acknowledged === undefined ? {} : { acknowledged }) },
      }),
      sleep(timeoutMs).then(() => { throw new Error('Timed out waiting for plugin poll') }),
    ])
  }

  async function nextPluginCommand(context, token, expectedMethod, timeoutMs = 2000) {
    const deadline = Date.now() + timeoutMs
    let last = undefined
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now())
      const response = await pollPlugin(context, token, { timeoutMs: remaining })
      last = response
      assert.equal(response.status, 200)
      const command = (response.json.commands ?? []).find(item => item.method === expectedMethod)
      if (command !== undefined) return command
      if ((response.json.commands ?? []).length > 0) {
        throw new Error('Unexpected first command(s) ' + JSON.stringify(response.json.commands.map(item => item.method)) + '; expected ' + expectedMethod)
      }
    }
    throw new Error('Timed out waiting for command ' + expectedMethod + '; last=' + JSON.stringify(last?.json))
  }

  async function respondPlugin(context, token, id, result, { ok = true, error } = {}) {
    const response = await bridgeCall(context, 'respond', {
      origin: PLUGIN_ORIGIN,
      host: '127.0.0.1:3080',
      body: { sessionToken: token, id, ok, ...(ok ? { result } : { error }) },
    })
    assert.equal(response.status, 200)
    return response.json
  }

  function execFor(controller) {
    return { agent: {}, signal: controller.signal }
  }

  it('registers the tool with the contract schema, recovery description, and default page-content fence', async () => {
    const { tools } = await launchPlugin()
    const tool = tools.get('dsh_browser_operation')
    assert.ok(tool !== undefined, 'dsh_browser_operation is registered')
    assert.equal(tool.name, 'dsh_browser_operation')
    const description = String(tool.description)
    for (const term of ['status', 'list', 'wait', 'reset_tab', 'diagnostics', 'operation id', 'timeout', 'Recovery', 'fenced']) {
      assert.ok(description.toLowerCase().includes(term.toLowerCase()), 'description mentions ' + term)
    }
    const props = tool.parameters.properties
    assert.deepEqual(props.action.enum, ['status', 'list', 'wait', 'reset_tab', 'restart_extension', 'diagnostics'])
    assert.equal(props.action.required, undefined, 'action is optional with default status')
    assert.equal(props.operationId.type, 'string')
    assert.equal(props.tabId.type, 'integer')
    assert.equal(props.timeoutMs.type, 'integer')
    assert.equal(props.limit.type, 'integer')
    assert.equal(tool.parameters.additionalProperties, false)
    const rendered = tool.output.render({}, { found: true, operationId: 'x', result: { text: 'page text' } })
    assert.ok(Array.isArray(rendered) && rendered.length === 1)
    assert.match(rendered[0].text, /UNTRUSTED_PAGE_CONTENT/u, 'operation results are fenced by default')
  })

  it('validates action-specific arguments and rejects foreign parameters', async () => {
    const { tools } = await launchPlugin()
    const tool = tools.get('dsh_browser_operation')
    const controller = new AbortController()
    const exec = execFor(controller)
    const reject = async (args, pattern) => {
      await assert.rejects(tool.execute(args, exec), error => {
        assert.match(String(error?.message ?? error), pattern)
        return true
      }, 'expected rejection for ' + JSON.stringify(args))
    }
    await reject({}, /operationId is required/iu)
    await reject({ action: 'status' }, /operationId is required/iu)
    await reject({ action: 'status', operationId: '' }, /operationId/iu)
    await reject({ action: 'status', operationId: '   ' }, /operationId/iu)
    await reject({ action: 'status', operationId: 'x'.repeat(129) }, /operationId/iu)
    await reject({ action: 'status', operationId: 7 }, /operationId|string/iu)
    await reject({ action: 'wait' }, /operationId is required/iu)
    await reject({ action: 'wait', operationId: 'x', timeoutMs: 999 }, /timeoutMs/iu)
    await reject({ action: 'wait', operationId: 'x', timeoutMs: 30001 }, /timeoutMs/iu)
    await reject({ action: 'wait', operationId: 'x', timeoutMs: 'soon' }, /timeoutMs|integer/iu)
    await reject({ action: 'list', limit: 0 }, /limit/iu)
    await reject({ action: 'list', limit: 51 }, /limit/iu)
    await reject({ action: 'diagnostics', limit: 0 }, /limit/iu)
    await reject({ action: 'diagnostics', limit: 201 }, /limit/iu)
    await reject({ action: 'reset_tab' }, /tabId is required/iu)
    await reject({ action: 'reset_tab', tabId: -1 }, /tabId/iu)
    await reject({ action: 'reset_tab', tabId: 1.5 }, /tabId|integer/iu)
    await reject({ action: 'bogus' }, /action|enum|one of/iu)
    await reject({ action: 'status', operationId: 'x', limit: 5 }, /limit does not apply/iu)
    await reject({ action: 'status', operationId: 'x', tabId: 1 }, /tabId does not apply/iu)
    await reject({ action: 'status', operationId: 'x', timeoutMs: 5000 }, /timeoutMs does not apply/iu)
    await reject({ action: 'list', operationId: 'x' }, /operationId does not apply/iu)
    await reject({ action: 'diagnostics', tabId: 4 }, /tabId does not apply/iu)
    await reject({ action: 'reset_tab', tabId: 4, timeoutMs: 5000 }, /timeoutMs does not apply/iu)
    await reject({ action: 'wait', operationId: 'x', limit: 1 }, /limit does not apply/iu)

    // Not found is not an error even when disconnected/there is no host record.
    const { context } = { context: pluginContexts.at(-1) }
    assert.ok(context.connected === undefined)
    const notFound = await tool.execute({ action: 'status', operationId: 'missing-op-1' }, exec)
    assert.equal(notFound.found, false)
    assert.equal(notFound.operationId, 'missing-op-1')
  })

  it('recovers a timed-out operation through status/wait/list/diagnostics/reset_tab without retrying it', { timeout: 15_000 }, async () => {
    const { context, tools } = await launchPlugin({ operationTimeoutMs: 120 })
    const { token } = await pairPlugin(context)
    const controller = new AbortController()
    const exec = execFor(controller)
    const operationTool = tools.get('dsh_browser_operation')
    const tabsTool = tools.get('dsh_browser_tabs')

    // A real tool call times out at the bridge; its operation id reaches the caller.
    const pendingCall = tabsTool.execute({ action: 'list' }, exec)
    const command = await nextPluginCommand(context, token, 'tabs.list')
    const timeoutError = await pendingCall.then(() => { throw new Error('expected timeout') }, error => error)
    assert.match(timeoutError.message, /^Chrome browser operation timed out/u)
    assert.ok(timeoutError.message.includes('Operation id: ' + command.id))
    assert.equal(timeoutError.operationId, command.id)
    assert.equal(timeoutError.code, 'operation-timeout')

    // Timeout status is visible on the host before the result arrives.
    const statusPromise = operationTool.execute({ action: 'status', operationId: command.id }, exec)
    const statusCommand = await nextPluginCommand(context, token, 'browser.operationStatus')
    assert.deepEqual(statusCommand.params, { operationId: command.id })
    await respondPlugin(context, token, statusCommand.id, { found: false, operationId: command.id })
    const timedOutStatus = await statusPromise
    assert.equal(timedOutStatus.found, true)
    assert.equal(timedOutStatus.state, 'timed_out')
    assert.equal(timedOutStatus.operationId, command.id)
    assert.equal(timedOutStatus.source, 'host')
    assert.match(timedOutStatus.error.message, /timed out/u)

    // The action finishes late; the result is accepted and recovered by id.
    const late = await respondPlugin(context, token, command.id, { tabs: [{ id: 7, url: 'https://example.test/' }] })
    assert.equal(late.status, 'cached')
    const recovered = await operationTool.execute({ action: 'status', operationId: command.id }, exec)
    assert.equal(recovered.found, true)
    assert.equal(recovered.state, 'completed')
    assert.equal(recovered.source, 'host')
    assert.deepEqual(recovered.result, { tabs: [{ id: 7, url: 'https://example.test/' }] })
    assert.equal(recovered.host.operationId, command.id)
    assert.equal(recovered.extension, undefined)

    // wait returns promptly for a terminal host operation.
    const waitStarted = Date.now()
    const waited = await operationTool.execute({ action: 'wait', operationId: command.id, timeoutMs: 5000 }, exec)
    assert.ok(Date.now() - waitStarted < 1000, 'wait returns promptly when terminal')
    assert.equal(waited.found, true)
    assert.equal(waited.state, 'completed')
    assert.deepEqual(waited.result, { tabs: [{ id: 7, url: 'https://example.test/' }] })

    // list merges host + extension, dedupes by id, newest first, and keeps result payloads out.
    const listPromise = operationTool.execute({ action: 'list', limit: 10 }, exec)
    const listCommand = await nextPluginCommand(context, token, 'browser.operationList')
    assert.deepEqual(listCommand.params, { limit: 10 })
    const future = Date.now() + 60_000
    await respondPlugin(context, token, listCommand.id, {
      operations: [
        { operationId: command.id, method: 'tabs.list', tabId: null, state: 'completed', hasResult: true, updatedAt: future - 1000 },
        { operationId: 'ext-only-1', method: 'page.click', tabId: 9, state: 'running', hasResult: false, updatedAt: future },
      ],
    })
    const listed = await listPromise
    const ids = listed.operations.map(item => item.operationId)
    assert.ok(ids.includes(command.id), 'host operation merged into list')
    assert.ok(ids.includes('ext-only-1'), 'extension-only operation merged into list')
    assert.equal(ids[0], 'ext-only-1', 'newest first')
    const mergedSummary = listed.operations.find(item => item.operationId === command.id)
    assert.equal(mergedSummary.source, 'both')
    const extensionOnly = listed.operations.find(item => item.operationId === 'ext-only-1')
    assert.equal(extensionOnly.source, 'extension')
    for (const summary of listed.operations) assert.equal('result' in summary, false, 'list has no result payload')

    // diagnostics merges host and extension events.
    const diagPromise = operationTool.execute({ action: 'diagnostics', limit: 50 }, exec)
    const diagCommand = await nextPluginCommand(context, token, 'browser.operationDiagnostics')
    assert.deepEqual(diagCommand.params, { limit: 50 })
    await respondPlugin(context, token, diagCommand.id, { events: [{ event: 'ext-test-event', at: 777, operationId: command.id, method: 'tabs.list' }] })
    const diagnostics = await diagPromise
    assert.ok(Array.isArray(diagnostics.host) && diagnostics.host.length > 0, 'host diagnostics returned')
    assert.ok(diagnostics.host.some(entry => entry.event === 'timeout' && entry.operationId === command.id), 'host timeout event present')
    assert.deepEqual(diagnostics.extension, [{ event: 'ext-test-event', at: 777, operationId: command.id, method: 'tabs.list' }])

    // reset_tab maps to browser.resetTab and returns the extension result.
    const resetPromise = operationTool.execute({ action: 'reset_tab', tabId: 42 }, exec)
    const resetCommand = await nextPluginCommand(context, token, 'browser.resetTab')
    assert.deepEqual(resetCommand.params, { tabId: 42 })
    const resetResult = { tabId: 42, released: 1, aborted: 1, debuggerDetached: true, warnings: [] }
    await respondPlugin(context, token, resetCommand.id, resetResult)
    assert.deepEqual(await resetPromise, resetResult)
  })

  it('bypasses a stuck per-tab queue for status, list, diagnostics, wait, and reset_tab', { timeout: 20_000 }, async () => {
    const { context, tools } = await launchPlugin({ operationTimeoutMs: 5000 })
    const { token } = await pairPlugin(context)
    const operationTool = tools.get('dsh_browser_operation')
    const snapshotTool = tools.get('dsh_browser_snapshot')
    const stuckController = new AbortController()
    const stuckExec = execFor(stuckController)

    // Occupy the tab:42 queue with an operation the extension never answers.
    let stuckSettled = false
    const stuck = snapshotTool.execute({ tabId: 42, maxChars: 500 }, stuckExec)
    stuck.then(() => { stuckSettled = true }, () => { stuckSettled = true })
    const snapshotCommand = await nextPluginCommand(context, token, 'page.snapshot')
    assert.equal(snapshotCommand.params.tabId, 42)

    // (a) status: host has the pending operation; the extension query must pass the stuck queue.
    const statusPromise = operationTool.execute({ action: 'status', operationId: snapshotCommand.id }, execFor(new AbortController()))
    const statusCommand = await nextPluginCommand(context, token, 'browser.operationStatus')
    assert.deepEqual(statusCommand.params, { operationId: snapshotCommand.id })
    await respondPlugin(context, token, statusCommand.id, {
      found: true, operationId: snapshotCommand.id, method: 'page.snapshot', tabId: 42, state: 'running',
      startedAt: 123, delivery: { state: 'pending', attempts: 0 },
      stages: [{ name: 'execute', at: 123 }],
    })
    const status = await statusPromise
    assert.equal(status.found, true)
    assert.equal(status.operationId, snapshotCommand.id)
    assert.equal(status.state, 'running')
    assert.equal(status.source, 'both')
    assert.equal(status.host.state, 'running')
    assert.equal(status.extension.state, 'running')
    assert.deepEqual(status.stages, [{ name: 'execute', at: 123 }])
    assert.equal(stuckSettled, false, 'stuck tab operation is still pending after status')

    // (b) list.
    const listPromise = operationTool.execute({ action: 'list', limit: 5 }, execFor(new AbortController()))
    const listCommand = await nextPluginCommand(context, token, 'browser.operationList')
    const now = Date.now()
    await respondPlugin(context, token, listCommand.id, {
      operations: [
        { operationId: snapshotCommand.id, method: 'page.snapshot', tabId: 42, state: 'running', hasResult: false, updatedAt: now },
        { operationId: 'ext-only-stuck', method: 'page.click', tabId: 42, state: 'running', hasResult: false, updatedAt: now + 5000 },
      ],
    })
    const listed = await listPromise
    assert.ok(listed.operations.some(item => item.operationId === 'ext-only-stuck'))
    assert.equal(listed.operations.find(item => item.operationId === snapshotCommand.id).source, 'both')
    assert.equal(stuckSettled, false, 'stuck tab operation is still pending after list')

    // (c) diagnostics.
    const diagPromise = operationTool.execute({ action: 'diagnostics', limit: 30 }, execFor(new AbortController()))
    const diagCommand = await nextPluginCommand(context, token, 'browser.operationDiagnostics')
    assert.deepEqual(diagCommand.params, { limit: 30 })
    await respondPlugin(context, token, diagCommand.id, { events: [{ event: 'ext-event-stuck', at: 5 }] })
    const diagnostics = await diagPromise
    assert.ok(diagnostics.host.some(entry => entry.event === 'delivered' && entry.operationId === snapshotCommand.id), 'host diagnostics include the stuck operation delivery')
    assert.deepEqual(diagnostics.extension, [{ event: 'ext-event-stuck', at: 5 }])
    assert.equal(stuckSettled, false, 'stuck tab operation is still pending after diagnostics')

    // (d) wait: polls status past the stuck queue and returns the running state at timeout.
    const waitExec = execFor(new AbortController())
    const waitStarted = Date.now()
    const waitPromise = operationTool.execute({ action: 'wait', operationId: snapshotCommand.id, timeoutMs: 1000 }, waitExec)
    let waitResult
    let waitDone = false
    waitPromise.then(value => { waitResult = value; waitDone = true }, error => { waitResult = error; waitDone = true })
    let statusQueries = 0
    // Poll interval is 250 ms, timeout 1000 ms: exactly 4 status queries are issued.
    for (let i = 0; i < 4; i++) {
      const query = await nextPluginCommand(context, token, 'browser.operationStatus', 2500)
      assert.deepEqual(query.params, { operationId: snapshotCommand.id })
      statusQueries += 1
      await respondPlugin(context, token, query.id, {
        found: true, operationId: snapshotCommand.id, method: 'page.snapshot', tabId: 42, state: 'running',
        delivery: { state: 'pending', attempts: 0 }, stages: [],
      })
    }
    await waitPromise
    assert.equal(waitDone, true)
    assert.ok(!(waitResult instanceof Error), 'wait resolved: ' + String(waitResult?.message))
    assert.ok(Date.now() - waitStarted >= 900, 'wait honored timeoutMs')
    assert.equal(waitResult.found, true)
    assert.equal(waitResult.state, 'running')
    assert.equal(waitResult.operationId, snapshotCommand.id)
    assert.equal(waitResult.source, 'both')
    assert.equal(statusQueries, 4)
    assert.equal(stuckSettled, false, 'stuck tab operation is still pending after wait')

    // (e) reset_tab bypasses the stuck queue and releases the tab.
    const resetPromise = operationTool.execute({ action: 'reset_tab', tabId: 42 }, execFor(new AbortController()))
    const resetCommand = await nextPluginCommand(context, token, 'browser.resetTab')
    assert.deepEqual(resetCommand.params, { tabId: 42 })
    const resetResult = { tabId: 42, released: 1, aborted: 1, debuggerDetached: true, warnings: [] }
    await respondPlugin(context, token, resetCommand.id, resetResult)
    assert.deepEqual(await resetPromise, resetResult)
    assert.equal(stuckSettled, false, 'reset_tab is recovery only; it does not invent a result for the stuck operation')

    // Cleanup: abort the stuck call and wait for it to reject.
    stuckController.abort(new Error('Verifier cleanup'))
    await assert.rejects(stuck, /Verifier cleanup/u)
  })
})

// ---------------------------------------------------------------------------
// 5. Popup Recovery UI (extension/popup.*)
// ---------------------------------------------------------------------------

describe('popup Recovery UI contract', () => {
  const popupDir = new URL('../extension/', import.meta.url)

  async function popupFiles() {
    return {
      html: await readFile(new URL('popup.html', popupDir), 'utf8'),
      js: await readFile(new URL('popup.js', popupDir), 'utf8'),
      css: await readFile(new URL('popup.css', popupDir), 'utf8'),
    }
  }

  function fakeElement(id) {
    const listeners = new Map()
    return {
      id,
      textContent: '',
      hidden: false,
      disabled: false,
      title: '',
      value: '',
      dataset: {},
      attributes: {},
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type).push(listener)
      },
      removeEventListener(type, listener) {
        const list = listeners.get(type) ?? []
        const index = list.indexOf(listener)
        if (index >= 0) list.splice(index, 1)
      },
      setAttribute(name, value) { this.attributes[name] = value },
      append() {},
      replaceChildren() {},
      focus() {},
      async click() {
        for (const listener of [...(listeners.get('click') ?? [])]) await listener({ isTrusted: true, button: 0, detail: 1, timeStamp: 0, preventDefault() {} })
      },
    }
  }

  async function runPopup({ responses, activeTab = { id: 42 }, noActiveTab = false }) {
    const { js } = await popupFiles()
    const nodes = new Map()
    const ids = ['status', 'notes-feedback', 'connect', 'disconnect', 'settings', 'note-mode', 'page-notes', 'all-notes',
      'poi-feedback', 'poi-mode', 'page-pois', 'all-pois', 'recovery-transport', 'recovery-active', 'recovery-pending',
      'recovery-total', 'recovery-retry', 'recovery-reset', 'recovery-feedback']
    for (const id of ids) nodes.set('#' + id, fakeElement(id))
    const sent = []
    const runtime = {
      lastError: undefined,
      id: 'test',
      openOptionsPage() {},
      sendMessage(message, callback) {
        sent.push(message)
        const handler = responses[message.type]
        const value = typeof handler === 'function' ? handler(message) : handler
        setTimeout(() => callback(value), 0)
      },
    }
    const chrome = {
      runtime,
      tabs: { async query(query) { return query?.active === true && !noActiveTab ? [activeTab] : [] } },
    }
    const document = {
      title: '',
      querySelector(selector) { return nodes.get(selector) ?? fakeElement(selector) },
      querySelectorAll() { return [] },
      createElement() { return fakeElement('created') },
    }
    const context = {
      document,
      chrome,
      window: { close() {} },
      location: { search: '' },
      URLSearchParams,
      setTimeout,
      clearTimeout,
      console,
    }
    const { runInContext, createContext } = await import('node:vm')
    const vmContext = createContext(context)
    runInContext(js, vmContext, { filename: 'popup.js' })
    await sleep(30)
    await sleep(30)
    return { nodes, sent, runtime, chrome, context: vmContext }
  }

  it('has the recovery markup, accessibility hooks, existing menus, and valid JS/CSS', async () => {
    const { html, js, css } = await popupFiles()
    for (const id of ['recovery-panel', 'recovery-transport', 'recovery-active', 'recovery-pending', 'recovery-total', 'recovery-retry', 'recovery-reset', 'recovery-feedback']) {
      assert.ok(html.includes('id="' + id + '"'), 'popup.html has #' + id)
    }
    assert.match(html, />Retry pending results</u)
    assert.match(html, />Reset active tab</u)
    assert.match(html, /<h2[^>]*>Recovery<\/h2>/u)
    assert.match(html, /id="recovery-feedback"[^>]*role="status"/u)
    assert.match(html, /id="recovery-transport"[^>]*role="status"/u)
    // Existing menus/connection controls remain.
    for (const marker of ['connection-panel', 'note-mode', 'page-notes', 'all-notes', 'poi-mode', 'page-pois', 'all-pois', 'connect', 'disconnect', 'settings']) {
      assert.ok(html.includes(marker), 'popup.html preserves ' + marker)
    }
    for (const type of ['DSH_RECOVERY_STATE', 'DSH_RECOVERY_RETRY', 'DSH_RECOVERY_RESET_TAB']) {
      assert.ok(js.includes(type), 'popup.js handles ' + type)
    }
    assert.match(js, /chrome\.tabs\.query\(\s*\{\s*active:\s*true,\s*currentWindow:\s*true\s*\}\s*\)/u)
    assert.match(js, /Released /u)
    assert.match(css, /\.recovery-panel/u)
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    await run(process.execPath, ['--check', fileURLToPath(new URL('popup.js', popupDir))])
  })

  it('renders transport + counts, retries pending results, and resets the active tab', async () => {
    const responses = {
      status: { connected: true, origin: 'https://dsh.example', transport: 'websocket', operations: { active: 1, pendingDelivery: 2, total: 3 } },
      DSH_RECOVERY_STATE: {
        ok: true, connected: true, transport: 'websocket',
        active: [{ operationId: 'op-1', method: 'page.click', tabId: 42, state: 'running', startedAt: 1 }],
        pendingDelivery: [
          { operationId: 'op-2', method: 'tabs.list', state: 'completed', attempts: 1, lastError: 'timeout' },
          { operationId: 'op-3', method: 'page.snapshot', state: 'completed', attempts: 2, lastError: 'timeout' },
        ],
        totalStored: 3,
      },
      DSH_RECOVERY_RETRY: { ok: true, pending: 2 },
      DSH_RECOVERY_RESET_TAB: { ok: true, tabId: 42, released: 2, aborted: 1, debuggerDetached: true, warnings: ['debugger busy'] },
    }
    const { nodes, sent } = await runPopup({ responses })
    assert.equal(nodes.get('#status').textContent, 'Connected via WebSocket')
    assert.equal(nodes.get('#recovery-transport').textContent, 'Transport: WebSocket')
    assert.equal(nodes.get('#recovery-active').textContent, '1')
    assert.equal(nodes.get('#recovery-pending').textContent, '2')
    assert.equal(nodes.get('#recovery-total').textContent, '3')
    assert.equal(nodes.get('#recovery-retry').disabled, false)
    assert.equal(nodes.get('#recovery-reset').disabled, false)
    assert.ok(sent.some(message => message.type === 'status'))
    assert.ok(sent.some(message => message.type === 'DSH_RECOVERY_STATE'))

    // Retry.
    const statusCallsBefore = sent.filter(message => message.type === 'status').length
    await nodes.get('#recovery-retry').click()
    await sleep(60)
    assert.ok(sent.some(message => message.type === 'DSH_RECOVERY_RETRY'), 'retry sends DSH_RECOVERY_RETRY')
    assert.match(nodes.get('#recovery-feedback').textContent, /Retry requested for 2 pending result\(s\)/u)
    assert.equal(nodes.get('#recovery-feedback').hidden, false)
    assert.equal(nodes.get('#recovery-feedback').dataset.state, 'ok')
    assert.ok(sent.filter(message => message.type === 'status').length > statusCallsBefore, 'refresh after retry')
    assert.equal(nodes.get('#recovery-retry').disabled, false, 'retry button re-enabled after completion')

    // Reset active tab.
    await nodes.get('#recovery-reset').click()
    await sleep(60)
    const resetMessage = sent.find(message => message.type === 'DSH_RECOVERY_RESET_TAB')
    assert.ok(resetMessage !== undefined, 'reset sends DSH_RECOVERY_RESET_TAB')
    assert.equal(resetMessage.tabId, 42, 'reset passes the active tab id')
    const feedback = nodes.get('#recovery-feedback').textContent
    assert.match(feedback, /Released 2 operation\(s\)/u)
    assert.match(feedback, /aborted 1/u)
    assert.match(feedback, /debugger detached/u)
    assert.match(feedback, /1 warning\(s\): debugger busy/u)
    assert.equal(nodes.get('#recovery-feedback').dataset.state, 'ok')
    assert.equal(nodes.get('#recovery-reset').disabled, false)
  })

  it('disables reset without an active tab and degrades visibly for old/broken backgrounds', async () => {
    const responses = {
      status: { connected: true, origin: 'https://dsh.example' },
      DSH_RECOVERY_STATE: { ok: true, connected: true, transport: 'poll', active: [], pendingDelivery: [], totalStored: 0 },
    }
    const noTab = await runPopup({ responses, noActiveTab: true })
    assert.equal(noTab.nodes.get('#status').textContent, 'Connected to DSH Web', 'old status shape still shows connected')
    assert.equal(noTab.nodes.get('#recovery-transport').textContent, 'Transport: polling')
    assert.equal(noTab.nodes.get('#recovery-reset').disabled, true, 'reset disabled without active tab')
    assert.equal(noTab.nodes.get('#recovery-retry').disabled, false)
    await noTab.nodes.get('#recovery-reset').click()
    await sleep(30)
    assert.ok(!noTab.sent.some(message => message.type === 'DSH_RECOVERY_RESET_TAB'), 'no reset message without active tab')

    const broken = await runPopup({
      responses: {
        status: { connected: true, transport: 'poll' },
        DSH_RECOVERY_STATE: undefined,
      },
    })
    assert.equal(broken.nodes.get('#recovery-transport').textContent, 'Transport: unavailable')
    assert.match(broken.nodes.get('#recovery-feedback').textContent, /Recovery is unavailable/u)
    assert.equal(broken.nodes.get('#recovery-feedback').dataset.state, 'error')
    assert.equal(broken.nodes.get('#recovery-retry').disabled, true)
    assert.equal(broken.nodes.get('#recovery-reset').disabled, true)

    const refused = await runPopup({
      responses: {
        status: { connected: false },
        DSH_RECOVERY_STATE: { ok: false, error: 'background busy' },
      },
    })
    assert.equal(refused.nodes.get('#recovery-transport').textContent, 'Transport: none')
    assert.match(refused.nodes.get('#recovery-feedback').textContent, /Recovery state unavailable: background busy/u)
    assert.equal(refused.nodes.get('#recovery-feedback').dataset.state, 'error')
  })
})

// ---------------------------------------------------------------------------
// 6. Documentation and version consistency
// ---------------------------------------------------------------------------

describe('reliability documentation and release metadata', () => {
  it('documents the operation tool, WebSocket transport, recovery workflow, and popup in README and SKILL', async () => {
    const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
    const skill = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
    for (const [name, text] of [['README.md', readme], ['skills/chrome-browser/SKILL.md', skill]]) {
      assert.ok(text.includes('dsh_browser_operation'), name + ' documents dsh_browser_operation')
      assert.match(text, /WebSocket/u, name + ' documents WebSocket transport')
      assert.match(text, /Recovery|recovery/u, name + ' documents recovery')
      assert.match(text, /operationId|operation id/u, name + ' documents operation ids')
      for (const action of ['status', 'list', 'wait', 'reset_tab', 'diagnostics']) {
        assert.ok(text.includes(action), name + ' documents operation action ' + action)
      }
      assert.match(text, /retry|Retry/u, name + ' covers retrying results/actions')
    }
    assert.match(readme, /popup/iu, 'README mentions the popup Recovery controls')
    assert.match(skill, /popup/iu, 'SKILL mentions the popup Recovery controls')
    assert.match(skill, /do not retry|not retry|never retry/iu, 'SKILL warns against blindly retrying uncertain actions')
    // Existing documented contracts must survive the additions.
    for (const phrase of ['dsh_browser_tabs', 'dsh_browser_workbook_resize', 'dsh_browser_workbook_fill']) {
      assert.ok(skill.includes(phrase), 'existing SKILL docs keep ' + phrase)
    }
    assert.match(skill, /visible `sheetName`/u, 'SKILL keeps the visible sheetName contract')
  })

  it('keeps package.json and manifest.json versions consistent at the target release', async () => {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
    assert.equal(pkg.version, manifest.version, 'package.json and manifest.json versions match')
    assert.equal(pkg.version, '0.2.5', 'target release version is 0.2.5')
  })
})

function text_contains(text, phrase) {
  return text.includes(phrase)
}

// ---------------------------------------------------------------------------
// 8. Extension manifest CSP for the command WebSocket
//
// Chrome enforces extension_pages connect-src on the service worker before the
// WebSocket request leaves the extension. A policy with only http(s)/https
// sources silently blocks ws://127.0.0.1:* (the default DSH origin), so the
// transport would fall back to polling forever. This is a regression guard for
// that live-found failure.
// ---------------------------------------------------------------------------

function parseCspDirectives(policy) {
  const directives = new Map()
  for (const part of String(policy).split(';')) {
    const tokens = part.trim().split(/\s+/u).filter(Boolean)
    if (tokens.length === 0) continue
    directives.set(tokens[0].toLowerCase(), tokens.slice(1))
  }
  return directives
}

function defaultPortForScheme(scheme) {
  return scheme === 'http:' || scheme === 'ws:' ? '80' : '443'
}

/** Match one CSP host-source or scheme-source against a URL (for test evidence). */
function cspSourceAllowsUrl(source, url) {
  const lower = source.toLowerCase()
  if (lower === "'self'") return false
  if (/^[a-z][a-z0-9+.-]*:$/u.test(lower)) return lower.slice(0, -1) === url.protocol.slice(0, -1).toLowerCase()
  const match = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^/:]+)(?::(\*|\d+))?$/u.exec(lower)
  if (match === null) return false
  const [, scheme, host, port] = match
  if (scheme !== url.protocol.slice(0, -1).toLowerCase()) return false
  if (host !== url.hostname.toLowerCase()) return false
  if (port === '*') return true
  if (port !== undefined) return (url.port || defaultPortForScheme(url.protocol)) === port
  return url.port === '' || url.port === defaultPortForScheme(url.protocol)
}

function cspAllowsUrl(sources, rawUrl) {
  const url = new URL(rawUrl)
  return sources.some(source => cspSourceAllowsUrl(source, url))
}

describe('extension manifest CSP for the WebSocket transport', () => {
  async function manifestCsp() {
    const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
    assert.equal(typeof manifest.content_security_policy?.extension_pages, 'string', 'manifest declares extension_pages CSP')
    return { manifest, policy: manifest.content_security_policy.extension_pages, directives: parseCspDirectives(manifest.content_security_policy.extension_pages) }
  }

  it('allows WebSocket and HTTP(S) sources for supported DSH origins while keeping script/object restrictions', async () => {
    const { manifest, policy, directives } = await manifestCsp()
    assert.equal(manifest.version, '0.2.5')
    assert.equal(manifest.manifest_version, 3)

    const scriptSources = directives.get('script-src') ?? []
    assert.deepEqual(scriptSources, ["'self'"], 'script-src stays self-only')
    assert.ok(!scriptSources.some(source => /unsafe-inline|unsafe-eval|^https?:|^ws:|^wss:/u.test(source)), 'no relaxed script sources')
    const objectSources = directives.get('object-src') ?? []
    assert.ok(objectSources.includes("'none'"), 'object-src stays none')

    const connectSources = directives.get('connect-src') ?? []
      for (const invalid of ['http://[::1]:*', 'https://[::1]:*', 'ws://[::1]:*', 'wss://[::1]:*']) {
        assert.ok(!connectSources.includes(invalid), 'connect-src omits Chrome-invalid bracketed IPv6 source ' + invalid)
      }
    assert.ok(connectSources.includes("'self'"), 'connect-src keeps self')
    for (const required of [
      'http://127.0.0.1:*', 'https://127.0.0.1:*', 'ws://127.0.0.1:*', 'wss://127.0.0.1:*',
      'http://localhost:*', 'https://localhost:*', 'ws://localhost:*', 'wss://localhost:*',
      
      'https:', 'wss:',
    ]) {
      assert.ok(connectSources.includes(required), 'connect-src includes ' + required + ' in: ' + policy)
    }
    // Plaintext WebSocket is allowed only for loopback hosts; remote DSH Web must use wss/https.
    const plaintextWsSources = connectSources.filter(source => source.toLowerCase().startsWith('ws://'))
    assert.deepEqual(
      [...plaintextWsSources].sort(),
      ['ws://127.0.0.1:*', 'ws://localhost:*'].sort(),
      'plaintext ws is loopback-only (127.0.0.1, localhost); bracketed IPv6 is not a valid CSP host-source',
    )
    assert.ok(!connectSources.includes('ws:'), 'no blanket ws: source')
    assert.ok(!connectSources.includes('http:'), 'no blanket http: source')
    assert.equal(cspAllowsUrl(connectSources, 'ws://dsh.example.ts.net/dsh-browser-extension/socket'), false, 'remote plaintext ws is not allowed')
    assert.equal(cspAllowsUrl(connectSources, 'ws://[::2]:3080/dsh-browser-extension/socket'), false, 'non-loopback IPv6 plaintext ws is not allowed')

    // The actual socket URLs the extension client builds for supported origins must be allowed.
    const { extensionSocketUrl } = await importModule('../extension/extension-socket-client.js')
    const { normalizeDshOrigin, DEFAULT_DSH_ORIGIN } = await importModule('../extension/origin.js')
      // Cleartext IPv6 literal loopback is accepted by origin normalization and builds a
      // ws://[::1] URL, but Chrome cannot grant it in extension_pages CSP: the bracketed
      // host-source is invalid and ignored. Use http://localhost (localhost resolves to ::1).
      assert.equal(normalizeDshOrigin('http://[::1]:3080'), 'http://[::1]:3080', 'origin normalization still accepts IPv6 loopback')
      assert.equal(extensionSocketUrl('http://[::1]:3080'), 'ws://[::1]:3080/dsh-browser-extension/socket')
      assert.equal(cspAllowsUrl(connectSources, 'ws://[::1]:3080/dsh-browser-extension/socket'), false, 'cleartext bracketed IPv6 ws is not CSP-grantable; use ws://localhost')
      assert.equal(cspAllowsUrl(connectSources, 'http://[::1]:3080/dsh-browser-extension/poll'), false, 'cleartext bracketed IPv6 http is not CSP-grantable; use http://localhost')
      // Secure IPv6 is allowed by the broad scheme sources.
      assert.equal(cspAllowsUrl(connectSources, 'wss://[::1]:3443/dsh-browser-extension/socket'), true, 'wss: scheme source allows secure IPv6 WebSocket')
      assert.equal(cspAllowsUrl(connectSources, 'https://[::1]:3443/dsh-browser-extension/poll'), true, 'https: scheme source allows secure IPv6 HTTP')
    const origins = [
      DEFAULT_DSH_ORIGIN,
      'http://localhost:3080',
      
      'https://dsh.example.ts.net',
      'https://127.0.0.1:3443',
      'https://localhost:3443',
      'https://[::1]:3443',
    ]
    for (const origin of origins) {
      assert.equal(normalizeDshOrigin(origin), origin, origin + ' is a supported DSH origin')
      const socketUrl = extensionSocketUrl(origin)
      assert.equal(cspAllowsUrl(connectSources, socketUrl), true, 'connect-src must allow WebSocket URL ' + socketUrl + ' for ' + origin)
      assert.equal(cspAllowsUrl(connectSources, origin + '/dsh-browser-extension/poll'), true, 'connect-src must allow poll URL for ' + origin)
      assert.equal(cspAllowsUrl(connectSources, origin + '/dsh-browser-extension/respond'), true, 'connect-src must allow respond URL for ' + origin)
    }
  })

  it('the regression matcher rejects the old http-only CSP for WebSocket URLs', async () => {
    const { directives } = await manifestCsp()
    const oldPolicy = "script-src 'self'; object-src 'none'; connect-src 'self' http://127.0.0.1:* https://127.0.0.1:* https:;"
    const oldSources = parseCspDirectives(oldPolicy).get('connect-src')
    const newSources = directives.get('connect-src')
    for (const socketUrl of [
      'ws://127.0.0.1:3080/dsh-browser-extension/socket',
      'ws://localhost:3080/dsh-browser-extension/socket',
      
      'wss://dsh.example.ts.net/dsh-browser-extension/socket',
      'wss://[::1]:3443/dsh-browser-extension/socket',
    ]) {
      assert.equal(cspAllowsUrl(oldSources, socketUrl), false, 'old CSP must not allow ' + socketUrl)
      assert.equal(cspAllowsUrl(newSources, socketUrl), true, 'new CSP must allow ' + socketUrl)
    }
    // The exact pre-fix failure: an http source does not cover ws on the same host.
    assert.equal(cspAllowsUrl(['http://127.0.0.1:*'], 'ws://127.0.0.1:3080/dsh-browser-extension/socket'), false)
  })
})


// ---------------------------------------------------------------------------
// 7. Extension service-worker reliability (extension/background.js)
//
// The worker is loaded as a real service-worker script inside a VM with a
// chrome/fetch/timer harness. Only state accessors and a few exported entry
// points are appended for test setup; the behaviour under test is the real
// script code. Long timers (>= 5 s) are captured so watchdog/lease deadlines
// can be fired deterministically.
// ---------------------------------------------------------------------------

const BACKGROUND_MODULE_PATHS = [
  'download-capture', 'capture-buffer', 'origin', 'poi', 'element-target', 'evaluation-sanitize', 'page-content',
  'google-sheets-page', 'workbook-resize-page', 'workbook-fill-page', 'workbook-fill', 'workbook-resize',
  'google-sheets', 'google-sheets-settings', 'download-settings', 'devtools-settings', 'element-inspect',
  'element-edit', 'find-accessible', 'find-query', 'type-fast-settings', 'workbook-settings', 'frame-context',
  'tab-load', 'operation-ledger', 'extension-socket-client',
]
let backgroundModuleGlobalsPromise
function backgroundModuleGlobals() {
  backgroundModuleGlobalsPromise ??= (async () => {
    const globals = {}
    for (const name of BACKGROUND_MODULE_PATHS) {
      const module = await importModule('../extension/' + name + '.js')
      Object.assign(globals, module)
    }
    return globals
  })()
  return backgroundModuleGlobalsPromise
}

const WORKER_SHIM = `
;globalThis.__worker = {
  get activeSession() { return activeSession },
  set activeSession(value) { activeSession = value },
  get operationLedger() { return operationLedger },
  set operationLedger(value) { operationLedger = value },
  get startupRecoveryTask() { return startupRecoveryTask },
  set startupRecoveryTask(value) { startupRecoveryTask = value },
  get reliabilityInitTask() { return reliabilityInitTask },
  set reliabilityInitTask(value) { reliabilityInitTask = value },
  get transportMode() { return transportMode },
  set transportMode(value) { transportMode = value },
  get wsReady() { return wsReady },
  get extensionTrace() { return extensionTrace },
  get pendingAcks() { return pendingAcks },
  get pollTask() { return pollTask },
  get inFlightCommands() { return inFlightCommands },
  get outboxInFlight() { return outboxInFlight },
  receiveBrowserCommand, handleBrowserRequest, clearSession, disconnect, restoreSession, initializeReliability,
  ensureLedger, ensureStartupRecovery, kickOutbox, resetTab, runRecoveryCommand, executeBrowserOperation,
  acknowledgeIncomingCommand, flushPendingAcks, takePendingAcks, maybeStartWebSocket, handleWebSocketFrame,
  stopWebSocketTransport, startPollLoop, stopPollLoop, recordDiagnostic,
  deliveryTimeoutMs, commandWatchdogMs, outboxRetryDelayMs,
  acquireCommandSlot, releaseCommandSlot,
  operationStatusSummary, recoveryStateSnapshot,
  MAX_POLL_WORKERS, MAX_IN_FLIGHT_COMMANDS, OUTBOX_ALARM, OUTBOX_ALARM_PERIOD_MINUTES,
  OUTBOX_RETRY_BACKOFF_MS, WS_RESULT_ACK_TIMEOUT_MS, WS_RECONNECT_BACKOFF_MS,
  DEBUGGER_ATTACH_TIMEOUT_MS, DEBUGGER_COMMAND_TIMEOUT_MS, TAB_RESET_DETACH_TIMEOUT_MS,
  DELIVERY_TIMEOUT_MS, DELIVERY_MAX_TIMEOUT_MS, DELIVERY_LARGE_PAYLOAD_CHARS,
  WATCHDOG_MIN_MS, WATCHDOG_MAX_MS, WATCHDOG_MARGIN_MS, WATCHDOG_FALLBACK_MS, WATCHDOG_WORKBOOK_MS,
  EXTENSION_TRACE_LIMIT, SESSION_KEY, STARTUP_INTERRUPTED_MESSAGE,
}
`

class BackgroundFakeWebSocket {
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
    BackgroundFakeWebSocket.instances.push(this)
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) { this.listeners.get(type)?.delete(listener) }

  send(data) {
    if (this.readyState !== 1) throw new Error('BackgroundFakeWebSocket is not open')
    this.sent.push(JSON.parse(String(data)))
  }

  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason })
    if (this.readyState === 0 || this.readyState === 1) this.readyState = 2
  }

  #emit(type, event) {
    const handler = this['on' + type]
    if (typeof handler === 'function') handler(event)
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  open() { this.readyState = 1; this.#emit('open', {}) }

  message(value) { this.#emit('message', { data: JSON.stringify(value) }) }

  serverClose(code = 1000, reason = '') {
    if (this.readyState === 3) return
    this.readyState = 3
    this.#emit('close', { code, reason })
  }

  error() { this.#emit('error', {}) }
}

async function createBackgroundHarness() {
  const globals = await backgroundModuleGlobals()
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  const workerSource = source
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
  assert.ok(workerSource.includes('function initializeReliability'), 'background.js has initializeReliability')

  const behavior = {
    tabsQuery: async () => [{ id: 1, windowId: 1, active: false, title: 'Example', url: 'https://example.test/' }],
    tabsGet: async id => ({ id, windowId: 1, active: true, title: 'Example', url: 'https://example.test/', status: 'complete' }),
    tabsUpdate: async (id, props) => ({ id, ...props }),
    debuggerCalls: [],
    debuggerAttach: async () => {},
    debuggerDetach: async () => {},
    debuggerSend: async () => ({}),
    respond: async () => new Response(JSON.stringify({ ok: true, status: 'resolved' }), { status: 200 }),
    respondCalls: [],
    pollCalls: 0,
    pollAborts: 0,
    disconnectCalls: 0,
    fetched: [],
    alarms: [],
    alarmClears: [],
    storageLocal: {},
    storageSession: {},
    messageListeners: [],
    longTimers: new Map(),
    longSeq: 0,
  }

  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const trackedIntervals = new Set()

  function setTimeoutStub(fn, ms, ...args) {
    const delay = Number(ms)
    if (delay >= 5000) {
      const handle = { __long: true, id: ++behavior.longSeq, unref() {} }
      behavior.longTimers.set(handle.id, { ms: delay, fn: () => fn(...args) })
      return handle
    }
    return realSetTimeout(fn, ms, ...args)
  }
  function clearTimeoutStub(handle) {
    if (handle !== null && typeof handle === 'object' && handle.__long === true) {
      behavior.longTimers.delete(handle.id)
      return
    }
    realClearTimeout(handle)
  }
  function setIntervalStub(fn, ms, ...args) {
    const handle = realSetInterval(fn, ms, ...args)
    trackedIntervals.add(handle)
    return handle
  }
  function clearIntervalStub(handle) {
    trackedIntervals.delete(handle)
    realClearInterval(handle)
  }

  async function fetchStub(input, init = {}) {
    const url = new URL(String(input))
    const path = url.pathname
    let body
    try { body = init.body === undefined ? undefined : JSON.parse(init.body) } catch { body = init.body }
    behavior.fetched.push({ path, body })
    if (path === '/dsh-browser-extension/poll') {
      behavior.pollCalls += 1
      return new Promise((resolve, reject) => {
        const signal = init.signal
        const onAbort = () => {
          behavior.pollAborts += 1
          reject(signal?.reason instanceof Error ? signal.reason : new Error('poll aborted'))
        }
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (path === '/dsh-browser-extension/respond') {
      behavior.respondCalls.push(body)
      return behavior.respond(url, init, body)
    }
    if (path === '/dsh-browser-extension/disconnect') {
      behavior.disconnectCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (path === '/dsh-browser-extension/authorize') {
      return new Response(JSON.stringify({ protocol: 1, pairToken: 'pair-token' }), { status: 200 })
    }
    if (path === '/dsh-browser-extension/connect') {
      return new Response(JSON.stringify({ protocol: 1, sessionToken: 'connected-token', features: ['operation-recovery'] }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const readStorage = (store, key) => {
    if (key === undefined || key === null) return { ...store }
    if (typeof key === 'string') return { [key]: store[key] }
    if (Array.isArray(key)) return Object.fromEntries(key.map(name => [name, store[name]]))
    if (typeof key === 'object') {
      const out = {}
      for (const [name, fallback] of Object.entries(key)) out[name] = store[name] === undefined ? fallback : store[name]
      return out
    }
    return {}
  }
  const removeStorage = (store, keys) => {
    for (const name of Array.isArray(keys) ? keys : [keys]) delete store[name]
  }

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onExtensionLoaded: { addListener() {} },
      onMessage: {
        addListener(listener) { behavior.messageListeners.push(listener) },
        removeListener(listener) { const i = behavior.messageListeners.indexOf(listener); if (i >= 0) behavior.messageListeners.splice(i, 1) },
      },
      getURL: path => 'chrome-extension://' + 'a'.repeat(32) + '/' + path,
      getPlatformInfo: async () => ({}),
    },
    storage: {
      local: {
        async get(key) { return readStorage(behavior.storageLocal, key) },
        async set(values) { Object.assign(behavior.storageLocal, values) },
        async remove(keys) { removeStorage(behavior.storageLocal, keys) },
        async setAccessLevel() {},
      },
      session: {
        async get(key) { return readStorage(behavior.storageSession, key) },
        async set(values) { Object.assign(behavior.storageSession, values) },
        async remove(keys) { removeStorage(behavior.storageSession, keys) },
      },
      onChanged: { addListener() {} },
    },
    alarms: {
      async get(name) { return behavior.alarms.find(alarm => alarm.name === name) },
      async create(name, info) { behavior.alarms.push({ name, info }) },
      async clear(name) {
        behavior.alarmClears.push(name)
        const index = behavior.alarms.findIndex(alarm => alarm.name === name)
        if (index >= 0) behavior.alarms.splice(index, 1)
      },
      onAlarm: { addListener() {} },
    },
    tabs: {
      async query(query) { return behavior.tabsQuery(query) },
      async get(id) { return behavior.tabsGet(id) },
      async update(id, props) { return behavior.tabsUpdate(id, props) },
      async remove() {},
      async create(props) { return { id: 99, ...props } },
      async sendMessage() { return {} },
      onRemoved: { addListener() {} },
      onUpdated: { addListener() {} },
    },
    debugger: {
      async attach(target) { behavior.debuggerCalls.push({ kind: 'attach', target }); return behavior.debuggerAttach(target) },
      async detach(target) { behavior.debuggerCalls.push({ kind: 'detach', target }); return behavior.debuggerDetach(target) },
      async sendCommand(target, method, params) {
        behavior.debuggerCalls.push({ kind: 'send', target, method, params })
        return behavior.debuggerSend(target, method, params)
      },
      async getTargets() { return [] },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    webNavigation: {
      onCommitted: { addListener() {} },
      onHistoryStateUpdated: { addListener() {} },
      onReferenceFragmentUpdated: { addListener() {} },
      async getFrame() { return undefined },
    },
    webRequest: { onBeforeRedirect: { addListener() {} } },
    contextMenus: { onClicked: { addListener() {} }, remove(id, callback) { callback?.() }, create(id, options, callback) { callback?.() } },
    windows: { async update() { return {} } },
    permissions: { async contains() { return true }, async request() { return true } },
    scripting: { async executeScript() { return [] } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    i18n: { getMessage: key => key },
  }

  const context = createContext({
    ...globals,
    AbortController, AbortSignal, URL, URLSearchParams, performance, console, structuredClone,
    setTimeout: setTimeoutStub, clearTimeout: clearTimeoutStub, setInterval: setIntervalStub, clearInterval: clearIntervalStub,
    fetch: fetchStub, Response, Headers, Request, TextEncoder, TextDecoder,
    WebSocket: BackgroundFakeWebSocket,
    chrome,
    __debug: { behavior, chrome, realSetTimeout, realClearTimeout, trackedIntervals },
  })

  BackgroundFakeWebSocket.instances = []
  runInContext(workerSource + WORKER_SHIM, context, { filename: 'background.js' })
  const worker = context.__worker
  assert.ok(worker !== undefined, 'worker test shim is available')
  await worker.initializeReliability()
  const { openOperationLedger, createMemoryLedgerStorage } = await importModule('../extension/operation-ledger.js')

  // The worker runs in a separate VM realm, so records returned from its updaters
  // carry the VM's Object.prototype. The production ledger (same realm as the
  // worker in a real extension) rejects foreign plain objects; bridge the realm
  // boundary in the harness only.
  const toOuter = value => {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(toOuter)
    const out = {}
    for (const key of Object.keys(value)) out[key] = toOuter(value[key])
    return out
  }
  const wrapLedger = realLedger => ({
    init: (...args) => realLedger.init(...args),
    get: (...args) => realLedger.get(...args),
    create: (...args) => realLedger.create(...args),
    update: (id, patchOrUpdater) => realLedger.update(id, typeof patchOrUpdater === 'function'
      ? record => {
          const returned = patchOrUpdater(record)
          return returned !== null && typeof returned === 'object' && !Array.isArray(returned) ? toOuter(returned) : returned
        }
      : toOuter(patchOrUpdater)),
    list: (...args) => realLedger.list(...args),
    terminal: (...args) => realLedger.terminal(...args),
    pendingDeliveries: (...args) => realLedger.pendingDeliveries(...args),
    markStaleInterrupted: (...args) => realLedger.markStaleInterrupted(...args),
    cleanup: (...args) => realLedger.cleanup(...args),
    clear: (...args) => realLedger.clear(...args),
    close: (...args) => realLedger.close(...args),
  })
  await worker.ensureStartupRecovery().catch(() => undefined)
  if (worker.operationLedger !== undefined) {
    worker.operationLedger = wrapLedger(worker.operationLedger)
    worker.startupRecoveryTask = undefined
  }

  return {
    worker,
    behavior,
    chrome,
    context,
    realSetTimeout,
    async useWrappedLedger(realLedger) {
      const wrapped = wrapLedger(realLedger)
      worker.operationLedger = wrapped
      worker.startupRecoveryTask = undefined
      worker.reliabilityInitTask = undefined
      return wrapped
    },
    async newLedger() {
      const ledger = await openOperationLedger({ storage: createMemoryLedgerStorage() })
      await ledger.init()
      return ledger
    },
    async startSession({ token = 'test-token', features = [], origin = 'https://dsh.example' } = {}) {
      behavior.storageSession[worker.SESSION_KEY] = { origin, sessionToken: token, features }
      await worker.restoreSession()
      assert.equal(worker.activeSession?.sessionToken, token, 'session restored')
      return worker.activeSession
    },
    async dispose() {
      try { worker.stopPollLoop('test cleanup') } catch {}
      try { worker.stopWebSocketTransport('test cleanup') } catch {}
      try { if (worker.activeSession !== undefined) await worker.clearSession(worker.activeSession, { autoReconnect: false }) } catch {}
      try { worker.startupRecoveryTask = undefined; worker.reliabilityInitTask = undefined } catch {}
      for (const socket of BackgroundFakeWebSocket.instances) {
        try { socket.serverClose(1000, 'test cleanup') } catch {}
      }
      for (const handle of trackedIntervals) realClearInterval(handle)
      trackedIntervals.clear()
      behavior.longTimers.clear()
      try { await worker.operationLedger?.close?.() } catch {}
    },
  }
}

async function waitForCondition(predicate, { timeoutMs = 3000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch (error) { lastError = error }
    await sleep(15)
  }
  throw new Error('Timed out waiting for ' + label + (lastError === undefined ? '' : ': ' + lastError.message))
}

function fireLongTimer(harness, ms) {
  for (const [id, entry] of harness.behavior.longTimers) {
    if (entry.ms === ms) {
      harness.behavior.longTimers.delete(id)
      entry.fn()
      return true
    }
  }
  return false
}

function toPlain(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

async function backgroundMessage(harness, message, sender = { id: 'test-extension-id' }) {
  return new Promise((resolve, reject) => {
    const timer = harness.realSetTimeout(() => reject(new Error('Timed out waiting for runtime message response: ' + JSON.stringify(message))), 4000)
    const respond = value => { clearTimeout(timer); resolve(toPlain(value)) }
    for (const listener of harness.behavior.messageListeners) {
      let result
      try {
        result = listener(message, sender, respond)
      } catch (error) {
        clearTimeout(timer)
        reject(error)
        return
      }
      if (result === true) return
    }
    clearTimeout(timer)
    resolve(undefined)
  })
}

function respondFor(behavior, id) {
  return behavior.respondCalls.find(body => body?.id === id)
}

describe('extension background reliability contract', () => {
  const harnesses = []

  afterEach(async () => {
    for (const harness of harnesses.splice(0)) await harness.dispose()
    BackgroundFakeWebSocket.instances = []
  })

  async function harness() {
    const created = await createBackgroundHarness()
    harnesses.push(created)
    return created
  }

  it('declares the contract timing, watchdog, retry, and transport constants', async () => {
    const h = await harness()
    const w = h.worker
    assert.equal(w.MAX_POLL_WORKERS, 2)
    assert.equal(w.MAX_IN_FLIGHT_COMMANDS, 32)
    assert.equal(w.OUTBOX_ALARM_PERIOD_MINUTES, 0.5)
    assert.deepEqual([...w.OUTBOX_RETRY_BACKOFF_MS], [500, 2000, 5000, 15000, 30000, 30000])
    assert.deepEqual([...w.WS_RECONNECT_BACKOFF_MS], [2000, 5000, 15000, 30000])
    assert.equal(w.WS_RESULT_ACK_TIMEOUT_MS, 10000)
    assert.equal(w.DEBUGGER_ATTACH_TIMEOUT_MS, 15000)
    assert.equal(w.DEBUGGER_COMMAND_TIMEOUT_MS, 45000)
    assert.equal(w.DELIVERY_TIMEOUT_MS, 15000)
    assert.equal(w.DELIVERY_MAX_TIMEOUT_MS, 25000)
    assert.ok(w.DELIVERY_MAX_TIMEOUT_MS < 30000)
    assert.equal(w.WATCHDOG_MIN_MS, 5000)
    assert.equal(w.WATCHDOG_MAX_MS, 300000)
    assert.equal(w.WATCHDOG_MARGIN_MS, 10000)
    assert.equal(w.WATCHDOG_FALLBACK_MS, 60000)
    assert.equal(w.WATCHDOG_WORKBOOK_MS, 300000)
    assert.equal(w.EXTENSION_TRACE_LIMIT, 300)
    assert.match(w.STARTUP_INTERRUPTED_MESSAGE, /service worker restarted/u)
    assert.match(w.STARTUP_INTERRUPTED_MESSAGE, /dsh_browser_operation/u)

    // Delivery timeout: 15 s default, grows for large payloads, capped at 25 s.
    assert.equal(w.deliveryTimeoutMs({}), 15000)
    assert.equal(w.deliveryTimeoutMs({ resultChars: 500_000 }), 15000)
    assert.equal(w.deliveryTimeoutMs({ resultChars: 3_000_000 }), 25000)
    // Watchdog: clamp(timeoutMs + 10 s, 5 s, 300 s); fallback 60 s; workbook 300 s.
    assert.equal(w.commandWatchdogMs('tabs.list', 1000), 11000)
    assert.equal(w.commandWatchdogMs('tabs.list', 1), 10001)
    assert.equal(w.commandWatchdogMs('tabs.list', 295000), 300000)
    assert.equal(w.commandWatchdogMs('tabs.list', undefined), 60000)
    assert.equal(w.commandWatchdogMs('page.workbookSearchArea', undefined), 300000)
    assert.equal(w.commandWatchdogMs('page.workbookFill', undefined), 300000)
    assert.equal(w.commandWatchdogMs('page.workbookClipboard', undefined), 300000)
    assert.equal(w.commandWatchdogMs('page.workbookResize', undefined), 300000)
    // Outbox backoff: 0.5 s, 2 s, 5 s, 15 s, 30 s then 30 s.
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 10].map(attempts => w.outboxRetryDelayMs(attempts)), [500, 2000, 5000, 15000, 30000, 30000, 30000, 30000])
  })

  it('never converts a completed action into failure when result delivery times out, and the outbox retries', { timeout: 10_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = await h.startSession()
    let respondAttempts = 0
    h.behavior.respond = async () => {
      respondAttempts += 1
      if (respondAttempts === 1) throw new Error('simulated result-delivery timeout')
      return new Response(JSON.stringify({ ok: true, status: 'resolved' }), { status: 200 })
    }

    await w.receiveBrowserCommand(session, {
      id: 'op-delivery-timeout', method: 'tabs.list', params: {}, timeoutMs: 2000,
    }, { transport: 'poll' })

    const ledger = w.operationLedger
    await waitForCondition(async () => {
      const current = await ledger.get('op-delivery-timeout')
      return current?.state === 'completed' && current.delivery.attempts >= 1 && h.behavior.respondCalls.length >= 1
    }, { label: 'first delivery attempt to fail' })
    const record = await ledger.get('op-delivery-timeout')
    assert.equal(record.state, 'completed', 'action is recorded completed even though delivery failed')
    assert.equal(record.delivery.state, 'pending')
    assert.equal(record.delivery.attempts, 1)
    assert.match(String(record.delivery.lastError), /simulated result-delivery timeout/u)
    assert.equal(record.result.tabs[0].tabId, 1, 'result is preserved in the ledger')
    assert.equal(h.behavior.respondCalls.length, 1)
    assert.equal(h.behavior.respondCalls[0].ok, true, 'first delivery attempt carries the success result')
    assert.equal(h.behavior.respondCalls[0].id, 'op-delivery-timeout')
    assert.deepEqual(h.behavior.respondCalls[0].result, record.result)
    assert.ok(h.behavior.respondCalls.every(body => body.ok === true), 'no failure result is ever fabricated')
    assert.ok(w.extensionTrace.some(entry => entry.event === 'delivery-failure' && entry.operationId === 'op-delivery-timeout'))
    assert.ok(w.extensionTrace.some(entry => entry.event === 'outbox-retry' && entry.operationId === 'op-delivery-timeout' && /retry in 500 ms/u.test(entry.detail)))
    assert.ok([...w.pendingAcks].includes('op-delivery-timeout'), 'poll transport queues an ack for the next poll body')

    // The scheduled 0.5 s retry delivers the same success result; state never changes.
    await waitForCondition(async () => (await ledger.get('op-delivery-timeout')).delivery.state === 'delivered', { label: 'outbox retry delivery' })
    const delivered = await ledger.get('op-delivery-timeout')
    assert.equal(delivered.state, 'completed')
    assert.equal(delivered.delivery.attempts, 2)
    assert.equal(delivered.delivery.via, 'http')
    assert.equal(h.behavior.respondCalls.length, 2)
    assert.equal(h.behavior.respondCalls[1].ok, true)
    assert.deepEqual(h.behavior.respondCalls[1].result, record.result)
    assert.ok(w.extensionTrace.some(entry => entry.event === 'delivery-success' && entry.operationId === 'op-delivery-timeout' && entry.detail === 'http'))
  })

  it('dedupes in-flight and repeated command ids without re-executing', { timeout: 10_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = await h.startSession()
    let queryCalls = 0
    let releaseQuery
    h.behavior.tabsQuery = async () => {
      queryCalls += 1
      await new Promise(resolve => { releaseQuery = resolve })
      return [{ id: 1, windowId: 1, active: false, title: 'Example', url: 'https://example.test/' }]
    }
    const command = { id: 'dup-op-1', method: 'tabs.list', params: {}, timeoutMs: 2000 }
    const first = w.receiveBrowserCommand(session, command, { transport: 'poll' })
    await waitForCondition(() => queryCalls === 1, { label: 'first execution to start' })

    // Duplicate while the first execution is still in flight.
    await w.receiveBrowserCommand(session, { ...command }, { transport: 'poll' })
    assert.equal(queryCalls, 1, 'in-flight duplicate does not execute again')

    releaseQuery()
    await first
    await waitForCondition(async () => (await w.operationLedger.get('dup-op-1')).delivery.state === 'delivered', { label: 'first delivery' })
    assert.equal(queryCalls, 1)

    // Duplicate after completion: no re-execution and no extra delivery.
    await w.receiveBrowserCommand(session, { ...command }, { transport: 'poll' })
    await sleep(80)
    assert.equal(queryCalls, 1, 'completed duplicate does not execute again')
    assert.equal(h.behavior.respondCalls.length, 1, 'already-delivered duplicate is not re-delivered')
    const records = await w.operationLedger.list()
    assert.equal(records.length, 1, 'duplicate id creates no second ledger record')
    assert.equal(records[0].state, 'completed')
    const duplicates = w.extensionTrace.filter(entry => entry.event === 'duplicate-skipped' && entry.operationId === 'dup-op-1')
    assert.ok(duplicates.length >= 2, 'duplicates are diagnosed; got ' + duplicates.length)
  })

  it('acknowledges on receipt, flushes pending acks over WebSocket, delivers results over WS, and falls back to HTTP/poll', { timeout: 15_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = { origin: 'https://dsh.example', sessionToken: 'ws-token', features: ['websocket'] }
    w.activeSession = session
    w.acknowledgeIncomingCommand('pre-ack-id', 'poll')
    assert.ok(w.pendingAcks.has('pre-ack-id'), 'poll-transport ack is queued')

    w.maybeStartWebSocket(session)
    assert.equal(BackgroundFakeWebSocket.instances.length, 1, 'client socket created')
    const ws = BackgroundFakeWebSocket.instances[0]
    assert.equal(ws.url, 'wss://dsh.example/dsh-browser-extension/socket')
    ws.open()
    assert.deepEqual(ws.sent[0], { type: 'authenticate', protocol: 2, sessionToken: 'ws-token' })
    ws.message({ type: 'ready', protocol: 2 })
    await waitForCondition(() => w.wsReady === true && w.transportMode === 'websocket', { label: 'WS ready' })
    await waitForCondition(() => ws.sent.some(frame => frame.type === 'ack' && frame.ids.includes('pre-ack-id')), { label: 'pending ack flush' })
    assert.equal(w.pendingAcks.has('pre-ack-id'), false, 'flushed ack leaves the pending set')
    assert.deepEqual(ws.sent[0], { type: 'authenticate', protocol: 2, sessionToken: 'ws-token' })

    // A command received over WS is acked immediately and its result is delivered over WS.
    w.handleWebSocketFrame({ type: 'command', command: { id: 'ws-cmd-1', method: 'tabs.list', params: {}, timeoutMs: 2000 } }, session)
    await waitForCondition(() => ws.sent.some(frame => frame.type === 'ack' && frame.ids.includes('ws-cmd-1')), { label: 'WS ack on receipt' })
    await waitForCondition(() => ws.sent.some(frame => frame.type === 'result' && frame.id === 'ws-cmd-1'), { label: 'WS result frame' })
    const resultFrame = ws.sent.find(frame => frame.type === 'result' && frame.id === 'ws-cmd-1')
    assert.equal(resultFrame.ok, true)
    assert.equal(resultFrame.result.tabs[0].tabId, 1)
    ws.message({ type: 'result-accepted', id: 'ws-cmd-1', status: 'resolved' })
    await waitForCondition(async () => (await w.operationLedger.get('ws-cmd-1'))?.delivery.state === 'delivered', { label: 'WS result accepted' })
    const wsRecord = await w.operationLedger.get('ws-cmd-1')
    assert.equal(wsRecord.state, 'completed')
    assert.equal(wsRecord.delivery.via, 'websocket')
    assert.equal(respondFor(h.behavior, 'ws-cmd-1'), undefined, 'no HTTP respond was used for the WS-delivered result')
    assert.equal(w.transportMode, 'websocket')

    // WS close falls back to polling and restarts the poll loop.
    const pollCallsBefore = h.behavior.pollCalls
    ws.serverClose(1006, 'network lost')
    await waitForCondition(() => w.transportMode === 'poll' && w.wsReady === false, { label: 'fallback to polling' })
    await waitForCondition(() => h.behavior.pollCalls > pollCallsBefore, { label: 'poll loop restarted' })
    const events = new Set(w.extensionTrace.map(entry => entry.event))
    for (const required of ['ws-connect', 'ack', 'delivery-success', 'ws-close', 'transport-switch']) assert.ok(events.has(required), 'trace includes ' + required)

    // Reconnect, then close the WS before result-accepted: the outbox falls back to HTTP.
    w.maybeStartWebSocket(session, { immediate: true })
    await waitForCondition(() => BackgroundFakeWebSocket.instances.length === 2, { label: 'reconnect socket created' })
    const reconnect = BackgroundFakeWebSocket.instances[1]
    reconnect.open()
    reconnect.message({ type: 'ready', protocol: 2 })
    await waitForCondition(() => w.wsReady === true && w.transportMode === 'websocket', { label: 'reconnected WS' })
    w.handleWebSocketFrame({ type: 'command', command: { id: 'ws-cmd-2', method: 'tabs.list', params: {}, timeoutMs: 2000 } }, session)
    await waitForCondition(() => reconnect.sent.some(frame => frame.type === 'ack' && frame.ids.includes('ws-cmd-2')), { label: 'ack for second WS command' })
    await waitForCondition(() => reconnect.sent.some(frame => frame.type === 'result' && frame.id === 'ws-cmd-2'), { label: 'result frame before close' })
    reconnect.serverClose(1006, 'network lost before ack')
    await waitForCondition(async () => (await w.operationLedger.get('ws-cmd-2'))?.delivery.state === 'delivered', { label: 'HTTP fallback delivery' })
    const fallbackRecord = await w.operationLedger.get('ws-cmd-2')
    assert.equal(fallbackRecord.state, 'completed')
    assert.equal(fallbackRecord.delivery.via, 'http')
    assert.equal(respondFor(h.behavior, 'ws-cmd-2')?.ok, true)
    assert.equal(w.transportMode, 'poll')
  })

  it('watchdog releases queued and running stuck CDP operations and later commands run', { timeout: 15_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = await h.startSession()
    h.behavior.debuggerSend = async (target, method, params = {}) => {
      if (method === 'Page.enable') return {}
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression ?? '')
        if (expression.includes('window.innerWidth')) return { result: { type: 'object', value: { width: 1280, height: 720 } } }
        if (expression === '1+1') return new Promise(() => {}) // stuck CDP promise
        return { result: { type: 'string', value: 'ok' } }
      }
      return {}
    }
    h.behavior.tabsGet = async id => ({ id, windowId: 1, active: true, title: 'Example', url: 'https://example.test/', status: 'complete' })

    let runningSettled = false
    const running = w.receiveBrowserCommand(session, {
      id: 'wd-running', method: 'page.evaluate', params: { tabId: 42, expression: '1+1' }, timeoutMs: 1000,
    }, { transport: 'poll' })
    running.then(() => { runningSettled = true }, () => { runningSettled = true })

    await waitForCondition(() => h.behavior.debuggerCalls.some(call => call.kind === 'send' && call.method === 'Runtime.evaluate' && call.params?.expression === '1+1'),
      { label: 'stuck CDP command to start' })

    // A second command on the same tab sits queued behind the stuck operation.
    const queued = w.receiveBrowserCommand(session, {
      id: 'wd-queued', method: 'page.snapshot', params: { tabId: 42 }, timeoutMs: 1,
    }, { transport: 'poll' })
    queued.then(() => {}, () => {})
    await waitForCondition(async () => (await w.operationLedger.get('wd-queued')) !== undefined, { label: 'queued operation record' })
    await waitForCondition(() => [...h.behavior.longTimers.values()].some(entry => entry.ms === 10001), { label: 'queued watchdog timer (10001 ms)' })
    assert.ok([...h.behavior.longTimers.values()].some(entry => entry.ms === 11000), 'running watchdog timer (11000 ms) is armed')
    assert.equal(runningSettled, false)
    assert.equal(h.behavior.debuggerCalls.filter(call => call.method === 'Page.enable').length, 1, 'queued operation has not attached a debugger')

    // Watchdog for the queued operation (timeoutMs 1 -> 10_001 ms) rejects only the queued entry.
    assert.equal(fireLongTimer(h, 10001), true, 'queued watchdog timer captured at 10001 ms')
    await waitForCondition(() => respondFor(h.behavior, 'wd-queued') !== undefined, { label: 'queued watchdog error delivery' })
    const queuedResult = respondFor(h.behavior, 'wd-queued')
    assert.equal(queuedResult.ok, false)
    assert.match(queuedResult.error.message, /^Chrome browser operation timed out after 10001 ms/u)
    assert.ok(queuedResult.error.message.includes('Operation id: wd-queued'))
    assert.ok(queuedResult.error.message.includes('dsh_browser_operation'))
    const queuedRecord = await w.operationLedger.get('wd-queued')
    assert.equal(queuedRecord.state, 'interrupted')
    assert.equal(queuedRecord.error.message, queuedResult.error.message)
    assert.equal((await w.operationLedger.get('wd-running')).state, 'running', 'running operation is unaffected by the queued watchdog')
    assert.equal(runningSettled, false)
    assert.equal(h.behavior.debuggerCalls.filter(call => call.method === 'Page.enable').length, 1, 'queued operation never executed')

    // Watchdog for the running operation (timeoutMs 1000 -> 11_000 ms) releases the tab and detaches.
    assert.equal(fireLongTimer(h, 11000), true, 'running watchdog timer captured at 11000 ms')
    await waitForCondition(() => respondFor(h.behavior, 'wd-running') !== undefined, { label: 'running watchdog error delivery' })
    const runningResult = respondFor(h.behavior, 'wd-running')
    assert.equal(runningResult.ok, false)
    assert.match(runningResult.error.message, /^Chrome browser operation timed out after 11000 ms/u)
    assert.ok(runningResult.error.message.includes('Operation id: wd-running'))
    assert.ok(runningResult.error.message.includes('dsh_browser_operation'))
    const runningRecord = await w.operationLedger.get('wd-running')
    assert.equal(runningRecord.state, 'interrupted')
    assert.ok(h.behavior.debuggerCalls.some(call => call.kind === 'detach' && call.target?.tabId === 42), 'debugger detached after watchdog')
    const watchdogEvents = w.extensionTrace.filter(entry => entry.event === 'watchdog-timeout')
    assert.ok(watchdogEvents.some(entry => entry.operationId === 'wd-running'))
    assert.ok(watchdogEvents.some(entry => entry.operationId === 'wd-queued'))

    // A new operation on the same tab runs now that the stuck entry was released.
    await w.receiveBrowserCommand(session, {
      id: 'wd-after', method: 'page.evaluate', params: { tabId: 42, expression: '2+2' }, timeoutMs: 1000,
    }, { transport: 'poll' })
    await waitForCondition(() => respondFor(h.behavior, 'wd-after') !== undefined, { label: 'post-watchdog command delivery' })
    const afterResult = respondFor(h.behavior, 'wd-after')
    assert.equal(afterResult.ok, true)
    assert.equal((await w.operationLedger.get('wd-after')).state, 'completed')
  })

  it('resetTab and recovery commands bypass a stuck tab queue and full command-slot table', { timeout: 15_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = await h.startSession()
    h.behavior.debuggerSend = async (target, method, params = {}) => {
      if (method === 'Page.enable') return {}
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression ?? '')
        if (expression.includes('window.innerWidth')) return { result: { type: 'object', value: { width: 1280, height: 720 } } }
        if (expression === '1+1') return new Promise(() => {})
        return { result: { type: 'string', value: 'ok' } }
      }
      return {}
    }
    h.behavior.tabsGet = async id => ({ id, windowId: 1, active: true, title: 'Example', url: 'https://example.test/', status: 'complete' })

    const stuck = w.receiveBrowserCommand(session, {
      id: 'reset-a', method: 'page.evaluate', params: { tabId: 42, expression: '1+1' }, timeoutMs: 5000,
    }, { transport: 'poll' })
    stuck.then(() => {}, () => {})
    await waitForCondition(() => h.behavior.debuggerCalls.some(call => call.kind === 'send' && call.params?.expression === '1+1'), { label: 'stuck op starts' })
    const queued = w.receiveBrowserCommand(session, {
      id: 'reset-b', method: 'page.snapshot', params: { tabId: 42 }, timeoutMs: 5000,
    }, { transport: 'poll' })
    queued.then(() => {}, () => {})
    await waitForCondition(() => [...h.behavior.longTimers.values()].filter(entry => entry.ms === 15000).length >= 2,
      { label: 'both tab operations hold a watchdog (one running, one queued)' })

    // Fill every remaining command slot; recovery commands must still be accepted.
    let acquiredSlots = 0
    while (w.inFlightCommands < w.MAX_IN_FLIGHT_COMMANDS) {
      await w.acquireCommandSlot()
      acquiredSlots += 1
    }
    assert.equal(w.inFlightCommands, w.MAX_IN_FLIGHT_COMMANDS)
    try {
      const started = Date.now()
      await w.receiveBrowserCommand(session, { id: 'rec-status', method: 'browser.operationStatus', params: { operationId: 'reset-a' }, timeoutMs: 2000 }, { transport: 'poll' })
      await waitForCondition(() => respondFor(h.behavior, 'rec-status') !== undefined, { label: 'operationStatus delivery' })
      const statusReply = respondFor(h.behavior, 'rec-status')
      assert.equal(statusReply.ok, true)
      assert.equal(statusReply.result.found, true)
      assert.equal(statusReply.result.operationId, 'reset-a')
      assert.equal(statusReply.result.state, 'running')

      await w.receiveBrowserCommand(session, { id: 'rec-list', method: 'browser.operationList', params: { limit: 10 }, timeoutMs: 2000 }, { transport: 'poll' })
      await waitForCondition(() => respondFor(h.behavior, 'rec-list') !== undefined, { label: 'operationList delivery' })
      const listReply = respondFor(h.behavior, 'rec-list')
      assert.equal(listReply.ok, true)
      assert.ok(listReply.result.operations.some(item => item.operationId === 'reset-a' && item.state === 'running'))
      assert.ok(!listReply.result.operations.some(item => item.operationId === 'rec-status'), 'recovery commands are not listed as operations')

      await w.receiveBrowserCommand(session, { id: 'rec-diag', method: 'browser.operationDiagnostics', params: { limit: 20 }, timeoutMs: 2000 }, { transport: 'poll' })
      await waitForCondition(() => respondFor(h.behavior, 'rec-diag') !== undefined, { label: 'operationDiagnostics delivery' })
      const diagReply = respondFor(h.behavior, 'rec-diag')
      assert.equal(diagReply.ok, true)
      assert.ok(diagReply.result.events.some(entry => entry.event === 'execute-start' && entry.operationId === 'reset-a'))

      // browser.resetTab resolves promptly, releases both entries, and detaches.
      await w.receiveBrowserCommand(session, { id: 'rec-reset', method: 'browser.resetTab', params: { tabId: 42 }, timeoutMs: 5000 }, { transport: 'poll' })
      await waitForCondition(() => respondFor(h.behavior, 'rec-reset') !== undefined, { label: 'resetTab delivery' })
      const resetReply = respondFor(h.behavior, 'rec-reset')
      assert.equal(resetReply.ok, true)
      assert.deepEqual(resetReply.result, { tabId: 42, released: 2, aborted: 2, debuggerDetached: true, warnings: [] })
      assert.ok(Date.now() - started < 3000, 'recovery commands bypassed the stuck queue and full slots promptly')
      assert.ok(h.behavior.debuggerCalls.some(call => call.kind === 'detach' && call.target?.tabId === 42))
      await waitForCondition(async () => {
        const a = await w.operationLedger.get('reset-a')
        const b = await w.operationLedger.get('reset-b')
        return a?.state === 'interrupted' && b?.state === 'interrupted'
      }, { label: 'reset interrupts both operations' })
      const resetA = respondFor(h.behavior, 'reset-a')
      const resetB = respondFor(h.behavior, 'reset-b')
      assert.equal(resetA.ok, false)
      assert.equal(resetB.ok, false)
      assert.match(resetA.error.message, /interrupted because the tab was reset/u)
      assert.match(resetA.error.message, /dsh_browser_operation/u)
      assert.match(resetB.error.message, /interrupted because the tab was reset/u)
      assert.equal(h.behavior.debuggerCalls.filter(call => call.method === 'Page.enable').length, 1, 'queued operation never attached a debugger')
    } finally {
      for (let i = 0; i < acquiredSlots; i++) w.releaseCommandSlot()
    }

    // After reset and slot release, a fresh command on the tab executes normally.
    await w.receiveBrowserCommand(session, {
      id: 'reset-after', method: 'page.evaluate', params: { tabId: 42, expression: '2+2' }, timeoutMs: 1000,
    }, { transport: 'poll' })
    await waitForCondition(() => respondFor(h.behavior, 'reset-after') !== undefined, { label: 'post-reset command delivery' })
    assert.equal(respondFor(h.behavior, 'reset-after').ok, true)
    assert.equal((await w.operationLedger.get('reset-after')).state, 'completed')
  })

  it('recovers stale queued/running ledger records on startup and re-delivers pending results', { timeout: 10_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const seeded = await h.newLedger()
    await seeded.create({ id: 'stale-running', method: 'page.evaluate', tabId: 42 })
    await seeded.update('stale-running', record => ({ ...record, state: 'running', startedAt: Date.now() - 5000 }))
    await seeded.create({ id: 'stale-queued', method: 'page.click', tabId: 42 })
    await seeded.create({ id: 'stale-done', method: 'tabs.list' })
    await seeded.update('stale-done', record => ({
      ...record,
      state: 'completed',
      completedAt: Date.now() - 1000,
      result: { old: true },
      delivery: { state: 'delivered', attempts: 1, deliveredAt: Date.now() - 1000 },
    }))
    await h.useWrappedLedger(seeded)

    h.behavior.storageSession[w.SESSION_KEY] = { origin: 'https://dsh.example', sessionToken: 'restored-token', features: [] }
    await w.initializeReliability()

    await waitForCondition(() => respondFor(h.behavior, 'stale-running') !== undefined && respondFor(h.behavior, 'stale-queued') !== undefined,
      { label: 'startup interrupted results delivered' })
    const runningReply = respondFor(h.behavior, 'stale-running')
    const queuedReply = respondFor(h.behavior, 'stale-queued')
    assert.equal(runningReply.ok, false)
    assert.equal(queuedReply.ok, false)
    assert.match(runningReply.error.message, /service worker restarted/u)
    assert.match(runningReply.error.message, /dsh_browser_operation/u)
    assert.match(queuedReply.error.message, /service worker restarted/u)
    assert.equal(respondFor(h.behavior, 'stale-done'), undefined, 'already-delivered record is not re-delivered')

    const staleRunning = await seeded.get('stale-running')
    const staleQueued = await seeded.get('stale-queued')
    assert.equal(staleRunning.state, 'interrupted')
    assert.equal(staleQueued.state, 'interrupted')
    assert.equal(staleRunning.delivery.state, 'delivered')
    assert.equal(staleQueued.delivery.state, 'delivered')
    assert.equal((await seeded.get('stale-done')).delivery.state, 'delivered')
    assert.ok(w.extensionTrace.some(entry => entry.event === 'startup-interrupted' && entry.operationId === 'stale-running'))
    assert.ok(w.extensionTrace.some(entry => entry.event === 'startup-interrupted' && entry.operationId === 'stale-queued'))
    assert.ok(h.behavior.alarms.some(alarm => alarm.name === w.OUTBOX_ALARM && alarm.info?.periodInMinutes === 0.5), 'outbox alarm re-armed at startup')
    assert.equal(w.activeSession?.sessionToken, 'restored-token', 'stored session restored')

    // Explicit user disconnect clears the ledger, closes the session, and tells DSH.
    const disconnected = await backgroundMessage(h, { type: 'disconnect' })
    assert.deepEqual(disconnected, { ok: true })
    assert.equal(w.activeSession, undefined)
    assert.equal(w.transportMode, 'none')
    assert.deepEqual(await seeded.list(), [], 'explicit disconnect clears the operation ledger')
    assert.ok(h.behavior.disconnectCalls >= 1, 'disconnect POSTed to DSH')
    assert.ok(h.behavior.alarmClears.includes(w.OUTBOX_ALARM), 'outbox alarm cleared on disconnect')
    assert.equal(h.behavior.storageSession[w.SESSION_KEY], undefined, 'stored session cleared')
  })

  it('keeps the ledger and pending deliveries across unexpected session loss and delivers after reconnect', { timeout: 10_000 }, async () => {
    const h = await harness()
    const w = h.worker
    const session = await h.startSession({ token: 'session-a' })
    const ledger = w.operationLedger
    await ledger.create({ id: 'keep-pending', method: 'tabs.list' })
    await ledger.update('keep-pending', record => ({
      ...record,
      state: 'completed',
      completedAt: Date.now(),
      result: { kept: true },
      delivery: { state: 'pending', attempts: 1, lastError: 'earlier failure' },
    }))

    await w.clearSession(session, { autoReconnect: false })
    assert.equal(w.activeSession, undefined)
    const kept = await ledger.get('keep-pending')
    assert.ok(kept !== undefined, 'unexpected session loss keeps the ledger')
    assert.equal(kept.delivery.state, 'pending')
    assert.equal(respondFor(h.behavior, 'keep-pending'), undefined)

    // Reconnect with a fresh token; restoreSession must kick the outbox and deliver.
    await h.startSession({ token: 'session-b' })
    await waitForCondition(() => respondFor(h.behavior, 'keep-pending') !== undefined, { label: 'reconnect delivery' })
    const delivered = await ledger.get('keep-pending')
    assert.equal(delivered.delivery.state, 'delivered')
    assert.equal(delivered.delivery.via, 'http')
    assert.equal(respondFor(h.behavior, 'keep-pending').ok, true)
    assert.deepEqual(respondFor(h.behavior, 'keep-pending').result, { kept: true })
  })

  it('serves status and popup recovery messages with the contract shapes', { timeout: 10_000 }, async () => {
    const h = await harness()
    const w = h.worker
    // Seed the session and ledger before any restore kick: this test is about the
    // popup/status message shapes, not the restore-time outbox race.
    const session = { origin: 'https://dsh.example', sessionToken: 'popup-session', features: [] }
    w.activeSession = session
    w.transportMode = 'poll'
    const ledger = w.operationLedger
    // Run startup recovery once before seeding, so it cannot interrupt the seeded running record.
    await w.ensureStartupRecovery()
    await ledger.create({ id: 'popup-pending', method: 'tabs.list' })
    await ledger.update('popup-pending', record => ({
      ...record,
      state: 'completed',
      completedAt: Date.now(),
      result: { popup: true },
      delivery: { state: 'pending', attempts: 2, lastError: 'timeout' },
    }))
    await ledger.create({ id: 'popup-active', method: 'page.click', tabId: 9 })
    await ledger.update('popup-active', record => ({ ...record, state: 'running', startedAt: Date.now() }))

    const status = await backgroundMessage(h, { type: 'status' })
    assert.equal(status.connected, true)
    assert.equal(status.origin, 'https://dsh.example')
    assert.equal(status.transport, 'poll')
    assert.deepEqual(status.operations, { active: 1, pendingDelivery: 1, total: 2 })

    const state = await backgroundMessage(h, { type: 'DSH_RECOVERY_STATE' })
    assert.equal(state.ok, true)
    assert.equal(state.connected, true)
    assert.equal(state.transport, 'poll')
    assert.equal(state.totalStored, 2)
    assert.equal(state.active.length, 1)
    assert.equal(state.active[0].operationId, 'popup-active')
    assert.equal(state.active[0].method, 'page.click')
    assert.equal(state.active[0].tabId, 9)
    assert.equal(state.active[0].state, 'running')
    assert.equal(typeof state.active[0].startedAt, 'number')
    assert.equal(state.pendingDelivery.length, 1)
    assert.equal(state.pendingDelivery[0].operationId, 'popup-pending')
    assert.equal(state.pendingDelivery[0].attempts, 2)
    assert.equal(state.pendingDelivery[0].lastError, 'timeout')

    // Retry pending results immediately; the result is delivered.
    const retry = await backgroundMessage(h, { type: 'DSH_RECOVERY_RETRY' })
    assert.deepEqual(retry, { ok: true, pending: 1 })
    await waitForCondition(() => respondFor(h.behavior, 'popup-pending') !== undefined, { label: 'manual retry delivery' })
    assert.equal(respondFor(h.behavior, 'popup-pending').ok, true)
    assert.equal((await ledger.get('popup-pending')).delivery.state, 'delivered')

    // Reset validates tabId and reports the contract fields.
    const badReset = await backgroundMessage(h, { type: 'DSH_RECOVERY_RESET_TAB', tabId: 'nope' })
    assert.equal(badReset.ok, false)
    assert.match(badReset.error, /tabId/iu)
    const reset = await backgroundMessage(h, { type: 'DSH_RECOVERY_RESET_TAB', tabId: 9 })
    assert.deepEqual(reset, { ok: true, tabId: 9, released: 0, aborted: 0, debuggerDetached: false, warnings: [] })

    // Unknown messages are not handled and do not throw.
    assert.equal(await backgroundMessage(h, { type: 'DSH_UNKNOWN_THING' }), undefined)
    assert.equal(await backgroundMessage(h, { type: 'DSH_TYPING_PREVIEW', example: null, settings: {} }, { id: 'other' }), undefined)
    await w.clearSession(session, { autoReconnect: false })
  })
})



