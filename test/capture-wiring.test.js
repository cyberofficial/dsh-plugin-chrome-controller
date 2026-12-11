import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  ConsoleCaptureBuffer,
  MAX_CAPTURE_RECORD_CHARS,
  MAX_CAPTURE_REQUESTS,
  NetworkCaptureBuffer,
  applyNetworkEvent,
  boundNetworkRecord,
  buildConsoleEntry,
  isConsoleCaptureEvent,
  isNetworkCaptureEvent,
} from '../extension/capture-buffer.js'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. The capture wiring functions are self-contained enough to
// evaluate with stubbed Chrome and module helpers, the same way the other
// extension tests extract their functions from this file.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
// The checkout may be LF or CRLF; the wiring assertions below describe lines,
// so normalize once instead of carrying \r into every pattern.
const wiringSource = source.replace(/\r\n?/gu, '\n')

function extractFunction(name) {
  const found = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'u').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function redactUrl(url) {
  return String(url).replace(/token=[^&]+/u, 'token=[REDACTED]')
}

function redactHeaders(headers) {
  const safe = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    safe[key] = key.toLowerCase() === 'authorization' ? '[REDACTED]' : value
  }
  return safe
}

/**
 * Evaluate the production CAPTURE_BUFFER_EVENT_OPTIONS constant with spies, so
 * a change to the redaction the buffer path uses is seen by these tests rather
 * than being restated here.
 */
function productionCaptureOptions() {
  const block = /const CAPTURE_BUFFER_EVENT_OPTIONS = \{[\s\S]*?\r?\n\}/u.exec(source)
  assert.ok(block, 'CAPTURE_BUFFER_EVENT_OPTIONS is declared in background.js')
  const calls = []
  const options = new Function('redactNetworkUrl', 'redactNetworkHeaders', block[0] + '\nreturn CAPTURE_BUFFER_EVENT_OPTIONS')(
    (url, includeSensitiveData) => {
      calls.push({ kind: 'url', includeSensitiveData })
      return redactUrl(url)
    },
    (headers, includeSensitiveData) => {
      calls.push({ kind: 'headers', includeSensitiveData })
      return redactHeaders(headers)
    },
  )
  return { options, calls }
}

function loadDispatch() {
  const calls = []
  const stub = name => (...args) => {
    calls.push({ name, args })
    return { implementation: name }
  }
  const body = [extractFunction('captureNetworkCommand'), 'return captureNetworkCommand'].join('\n')
  const dispatch = new Function(
    'captureNetwork', 'startCapture', 'stopCapture', 'captureStatus', 'listNetworkCapture', 'getNetworkCapture',
    body,
  )(
    stub('captureNetwork'), stub('startCapture'), stub('stopCapture'),
    stub('captureStatus'), stub('listNetworkCapture'), stub('getNetworkCapture'),
  )
  return { calls, dispatch }
}

describe('capture command dispatch', () => {
  it('sends the network actions to their implementation', async () => {
    const { calls, dispatch } = loadDispatch()
    const signal = new AbortController().signal
    for (const [action, target] of [
      [undefined, 'captureNetwork'],
      ['window', 'captureNetwork'],
      ['start', 'startCapture'],
      ['stop', 'stopCapture'],
      ['status', 'captureStatus'],
      ['list', 'listNetworkCapture'],
      ['get', 'getNetworkCapture'],
    ]) {
      const params = action === undefined ? { tabId: 7 } : { tabId: 7, action }
      const result = await dispatch(params, signal)
      assert.equal(result.implementation, target, String(action))
      const call = calls.at(-1)
      assert.equal(call.name, target)
      if (target === 'captureNetwork' || target === 'listNetworkCapture' || target === 'getNetworkCapture') {
        assert.deepEqual(call.args, [params, signal])
      } else if (target === 'captureStatus') {
        assert.deepEqual(call.args, ['network', params])
      } else {
        assert.deepEqual(call.args, ['network', params, signal])
      }
    }
  })

  it('rejects an unknown action', async () => {
    const { dispatch } = loadDispatch()
    await assert.rejects(dispatch({ tabId: 7, action: 'record' }), /must be window, start, stop, status, list, or get/u)
  })
})

function loadRecordCaptureEvent(sessions, options) {
  const body = [
    'const CAPTURE_BUFFER_EVENT_OPTIONS = options',
    extractFunction('recordCaptureEvent'),
    'return recordCaptureEvent',
  ].join('\n')
  return new Function(
    'captureSessions', 'isNetworkCaptureEvent', 'applyNetworkEvent', 'isConsoleCaptureEvent', 'buildConsoleEntry', 'options', 'boundNetworkRecord',
    body,
  )(sessions, isNetworkCaptureEvent, applyNetworkEvent, isConsoleCaptureEvent, buildConsoleEntry, options, boundNetworkRecord)
}

describe('buffered capture recording', () => {
  function armedSessions() {
    return new Map([[
      7,
      {
        network: { armed: true, buffer: new NetworkCaptureBuffer(3) },
        console: { armed: true, buffer: new ConsoleCaptureBuffer(3) },
      },
    ]])
  }

  it('records a network request through its whole event sequence with the default redaction', () => {
    const sessions = armedSessions()
    const { options, calls } = productionCaptureOptions()
    const record = loadRecordCaptureEvent(sessions, options)
    record({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'XHR',
      request: { url: 'https://example.com/api?token=abc', method: 'POST', headers: { authorization: 'Bearer secret' }, hasPostData: true, postData: '{"password":"secret"}' },
    })
    record({ tabId: 7 }, 'Network.responseReceived', {
      requestId: 'r1',
      response: { url: 'https://example.com/api?token=abc', status: 500, mimeType: 'application/json', headers: {} },
    })
    record({ tabId: 7 }, 'Network.loadingFinished', { requestId: 'r1', encodedDataLength: 20 })
    const entries = sessions.get(7).network.buffer.read().entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].index, 0)
    assert.equal(entries[0].url, 'https://example.com/api?token=[REDACTED]')
    assert.equal(entries[0].requestHeaders.authorization, '[REDACTED]')
    assert.equal(entries[0].response.status, 500)
    assert.equal(entries[0].finished, true)
    assert.equal('requestBody' in entries[0], false, 'the buffer never stores a body')
    assert.equal(JSON.stringify(entries).includes('secret'), false)
    assert.ok(calls.length > 0, 'the production redactors ran')
    assert.ok(calls.every(call => call.includeSensitiveData === false), 'the buffer path always uses the default redaction')
    // The buffer is long lived, so production also caps per-record header and
    // redirect data; these are the shipped caps.
    assert.equal(options.maxHeaderEntries, 40)
    assert.equal(options.maxHeaderChars, 200)
    assert.equal(options.maxRedirects, 20)
  })

  it('holds the shipped recorder under the hard per-record cap', () => {
    const sessions = armedSessions()
    const { options } = productionCaptureOptions()
    const record = loadRecordCaptureEvent(sessions, options)
    record({ tabId: 7 }, 'Network.requestWillBeSent', {
      requestId: 'r1',
      wallTime: 1_700_000_000,
      type: 'XHR',
      request: {
        url: 'https://example.com/' + 'u'.repeat(4_000),
        method: 'M'.repeat(40_000),
        headers: Object.fromEntries(Array.from({ length: 40 }, (_, index) => ['x-' + String(index), 'v'.repeat(200)])),
      },
      redirectResponse: { url: 'https://example.com/' + 'd'.repeat(4_000), status: 302 },
    })
    record({ tabId: 7 }, 'Network.responseReceived', {
      requestId: 'r1',
      response: {
        url: 'https://example.com/' + 'r'.repeat(4_000),
        status: 500,
        statusText: 'S'.repeat(4_000),
        mimeType: 'text/plain',
        protocol: 'P'.repeat(4_000),
        headers: {},
      },
    })
    const entries = sessions.get(7).network.buffer.read().entries
    assert.equal(entries.length, 1)
    assert.equal(entries[0].truncatedForSize, true)
    assert.ok(JSON.stringify(entries[0]).length <= MAX_CAPTURE_RECORD_CHARS, 'the shipped recorder enforces the hard cap')
  })

  it('records console entries from Runtime and Log events', () => {    const sessions = armedSessions()
    const { options } = productionCaptureOptions()
    const record = loadRecordCaptureEvent(sessions, options)
    record({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'boom' }] })
    record({ tabId: 7 }, 'Runtime.exceptionThrown', { exceptionDetails: { exception: { description: 'TypeError: bad' } } })
    record({ tabId: 7 }, 'Log.entryAdded', { entry: { level: 'warning', text: 'careful' } })
    assert.deepEqual(
      sessions.get(7).console.buffer.read().entries.map(entry => entry.kind),
      ['console', 'exception', 'browser-log'],
    )
  })

  it('ignores events for a stopped, missing, or other tab', () => {
    const sessions = armedSessions()
    const { options } = productionCaptureOptions()
    const record = loadRecordCaptureEvent(sessions, options)
    sessions.get(7).network.armed = false
    sessions.get(7).console.armed = false
    record({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://example.com', method: 'GET', headers: {} } })
    record({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'log', args: [] })
    assert.equal(sessions.get(7).network.buffer.size, 0)
    assert.equal(sessions.get(7).console.buffer.size, 0)
    record({ tabId: 8 }, 'Runtime.consoleAPICalled', { type: 'log', args: [] })
    record({ tabId: undefined }, 'Runtime.consoleAPICalled', { type: 'log', args: [] })
    assert.equal(sessions.get(7).console.buffer.size, 0)
  })

  it('keeps the network and console captures independent', () => {
    const sessions = new Map([[
      7,
      {
        network: { armed: true, buffer: new NetworkCaptureBuffer(3) },
        console: { armed: false, buffer: new ConsoleCaptureBuffer(3) },
      },
    ]])
    const { options } = productionCaptureOptions()
    const record = loadRecordCaptureEvent(sessions, options)
    record({ tabId: 7 }, 'Runtime.consoleAPICalled', { type: 'log', args: [] })
    record({ tabId: 7 }, 'Network.requestWillBeSent', { requestId: 'r1', request: { url: 'https://example.com', method: 'GET', headers: {} } })
    assert.equal(sessions.get(7).network.buffer.size, 1)
    assert.equal(sessions.get(7).console.buffer.size, 0)
  })
})

function loadListNetworkCapture(sessions) {
  const body = [
    extractFunction('withCaptureResultChars'),
    extractFunction('requireCaptureLimit'),
    extractFunction('filterBufferedRequests'),
    extractFunction('filterNetworkRequests'),
    extractFunction('captureListReply'),
    extractFunction('emptyCaptureListReply'),
    extractFunction('listNetworkCapture'),
    'return { listNetworkCapture, emptyCaptureListReply }',
  ].join('\n')
  const api = new Function('captureSessions', 'requireTabId', 'MAX_CAPTURE_REQUESTS', body)(
    sessions, value => value, 200,
  )
  // Most tests care about reading, not the now-required bufferId; the raw form
  // is kept for the parameter contract itself.
  const wrapped = (params, signal) => api.listNetworkCapture(
    params.bufferId === undefined ? { bufferId: 'buffer-a', ...params } : params,
    signal,
  )
  wrapped.listNetworkCapture = wrapped
  wrapped.raw = api.listNetworkCapture
  wrapped.emptyCaptureListReply = api.emptyCaptureListReply
  return wrapped
}

/** A started network capture holding `count` simple request records. */
function startedNetworkSession(count, options = {}) {
  const buffer = new NetworkCaptureBuffer(options.limit ?? 200, options.id ?? 'buffer-a')
  for (let index = 0; index < count; index++) {
    const record = buffer.ensure('request-' + String(index))
    record.url = 'https://example.com/api/' + String(index)
    record.method = index % 2 === 0 ? 'GET' : 'POST'
    record.resourceType = 'XHR'
    record.requestHeaders = { authorization: '[REDACTED]' }
    record.response = { url: record.url, status: 200 + index, headers: { 'content-type': 'text/plain' } }
    record.finished = true
    if (index === 1) record.failed = 'net::ERR_FAILED'
  }
  return new Map([[7, { network: { armed: true, buffer } }]])
}

describe('listNetworkCapture', () => {
  it('reads the whole retained buffer with continuation fields and the buffer id', () => {
    const sessions = startedNetworkSession(3, { id: 'buffer-a' })
    const { listNetworkCapture } = loadListNetworkCapture(sessions)
    const result = listNetworkCapture({ tabId: 7 }, undefined)
    assert.equal(result.captureAction, 'list')
    assert.equal(result.captureActive, true)
    assert.equal(result.bufferAvailable, true)
    assert.equal(result.bufferReset, false)
    assert.equal(result.bufferId, 'buffer-a')
    assert.equal(result.requestCount, 3)
    assert.deepEqual(result.requests.map(entry => entry.index), [0, 1, 2])
    assert.equal(result.nextSinceIndex, 3)
    assert.equal(result.hasMore, false)
    assert.equal(Number.isSafeInteger(result.resultChars), true)
  })

  it('reads incrementally with sinceIndex and pages a large buffer with limit', () => {
    const { listNetworkCapture } = loadListNetworkCapture(startedNetworkSession(5))
    const continued = listNetworkCapture({ tabId: 7, sinceIndex: 3 }, undefined)
    assert.deepEqual(continued.requests.map(entry => entry.index), [3, 4])
    assert.equal(continued.nextSinceIndex, 5)

    const paged = listNetworkCapture({ tabId: 7, limit: 2 }, undefined)
    assert.deepEqual(paged.requests.map(entry => entry.index), [0, 1])
    assert.equal(paged.hasMore, true)
    assert.equal(paged.nextSinceIndex, 2)
    const secondPage = listNetworkCapture({ tabId: 7, sinceIndex: paged.nextSinceIndex, limit: 2 }, undefined)
    assert.deepEqual(secondPage.requests.map(entry => entry.index), [2, 3])
    assert.equal(secondPage.nextSinceIndex, 4)
  })

  it('reports a reset for an index past the buffer end and records skipped entries', () => {
    const { listNetworkCapture } = loadListNetworkCapture(startedNetworkSession(5, { limit: 3 }))
    const reset = listNetworkCapture({ tabId: 7, sinceIndex: 99 }, undefined)
    assert.equal(reset.bufferReset, true)
    assert.deepEqual(reset.requests, [])
    assert.equal(reset.nextSinceIndex, 0, 'a reset points the caller at the start of the current buffer')
    assert.equal(reset.bufferedRequestCount, 3, 'the reset reply still says how much the current buffer holds')
    const skipped = listNetworkCapture({ tabId: 7, sinceIndex: 0 }, undefined)
    assert.equal(skipped.skipped, 2)
    assert.deepEqual(skipped.requests.map(entry => entry.index), [2, 3, 4])
  })

  it('reports a reset when the caller names a different buffer generation', () => {
    const sessions = startedNetworkSession(3, { id: 'buffer-new' })
    const { listNetworkCapture } = loadListNetworkCapture(sessions)
    const reset = listNetworkCapture({ tabId: 7, sinceIndex: 1, bufferId: 'buffer-old' }, undefined)
    assert.equal(reset.bufferReset, true)
    assert.deepEqual(reset.requests, [])
    assert.equal(reset.nextSinceIndex, 0)
    assert.equal(reset.bufferedRequestCount, 3)
    assert.equal(reset.bufferId, 'buffer-new')
    const matched = listNetworkCapture({ tabId: 7, sinceIndex: 1, bufferId: 'buffer-new' }, undefined)
    assert.equal(matched.bufferReset, false)
    assert.deepEqual(matched.requests.map(entry => entry.index), [1, 2])
  })

  it('applies the list filters', () => {
    const { listNetworkCapture } = loadListNetworkCapture(startedNetworkSession(5))
    assert.deepEqual(listNetworkCapture({ tabId: 7, method: 'post' }, undefined).requests.map(entry => entry.index), [1, 3])
    assert.deepEqual(listNetworkCapture({ tabId: 7, statusMin: 203 }, undefined).requests.map(entry => entry.index), [3, 4])
    assert.deepEqual(listNetworkCapture({ tabId: 7, statusMax: 201 }, undefined).requests.map(entry => entry.index), [0, 1])
    assert.deepEqual(listNetworkCapture({ tabId: 7, failedOnly: true }, undefined).requests.map(entry => entry.index), [1])
    assert.deepEqual(listNetworkCapture({ tabId: 7, urlIncludes: ['/api/4'] }, undefined).requests.map(entry => entry.index), [4])
    assert.equal(listNetworkCapture({ tabId: 7, urlIncludes: ['nothing'] }, undefined).requestsFilteredOut, 5)
    const omitted = listNetworkCapture({ tabId: 7, omitHeaders: true }, undefined)
    assert.equal(omitted.requests[0].requestHeaders, undefined)
    assert.equal(omitted.requests[0].response.headers, undefined)
  })

  it('reports an unavailable buffer with the full continuation shape instead of throwing', () => {
    const { listNetworkCapture } = loadListNetworkCapture(new Map())
    const result = listNetworkCapture({ tabId: 7 }, undefined)
    assert.equal(result.captureAction, 'list')
    assert.equal(result.captureActive, false)
    assert.equal(result.bufferAvailable, false)
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, null)
    assert.equal(result.requestCount, 0)
    assert.equal(result.bufferedRequestCount, 0)
    assert.equal(result.nextSinceIndex, 0)
    assert.equal(result.hasMore, false)
    assert.deepEqual(result.requests, [])
    assert.equal(Number.isSafeInteger(result.bufferFirstIndex), true)
    assert.equal(Number.isSafeInteger(result.bufferNextIndex), true)
  })

  it('rejects a limit outside the buffer cap', () => {
    const { listNetworkCapture } = loadListNetworkCapture(startedNetworkSession(1))
    assert.throws(() => listNetworkCapture({ tabId: 7, limit: 0 }), /limit must be an integer between 1 and 200/u)
    assert.throws(() => listNetworkCapture({ tabId: 7, limit: 201 }), /limit must be an integer between 1 and 200/u)
  })

  it('requires the buffer id and validates the list filter bounds in the extension too', () => {
    const { listNetworkCapture } = loadListNetworkCapture(startedNetworkSession(1))
    assert.throws(() => listNetworkCapture.raw({ tabId: 7 }), /list requires the bufferId/u)
    assert.throws(() => listNetworkCapture.raw({ tabId: 7, bufferId: 'buffer-a', method: '' }), /method must be a non-empty HTTP method/u)
    assert.throws(() => listNetworkCapture.raw({ tabId: 7, bufferId: 'buffer-a', statusMin: 99 }), /statusMin must be an integer between 100 and 599/u)
    assert.throws(() => listNetworkCapture.raw({ tabId: 7, bufferId: 'buffer-a', statusMax: 600 }), /statusMax must be an integer between 100 and 599/u)
    assert.throws(() => listNetworkCapture.raw({ tabId: 7, bufferId: 'buffer-a', statusMin: 500, statusMax: 400 }), /statusMin must not be greater than statusMax/u)
  })
})

function attachBodiesWith({ debuggerCommand }) {
  const body = [
    extractFunction('isTextNetworkMime'),
    extractFunction('attachCaptureBodies'),
    'return attachCaptureBodies',
  ].join('\n')
  return new Function('debuggerCommand', 'MAX_NETWORK_RESPONSE_BODY_BYTES', 'decodeBase64Utf8', body)(
    debuggerCommand,
    256 * 1024,
    buffer => Buffer.from(buffer, 'base64').toString('utf8'),
  )
}

describe('attachCaptureBodies', () => {
  it('fetches the opted-in request and response bodies and truncates them', async () => {
    const calls = []
    const attach = attachBodiesWith({
      debuggerCommand: async (target, method, params) => {
        calls.push({ method, params })
        if (method === 'Network.getRequestPostData') return { postData: '{"password":"secret"}' }
        if (method === 'Network.getResponseBody') return { body: '{"ok":true}', base64Encoded: false }
        throw new Error('unexpected ' + method)
      },
    })
    const record = { hasPostData: true, finished: true, encodedDataLength: 100, response: { mimeType: 'application/json' } }
    await attach({ tabId: 7 }, 'request-1', record, 8)
    assert.deepEqual(calls.map(call => call.method), ['Network.getRequestPostData', 'Network.getResponseBody'])
    assert.equal(record.requestBody, '{"passwo')
    assert.equal(record.requestBodyTruncated, true)
    assert.equal(record.responseBody, '{"ok":tr')
    assert.equal(record.responseBodyTruncated, true)
  })

  it('decodes a base64 response body', async () => {
    const attach = attachBodiesWith({
      debuggerCommand: async () => ({ body: Buffer.from('hello').toString('base64'), base64Encoded: true }),
    })
    const record = { finished: true, encodedDataLength: 5, response: { mimeType: 'text/plain' } }
    await attach({ tabId: 7 }, 'request-1', record, 100)
    assert.equal(record.responseBody, 'hello')
  })

  it('skips a large response body and marks unavailable fetches', async () => {
    const skipped = { finished: true, encodedDataLength: 300 * 1024, response: { mimeType: 'text/plain' } }
    const attach = attachBodiesWith({
      debuggerCommand: async () => { throw new Error('should not fetch') },
    })
    await attach({ tabId: 7 }, 'request-1', skipped, 100)
    assert.equal(skipped.responseBodySkippedLarge, true)
    assert.equal(skipped.responseBody, undefined)

    const failing = { hasPostData: true, finished: true, encodedDataLength: 5, response: { mimeType: 'text/plain' } }
    const failingAttach = attachBodiesWith({
      debuggerCommand: async () => { throw new Error('no body') },
    })
    await failingAttach({ tabId: 7 }, 'request-1', failing, 100)
    assert.equal(failing.requestBodyUnavailable, true)
    assert.equal(failing.responseBodyUnavailable, true)
  })

  it('does not fetch a response body for a non-text response or an unfinished request', async () => {
    const calls = []
    const attach = attachBodiesWith({
      debuggerCommand: async (target, method) => {
        calls.push(method)
        throw new Error('no body')
      },
    })
    await attach({ tabId: 7 }, 'request-1', { finished: true, encodedDataLength: 5, response: { mimeType: 'image/png' } }, 100)
    await attach({ tabId: 7 }, 'request-1', { finished: false, encodedDataLength: 5, response: { mimeType: 'text/plain' } }, 100)
    assert.deepEqual(calls, [])
  })
})

function loadCaptureKinds(tabContexts = new Map()) {
  const block = /const CAPTURE_KINDS = \{[\s\S]*?\r?\n\}/u.exec(source)?.[0]
  assert.ok(block, 'CAPTURE_KINDS is declared in background.js')
  const commands = []
  const kinds = new Function(
    'debuggerCommand', 'enableNetworkCapture', 'NetworkCaptureBuffer', 'ConsoleCaptureBuffer',
    'MAX_CAPTURE_REQUESTS', 'MAX_CAPTURE_CONSOLE_ENTRIES', 'clearFrameTabContexts',
    block + '\nreturn CAPTURE_KINDS',
  )(
    async (target, method) => { commands.push(method) },
    async () => { commands.push('enableNetworkCapture') },
    NetworkCaptureBuffer,
    ConsoleCaptureBuffer,
    200,
    200,
    tabId => tabContexts.delete(tabId),
  )
  return { kinds, commands, tabContexts }
}

function loadCaptureLifecycle(sessions, { failEnable = false, kinds: providedKinds } = {}) {
  const body = [
    'const CAPTURE_KINDS = kinds',
    extractFunction('withCaptureResultChars'),
    extractFunction('startCapture'),
    extractFunction('stopCapture'),
    extractFunction('captureStatus'),
    'return { startCapture, stopCapture, captureStatus }',
  ].join('\n')
  const enableCalls = []
  const disableCalls = []
  const enableObservations = []
  const defaultKinds = {
    network: {
      createBuffer: () => new NetworkCaptureBuffer(5),
      enable: async target => {
        enableCalls.push(target)
        // The buffer must already be installed when the domain starts feeding
        // events, so a request the enable replays is kept.
        enableObservations.push(sessions.get(7)?.network !== undefined)
        if (failEnable) throw new Error('domain unavailable')
      },
      disable: async target => { disableCalls.push(target) },
    },
  }
  const api = new Function('captureSessions', 'requireTabId', 'withDebugger', 'kinds', 'NetworkCaptureBuffer', body)(
    sessions,
    value => value,
    async (tabId, operation) => operation({ tabId }),
    providedKinds ?? defaultKinds,
    NetworkCaptureBuffer,
  )
  return { ...api, enableCalls, disableCalls, enableObservations }
}

describe('shared capture lifecycle', () => {
  it('starts, stops, and reports one capture and keeps the buffer readable after stop', async () => {
    const sessions = new Map()
    const lifecycle = loadCaptureLifecycle(sessions)
    const started = await lifecycle.startCapture('network', { tabId: 7 }, undefined)
    assert.equal(started.captureAction, 'start')
    assert.equal(started.captureActive, true)
    assert.equal(typeof started.buffer.bufferId, 'string')
    assert.equal(sessions.get(7).network.armed, true)
    assert.deepEqual(lifecycle.enableObservations, [true], 'the buffer is installed before the domain is enabled')
    assert.equal(lifecycle.enableCalls.length, 1)
    const stopped = await lifecycle.stopCapture('network', { tabId: 7 }, undefined)
    assert.equal(stopped.stopped, true)
    assert.equal(stopped.captureActive, false)
    assert.equal(sessions.get(7).network.armed, false)
    assert.equal(lifecycle.disableCalls.length, 1)
    assert.equal(stopped.bufferId, started.buffer.bufferId)
    const status = lifecycle.captureStatus('network', { tabId: 7 })
    assert.equal(status.captureActive, false)
    assert.equal(status.bufferAvailable, true)
    assert.equal(status.bufferId, started.buffer.bufferId)
  })

  it('enables and disables the console domains through the shared lifecycle', async () => {
    const sessions = new Map()
    const { kinds, commands, tabContexts } = loadCaptureKinds()
    const lifecycle = loadCaptureLifecycle(sessions, { kinds })
    const started = await lifecycle.startCapture('console', { tabId: 7 }, undefined)
    assert.equal(started.capture, 'console')
    assert.equal(started.captureActive, true)
    assert.deepEqual(commands, ['Runtime.enable', 'Log.enable'])
    assert.equal(sessions.get(7).console.armed, true)
    assert.equal(typeof sessions.get(7).console.buffer.id, 'string')
    tabContexts.set(7, new Map([['ctx-1', { uniqueId: 'ctx-1' }]]))
    const stopped = await lifecycle.stopCapture('console', { tabId: 7 }, undefined)
    assert.equal(stopped.stopped, true)
    assert.deepEqual(commands, ['Runtime.enable', 'Log.enable', 'Log.disable', 'Runtime.disable'])
    assert.equal(sessions.get(7).console.armed, false)
    assert.equal(tabContexts.has(7), false, 'Runtime.disable drops the cached frame contexts')
  })

  it('removes a half-started capture when its domain cannot be enabled', async () => {
    const sessions = new Map()
    const lifecycle = loadCaptureLifecycle(sessions, { failEnable: true })
    await assert.rejects(lifecycle.startCapture('network', { tabId: 7 }, undefined), /domain unavailable/u)
    assert.equal(sessions.has(7), false, 'a failed start leaves no session behind')
  })

  it('reports an absent capture without throwing', async () => {
    const sessions = new Map()
    const lifecycle = loadCaptureLifecycle(sessions)
    const stopped = await lifecycle.stopCapture('network', { tabId: 7 }, undefined)
    assert.equal(stopped.stopped, false)
    assert.equal(stopped.bufferAvailable, false)
    assert.equal(stopped.bufferId, null)
    const status = lifecycle.captureStatus('network', { tabId: 7 })
    assert.equal(status.captureActive, false)
    assert.equal(status.bufferAvailable, false)
    assert.equal(status.buffer, null)
  })
})

function loadListConsoleCapture(sessions) {
  const body = [
    extractFunction('withCaptureResultChars'),
    extractFunction('requireCaptureLimit'),
    extractFunction('requireCaptureLevels'),
    extractFunction('captureListReply'),
    extractFunction('emptyCaptureListReply'),
    extractFunction('listConsoleCapture'),
    'return listConsoleCapture',
  ].join('\n')
  const fn = new Function('captureSessions', 'requireTabId', 'MAX_CAPTURE_CONSOLE_ENTRIES', body)(
    sessions, value => value, 200,
  )
  const wrapped = (params, signal) => fn(
    params.bufferId === undefined ? { bufferId: 'console-a', ...params } : params,
    signal,
  )
  wrapped.raw = fn
  return wrapped
}

/** A started console capture holding `entries`. */
function startedConsoleSession(entries) {
  const buffer = new ConsoleCaptureBuffer(200, 'console-a')
  for (const entry of entries) buffer.append(entry)
  return new Map([[7, { console: { armed: true, buffer } }]])
}

describe('listConsoleCapture', () => {
  const ENTRIES = [
    { kind: 'console', level: 'log', arguments: ['one'] },
    { kind: 'console', level: 'warning', arguments: ['two'] },
    { kind: 'exception', level: 'error', text: 'boom' },
  ]

  it('reads entries with counts, the buffer id, and pagination', () => {
    const listConsoleCapture = loadListConsoleCapture(startedConsoleSession(ENTRIES))
    const result = listConsoleCapture({ tabId: 7 }, undefined)
    assert.equal(result.captureAction, 'list')
    assert.equal(result.capture, 'console')
    assert.equal(result.captureActive, true)
    assert.equal(result.bufferId, 'console-a')
    assert.equal(result.entryCount, 3)
    assert.equal(result.bufferedEntryCount, 3)
    assert.deepEqual(result.entries.map(entry => entry.index), [0, 1, 2])
    assert.equal(result.nextSinceIndex, 3)
    assert.equal(result.hasMore, false)
    const paged = listConsoleCapture({ tabId: 7, limit: 2 }, undefined)
    assert.equal(paged.entryCount, 2)
    assert.equal(paged.hasMore, true)
    assert.equal(paged.nextSinceIndex, 2)
  })

  it('filters by level and reports entriesFilteredOut', () => {
    const listConsoleCapture = loadListConsoleCapture(startedConsoleSession(ENTRIES))
    const errors = listConsoleCapture({ tabId: 7, levels: ['error'] }, undefined)
    assert.deepEqual(errors.entries.map(entry => entry.kind), ['exception'])
    assert.equal(errors.entriesFilteredOut, 2)
    const warning = listConsoleCapture({ tabId: 7, levels: ['WARNING'] }, undefined)
    assert.equal(warning.entryCount, 1)
    assert.equal(warning.entries[0].index, 1)
  })

  it('reports the full no-buffer continuation shape', () => {
    const listConsoleCapture = loadListConsoleCapture(new Map())
    const result = listConsoleCapture({ tabId: 7 }, undefined)
    assert.equal(result.captureAction, 'list')
    assert.equal(result.capture, 'console')
    assert.equal(result.captureActive, false)
    assert.equal(result.bufferAvailable, false)
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, null)
    assert.equal(result.entryCount, 0)
    assert.equal(result.bufferedEntryCount, 0)
    assert.equal(result.nextSinceIndex, 0)
    assert.equal(result.hasMore, false)
    assert.deepEqual(result.entries, [])
  })

  it('reports a reset for a past index or a different buffer generation', () => {
    const listConsoleCapture = loadListConsoleCapture(startedConsoleSession(ENTRIES))
    const past = listConsoleCapture({ tabId: 7, sinceIndex: 99 }, undefined)
    assert.equal(past.bufferReset, true)
    assert.equal(past.nextSinceIndex, 0)
    assert.equal(past.bufferedEntryCount, 3)
    const foreign = listConsoleCapture({ tabId: 7, sinceIndex: 0, bufferId: 'other-console' }, undefined)
    assert.equal(foreign.bufferReset, true)
    assert.deepEqual(foreign.entries, [])
    assert.equal(foreign.bufferId, 'console-a')
  })

  it('requires the buffer id for a console list', () => {
    const listConsoleCapture = loadListConsoleCapture(startedConsoleSession(ENTRIES))
    assert.throws(() => listConsoleCapture.raw({ tabId: 7 }), /list requires the bufferId/u)
  })
})

function loadGetNetworkCapture(sessions, { attachBodies } = {}) {
  const body = [
    extractFunction('withCaptureResultChars'),
    extractFunction('getNetworkCapture'),
    'return getNetworkCapture',
  ].join('\n')
  const attachCalls = []
  const fn = new Function(
    'captureSessions', 'requireTabId', 'withDebugger', 'attachCaptureBodies', 'MAX_NETWORK_BODY_CHARS', body,
  )(
    sessions,
    value => value,
    async (tabId, operation) => operation({ tabId }),
    attachBodies ?? (async (...args) => { attachCalls.push(args) }),
    20_000,
  )
  return { get: fn, attachCalls }
}

describe('getNetworkCapture', () => {
  function getSessions(id = 'buffer-a') {
    const buffer = new NetworkCaptureBuffer(200, id)
    for (let index = 0; index < 2; index++) {
      const record = buffer.ensure('request-' + String(index))
      record.url = 'https://example.com/api/' + String(index)
      record.method = 'GET'
      record.finished = true
      record.response = { url: record.url, status: 200 }
    }
    return new Map([[7, { network: { armed: true, buffer } }]])
  }

  it('returns one indexed record with the buffer id and no reset', async () => {
    const { get } = loadGetNetworkCapture(getSessions())
    const result = await get({ tabId: 7, index: 1, bufferId: 'buffer-a' }, undefined)
    assert.equal(result.captureAction, 'get')
    assert.equal(result.found, true)
    assert.equal(result.bufferId, 'buffer-a')
    assert.equal(result.bufferReset, false)
    assert.equal(result.request.url, 'https://example.com/api/1')
  })

  it('fetches bodies only with the explicit includeBody opt-in', async () => {
    const withoutBody = loadGetNetworkCapture(getSessions())
    await withoutBody.get({ tabId: 7, index: 0, bufferId: 'buffer-a' }, undefined)
    assert.deepEqual(withoutBody.attachCalls, [])
    const withBody = loadGetNetworkCapture(getSessions())
    await withBody.get({ tabId: 7, index: 0, bufferId: 'buffer-a', includeBody: true, maxBodyChars: 900 }, undefined)
    assert.equal(withBody.attachCalls.length, 1)
    assert.equal(withBody.attachCalls[0][1], 'request-0')
    assert.equal(withBody.attachCalls[0][3], 900)
  })

  it('requires the buffer id so an index cannot be read across generations', async () => {
    const { get } = loadGetNetworkCapture(getSessions())
    await assert.rejects(get({ tabId: 7, index: 0 }, undefined), /requires the bufferId/u)
  })

  it('refuses to address a record through an old buffer generation', async () => {
    const { get } = loadGetNetworkCapture(getSessions('buffer-new'))
    const result = await get({ tabId: 7, index: 1, bufferId: 'buffer-old' }, undefined)
    assert.equal(result.found, false)
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, 'buffer-new')
    assert.equal(result.bufferFirstIndex, 0)
    assert.equal(result.bufferNextIndex, 2)
  })

  it('reports an evicted index and a future index distinctly', async () => {
    const buffer = new NetworkCaptureBuffer(2, 'buffer-a')
    buffer.ensure('request-0')
    buffer.ensure('request-1')
    buffer.ensure('request-2')
    const sessions = new Map([[7, { network: { armed: true, buffer } }]])
    const { get } = loadGetNetworkCapture(sessions)
    const evicted = await get({ tabId: 7, index: 0, bufferId: 'buffer-a' }, undefined)
    assert.equal(evicted.found, false)
    assert.equal(evicted.evicted, true)
    assert.equal(evicted.bufferReset, false)
    const future = await get({ tabId: 7, index: 99, bufferId: 'buffer-a' }, undefined)
    assert.equal(future.found, false)
    assert.equal(future.bufferReset, true)
    assert.equal(future.evicted, false)
    const boundary = await get({ tabId: 7, index: 3, bufferId: 'buffer-a' }, undefined)
    assert.equal(boundary.found, false)
    assert.equal(boundary.bufferReset, true, 'an index at nextIndex is outside this buffer')
    assert.equal(boundary.evicted, false)
  })

  it('reports an unavailable buffer without throwing', async () => {
    const { get } = loadGetNetworkCapture(new Map())
    const result = await get({ tabId: 7, index: 0, bufferId: 'buffer-a' }, undefined)
    assert.equal(result.found, false)
    assert.equal(result.bufferAvailable, false)
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, null)
  })
})

function loadCaptureOwnsDomain(sessions) {
  const body = [extractFunction('captureOwnsDomain'), 'return captureOwnsDomain'].join('\n')
  return new Function('captureSessions', body)(sessions)
}

describe('captureOwnsDomain', () => {
  it('is true only for an armed buffer of that kind on that tab', () => {
    const owns = loadCaptureOwnsDomain(new Map([
      [7, { network: { armed: true }, console: { armed: false } }],
      [8, { network: {} }],
    ]))
    assert.equal(owns(7, 'network'), true)
    assert.equal(owns(7, 'console'), false)
    assert.equal(owns(8, 'network'), false)
    assert.equal(owns(9, 'network'), false)
  })
})

describe('capture lifecycle wiring', () => {
  it('imports the buffer module and registers the recorder once', () => {
    assert.match(wiringSource, /from '\.\/capture-buffer\.js'/u)
    assert.equal((wiringSource.match(/chrome\.debugger\.onEvent\.addListener\(recordCaptureEvent\)/gu) ?? []).length, 1)
  })

  it('drops the buffers when the debugger detaches, the tab closes, or the session disconnects', () => {
    assert.match(wiringSource, /async function detachAllDebuggerTargets\(\) \{[\s\S]*?captureSessions\.clear\(\)/u)
    const tabsRemoved = /chrome\.tabs\.onRemoved\.addListener\(tabId => \{[\s\S]*?\n\}\)/u.exec(wiringSource)?.[0] ?? ''
    assert.match(tabsRemoved, /captureSessions\.delete\(tabId\)/u)
    const onDetach = /chrome\.debugger\.onDetach\.addListener\(source => \{[\s\S]*?\n\}\)/u.exec(wiringSource)?.[0] ?? ''
    assert.match(onDetach, /captureSessions\.delete\(source\.tabId\)/u)
    for (const name of ['clearSession', 'disconnect']) {
      assert.match(extractFunction(name), /await detachAllDebuggerTargets\(\)/u, name + ' must drop the buffers')
    }
  })

  it('keeps the started capture domains enabled when a window capture runs', () => {
    assert.match(wiringSource, /const captureArmed = captureOwnsDomain\(tabId, 'network'\)/u)
    assert.match(wiringSource, /const captureArmed = captureOwnsDomain\(tabId, 'console'\)/u)
    assert.match(wiringSource, /function captureOwnsDomain\(tabId, kind\) \{\n\s+return captureSessions\.get\(tabId\)\?\.\[kind\]\?\.armed === true/u)
    assert.match(wiringSource, /if \(!captureArmed\) await enableNetworkCapture\(target\)/u)
    assert.match(wiringSource, /if \(!captureArmed\) await debuggerCommand\(target, 'Network\.disable'\)/u)
    assert.match(wiringSource, /if \(!captureArmed\) \{\n\s+await debuggerCommand\(target, 'Runtime\.enable'\)/u)
    assert.match(wiringSource, /if \(!captureArmed\) \{\n\s+await debuggerCommand\(target, 'Log\.disable'\)/u)
  })

  it('leaves the Network domain to a started capture during a download capture', () => {
    const arm = extractFunction('armCaptureDownloadSources')
    assert.match(arm, /captureOwnsDomain\(state\.tabId, 'network'\)/u)
    assert.match(arm, /maxPostDataSize: MAX_NETWORK_BODY_CHARS/u)
    assert.match(arm, /'Page\.setDownloadBehavior', \{ behavior: 'allow' \}/u)
    const disarm = extractFunction('disarmCaptureDownloadSources')
    assert.match(disarm, /if \(!captureOwnsDomain\(state\.tabId, 'network'\)\) \{/u)
    assert.match(disarm, /await debuggerCommand\(state\.target, 'Network\.disable'\)/u)
    assert.match(disarm, /'Page\.setDownloadBehavior', \{ behavior: 'default' \}/u)
    assert.ok(
      disarm.indexOf('state.downloadBehaviorArmed') < disarm.indexOf("'Network.disable'"),
      'the download behavior is restored before the network domain is released',
    )
    assert.ok(
      disarm.indexOf('captureOwnsDomain(state.tabId') < disarm.indexOf("'Network.disable'"),
      'the ownership check comes before the disable',
    )
  })

  it('routes both capture tools through their action dispatchers', () => {
    assert.match(wiringSource, /case 'page\.networkCapture':\n\s+return captureNetworkCommand\(params, signal\)/u)
    assert.match(wiringSource, /case 'page\.consoleCapture':\n\s+return captureConsoleCommand\(params, signal\)/u)
  })

  it('reports the window capture action and enables the domains the buffer needs', () => {
    assert.match(extractFunction('captureNetwork'), /captureAction: 'window'/u)
    assert.match(extractFunction('captureConsole'), /captureAction: 'window'/u)
    assert.match(wiringSource, /Network\.enable', \{\n\s+maxTotalBufferSize: 2 \* 1024 \* 1024/u)
    assert.match(wiringSource, /await debuggerCommand\(target, 'Runtime\.enable'\)/u)
  })

  it('shares one lifecycle for both capture kinds', () => {
    assert.match(wiringSource, /const CAPTURE_KINDS = \{\n\s+network: \{/u)
    assert.match(wiringSource, /console: \{\n\s+createBuffer: \(\) => new ConsoleCaptureBuffer/u)
    const start = extractFunction('startCapture')
    assert.ok(start.indexOf('session[kind] = { armed: true, buffer }') < start.indexOf('await CAPTURE_KINDS[kind].enable(target)'),
      'the buffer is installed before the domain is enabled')
    assert.match(extractFunction('stopCapture'), /await CAPTURE_KINDS\[kind\]\.disable\(target, tabId\)/u)
    assert.match(extractFunction('captureStatus'), /const capture = captureSessions\.get\(tabId\)\?\.\[kind\]/u)
  })
})
