import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const indexSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')

const exec = () => ({ signal: new AbortController().signal })

/** Apply the plugin, run one tool call against a fake extension reply, and return the command and result. */
async function runTool(name, args, reply) {
  const context = fakePluginContext()
  await apply(context)
  try {
    const tool = context.registered.get(name)
    const answer = await pairAndAnswer(context, () => reply)
    const pending = tool.execute(args, exec())
    const command = await answer()
    const result = await pending
    return { command, result }
  } finally {
    for (const dispose of context.disposers) await dispose?.()
  }
}

/** Reject one tool call before any extension is contacted. */
async function rejectsTool(name, args, pattern) {
  const context = fakePluginContext()
  await apply(context)
  try {
    const tool = context.registered.get(name)
    await assert.rejects(tool.execute(args, exec()), pattern)
  } finally {
    for (const dispose of context.disposers) await dispose?.()
  }
}

const NETWORK_BUFFER = { entryCount: 1, firstIndex: 0, nextIndex: 1, dropped: 0, limit: 200 }

function networkListReply(overrides = {}) {
  return {
    tabId: 7,
    captureAction: 'list',
    capture: 'network',
    captureActive: true,
    bufferAvailable: true,
    bufferReset: false,
    bufferId: 'buffer-a',
    bufferFirstIndex: 0,
    bufferNextIndex: 1,
    bufferDropped: 0,
    requestCount: 1,
    bufferedRequestCount: 1,
    nextSinceIndex: 1,
    hasMore: false,
    requests: [{ index: 0, url: 'https://example.com/api', method: 'GET', response: { status: 500 } }],
    ...overrides,
  }
}

describe('dsh_browser_network capture actions', () => {
  it('starts a persistent capture with only the tab and action', async () => {
    const { command, result } = await runTool('dsh_browser_network', { tabId: 7, action: 'start' }, {
      tabId: 7,
      captureAction: 'start',
      capture: 'network',
      captureActive: true,
      bufferAvailable: true,
      bufferId: 'buffer-a',
      buffer: { entryCount: 0, firstIndex: 0, nextIndex: 0, dropped: 0, limit: 200 },
    })
    assert.equal(command.method, 'page.networkCapture')
    assert.deepEqual(command.params, { action: 'start', tabId: 7 })
    assert.equal(result.captureActive, true)
  })

  it('names the control action when it refuses a parameter from another action', async () => {
    for (const action of ['start', 'stop', 'status']) {
      await rejectsTool('dsh_browser_network', { tabId: 7, action, durationMs: 10 },
        new RegExp('The ' + action + ' action does not take durationMs', 'u'))
      await rejectsTool('dsh_browser_console', { tabId: 7, action, levels: ['error'] },
        new RegExp('The ' + action + ' action does not take levels', 'u'))
    }
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'start', urlIncludes: ['x'] }, /The start action does not take urlIncludes/u)
  })

  it('sends the list filters and reads incrementally with sinceIndex and the buffer id', async () => {
    const { command, result } = await runTool('dsh_browser_network', {
      tabId: 7,
      action: 'list',
      sinceIndex: 3,
      limit: 25,
      bufferId: 'buffer-a',
      urlIncludes: ['api'],
      resourceTypes: ['XHR'],
      omitHeaders: true,
      method: 'post',
      statusMin: 400,
      statusMax: 599,
      failedOnly: true,
    }, networkListReply({ requestCount: 0, requests: [], nextSinceIndex: 9, bufferNextIndex: 9, bufferedRequestCount: 0 }))
    assert.equal(command.method, 'page.networkCapture')
    assert.deepEqual(command.params, {
      action: 'list',
      tabId: 7,
      sinceIndex: 3,
      limit: 25,
      bufferId: 'buffer-a',
      urlIncludes: ['api'],
      resourceTypes: ['XHR'],
      omitHeaders: true,
      method: 'post',
      statusMin: 400,
      statusMax: 599,
      failedOnly: true,
    })
    assert.equal(result.nextSinceIndex, 9)
  })

  it('rejects list arguments that are malformed or belong to another action', async () => {
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list' }, /The list action requires the bufferId/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', sinceIndex: -1 }, /sinceIndex must be a non-negative integer/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', limit: 0 }, /limit must be an integer between 1 and 200/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', limit: 201 }, /limit must be an integer between 1 and 200/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: '' }, /bufferId must be a non-empty string/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'x'.repeat(101) }, /bufferId must be a non-empty string/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', statusMin: 99 }, /statusMin must be an integer between 100 and 599/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', statusMin: 500, statusMax: 400 }, /statusMin must not be greater than statusMax/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', method: '  ' }, /method must be a non-empty HTTP method/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', durationMs: 10 }, /does not take durationMs/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a', index: 2 }, /does not take index/u)
  })

  it('reads one buffered request and sends the explicit body opt-in and buffer id', async () => {
    const { command, result } = await runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 4, includeBody: true, maxBodyChars: 900, bufferId: 'buffer-a' }, {
      tabId: 7,
      capture: 'network',
      captureAction: 'get',
      captureActive: true,
      bufferAvailable: true,
      bufferReset: false,
      bufferId: 'buffer-a',
      index: 4,
      found: true,
      request: { index: 4, url: 'https://example.com/a', requestBody: '{"a":1}', responseBody: '{}' },
    })
    assert.deepEqual(command.params, { action: 'get', tabId: 7, index: 4, includeBody: true, maxBodyChars: 900, bufferId: 'buffer-a' })
    assert.equal(result.found, true)
    assert.equal(result.bufferReset, false)
  })

  it('requires an index and a buffer id for get, and rejects foreign parameters', async () => {
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get' }, /index must be a non-negative integer/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get', index: -2 }, /index must be a non-negative integer/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0 }, /The get action requires the bufferId/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, maxBodyChars: 0, bufferId: 'buffer-a' }, /maxBodyChars must be an integer between 1 and 20000/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, includeSensitiveData: true, bufferId: 'buffer-a' }, /does not take includeSensitiveData/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, bufferId: '' }, /bufferId must be a non-empty string/u)
  })

  it('accepts a get reply that reports the index was evicted or reset', async () => {
    const { result } = await runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 99, bufferId: 'buffer-a' }, {
      tabId: 7,
      capture: 'network',
      captureAction: 'get',
      captureActive: true,
      bufferAvailable: true,
      bufferReset: true,
      bufferId: 'buffer-a',
      index: 99,
      found: false,
      evicted: false,
      bufferFirstIndex: 10,
      bufferNextIndex: 12,
    })
    assert.equal(result.found, false)
    assert.equal(result.bufferReset, true)
  })

  it('accepts a get reply that refuses a record from an old buffer generation', async () => {
    const { result } = await runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 1, bufferId: 'buffer-old' }, {
      tabId: 7,
      capture: 'network',
      captureAction: 'get',
      captureActive: true,
      bufferAvailable: true,
      bufferReset: true,
      bufferId: 'buffer-new',
      index: 1,
      found: false,
      evicted: false,
      bufferFirstIndex: 0,
      bufferNextIndex: 2,
    })
    assert.equal(result.found, false)
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, 'buffer-new')
  })

  it('accepts the documented no-buffer get reply', async () => {
    const { result } = await runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, bufferId: 'buffer-a' }, {
      tabId: 7,
      capture: 'network',
      captureAction: 'get',
      captureActive: false,
      bufferAvailable: false,
      bufferReset: true,
      bufferId: null,
      bufferFirstIndex: 0,
      bufferNextIndex: 0,
      index: 0,
      found: false,
      evicted: false,
    })
    assert.equal(result.found, false)
    assert.equal(result.bufferAvailable, false)
    assert.equal(result.evicted, false)
  })

  it('stops and reports the buffer status', async () => {
    const stop = await runTool('dsh_browser_network', { tabId: 7, action: 'stop' }, {
      tabId: 7, captureAction: 'stop', capture: 'network', captureActive: false, bufferAvailable: true, bufferId: 'buffer-a', stopped: true, buffer: NETWORK_BUFFER,
    })
    assert.deepEqual(stop.command.params, { action: 'stop', tabId: 7 })
    assert.equal(stop.result.stopped, true)
    const status = await runTool('dsh_browser_network', { tabId: 7, action: 'status' }, {
      tabId: 7, captureAction: 'status', capture: 'network', captureActive: true, bufferAvailable: true, bufferId: 'buffer-a', buffer: NETWORK_BUFFER,
    })
    assert.deepEqual(status.command.params, { action: 'status', tabId: 7 })
    assert.equal(status.result.captureActive, true)
  })

  it('rejects an unknown action and an action enum violation', async () => {
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'record' }, /Invalid value for browser argument: action/u)
  })

  it('does not send an action for the default window capture', async () => {
    const { command } = await runTool('dsh_browser_network', { tabId: 7, durationMs: 0 }, {
      tabId: 7, requestCount: 0, totalRequestCount: 0, requests: [],
    })
    assert.equal(command.params.action, undefined)
    assert.equal(command.params.durationMs, 0)
  })

  it('rejects list and get parameters on the window action instead of ignoring them', async () => {
    await rejectsTool('dsh_browser_network', { tabId: 7, sinceIndex: 1 }, /The window action does not take sinceIndex/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'window', index: 0 }, /The window action does not take index/u)
    await rejectsTool('dsh_browser_network', { tabId: 7, action: 'window', method: 'GET' }, /The window action does not take method/u)
  })
})

describe('dsh_browser_console capture actions', () => {
  it('starts, lists, stops, and reports the console capture', async () => {
    const start = await runTool('dsh_browser_console', { tabId: 7, action: 'start' }, {
      tabId: 7, captureAction: 'start', capture: 'console', captureActive: true, bufferAvailable: true, bufferId: 'console-a', buffer: { entryCount: 0, firstIndex: 0, nextIndex: 0, dropped: 0, limit: 200 },
    })
    assert.deepEqual(start.command.params, { action: 'start', tabId: 7 })

    const list = await runTool('dsh_browser_console', { tabId: 7, action: 'list', sinceIndex: 2, limit: 10, levels: ['Error', 'warning'], bufferId: 'console-a' }, {
      tabId: 7,
      captureAction: 'list',
      capture: 'console',
      captureActive: true,
      bufferAvailable: true,
      bufferReset: false,
      bufferId: 'console-a',
      bufferFirstIndex: 2,
      bufferNextIndex: 3,
      bufferDropped: 2,
      entryCount: 1,
      bufferedEntryCount: 1,
      nextSinceIndex: 3,
      hasMore: false,
      entries: [{ index: 2, kind: 'console', level: 'error', arguments: ['boom'] }],
    })
    assert.deepEqual(list.command.params, { action: 'list', tabId: 7, sinceIndex: 2, limit: 10, levels: ['error', 'warning'], bufferId: 'console-a' })
    assert.equal(list.result.entryCount, 1)

    const stop = await runTool('dsh_browser_console', { tabId: 7, action: 'stop' }, {
      tabId: 7, captureAction: 'stop', capture: 'console', captureActive: false, bufferAvailable: true, bufferId: 'console-a', stopped: true, buffer: null,
    })
    assert.equal(stop.result.stopped, true)
  })

  it('rejects console list arguments that are malformed or belong to another action', async () => {
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list' }, /The list action requires the bufferId/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a', sinceIndex: -1 }, /sinceIndex must be a non-negative integer/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a', sinceIndex: 1.5 }, /Invalid browser argument: sinceIndex/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a', limit: 500 }, /limit must be an integer between 1 and 200/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a', levels: [''] }, /Each levels entry must be a non-empty string/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a', durationMs: 5 }, /does not take durationMs/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'start', levels: ['error'] }, /does not take levels/u)
  })

  it('rejects an unknown console action', async () => {
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'get' }, /Invalid value for browser argument: action/u)
  })

  it('keeps the default window capture without an action field', async () => {
    const { command } = await runTool('dsh_browser_console', { tabId: 7, durationMs: 0 }, {
      tabId: 7, entryCount: 0, truncated: false, entries: [],
    })
    assert.equal(command.params.action, undefined)
    assert.equal(command.params.durationMs, 0)
  })

  it('rejects list parameters on the console window action', async () => {
    await rejectsTool('dsh_browser_console', { tabId: 7, levels: ['error'] }, /The window action does not take levels/u)
    await rejectsTool('dsh_browser_console', { tabId: 7, action: 'window', sinceIndex: 0 }, /The window action does not take sinceIndex/u)
  })
})

describe('stale extension guard for capture actions', () => {
  const outOfDate = /The Chrome extension is out of date: it does not support the (start|list|get|stop|status) capture action/u

  it('rejects a start reply that is really a window capture', async () => {
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'start' }, { tabId: 7, requestCount: 0, totalRequestCount: 0, requests: [] }),
      outOfDate,
    )
  })

  it('rejects a list reply with the wrong action echo', async () => {
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a' }, networkListReply({ captureAction: 'window' })),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a' }, { tabId: 7, captureAction: 'start', entries: [] }),
      outOfDate,
    )
  })

  it('rejects a list reply that does not carry the continuation fields', async () => {
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a' }, networkListReply({ nextSinceIndex: undefined })),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a' }, networkListReply({ requests: undefined })),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a' }, networkListReply({ bufferId: undefined })),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a' }, { tabId: 7, captureAction: 'list', entries: [], nextSinceIndex: 0, bufferId: null }),
      outOfDate,
    )
  })

  it('accepts the documented no-buffer list reply instead of calling it a stale extension', async () => {
    const network = await runTool('dsh_browser_network', { tabId: 7, action: 'list', bufferId: 'buffer-a' }, {
      tabId: 7,
      captureAction: 'list',
      capture: 'network',
      captureActive: false,
      bufferAvailable: false,
      bufferReset: true,
      bufferId: null,
      bufferFirstIndex: 0,
      bufferNextIndex: 0,
      bufferDropped: 0,
      requestCount: 0,
      bufferedRequestCount: 0,
      nextSinceIndex: 0,
      hasMore: false,
      requests: [],
    })
    assert.equal(network.result.bufferAvailable, false)
    assert.equal(network.result.bufferReset, true)
    const consoleResult = await runTool('dsh_browser_console', { tabId: 7, action: 'list', bufferId: 'console-a' }, {
      tabId: 7,
      captureAction: 'list',
      capture: 'console',
      captureActive: false,
      bufferAvailable: false,
      bufferReset: true,
      bufferId: null,
      bufferFirstIndex: 0,
      bufferNextIndex: 0,
      bufferDropped: 0,
      entryCount: 0,
      bufferedEntryCount: 0,
      nextSinceIndex: 0,
      hasMore: false,
      entries: [],
    })
    assert.equal(consoleResult.result.bufferAvailable, false)
    assert.equal(consoleResult.result.bufferReset, true)
  })

  it('accepts a list reply whose buffer id does not match as a reset, not as stale', async () => {
    const { result } = await runTool('dsh_browser_network', { tabId: 7, action: 'list', sinceIndex: 3, bufferId: 'old-buffer' }, networkListReply({
      bufferId: 'new-buffer',
      bufferReset: true,
      requestCount: 0,
      bufferedRequestCount: 0,
      requests: [],
      nextSinceIndex: 0,
    }))
    assert.equal(result.bufferReset, true)
    assert.equal(result.bufferId, 'new-buffer')
  })

  it('rejects a get reply that does not report whether it was found', async () => {
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, bufferId: 'buffer-a' }, { tabId: 7, captureAction: 'get', captureActive: true, bufferAvailable: true, index: 0 }),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, bufferId: 'buffer-a' }, {
        tabId: 7, captureAction: 'get', captureActive: true, bufferAvailable: true, bufferId: 'buffer-a', index: 0, found: true,
      }),
      outOfDate,
    )
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'get', index: 0, bufferId: 'buffer-a' }, {
        tabId: 7, capture: 'network', captureAction: 'get', captureActive: true, bufferAvailable: true,
        bufferReset: false, bufferId: 'buffer-a', index: 0, found: false,
      }),
      outOfDate,
      'a found:false reply must say whether the index was evicted',
    )
  })

  it('rejects a control reply without capture state', async () => {
    await assert.rejects(
      runTool('dsh_browser_network', { tabId: 7, action: 'status' }, { tabId: 7, captureAction: 'status' }),
      outOfDate,
    )
  })

  it('still accepts a window reply that predates the captureAction field', async () => {
    const { result } = await runTool('dsh_browser_network', { tabId: 7, durationMs: 0 }, {
      tabId: 7, requestCount: 1, totalRequestCount: 1, requests: [{ url: 'https://example.com/a' }],
    })
    assert.equal(result.requestCount, 1)
  })
})

describe('capture parameter coverage guard', () => {
  const guardSource = /function assertCaptureParameterCoverage\([\s\S]*?\r?\n\}\r?\n/u.exec(indexSource)?.[0]
  assert.ok(guardSource, 'assertCaptureParameterCoverage is declared in lib/index.js')
  const guard = new Function(guardSource + '\nreturn assertCaptureParameterCoverage')()

  it('accepts a schema and master list that match', () => {
    guard('test tool', { tabId: {}, action: {}, alpha: {}, beta: {} }, ['alpha', 'beta'])
  })

  it('fails fast when a schema parameter is missing from the master list', () => {
    assert.throws(
      () => guard('test tool', { tabId: {}, action: {}, alpha: {}, gamma: {} }, ['alpha']),
      /schema parameters missing from its capture parameter list: gamma/u,
    )
  })

  it('fails fast when the master list names a parameter the schema does not declare', () => {
    assert.throws(
      () => guard('test tool', { tabId: {}, action: {}, alpha: {} }, ['alpha', 'delta']),
      /capture parameter list names parameters its schema does not declare: delta/u,
    )
  })

  it('is wired for both capture tools at registration', () => {
    assert.match(indexSource, /definition\.name === 'dsh_browser_network'[\s\S]*?assertCaptureParameterCoverage\(definition\.name, definition\.parameters, NETWORK_CAPTURE_PARAMETERS\)/u)
    assert.match(indexSource, /definition\.name === 'dsh_browser_console'[\s\S]*?assertCaptureParameterCoverage\(definition\.name, definition\.parameters, CONSOLE_CAPTURE_PARAMETERS\)/u)
    assert.match(indexSource, /assertCaptureActionCoverage\(definition\.name, NETWORK_ACTION_PARAMETERS, NETWORK_CAPTURE_PARAMETERS\)/u)
    assert.match(indexSource, /assertCaptureActionCoverage\(definition\.name, CONSOLE_ACTION_PARAMETERS, CONSOLE_CAPTURE_PARAMETERS\)/u)
  })
})

describe('capture action coverage guard', () => {
  const guardSource = /function assertCaptureActionCoverage\([\s\S]*?\r?\n\}\r?\n/u.exec(indexSource)?.[0]
  assert.ok(guardSource, 'assertCaptureActionCoverage is declared in lib/index.js')
  const guard = new Function(guardSource + '\nreturn assertCaptureActionCoverage')()

  it('accepts action subsets that cover the master list', () => {
    guard('test tool', { window: ['alpha'], list: ['alpha', 'beta'] }, ['alpha', 'beta'])
  })

  it('fails fast when an action names a parameter outside the master list', () => {
    assert.throws(
      () => guard('test tool', { window: ['alpha', 'gamma'] }, ['alpha']),
      /window action names a parameter outside its master list: gamma/u,
    )
  })

  it('fails fast when a master parameter belongs to no action', () => {
    assert.throws(
      () => guard('test tool', { window: ['alpha'] }, ['alpha', 'beta']),
      /capture parameters are not accepted by any action: beta/u,
    )
  })
})
