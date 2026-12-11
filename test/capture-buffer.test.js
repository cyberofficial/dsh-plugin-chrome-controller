import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_CAPTURE_CONSOLE_ENTRIES,
  MAX_CAPTURE_REQUESTS,
  ConsoleCaptureBuffer,
  NetworkCaptureBuffer,
  applyNetworkEvent,
  boundNetworkRecord,
  buildConsoleEntry,
  createNetworkRecord,
  formatConsoleArgument,
  isConsoleCaptureEvent,
  isNetworkCaptureEvent,
} from '../extension/capture-buffer.js'

/** Redactors shaped like the ones the service worker passes in. */
function redactors() {
  const calls = []
  return {
    calls,
    redactUrl(url, includeSensitiveData) {
      calls.push({ kind: 'url', url, includeSensitiveData })
      if (includeSensitiveData === true) return String(url).slice(0, 2_048)
      return String(url).replace(/token=[^&]+/u, 'token=[REDACTED]')
    },
    redactHeaders(headers, includeSensitiveData) {
      calls.push({ kind: 'headers', headers, includeSensitiveData })
      const safe = {}
      for (const [key, value] of Object.entries(headers ?? {})) {
        safe[key] = key.toLowerCase() === 'authorization' ? '[REDACTED]' : value
      }
      return safe
    },
  }
}

function networkOptions(extra = {}) {
  return { ...redactors(), ...extra }
}

describe('capture limits', () => {
  it('keeps at most 200 network requests and 200 console entries by default', () => {
    assert.equal(MAX_CAPTURE_REQUESTS, 200)
    assert.equal(MAX_CAPTURE_CONSOLE_ENTRIES, 200)
    assert.equal(new NetworkCaptureBuffer().limit, 200)
    assert.equal(new ConsoleCaptureBuffer().limit, 200)
  })

  it('rejects a limit that is not a positive integer', () => {
    for (const limit of [0, -1, 1.5, Number.NaN, '10']) {
      assert.throws(() => new NetworkCaptureBuffer(limit), /positive integer/u)
      assert.throws(() => new ConsoleCaptureBuffer(limit), /positive integer/u)
    }
  })
})

describe('NetworkCaptureBuffer', () => {
  it('assigns one index per request and reuses the record for redirects', () => {
    const buffer = new NetworkCaptureBuffer(10)
    const options = networkOptions()
    const first = buffer.ensure('request-1')
    applyNetworkEvent(first, 'Network.requestWillBeSent', {
      requestId: 'request-1',
      wallTime: 1_700_000_000,
      type: 'Document',
      request: { url: 'https://example.com/start', method: 'GET', headers: { accept: 'text/html' } },
      redirectResponse: { url: 'https://example.com/old', status: 301 },
    }, options)
    const redirected = buffer.ensure('request-1')
    assert.equal(redirected, first, 'a redirect reuses the request record')
    applyNetworkEvent(redirected, 'Network.requestWillBeSent', {
      requestId: 'request-1',
      wallTime: 1_700_000_001,
      type: 'Document',
      request: { url: 'https://example.com/next', method: 'GET', headers: {} },
      redirectResponse: { url: 'https://example.com/start', status: 302 },
    }, options)
    assert.equal(buffer.size, 1)
    assert.equal(buffer.nextIndex, 1)
    assert.deepEqual(buffer.get('request-1').redirects, [
      { url: 'https://example.com/old', status: 301 },
      { url: 'https://example.com/start', status: 302 },
    ])
    assert.equal(buffer.get('request-1').url, 'https://example.com/next')

    const second = buffer.ensure('request-2')
    assert.equal(second, buffer.get('request-2'))
    assert.equal(buffer.nextIndex, 2)
    assert.deepEqual(buffer.read().entries.map(entry => entry.index), [0, 1])
  })

  it('evicts the oldest records and counts them', () => {
    const buffer = new NetworkCaptureBuffer(3)
    for (let index = 0; index < 5; index++) buffer.ensure('request-' + String(index))
    assert.equal(buffer.size, 3)
    assert.equal(buffer.firstIndex, 2)
    assert.equal(buffer.nextIndex, 5)
    assert.equal(buffer.dropped, 2)
    assert.equal(buffer.get('request-0'), undefined)
    assert.equal(buffer.get('request-1'), undefined)
    assert.deepEqual(buffer.read().entries.map(entry => entry.index), [2, 3, 4])
    const status = buffer.status()
    assert.equal(status.bufferId, buffer.id)
    assert.deepEqual(
      { entryCount: status.entryCount, firstIndex: status.firstIndex, nextIndex: status.nextIndex, dropped: status.dropped, limit: status.limit },
      { entryCount: 3, firstIndex: 2, nextIndex: 5, dropped: 2, limit: 3 },
    )
  })

  it('reads incrementally with sinceIndex and reports lost or reset ranges', () => {
    const buffer = new NetworkCaptureBuffer(3)
    for (let index = 0; index < 5; index++) buffer.ensure('request-' + String(index))
    assert.deepEqual(buffer.read({ sinceIndex: 3 }).entries.map(entry => entry.index), [3, 4])
    assert.equal(buffer.read({ sinceIndex: 3 }).skipped, 0)
    assert.equal(buffer.read().skipped, 0)

    const behind = buffer.read({ sinceIndex: 1 })
    assert.equal(behind.skipped, 1, 'index 1 was evicted by the time it was read')
    assert.deepEqual(behind.entries.map(entry => entry.index), [2, 3, 4])
    assert.equal(behind.reset, false)

    const current = buffer.read({ sinceIndex: 5 })
    assert.deepEqual(current.entries, [])
    assert.equal(current.reset, false)

    const stale = buffer.read({ sinceIndex: 6 })
    assert.equal(stale.reset, true, 'an index past nextIndex names a different buffer')
    assert.deepEqual(stale.entries, [])
    assert.equal(stale.nextIndex, 5)
  })

  it('rejects a malformed sinceIndex', () => {
    const buffer = new NetworkCaptureBuffer(3)
    for (const value of [-1, 1.5, '2', Number.NaN]) {
      assert.throws(() => buffer.read({ sinceIndex: value }), /sinceIndex must be a non-negative integer/u)
    }
  })

  it('reads and gets deep copies that later events cannot change', () => {
    const buffer = new NetworkCaptureBuffer(3)
    const record = buffer.ensure('request-1')
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/a', method: 'GET', headers: {} },
    }, networkOptions())
    const read = buffer.read()
    const got = buffer.getByIndex(0)
    record.url = 'https://example.com/changed'
    record.requestHeaders = { changed: 'yes' }
    assert.equal(read.entries[0].url, 'https://example.com/a')
    assert.notEqual(read.entries[0].requestHeaders, record.requestHeaders)
    assert.equal(got.record.url, 'https://example.com/a')
    got.record.url = 'https://example.com/mutated'
    assert.equal(buffer.get('request-1').url, 'https://example.com/changed')
  })

  it('does not retain a request post data body', () => {
    const buffer = new NetworkCaptureBuffer(3)
    const record = buffer.ensure('request-1')
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/login', method: 'POST', headers: {}, hasPostData: true, postData: '{"password":"secret"}' },
    }, networkOptions())
    assert.equal(buffer.read().entries[0].hasPostData, true)
    assert.equal(JSON.stringify(buffer.read()).includes('secret'), false)
  })

  it('bounds the record for an evicted index and for a negative or fractional index', () => {
    const buffer = new NetworkCaptureBuffer(2)
    buffer.ensure('request-0')
    buffer.ensure('request-1')
    buffer.ensure('request-2')
    assert.equal(buffer.getByIndex(0), undefined)
    assert.equal(buffer.getByIndex(-1), undefined)
    assert.equal(buffer.getByIndex(1.5), undefined)
    assert.equal(buffer.getByIndex(2).requestId, 'request-2')
  })
})

describe('ConsoleCaptureBuffer', () => {
  it('appends one indexed entry per event and evicts the oldest', () => {
    const buffer = new ConsoleCaptureBuffer(2)
    const first = buffer.append(buildConsoleEntry('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'one' }] }))
    buffer.append(buildConsoleEntry('Runtime.consoleAPICalled', { type: 'warn', args: [{ value: 'two' }] }))
    buffer.append(buildConsoleEntry('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'three' }] }))
    assert.equal(first.index, 0)
    assert.equal(buffer.size, 2)
    assert.equal(buffer.dropped, 1)
    assert.equal(buffer.firstIndex, 1)
    assert.equal(buffer.nextIndex, 3)
    const read = buffer.read()
    assert.deepEqual(read.entries.map(entry => entry.index), [1, 2])
    assert.deepEqual(read.entries.map(entry => entry.level), ['warn', 'error'])
    assert.deepEqual(buffer.read({ sinceIndex: 2 }).entries.map(entry => entry.index), [2])
    assert.equal(buffer.read({ sinceIndex: 9 }).reset, true)
    assert.equal(buffer.read({ sinceIndex: 0 }).skipped, 1)
    const status = buffer.status()
    assert.equal(status.bufferId, buffer.id)
    assert.deepEqual(
      { entryCount: status.entryCount, firstIndex: status.firstIndex, nextIndex: status.nextIndex, dropped: status.dropped, limit: status.limit },
      { entryCount: 2, firstIndex: 1, nextIndex: 3, dropped: 1, limit: 2 },
    )
  })

  it('returns copies so a later append cannot change an earlier read', () => {
    const buffer = new ConsoleCaptureBuffer(2)
    buffer.append({ kind: 'console', level: 'log', arguments: ['a'] })
    const read = buffer.read()
    buffer.append({ kind: 'console', level: 'error', arguments: ['b'] })
    assert.deepEqual(read.entries, [{ index: 0, kind: 'console', level: 'log', arguments: ['a'] }])
  })
})

describe('capture buffer generation ids', () => {
  it('gives each buffer a fresh id and reports it in status, reads, and start data', () => {
    const first = new NetworkCaptureBuffer(5)
    const second = new NetworkCaptureBuffer(5)
    assert.match(first.id, /\S/u)
    assert.notEqual(first.id, second.id, 'a restart gets a new generation id')
    assert.equal(new ConsoleCaptureBuffer(5).id.length > 0, true)
    first.ensure('request-1')
    assert.equal(first.read().bufferId, first.id)
    assert.equal(first.status().bufferId, first.id)
  })

  it('reports reset when a sinceIndex or id belongs to a different buffer generation', () => {
    const old = new NetworkCaptureBuffer(5, 'generation-old')
    for (let index = 0; index < 3; index++) old.ensure('request-' + String(index))
    const oldNext = old.read().nextIndex
    // A new start replaces the buffer; its indices restart at 0, so the old
    // sinceIndex can coincide with a valid new one.
    const fresh = new NetworkCaptureBuffer(5, 'generation-new')
    for (let index = 0; index < 3; index++) fresh.ensure('request-' + String(index))
    const continued = fresh.read({ sinceIndex: oldNext, bufferId: old.id })
    assert.equal(continued.reset, true, 'the old generation id cannot continue the new buffer')
    assert.deepEqual(continued.entries, [])
    assert.equal(continued.bufferId, fresh.id)
    const sameGeneration = fresh.read({ sinceIndex: oldNext, bufferId: fresh.id })
    assert.equal(sameGeneration.reset, false)
    assert.deepEqual(sameGeneration.entries, [])
  })

  it('rejects a malformed buffer id', () => {
    assert.throws(() => new NetworkCaptureBuffer(5, ''), /bufferId must be a non-empty string/u)
    assert.throws(() => new NetworkCaptureBuffer(5, 7), /bufferId must be a non-empty string/u)
    assert.throws(() => new ConsoleCaptureBuffer(5, ''), /bufferId must be a non-empty string/u)
    const buffer = new NetworkCaptureBuffer(5)
    assert.throws(() => buffer.read({ bufferId: '' }), /bufferId must be a non-empty string/u)
  })

  it('keeps sinceIndex-only reads when no buffer id is passed', () => {
    const buffer = new NetworkCaptureBuffer(2, 'only-generation')
    buffer.ensure('request-0')
    buffer.ensure('request-1')
    buffer.ensure('request-2')
    assert.equal(buffer.read({ sinceIndex: 3 }).reset, false, 'the caller is current, not stale')
    assert.equal(buffer.read({ sinceIndex: 4 }).reset, true)
  })
})

describe('bounded buffer records', () => {
  it('caps header entries, header value length, and redirect count only for the buffer path', () => {
    const headers = Object.fromEntries(Array.from({ length: 10 }, (_, index) => ['x-' + String(index), 'v'.repeat(500)]))
    const buffer = new NetworkCaptureBuffer(5)
    const record = buffer.ensure('request-1')
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/a', method: 'GET', headers },
      redirectResponse: { url: 'https://example.com/old', status: 302 },
    }, { ...networkOptions(), maxHeaderEntries: 2, maxHeaderChars: 5, maxRedirects: 1 })
    assert.deepEqual(Object.keys(record.requestHeaders), ['x-0', 'x-1'])
    assert.equal(record.requestHeaders['x-0'], 'vvvvv')
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/b', method: 'GET', headers: {} },
      redirectResponse: { url: 'https://example.com/older', status: 301 },
    }, { ...networkOptions(), maxHeaderEntries: 2, maxHeaderChars: 5, maxRedirects: 1 })
    assert.equal(record.redirects.length, 1, 'the redirect cap holds')
    assert.ok(JSON.stringify(buffer.read().entries).length < 10_000)

    const windowRecord = createNetworkRecord()
    applyNetworkEvent(windowRecord, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/a', method: 'GET', headers },
    }, networkOptions())
    assert.equal(Object.keys(windowRecord.requestHeaders).length, 10, 'the window path keeps the redactors own limits')
    assert.equal(windowRecord.requestHeaders['x-0'].length, 500)
  })

  it('reports how many records the buffer still retains on a reset read', () => {
    const buffer = new NetworkCaptureBuffer(2)
    buffer.ensure('request-0')
    buffer.ensure('request-1')
    buffer.ensure('request-2')
    assert.equal(buffer.read().retainedCount, 2)
    const reset = buffer.read({ sinceIndex: 99 })
    assert.equal(reset.reset, true)
    assert.equal(reset.retainedCount, 2, 'the reset reply still says the current buffer holds records')
    assert.deepEqual(reset.entries, [])
  })
})

describe('boundNetworkRecord', () => {
  it('trims an oversized record in place and keeps the diagnostic essentials', () => {
    const record = createNetworkRecord()
    record.url = 'https://example.com/' + 'u'.repeat(2_000)
    record.method = 'M'.repeat(40_000)
    record.requestHeaders = Object.fromEntries(Array.from({ length: 40 }, (_, index) => ['x-' + String(index), 'v'.repeat(200)]))
    record.response = {
      url: 'https://example.com/' + 'r'.repeat(2_000),
      status: 500,
      statusText: 'S'.repeat(4_000),
      mimeType: 'application/json',
      protocol: 'P'.repeat(4_000),
      headers: {},
      extraHeaders: {},
      timing: { requestTime: 1 },
    }
    record.redirects = Array.from({ length: 20 }, () => ({ url: 'https://example.com/' + 'd'.repeat(2_000), status: 302 }))
    record.finished = true
    record.encodedDataLength = 42
    const bounded = boundNetworkRecord(record, 5_000)
    assert.equal(bounded, record, 'the live buffer record is trimmed in place')
    assert.equal(bounded.truncatedForSize, true)
    assert.equal(bounded.requestHeaders, undefined)
    assert.equal(bounded.response.headers, undefined)
    assert.equal(bounded.response.headersOmitted, true)
    assert.equal(bounded.response.status, 500)
    assert.equal(bounded.finished, true)
    assert.equal(bounded.encodedDataLength, 42)
    assert.ok(bounded.method.length <= 64)
    assert.ok(JSON.stringify(bounded).length <= 5_000)
  })

  it('falls back to a fixed envelope when even the compact copy is over budget', () => {
    const record = createNetworkRecord()
    record.url = 'https://example.com/' + 'u'.repeat(2_000)
    record.method = 'M'.repeat(40_000)
    record.response = { url: 'https://example.com/' + 'r'.repeat(2_000), status: 500, statusText: 'S'.repeat(1_000) }
    record.redirects = Array.from({ length: 20 }, () => ({ url: 'https://example.com/' + 'd'.repeat(2_000), status: 302 }))
    const bounded = boundNetworkRecord(record, 400)
    assert.equal(bounded.truncatedForSize, true)
    assert.ok(JSON.stringify(bounded).length <= 400, 'the last-resort envelope fits the budget')
    assert.equal(bounded.response.status, 500)
  })

  it('leaves a record under the budget untouched', () => {
    const record = createNetworkRecord()
    record.url = 'https://example.com/a'
    const before = JSON.stringify(record)
    assert.equal(boundNetworkRecord(record), record)
    assert.equal(JSON.stringify(record), before)
  })
})

describe('shared history bookkeeping', () => {
  it('reports size, first index, and status the same way for both kinds', () => {
    const network = new NetworkCaptureBuffer(2, 'net')
    const consoleBuffer = new ConsoleCaptureBuffer(2, 'con')
    assert.equal(network.status().entryCount, 0)
    assert.equal(consoleBuffer.status().entryCount, 0)
    network.ensure('request-0')
    consoleBuffer.append({ kind: 'console', level: 'log', arguments: [] })
    for (const buffer of [network, consoleBuffer]) {
      assert.equal(buffer.size, 1)
      assert.equal(buffer.firstIndex, 0)
      assert.equal(buffer.status().entryCount, 1)
      assert.equal(buffer.status().bufferId, buffer.id)
      assert.equal(buffer.status().limit, 2)
    }
  })
})

describe('capture event classification', () => {
  it('names the network and console event sets', () => {
    for (const method of [
      'Network.requestWillBeSent',
      'Network.requestWillBeSentExtraInfo',
      'Network.responseReceived',
      'Network.responseReceivedExtraInfo',
      'Network.loadingFinished',
      'Network.loadingFailed',
    ]) assert.equal(isNetworkCaptureEvent(method), true, method)
    assert.equal(isNetworkCaptureEvent('Runtime.consoleAPICalled'), false)
    for (const method of ['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded']) {
      assert.equal(isConsoleCaptureEvent(method), true, method)
    }
    assert.equal(isConsoleCaptureEvent('Network.loadingFinished'), false)
  })
})

describe('applyNetworkEvent', () => {
  function applyAll(options, includeSensitiveData = false) {
    const record = createNetworkRecord()
    const redactions = networkOptions({ includeSensitiveData })
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      wallTime: 1_700_000_000.5,
      type: 'XHR',
      initiator: { type: 'fetch' },
      request: {
        url: 'https://example.com/api?token=abc',
        method: 'POST',
        headers: { accept: 'application/json', authorization: 'Bearer secret' },
        hasPostData: true,
        postData: '{"password":"secret"}',
      },
      redirectResponse: { url: 'https://example.com/old?token=abc', status: 302 },
    }, redactions)
    applyNetworkEvent(record, 'Network.requestWillBeSentExtraInfo', {
      headers: { 'x-extra': '1' },
    }, redactions)
    applyNetworkEvent(record, 'Network.responseReceivedExtraInfo', {
      headers: { 'set-cookie': 'secret' },
      blockedCookies: [{ name: 'a' }, { name: 'b' }],
    }, redactions)
    applyNetworkEvent(record, 'Network.responseReceived', {
      response: {
        url: 'https://example.com/api?token=abc',
        status: 500,
        statusText: 'Server Error',
        mimeType: 'application/json',
        protocol: 'h2',
        timing: { requestTime: 1, receiveHeadersEnd: 2 },
        fromDiskCache: true,
        fromServiceWorker: true,
        headers: { 'content-type': 'application/json' },
      },
    }, redactions)
    applyNetworkEvent(record, 'Network.loadingFinished', { encodedDataLength: 1234 }, redactions)
    return { record, redactions }
  }

  it('builds the same record shape the window capture reports, with default redaction', () => {
    const { record, redactions } = applyAll()
    assert.deepEqual(record.redirects, [{ url: 'https://example.com/old?token=[REDACTED]', status: 302 }])
    assert.equal(record.url, 'https://example.com/api?token=[REDACTED]')
    assert.equal(record.method, 'POST')
    assert.equal(record.resourceType, 'XHR')
    assert.equal(record.initiatorType, 'fetch')
    assert.equal(record.startedAt, new Date(1_700_000_000.5 * 1_000).toISOString())
    assert.deepEqual(record.requestHeaders, { 'x-extra': '1' })
    assert.equal(record.hasPostData, true)
    assert.equal(record.response.status, 500)
    assert.equal(record.response.statusText, 'Server Error')
    assert.equal(record.response.protocol, 'h2')
    assert.deepEqual(record.response.timing, { requestTime: 1, receiveHeadersEnd: 2 })
    assert.equal(record.response.fromCache, true)
    assert.equal(record.response.fromServiceWorker, true)
    assert.equal(record.response.extraHeaders['set-cookie'], 'secret')
    assert.equal(record.response.blockedCookieCount, 2)
    assert.equal(record.finished, true)
    assert.equal(record.encodedDataLength, 1234)
    assert.equal('requestBody' in record, false)
    assert.equal('responseBody' in record, false)
    // Both paths use the buffer's redaction defaults, never the window opt-in.
    assert.ok(redactions.calls.every(call => call.includeSensitiveData === false))
    assert.equal(record.requestHeaders.authorization, undefined)
  })

  it('passes includeSensitiveData through when the window capture opts in', () => {
    const redactions = networkOptions()
    const record = createNetworkRecord()
    applyNetworkEvent(record, 'Network.requestWillBeSent', {
      request: { url: 'https://example.com/api?token=abc', method: 'GET', headers: { authorization: 'Bearer secret' } },
    }, { ...redactions, includeSensitiveData: true })
    assert.equal(record.url, 'https://example.com/api?token=abc')
    assert.equal(record.requestHeaders.authorization, '[REDACTED]', 'the redactor itself still masks in the test')
    assert.ok(redactions.calls.every(call => call.includeSensitiveData === true))
  })

  it('records a failed request', () => {
    const record = createNetworkRecord()
    applyNetworkEvent(record, 'Network.loadingFailed', { errorText: 'net::ERR_ABORTED', canceled: true }, networkOptions())
    assert.equal(record.failed, 'net::ERR_ABORTED')
    assert.equal(record.cancelled, true)
  })

  it('requires redactors so a capture cannot store unredacted values by accident', () => {
    assert.throws(() => applyNetworkEvent(createNetworkRecord(), 'Network.requestWillBeSent', {}), /redactors/u)
    assert.throws(() => applyNetworkEvent(createNetworkRecord(), 'Network.requestWillBeSent', {}, { redactUrl: () => '' }), /redactors/u)
  })

  it('ignores fields for a method it does not record', () => {
    const record = createNetworkRecord()
    applyNetworkEvent(record, 'Page.loadEventFired', { timestamp: 1 }, networkOptions())
    assert.deepEqual(record, { redirects: [], finished: false })
  })
})

describe('buildConsoleEntry', () => {
  it('builds a console entry with formatted arguments and a truncation flag', () => {
    const entry = buildConsoleEntry('Runtime.consoleAPICalled', {
      type: 'warning',
      timestamp: 123.5,
      stackTrace: { callFrames: [{ url: 'https://example.com/app.js', lineNumber: 4 }] },
      args: [{ value: 'a' }, { value: 2 }, { value: true }, { value: null }, { description: 'Object' }, { type: 'undefined' }],
    })
    assert.deepEqual(entry, {
      kind: 'console',
      level: 'warning',
      timestamp: 123.5,
      url: 'https://example.com/app.js',
      line: 5,
      arguments: ['a', 2, true, null, 'Object', 'undefined'],
      argumentsTruncated: false,
    })
    const many = buildConsoleEntry('Runtime.consoleAPICalled', { args: Array.from({ length: 12 }, () => ({ value: 1 })) })
    assert.equal(many.arguments.length, 10)
    assert.equal(many.argumentsTruncated, true)
  })

  it('builds an exception entry', () => {
    const entry = buildConsoleEntry('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        url: 'https://example.com/app.js',
        lineNumber: 9,
        columnNumber: 2,
        exception: { description: 'TypeError: bad' },
      },
    })
    assert.deepEqual(entry, {
      kind: 'exception',
      level: 'error',
      text: 'TypeError: bad',
      url: 'https://example.com/app.js',
      line: 10,
      column: 3,
    })
  })

  it('builds a browser log entry and ignores non-console events', () => {
    assert.deepEqual(buildConsoleEntry('Log.entryAdded', {
      entry: { level: 'info', text: 'text', source: 'network', url: 'https://example.com', lineNumber: 7 },
    }), {
      kind: 'browser-log',
      level: 'info',
      text: 'text',
      source: 'network',
      url: 'https://example.com',
      line: 7,
    })
    assert.equal(buildConsoleEntry('Network.loadingFinished', {}), undefined)
    assert.equal(buildConsoleEntry('Runtime.consoleAPICalled', {}).kind, 'console')
  })

  it('formats argument values with the same bounded shape the window uses', () => {
    assert.equal(formatConsoleArgument({ value: 'x'.repeat(2_000) }).length, 1_000)
    assert.equal(formatConsoleArgument({ value: 42 }), 42)
    assert.equal(formatConsoleArgument({ unserializableValue: 'NaN' }), 'NaN')
    assert.equal(formatConsoleArgument({ description: 'Map(2)' }), 'Map(2)')
    assert.equal(formatConsoleArgument({ type: 'symbol' }), 'symbol')
    assert.equal(formatConsoleArgument(undefined), 'unknown')
  })
})
