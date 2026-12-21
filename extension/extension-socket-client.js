export const EXTENSION_SOCKET_PATH = '/dsh-browser-extension/socket'

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const DEFAULT_HEARTBEAT_MS = 20_000

/**
 * Build the extension command WebSocket URL for a DSH Web origin.
 * @param {string} origin - http:// or https:// origin of DSH Web.
 * @returns {string} ws:// or wss:// URL ending in EXTENSION_SOCKET_PATH.
 */
export function extensionSocketUrl(origin) {
  let url
  try {
    url = new URL(typeof origin === 'string' ? origin.trim() : origin)
  } catch {
    throw new Error('Invalid DSH Web origin for the extension socket')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The extension socket requires an http:// or https:// origin')
  }
  return (url.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + url.host + EXTENSION_SOCKET_PATH
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorFrom(value, fallback) {
  if (value instanceof Error) return value
  return new Error(typeof value === 'string' && value !== '' ? value : fallback)
}

/**
 * Open the extension command WebSocket and authenticate it.
 * Resolves with a peer once the host sends { type: 'ready', protocol: 2 }.
 * Never reconnects and never schedules work after close. onClose fires exactly once for
 * any terminal event, including failures before ready (wasReady: false).
 * @param {{ origin: string, sessionToken: string, WebSocketImpl?: typeof WebSocket, timeoutMs?: number, heartbeatMs?: number, onMessage?: (frame: any) => void, onClose?: (info: { code: number, reason: string, wasReady: boolean }) => void }} options
 * @returns {Promise<{ sendJson(value: any): boolean, close(code?: number, reason?: string): void, isReady(): boolean }>}
 */
export function connectExtensionSocket({
  origin,
  sessionToken,
  WebSocketImpl = globalThis.WebSocket,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  onMessage,
  onClose,
} = {}) {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = extensionSocketUrl(origin)
    } catch (error) {
      reject(errorFrom(error, 'Invalid DSH Web origin'))
      return
    }
    if (typeof WebSocketImpl !== 'function') {
      reject(new Error('WebSocket is not available in this environment'))
      return
    }
    let ws
    try {
      ws = new WebSocketImpl(url)
    } catch (error) {
      reject(errorFrom(error, 'Failed to open the extension WebSocket'))
      return
    }

    const messageHandler = typeof onMessage === 'function' ? onMessage : () => {}
    const closeHandler = typeof onClose === 'function' ? onClose : () => {}
    let settled = false
    let ready = false
    let opened = false
    let open = false
    let closing = false
    let finished = false
    let closeNotified = false
    let authTimer = null
    let heartbeatTimer = null
    let lastMessageEvent = null

    const clearTimers = () => {
      if (authTimer !== null) {
        clearTimeout(authTimer)
        authTimer = null
      }
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
    }

    const assignHandler = (name, handler) => {
      try { ws[name] = handler } catch {}
    }

    const attachSocket = () => {
      assignHandler('onopen', handleOpenEvent)
      assignHandler('onmessage', handleMessageEvent)
      assignHandler('onclose', handleCloseEvent)
      assignHandler('onerror', handleErrorEvent)
      if (typeof ws.addEventListener === 'function') {
        try {
          ws.addEventListener('open', handleOpenEvent)
          ws.addEventListener('message', handleMessageEvent)
          ws.addEventListener('close', handleCloseEvent)
          ws.addEventListener('error', handleErrorEvent)
        } catch {}
      }
    }

    const detachSocket = () => {
      try {
        if (typeof ws.removeEventListener === 'function') {
          ws.removeEventListener('open', handleOpenEvent)
          ws.removeEventListener('message', handleMessageEvent)
          ws.removeEventListener('close', handleCloseEvent)
          ws.removeEventListener('error', handleErrorEvent)
        }
      } catch {}
      assignHandler('onopen', null)
      assignHandler('onmessage', null)
      assignHandler('onclose', null)
      assignHandler('onerror', null)
    }

    const notifyClose = info => {
      if (closeNotified) return
      closeNotified = true
      try { closeHandler(info) } catch {}
    }

    const closeUnderlying = () => {
      try {
        if (ws && typeof ws.close === 'function') ws.close()
      } catch {}
    }

    const finish = ({ code = 1006, reason = '', error, closeSocket = false } = {}) => {
      if (finished) return
      finished = true
      const wasReady = ready
      open = false
      clearTimers()
      detachSocket()
      if (!settled) {
        settled = true
        reject(errorFrom(error, 'WebSocket closed before ready' + (reason ? ': ' + reason : '')))
      }
      if (closeSocket) closeUnderlying()
      notifyClose({ code, reason, wasReady })
    }

    const rawSend = value => {
      if (finished || !ws || typeof ws.send !== 'function') return false
      let text
      try { text = JSON.stringify(value) } catch { return false }
      if (typeof text !== 'string') return false
      try {
        ws.send(text)
        return true
      } catch {
        return false
      }
    }

    const isSocketOpen = () => open && !finished

    const sendJson = value => {
      if (!ready || closing || !isSocketOpen()) return false
      return rawSend(value)
    }

    const isReady = () => ready && !closing && isSocketOpen()

    const peer = {
      sendJson,
      close(code, reason = '') {
        if (finished) return
        closing = true
        try {
          if (code === undefined || code === null) ws.close()
          else ws.close(code, typeof reason === 'string' ? reason : '')
        } catch {
          try {
            ws.close()
          } catch (error) {
            finish({ code: 1006, reason: 'close failed', error })
          }
        }
      },
      isReady,
    }

    const becomeReady = () => {
      if (ready || finished) return
      ready = true
      open = true
      if (authTimer !== null) {
        clearTimeout(authTimer)
        authTimer = null
      }
      if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (finished || closing) return
          rawSend({ type: 'ping' })
        }, heartbeatMs)
      }
      if (!settled) {
        settled = true
        resolve(peer)
      }
    }

    const dispatchMessage = frame => {
      try {
        const result = messageHandler(frame)
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {}
    }

    function handleOpenEvent() {
      if (opened || finished) return
      opened = true
      open = true
      try {
        ws.send(JSON.stringify({ type: 'authenticate', protocol: 2, sessionToken }))
      } catch (error) {
        finish({ code: 1006, reason: 'authentication send failed', error, closeSocket: true })
      }
    }

    function handleMessageEvent(event) {
      if (finished) return
      if (event === lastMessageEvent) return
      lastMessageEvent = event
      const data = event?.data
      if (typeof data !== 'string') {
        if (!ready) {
          finish({
            code: 1002,
            reason: 'unexpected binary frame',
            error: new Error('Unexpected binary WebSocket frame before ready'),
            closeSocket: true,
          })
        }
        return
      }
      let frame
      try {
        frame = JSON.parse(data)
      } catch {
        if (!ready) {
          finish({
            code: 1007,
            reason: 'invalid JSON frame',
            error: new Error('Invalid JSON frame before WebSocket ready'),
            closeSocket: true,
          })
        }
        return
      }
      if (!isRecord(frame)) {
        if (!ready) {
          finish({
            code: 1007,
            reason: 'invalid frame',
            error: new Error('Invalid WebSocket frame before ready'),
            closeSocket: true,
          })
        }
        return
      }
      if (frame.type === 'ready') {
        if (ready) return
        if (frame.protocol !== 2) {
          finish({
            code: 1002,
            reason: 'unsupported protocol',
            error: new Error('Unsupported WebSocket protocol ' + String(frame.protocol) + '; expected 2'),
            closeSocket: true,
          })
          return
        }
        becomeReady()
        return
      }
      if (frame.type === 'ping') {
        if (!closing && !finished) rawSend({ type: 'pong' })
        return
      }
      if (frame.type === 'pong') return
      if (!ready) {
        if (frame.type === 'error') {
          const message = typeof frame.error === 'string' && frame.error !== ''
            ? frame.error
            : 'WebSocket authentication failed'
          finish({ code: 1008, reason: message, error: new Error(message), closeSocket: true })
          return
        }
        finish({
          code: 1002,
          reason: 'unexpected frame before ready',
          error: new Error('Unexpected WebSocket frame before ready: ' + String(frame.type)),
          closeSocket: true,
        })
        return
      }
      dispatchMessage(frame)
    }

    function handleCloseEvent(event) {
      if (finished) return
      const code = typeof event?.code === 'number' ? event.code : 1006
      const reason = typeof event?.reason === 'string' ? event.reason : ''
      const wasReady = ready
      finish({
        code,
        reason,
        error: wasReady ? undefined : new Error('WebSocket closed before ready (code ' + String(code) + (reason ? ': ' + reason : '') + ')'),
        closeSocket: false,
      })
    }

    function handleErrorEvent() {
      if (finished) return
      const wasReady = ready
      finish({
        code: 1006,
        reason: 'WebSocket error',
        error: wasReady ? undefined : new Error('WebSocket connection failed before ready'),
        closeSocket: true,
      })
    }

    attachSocket()
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      authTimer = setTimeout(() => {
        if (finished || ready) return
        finish({
          code: 1006,
          reason: 'timeout',
          error: new Error('WebSocket connection to ' + url + ' timed out after ' + String(timeoutMs) + ' ms'),
          closeSocket: true,
        })
      }, timeoutMs)
    }
  })
}
