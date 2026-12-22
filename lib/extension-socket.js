import { createHash } from 'node:crypto'
import { TextDecoder } from 'node:util'

export const EXTENSION_SOCKET_PATH = '/dsh-browser-extension/socket'
export const MAX_SOCKET_MESSAGE_BYTES = 21 * 1024 * 1024

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const KEY_PATTERN = /^[A-Za-z0-9+/]{22}==$/u
const MAX_CLOSE_REASON_BYTES = 123
const MAX_HEADER_BYTES = 14
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const STATUS_TEXT = new Map([
  [400, 'Bad Request'],
  [401, 'Unauthorized'],
  [403, 'Forbidden'],
  [404, 'Not Found'],
  [405, 'Method Not Allowed'],
  [408, 'Request Timeout'],
  [426, 'Upgrade Required'],
  [429, 'Too Many Requests'],
  [500, 'Internal Server Error'],
  [503, 'Service Unavailable'],
])

function statusText(statusCode) {
  return STATUS_TEXT.get(statusCode) ?? 'Error'
}

function isValidStatus(statusCode) {
  return Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 999
}

function isValidOpcode(opcode) {
  return opcode === 0x0 || opcode === 0x1 || opcode === 0x2
    || opcode === 0x8 || opcode === 0x9 || opcode === 0xa
}

function isControlOpcode(opcode) {
  return opcode >= 0x8
}

function isValidCloseCode(code) {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
    || (code >= 3000 && code <= 4999)
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  let value = headers[name]
  if (value === undefined) {
    const key = Object.keys(headers).find(candidate => candidate.toLowerCase() === name)
    if (key !== undefined) value = headers[key]
  }
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : ''
}

function isValidWebSocketKey(key) {
  if (!KEY_PATTERN.test(key)) return false
  const decoded = Buffer.from(key, 'base64')
  return decoded.length === 16 && decoded.toString('base64') === key
}

function computeAccept(key) {
  return createHash('sha1').update(key + WEBSOCKET_GUID).digest('base64')
}

function validateUpgradeRequest(request) {
  const method = typeof request?.method === 'string' ? request.method.toUpperCase() : ''
  if (method !== 'GET') return { ok: false, message: 'WebSocket upgrade requires GET' }
  const headers = request?.headers ?? {}
  if (headerValue(headers, 'upgrade').trim().toLowerCase() !== 'websocket') {
    return { ok: false, message: 'WebSocket upgrade requires Upgrade: websocket' }
  }
  const connectionTokens = headerValue(headers, 'connection').toLowerCase().split(',')
  if (!connectionTokens.some(token => token.trim() === 'upgrade')) {
    return { ok: false, message: 'WebSocket upgrade requires Connection: Upgrade' }
  }
  if (headerValue(headers, 'sec-websocket-version').trim() !== '13') {
    return { ok: false, message: 'WebSocket upgrade requires Sec-WebSocket-Version: 13' }
  }
  const key = headerValue(headers, 'sec-websocket-key').trim()
  if (!isValidWebSocketKey(key)) {
    return { ok: false, message: 'WebSocket upgrade requires a valid Sec-WebSocket-Key' }
  }
  return { ok: true, accept: computeAccept(key) }
}

function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

function buildClosePayload(code, reason) {
  const text = truncateUtf8(typeof reason === 'string' ? reason : '', MAX_CLOSE_REASON_BYTES)
  const reasonBytes = Buffer.from(text, 'utf8')
  const payload = Buffer.allocUnsafe(2 + reasonBytes.length)
  payload.writeUInt16BE(code, 0)
  reasonBytes.copy(payload, 2)
  return { payload, reason: text }
}

function encodeFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.allocUnsafe(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

function unmask(payload, mask) {
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] ^= mask[index & 3]
  }
}

/** Write an HTTP error response without throwing, then destroy the socket. */
function writeAndClose(socket, response) {
  if (!socket || socket.destroyed === true) return
  try {
    if (typeof socket.write === 'function') socket.write(response)
    else if (typeof socket.end === 'function') socket.end(response)
  } catch {}
  try {
    if (typeof socket.end === 'function') socket.end()
  } catch {}
  try {
    if (typeof socket.destroy === 'function') socket.destroy()
  } catch {}
}

/**
 * Write a minimal HTTP/1.1 error response for a refused upgrade and close the socket.
 * @param {import('node:stream').Duplex | object} socket - upgraded socket or test double.
 * @param {number} statusCode - HTTP status code for the refusal.
 * @param {string} message - plain-text response body.
 */
export function rejectExtensionSocketUpgrade(socket, statusCode, message) {
  if (!socket || socket.destroyed === true) return
  const code = isValidStatus(statusCode) ? statusCode : 400
  const text = statusText(code)
  const body = typeof message === 'string' && message !== '' ? message : text
  const bodyBytes = Buffer.from(body, 'utf8')
  const head = 'HTTP/1.1 ' + String(code) + ' ' + text + '\r\n'
    + 'Connection: close\r\n'
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + 'Content-Length: ' + String(bodyBytes.length) + '\r\n\r\n'
  writeAndClose(socket, Buffer.concat([Buffer.from(head, 'utf8'), bodyBytes]))
}

/**
 * Complete a raw RFC 6455 server handshake and own the socket.
 * JSON text frames are parsed and handed to onMessage; protocol ping/pong/close frames
 * are answered by the helper. Invalid handshakes get HTTP 400 and throw.
 * @param {import('node:http').IncomingMessage} request - upgrade request.
 * @param {import('node:stream').Duplex} socket - raw upgraded socket.
 * @param {Buffer} head - bytes already read past the upgrade request headers.
 * @param {{ maxMessageBytes?: number, onMessage?: (value: any) => void, onClose?: (info: { code: number, reason: string }) => void }} [options]
 * @returns {{ sendJson(value: any): boolean, close(code?: number, reason?: string): void, isOpen(): boolean }}
 */
export function acceptExtensionSocket(request, socket, head, options = {}) {
  const {
    maxMessageBytes = MAX_SOCKET_MESSAGE_BYTES,
    onMessage,
    onClose,
  } = options ?? {}
  const validation = validateUpgradeRequest(request)
  if (!validation.ok) {
    rejectExtensionSocketUpgrade(socket, 400, validation.message)
    throw new Error(validation.message)
  }
  if (!socket || socket.destroyed === true || typeof socket.write !== 'function') {
    throw new Error('Cannot accept WebSocket upgrade: socket is not writable')
  }
  const maxBytes = Number.isFinite(maxMessageBytes) && maxMessageBytes > 0
    ? Math.floor(maxMessageBytes)
    : MAX_SOCKET_MESSAGE_BYTES
  const messageHandler = typeof onMessage === 'function' ? onMessage : () => {}
  const closeHandler = typeof onClose === 'function' ? onClose : () => {}

  let open = true
  let closeNotified = false
  let closeFrameSent = false
  let headerBuf = Buffer.alloc(MAX_HEADER_BYTES)
  let headerLen = 0
  let headerSize = 0
  let frame = null
  let fragment = null

  const notifyClose = (code, reason) => {
    if (closeNotified) return
    closeNotified = true
    open = false
    try { closeHandler({ code, reason }) } catch {}
  }

  const sendRawFrame = (opcode, payload) => {
    if (!socket || socket.destroyed === true || typeof socket.write !== 'function') return false
    try {
      socket.write(encodeFrame(opcode, payload))
      return true
    } catch {
      return false
    }
  }

  const endSocket = () => {
    if (!socket || socket.destroyed === true) return
    try {
      if (typeof socket.end === 'function') socket.end()
      else if (typeof socket.destroy === 'function') socket.destroy()
    } catch {
      try { socket.destroy?.() } catch {}
    }
  }

  const destroySocket = () => {
    if (!socket || socket.destroyed === true) return
    try { socket.destroy?.() } catch {}
  }

  const fail = (code, reason) => {
    if (closeNotified) return
    open = false
    const safeCode = isValidCloseCode(code) ? code : 1002
    if (!closeFrameSent) {
      closeFrameSent = true
      const built = buildClosePayload(safeCode, reason)
      sendRawFrame(0x8, built.payload)
      notifyClose(safeCode, built.reason)
    } else {
      notifyClose(safeCode, typeof reason === 'string' ? reason : '')
    }
    endSocket()
  }

  const initiateClose = (code, reason) => {
    if (closeNotified) return
    open = false
    const safeCode = isValidCloseCode(code) ? code : 1000
    const built = buildClosePayload(safeCode, reason)
    if (!closeFrameSent) {
      closeFrameSent = true
      sendRawFrame(0x8, built.payload)
    }
    notifyClose(safeCode, built.reason)
    endSocket()
  }

  const finishFromRemoteClose = (echoPayload, code, reason) => {
    if (closeNotified) return
    open = false
    if (!closeFrameSent) {
      closeFrameSent = true
      sendRawFrame(0x8, echoPayload)
    }
    notifyClose(code, reason)
    endSocket()
  }

  const handleTextMessage = payload => {
    let text
    try {
      text = UTF8_DECODER.decode(payload)
    } catch {
      fail(1007, 'Invalid UTF-8 in text frame')
      return
    }
    let value
    try {
      value = JSON.parse(text)
    } catch {
      fail(1007, 'Invalid JSON in text frame')
      return
    }
    if (!open) return
    try {
      const result = messageHandler(value)
      if (result && typeof result.catch === 'function') result.catch(() => {})
    } catch {}
  }

  const handleCloseFrame = payload => {
    if (payload.length === 1) {
      fail(1002, 'Invalid close frame payload')
      return
    }
    let code = 1005
    let reason = ''
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0)
      if (!isValidCloseCode(code)) {
        fail(1002, 'Invalid close code')
        return
      }
      if (payload.length > 2) {
        try {
          reason = UTF8_DECODER.decode(payload.subarray(2))
        } catch {
          fail(1007, 'Invalid UTF-8 in close reason')
          return
        }
      }
    }
    finishFromRemoteClose(payload, code, reason)
  }

  const completeFrame = complete => {
    if (complete.payload.length > 0) unmask(complete.payload, complete.mask)
    switch (complete.opcode) {
      case 0x8:
        handleCloseFrame(complete.payload)
        break
      case 0x9:
        sendRawFrame(0xa, complete.payload)
        break
      case 0xa:
        break
      case 0x1:
        if (complete.fin) handleTextMessage(complete.payload)
        else fragment = { chunks: [complete.payload], length: complete.payload.length }
        break
      case 0x0: {
        if (fragment === null) break
        fragment.chunks.push(complete.payload)
        fragment.length += complete.payload.length
        if (fragment.length > maxBytes) {
          fail(1009, 'Message too big')
          break
        }
        if (complete.fin) {
          const chunks = fragment.chunks
          const length = fragment.length
          fragment = null
          handleTextMessage(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length))
        }
        break
      }
      default:
        break
    }
  }

  const parseFrameHeader = () => {
    const first = headerBuf[0]
    const second = headerBuf[1]
    if ((first & 0x70) !== 0) {
      fail(1002, 'Reserved bits must be zero')
      return null
    }
    const fin = (first & 0x80) !== 0
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let offset = 2
    if (length === 126) {
      length = headerBuf.readUInt16BE(2)
      offset = 4
      if (length < 126) {
        fail(1002, 'Non-minimal frame length')
        return null
      }
    } else if (length === 127) {
      const high = headerBuf.readUInt32BE(2)
      const low = headerBuf.readUInt32BE(6)
      offset = 10
      if (high > 0x1fffff) {
        fail(1009, 'Message too big')
        return null
      }
      length = high * 0x100000000 + low
      if (length < 65536) {
        fail(1002, 'Non-minimal frame length')
        return null
      }
    }
    if (!isValidOpcode(opcode)) {
      fail(1002, 'Invalid opcode')
      return null
    }
    if (!masked) {
      fail(1002, 'Client frames must be masked')
      return null
    }
    if (isControlOpcode(opcode)) {
      if (!fin) {
        fail(1002, 'Control frames must not be fragmented')
        return null
      }
      if (length > 125) {
        fail(1002, 'Control frame payload too large')
        return null
      }
    }
    if (length > maxBytes) {
      fail(1009, 'Message too big')
      return null
    }
    if (opcode === 0x2) {
      fail(1003, 'Binary messages are not supported')
      return null
    }
    if (opcode === 0x0) {
      if (fragment === null) {
        fail(1002, 'Unexpected continuation frame')
        return null
      }
      if (fragment.length + length > maxBytes) {
        fail(1009, 'Message too big')
        return null
      }
    } else if (opcode === 0x1 && fragment !== null) {
      fail(1002, 'Data frame during fragmented message')
      return null
    }
    const mask = [headerBuf[offset], headerBuf[offset + 1], headerBuf[offset + 2], headerBuf[offset + 3]]
    return { fin, opcode, length, mask }
  }

  const consume = chunk => {
    let pos = 0
    while (open && pos < chunk.length) {
      if (frame === null) {
        if (headerLen < 2) {
          const take = Math.min(2 - headerLen, chunk.length - pos)
          chunk.copy(headerBuf, headerLen, pos, pos + take)
          headerLen += take
          pos += take
          if (headerLen < 2) continue
          const second = headerBuf[1]
          const extended = (second & 0x7f) === 126 ? 2 : (second & 0x7f) === 127 ? 8 : 0
          const maskBytes = (second & 0x80) !== 0 ? 4 : 0
          headerSize = 2 + extended + maskBytes
        }
        if (headerLen < headerSize) {
          const take = Math.min(headerSize - headerLen, chunk.length - pos)
          chunk.copy(headerBuf, headerLen, pos, pos + take)
          headerLen += take
          pos += take
          if (headerLen < headerSize) continue
        }
        const parsed = parseFrameHeader()
        headerLen = 0
        headerSize = 0
        if (parsed === null) return
        frame = parsed
        if (frame.length === 0) {
          frame.payload = Buffer.alloc(0)
          const complete = frame
          frame = null
          completeFrame(complete)
          continue
        }
        frame.payload = Buffer.allocUnsafe(frame.length)
        frame.received = 0
        continue
      }
      const remaining = frame.length - frame.received
      const take = Math.min(remaining, chunk.length - pos)
      chunk.copy(frame.payload, frame.received, pos, pos + take)
      frame.received += take
      pos += take
      if (frame.received === frame.length) {
        const complete = frame
        frame = null
        completeFrame(complete)
      }
    }
  }

  const handleData = chunk => {
    if (!open || !chunk || chunk.length === 0) return
    try {
      consume(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    } catch {
      fail(1011, 'Internal error')
    }
  }

  const handleEnd = () => {
    if (!closeNotified) {
      open = false
      notifyClose(1006, '')
      destroySocket()
    }
  }

  const handleError = () => {
    if (!closeNotified) {
      open = false
      notifyClose(1006, '')
    }
    destroySocket()
  }

  const handleSocketClose = () => {
    if (!closeNotified) {
      open = false
      notifyClose(1006, '')
    }
    if (typeof socket.removeListener === 'function') {
      socket.removeListener('data', handleData)
      socket.removeListener('end', handleEnd)
      socket.removeListener('error', handleError)
      socket.removeListener('close', handleSocketClose)
    }
  }

  const handshake = 'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + 'Sec-WebSocket-Accept: ' + validation.accept + '\r\n\r\n'
  try {
    socket.write(handshake)
  } catch (error) {
    destroySocket()
    throw new Error('Failed to complete WebSocket handshake: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (typeof socket.on === 'function') {
    socket.on('data', handleData)
    socket.on('end', handleEnd)
    socket.on('error', handleError)
    socket.on('close', handleSocketClose)
  }

  const sendJson = value => {
    if (!open || socket.destroyed === true) return false
    let text
    try { text = JSON.stringify(value) } catch { return false }
    if (typeof text !== 'string') return false
    const payload = Buffer.from(text, 'utf8')
    if (payload.length > maxBytes) return false
    return sendRawFrame(0x1, payload)
  }

  const peer = {
    sendJson,
    close(code = 1000, reason = '') {
      initiateClose(code, reason)
    },
    isOpen() {
      return open && socket.destroyed !== true
    },
  }

  if (head && head.length > 0) {
    try {
      consume(Buffer.isBuffer(head) ? head : Buffer.from(head))
    } catch {
      fail(1011, 'Internal error')
    }
  }
  return peer
}
