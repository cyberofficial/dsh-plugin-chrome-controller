import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  FRAME_STAMP_PREFIX,
  chooseFrameContext,
  createFrameStamp,
  frameAmbiguousError,
  frameContextError,
  frameNavigatedError,
  frameProbeExpression,
  frameProbeMatches,
  frameSelectorCountExpression,
  frameSelectorExpression,
  frameStampAttribute,
  frameStampPayload,
  frameUnstampPayload,
} from '../extension/frame-context.js'

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const wiringSource = source.replace(/\r\n?/gu, '\n')
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const skill = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const libSource = (await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')).replace(/\r\n?/gu, '\n')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function extractFunction(name) {
  const found = new RegExp('(async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'u').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function compile(paramsOrBody, maybeBody) {
  if (maybeBody === undefined) return new Function(...paramsOrBody)
  return new Function(...paramsOrBody, maybeBody)
}

describe('frame stamps', () => {
  it('creates unique values and safe attribute names', () => {
    assert.match(createFrameStamp(), /\S/u)
    assert.notEqual(createFrameStamp(), createFrameStamp())
    assert.equal(frameStampAttribute('abc-123'), FRAME_STAMP_PREFIX + 'abc-123')
    assert.equal(frameStampAttribute('bad value!<>'), FRAME_STAMP_PREFIX + 'badvalue')
  })

  it('builds probe expressions that embed the attribute as an encoded string literal', () => {
    const attribute = 'x" ; alert(1)'
    const probe = frameProbeExpression(attribute)
    assert.match(probe, /getAttribute\(/u)
    assert.match(probe, /location\.href/u)
    assert.ok(probe.includes(JSON.stringify(attribute)), 'the attribute is embedded as a JSON string literal')
    assert.ok(!probe.includes('getAttribute(x" '), 'the attribute cannot break out of the literal')
    assert.equal(frameSelectorExpression('#a b"c'), 'document.querySelector("#a b\\"c")')
    assert.equal(frameSelectorCountExpression('#a'), 'document.querySelectorAll("#a").length')
  })

  it('executes the probe and stamp payloads against a stub document', () => {
    const attribute = frameStampAttribute('stamp-1')
    const node = {
      attributes: new Map(),
      setAttribute(name, value) { this.attributes.set(name, value) },
      removeAttribute(name) { this.attributes.delete(name) },
      getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null },
    }
    const document = { get documentElement() { return node } }
    const stamp = new Function('document', 'attribute', 'return (' + frameStampPayload.toString() + ')(attribute)')
    const unstamp = new Function('document', 'attribute', 'return (' + frameUnstampPayload.toString() + ')(attribute)')
    assert.equal(stamp(document, attribute), true)
    assert.equal(node.attributes.get(attribute), '1')
    const probe = new Function('document', 'location', 'return ' + frameProbeExpression(attribute))
    assert.deepEqual(probe(document, { href: 'https://embed.test/app#x' }), { stamp: true, href: 'https://embed.test/app#x' })
    assert.equal(frameProbeMatches(probe(document, { href: 'https://embed.test/app#x' }), 'https://embed.test/app'), true)
    assert.equal(unstamp(document, attribute), true)
    assert.equal(node.attributes.has(attribute), false)
    assert.equal(probe(document, { href: 'about:blank' }).stamp, false)
    assert.equal(stamp({ documentElement: null }, attribute), false)
  })
})

describe('frameProbeMatches', () => {
  it('requires the stamp and the requested URL, ignoring only the fragment', () => {
    assert.equal(frameProbeMatches({ stamp: true, href: 'https://embed.test/app' }, 'https://embed.test/app'), true)
    assert.equal(frameProbeMatches({ stamp: true, href: 'https://embed.test/app#x' }, 'https://embed.test/app'), true)
    assert.equal(frameProbeMatches({ stamp: false, href: 'https://embed.test/app' }, 'https://embed.test/app'), false)
    assert.equal(frameProbeMatches({ stamp: true, href: 'https://other.test/app' }, 'https://embed.test/app'), false)
    assert.equal(frameProbeMatches({ stamp: true, href: 'https://embed.test/app' }, ''), false, 'an unknown URL cannot bind identity')
    assert.equal(frameProbeMatches({ stamp: true, href: '' }, ''), false)
  })
})

describe('chooseFrameContext', () => {
  const contexts = [
    { uniqueId: 'main-1', auxData: { isDefault: true } },
    { uniqueId: 'main-2', auxData: { isDefault: true } },
  ]

  it('returns the matched context and undefined otherwise, preferring a default match', () => {
    assert.equal(chooseFrameContext(contexts, [true, false]).uniqueId, 'main-1')
    assert.equal(chooseFrameContext(contexts, [false, true]).uniqueId, 'main-2')
    assert.equal(chooseFrameContext(contexts, [false, false]), undefined)
    assert.equal(chooseFrameContext([], []), undefined)
    assert.equal(chooseFrameContext([{ auxData: { isDefault: true } }], [true]), undefined)
    const mixed = [
      { uniqueId: 'isolated', auxData: { isDefault: false } },
      { uniqueId: 'main', auxData: { isDefault: true } },
    ]
    assert.equal(chooseFrameContext(mixed, [true, true]).uniqueId, 'main')
  })
})

describe('probeFrameContexts', () => {
  function loadProbe(command) {
    const body = [
      extractFunction('probeWorldContext'),
      extractFunction('clearProbeWorld'),
      extractFunction('evaluateInProbeWorld'),
      extractFunction('probeFrameContexts'),
      'return probeFrameContexts',
    ].join('\n')
    const worlds = new Map()
    const probe = compile(
      ['debuggerSessionCommand', 'frameProbeWorlds', 'frameProbeExpression', 'frameProbeMatches', 'FRAME_PROBE_WORLD', 'MAX_FRAME_PROBE_CONTEXTS', body],
    )(command, worlds, frameProbeExpression, frameProbeMatches, 'dsh-frame-probe', 500)
    return { probe, worlds }
  }

  it('probes the stamp in a cached isolated world of the context frame on its own session', async () => {
    const calls = []
    let nextContextId = 700
    const { probe, worlds } = loadProbe(async (target, sessionId, method, params) => {
      calls.push({ sessionId, method, params })
      if (method === 'Page.createIsolatedWorld') {
        if (params.frameId === 'cdp-frame-9') throw new Error('Cannot create world')
        if (params.frameId === 'cdp-frame-8') return { executionContextId: 'not-a-context' }
        return { executionContextId: ++nextContextId }
      }
      if (params.contextId === 701) return { result: { value: { stamp: true, href: 'https://embed.test/app' } } }
      if (params.contextId === 702) return { result: { value: { stamp: true, href: 'https://other.test/app' } } }
      return { result: { value: { stamp: false } } }
    })
    const contexts = [
      { uniqueId: 'main-1', sessionId: 'session-1', auxData: { isDefault: true, frameId: 'cdp-frame-1' } },
      { uniqueId: 'main-2', auxData: { isDefault: true, frameId: 'cdp-frame-2' } },
      { uniqueId: 'isolated', auxData: { isDefault: false, frameId: 'cdp-frame-3' } },
      { uniqueId: 'gone', sessionId: 'session-1', auxData: { isDefault: true, frameId: 'cdp-frame-9' } },
      { uniqueId: 'bad-world', auxData: { isDefault: true, frameId: 'cdp-frame-8' } },
      { uniqueId: 'no-frame', auxData: { isDefault: true } },
    ]
    const matched = await probe({ tabId: 7 }, 7, 'data-dsh-frame-x', 'https://embed.test/app', contexts)
    assert.deepEqual(matched, [true, false, false, false, false, false])
    const createWorldCalls = calls.filter(call => call.method === 'Page.createIsolatedWorld')
    const evaluateCalls = calls.filter(call => call.method === 'Runtime.evaluate')
    assert.equal(createWorldCalls[0].sessionId, 'session-1', 'the child context is probed through its own session')
    assert.equal(createWorldCalls[0].params.frameId, 'cdp-frame-1')
    assert.equal(evaluateCalls[0].params.contextId, 701, 'the probe runs in the isolated world, not the page main world')
    assert.equal('uniqueContextId' in evaluateCalls[0].params, false)
    assert.equal(createWorldCalls.some(call => call.params.frameId === 'cdp-frame-3'), false, 'isolated-world contexts are not probed')
    const second = await probe({ tabId: 7 }, 7, 'data-dsh-frame-x', 'https://embed.test/app', contexts.slice(0, 2))
    assert.deepEqual(second, [true, false])
    assert.equal(calls.filter(call => call.method === 'Page.createIsolatedWorld').length, 4, 'probe worlds are reused across calls')
  })
})

describe('frame errors', () => {
  it('names the fail-closed, navigation, and ambiguous outcomes without a version gate', () => {
    assert.match(frameContextError(), /could not be reached/u)
    assert.match(frameContextError(), /dsh_browser_frames/u)
    assert.match(frameNavigatedError(), /navigated during the call/u)
    assert.match(frameNavigatedError(), /nothing was sent/u)
    assert.match(frameAmbiguousError(), /more than one document/u)
    assert.match(frameAmbiguousError(), /nothing was sent/u)
    assert.doesNotMatch(frameContextError(), /Chrome 1\d\d/u)
  })
})

describe('debuggerSessionCommand', () => {
  function loadSessionCommand(sendCommand, defaultTimeout = 1_000) {
    const body = [extractFunction('debuggerSessionCommand'), 'return debuggerSessionCommand'].join('\n')
    return compile(['chrome', 'FRAME_COMMAND_TIMEOUT_MS', body])({ debugger: { sendCommand } }, defaultTimeout)
  }

  it('puts a child sessionId on the debugger target, not in a fourth argument', async () => {
    const calls = []
    const command = loadSessionCommand(async (target, method, params) => {
      calls.push({ target, method, params })
      return { ok: true }
    })
    await command({ tabId: 7 }, undefined, 'Runtime.enable', {})
    await command({ tabId: 7 }, 'session-1', 'Runtime.evaluate', { expression: '1' }, 30_000)
    assert.deepEqual(calls[0].target, { tabId: 7 })
    assert.deepEqual(calls[1].target, { tabId: 7, sessionId: 'session-1' })
    assert.deepEqual(calls[1].params, { expression: '1' })
  })

  it('honors a per-call budget, terminates only a timed-out evaluation, and fails instead of hanging', async () => {
    const timeoutCalls = []
    const timeoutCommand = loadSessionCommand((target, method) => {
      timeoutCalls.push(method)
      return new Promise(() => {})
    }, 20)
    await assert.rejects(timeoutCommand({ tabId: 7 }, 'session-1', 'Runtime.enable', {}), /timed out/u)
    assert.equal(timeoutCalls.includes('Runtime.terminateExecution'), false, 'non-evaluation commands need no termination')
    await assert.rejects(timeoutCommand({ tabId: 7 }, 'session-1', 'Runtime.evaluate', {}, 10), /timed out/u)
    assert.equal(timeoutCalls.includes('Runtime.terminateExecution'), true, 'a stuck evaluation is terminated so the session is released')

    const rejectedCalls = []
    const rejectingCommand = loadSessionCommand(async (target, method) => {
      rejectedCalls.push(method)
      throw new Error('Cannot find context with specified id')
    })
    await assert.rejects(rejectingCommand({ tabId: 7 }, 'session-1', 'Runtime.evaluate', {}), /Cannot find context/u)
    assert.equal(rejectedCalls.includes('Runtime.terminateExecution'), false, 'an ordinary protocol rejection must not terminate unrelated page script')
  })
})

describe('child-session enablement', () => {
  function loadEnable({ fail = false } = {}) {
    const calls = []
    const sessions = new Map([['session-1', { contexts: new Map(), enabled: false }]])
    const body = [extractFunction('enableFrameChildTarget'), 'return enableFrameChildTarget'].join('\n')
    const enable = compile(['debuggerSessionCommand', 'frameChildSessions', body])(
      async (target, sessionId, method, params) => {
        calls.push({ target, sessionId, method, params })
        if (fail) throw new Error('no session')
        return {}
      },
      new Map([[7, sessions]]),
    )
    return { enable, calls, sessions }
  }

  it('enables Runtime, DOM, Page, and auto-attach on the child and marks it enabled', async () => {
    const { enable, calls, sessions } = loadEnable()
    assert.equal(await enable(7, 'session-1'), true)
    assert.deepEqual(calls.map(call => call.method), [
      'Runtime.enable', 'DOM.enable', 'Page.enable', 'Target.setAutoAttach',
    ])
    assert.ok(calls.every(call => call.sessionId === 'session-1'))
    assert.equal(calls[3].params.flatten, true)
    assert.equal(sessions.get('session-1').enabled, true)
  })

  it('keeps a failed session so a later attempt can retry it', async () => {
    const { enable, sessions } = loadEnable({ fail: true })
    assert.equal(await enable(7, 'session-1'), false)
    assert.equal(sessions.has('session-1'), true, 'the attached session is not discarded')
    assert.equal(sessions.get('session-1').enabled, false)
  })

  it('retries only the sessions that are not enabled yet', async () => {
    const calls = []
    const body = [extractFunction('ensureChildSessionsEnabled'), 'return ensureChildSessionsEnabled'].join('\n')
    const retry = compile(['frameChildSessions', 'enableFrameChildTarget', body])(
      new Map([[
        7,
        new Map([
          ['ready', { contexts: new Map(), enabled: true }],
          ['failed-once', { contexts: new Map(), enabled: false }],
        ]),
      ]]),
      async (tabId, sessionId) => { calls.push(sessionId); return true },
    )
    await retry(7)
    assert.deepEqual(calls, ['failed-once'])
  })
})

describe('ensureFrameChildSessions', () => {
  function loadEnsure({ failures = 0 } = {}) {
    const calls = []
    const support = new Map()
    const body = [extractFunction('ensureFrameChildSessions'), 'return ensureFrameChildSessions'].join('\n')
    const ensure = compile(
      ['debuggerSessionCommand', 'frameChildSessionSupport', 'frameChildSessions', 'delay', 'FRAME_CONTEXT_SETTLE_MS', body],
    )(
      async (target, sessionId, method, params) => {
        calls.push({ sessionId, method, params })
        if (calls.length <= failures) throw new Error('temporarily unsupported')
        return {}
      },
      support,
      new Map(),
      async () => {},
      1,
    )
    return { ensure, calls, support }
  }

  it('sends one auto-attach on the tab target and caches success', async () => {
    const { ensure, calls, support } = loadEnsure()
    assert.equal(await ensure(7, { tabId: 7 }), true)
    assert.equal(await ensure(7, { tabId: 7 }), true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'Target.setAutoAttach')
    assert.equal(calls[0].sessionId, undefined, 'the tab target is addressed without a session id')
    assert.equal(support.get(7), true)
  })

  it('does not latch a failed auto-attach: the next frame operation retries', async () => {
    const { ensure, calls, support } = loadEnsure({ failures: 1 })
    assert.equal(await ensure(7, { tabId: 7 }), false)
    assert.equal(await ensure(7, { tabId: 7 }), true)
    assert.equal(calls.length, 2)
    assert.equal(support.get(7), true)
  })
})

describe('findFrameContext', () => {
  function loadFind({ tabMatch, childMatch, ambiguous = false, ambiguousChild = false, childSupported = true }) {
    const body = [extractFunction('findFrameContext'), 'return findFrameContext'].join('\n')
    const probeCalls = []
    const childContexts = ambiguousChild
      ? new Map([
          ['child-context', { uniqueId: 'child-context', auxData: { isDefault: true, frameId: 'cdp-child' } }],
          ['child-context-2', { uniqueId: 'child-context-2', auxData: { isDefault: true, frameId: 'cdp-child-2' } }],
        ])
      : new Map([['child-context', { uniqueId: 'child-context', auxData: { isDefault: true, frameId: 'cdp-child' } }]])
    const find = compile(
      ['collectTabFrameContexts', 'probeFrameContexts', 'chooseFrameContext', 'ensureFrameChildSessions',
        'ensureChildSessionsEnabled', 'frameChildSessions', 'frameAmbiguousError', body],
    )(
      async () => ambiguous
        ? [
            { uniqueId: 'tab-context', auxData: { isDefault: true, frameId: 'cdp-tab' } },
            { uniqueId: 'tab-context-2', auxData: { isDefault: true, frameId: 'cdp-tab-2' } },
          ]
        : [{ uniqueId: 'tab-context', auxData: { isDefault: true, frameId: 'cdp-tab' } }],
      async (target, tabId, attribute, url, contexts) => {
        probeCalls.push(contexts.map(context => context.sessionId))
        if (ambiguous) return contexts.map(() => true)
        if (ambiguousChild) return contexts.map(context => context.sessionId !== undefined)
        return contexts.map(context => context.sessionId === undefined ? tabMatch : childMatch)
      },
      chooseFrameContext,
      async () => childSupported,
      async () => {},
      new Map([[7, new Map([['session-1', { contexts: childContexts, enabled: true }]])]]),
      frameAmbiguousError,
    )
    return { find, probeCalls }
  }

  it('routes a same-process frame to the tab session', async () => {
    const { find, probeCalls } = loadFind({ tabMatch: true, childMatch: false })
    assert.deepEqual(await find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), {
      uniqueContextId: 'tab-context', sessionId: undefined, cdpFrameId: 'cdp-tab',
    })
    assert.deepEqual(probeCalls, [[undefined]], 'child contexts are not probed when a tab context matches')
  })

  it('routes an out-of-process frame to its child session and probes it there', async () => {
    const { find, probeCalls } = loadFind({ tabMatch: false, childMatch: true })
    assert.deepEqual(await find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), {
      uniqueContextId: 'child-context', sessionId: 'session-1', cdpFrameId: 'cdp-child',
    })
    assert.deepEqual(probeCalls, [[undefined], ['session-1']])
  })

  it('fails closed when more than one document carries the stamp', async () => {
    await assert.rejects(loadFind({ tabMatch: false, childMatch: false, ambiguous: true }).find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), /more than one document/u)
    await assert.rejects(loadFind({ tabMatch: false, childMatch: true, ambiguousChild: true }).find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), /more than one document/u)
  })

  it('returns undefined when child sessions are unavailable or nothing matches', async () => {
    assert.equal(await loadFind({ tabMatch: false, childMatch: true, childSupported: false }).find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), undefined)
    assert.equal(await loadFind({ tabMatch: false, childMatch: false }).find(7, { tabId: 7 }, 'stamp', 'https://embed.test/app'), undefined)
  })
})

describe('recordFrameChildEvent', () => {
  function loadRecorder() {
    const child = new Map()
    const tab = new Map()
    const worlds = new Map()
    const enabled = []
    const body = [extractFunction('recordFrameChildEvent'), 'return recordFrameChildEvent'].join('\n')
    const record = compile(
      ['frameChildSessions', 'frameTabContexts', 'frameProbeWorlds', 'enableFrameChildTarget', 'isRecord', 'applyFrameContextEvent', body],
    )(
      new Map([[7, child]]),
      new Map([[7, tab]]),
      worlds,
      (tabId, sessionId) => { enabled.push(sessionId) },
      isRecord,
      compile(['isRecord'], [extractFunction('applyFrameContextEvent'), 'return applyFrameContextEvent'].join('\n'))(isRecord),
    )
    return { record, child, tab, worlds, enabled }
  }

  it('records attached child sessions and their execution contexts', () => {
    const { record, child, enabled } = loadRecorder()
    record({ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'session-1' })
    assert.equal(child.has('session-1'), true)
    assert.equal(child.get('session-1').enabled, false, 'the entry waits for the enable result')
    assert.deepEqual(enabled, ['session-1'])
    record({ tabId: 7, sessionId: 'session-1' }, 'Runtime.executionContextCreated', {
      context: { uniqueId: 'ctx-1', auxData: { isDefault: true } },
    })
    assert.equal(child.get('session-1').contexts.get('ctx-1').uniqueId, 'ctx-1')
    record({ tabId: 7, sessionId: 'session-1' }, 'Runtime.executionContextsCleared', {})
    assert.equal(child.get('session-1').contexts.size, 0)
    record({ tabId: 7 }, 'Target.detachedFromTarget', { sessionId: 'session-1' })
    assert.equal(child.has('session-1'), false)
  })

  it('records and clears tab-target contexts, and invalidates cached probe worlds on clear', () => {
    const { record, tab, worlds } = loadRecorder()
    record({ tabId: 7 }, 'Runtime.executionContextCreated', { context: { uniqueId: 'tab-ctx', auxData: { isDefault: true } } })
    assert.equal(tab.has('tab-ctx'), true)
    record({ tabId: 7 }, 'Runtime.executionContextDestroyed', { executionContextUniqueId: 'tab-ctx' })
    assert.equal(tab.has('tab-ctx'), false)
    worlds.set(7, new Map([['tab:cdp-1', 700]]))
    record({ tabId: 7 }, 'Runtime.executionContextsCleared', {})
    assert.equal(worlds.has(7), false, 'a cleared tab document drops its probe worlds')
    record({ tabId: 7 }, 'Target.attachedToTarget', { sessionId: 'session-1' })
    worlds.set(7, new Map([['session-1:cdp-2', 701]]))
    record({ tabId: 7, sessionId: 'session-1' }, 'Runtime.executionContextsCleared', {})
    assert.equal(worlds.has(7), false, 'a cleared child document drops probe worlds too')
  })
})

describe('resolveFrameExecution', () => {
  function loadResolver({ frames, find, stampResult = true, denied = false }) {
    const body = [extractFunction('resolveFrameExecution'), 'return resolveFrameExecution'].join('\n')
    const calls = { stamps: 0, unstamps: 0, access: [] }
    const runInFrame = async (tabId, frameId, func) => {
      if (func === frameStampPayload) {
        calls.stamps++
        return stampResult
      }
      calls.unstamps++
      return true
    }
    const resolve = compile(
      ['chrome', 'runInFrame', 'findFrameContext', 'requireFrameDocumentAccess', 'frameStampAttribute', 'createFrameStamp',
        'frameContextError', 'frameNavigatedError', 'isRecord', 'frameStampPayload', 'frameUnstampPayload', body],
    )(
      { webNavigation: { getFrame: async () => frames.shift() } },
      runInFrame,
      async () => find,
      async (tabId, frame, policy) => {
        calls.access.push({ tabId, documentId: frame.documentId, policy })
        if (denied) throw new Error('Blocked by the browser domain filter')
      },
      frameStampAttribute,
      createFrameStamp,
      frameContextError,
      frameNavigatedError,
      isRecord,
      frameStampPayload,
      frameUnstampPayload,
    )
    return { resolve, calls }
  }

  it('checks access on the same frame record it stamps, then returns the resolved context', async () => {
    const policy = { mode: 'blacklist' }
    const { resolve, calls } = loadResolver({
      frames: [
        { documentId: 'doc-1', url: 'https://embed.test/app' },
        { documentId: 'doc-1', url: 'https://embed.test/app' },
      ],
      find: { uniqueContextId: 'ctx-1', sessionId: 'session-1', cdpFrameId: 'cdp-1' },
    })
    assert.deepEqual(await resolve(7, { tabId: 7 }, 3, policy), {
      uniqueContextId: 'ctx-1',
      sessionId: 'session-1',
      cdpFrameId: 'cdp-1',
      frameId: 3,
      documentId: 'doc-1',
      url: 'https://embed.test/app',
    })
    assert.deepEqual(calls.access, [{ tabId: 7, documentId: 'doc-1', policy }])
    assert.deepEqual(calls, { stamps: 1, unstamps: 1, access: calls.access })
  })

  it('refuses before stamping when the effective origin is denied', async () => {
    const { resolve, calls } = loadResolver({
      frames: [{ documentId: 'doc-1', url: 'https://denied.test/app' }],
      find: { uniqueContextId: 'ctx-1', sessionId: undefined },
      denied: true,
    })
    await assert.rejects(resolve(7, { tabId: 7 }, 3, { mode: 'whitelist' }), /Blocked by the browser domain filter/u)
    assert.deepEqual(calls, { stamps: 0, unstamps: 0, access: calls.access })
    assert.equal(calls.access.length, 1)
  })

  it('fails closed and still removes the stamp when the frame navigated during the call', async () => {
    const { resolve, calls } = loadResolver({
      frames: [
        { documentId: 'doc-1', url: 'https://embed.test/one' },
        { documentId: 'doc-2', url: 'https://embed.test/two' },
      ],
      find: { uniqueContextId: 'ctx-1', sessionId: undefined },
    })
    await assert.rejects(resolve(7, { tabId: 7 }, 5), /navigated during the call/u)
    assert.deepEqual(calls, { stamps: 1, unstamps: 1, access: calls.access })
  })

  it('fails closed when no context matches or the frame cannot be stamped', async () => {
    const noMatch = loadResolver({
      frames: [
        { documentId: 'doc-1', url: 'https://embed.test/app' },
        { documentId: 'doc-1', url: 'https://embed.test/app' },
      ],
      find: undefined,
    })
    await assert.rejects(noMatch.resolve(7, { tabId: 7 }, 3), /could not be reached/u)
    assert.deepEqual(noMatch.calls, { stamps: 1, unstamps: 1, access: noMatch.calls.access })
    const noStamp = loadResolver({
      frames: [{ documentId: 'doc-1', url: 'https://embed.test/app' }],
      find: { uniqueContextId: 'ctx-1', sessionId: undefined },
      stampResult: false,
    })
    await assert.rejects(noStamp.resolve(7, { tabId: 7 }, 3), /could not be reached/u)
    assert.deepEqual(noStamp.calls, { stamps: 1, unstamps: 1, access: noStamp.calls.access })
  })
})

describe('frame access URL', () => {
  function loadAccess({ frames, tabUrl = 'https://tab.test/page', tabMissing = false } = {}) {
    const checked = []
    const body = [
      extractFunction('tabAccessUrl'),
      extractFunction('frameEffectiveUrl'),
      extractFunction('requireFrameDocumentAccess'),
      extractFunction('frameAccessUrl'),
      extractFunction('requireFrameAccess'),
      'return { frameAccessUrl, requireFrameAccess, frameEffectiveUrl, requireFrameDocumentAccess }',
    ].join('\n')
    const api = compile(['chrome', 'requireDomainAccess', 'isRecord', body])(
      {
        tabs: { get: async () => tabMissing ? undefined : ({ id: 7, url: tabUrl }) },
        webNavigation: {
          getFrame: async ({ frameId }) => frames[frameId],
        },
      },
      (policy, url) => { checked.push(url) },
      isRecord,
    )
    return { ...api, checked }
  }

  const frames = {
    0: { url: 'https://top.test/page', parentFrameId: -1, documentId: 'main' },
    5: { url: 'https://embed.test/app', parentFrameId: 0, documentId: 'embed' },
    6: { url: 'about:blank', parentFrameId: 5, documentId: 'blank-child' },
    7: { url: 'blob:https://cdn.test/uuid', parentFrameId: 0, documentId: 'blob' },
    8: { url: 'about:blank', parentFrameId: 0, documentId: 'blank-middle' },
    9: { url: 'about:blank', parentFrameId: 8, documentId: 'blank-two-levels' },
    10: { url: 'about:blank', parentFrameId: -1, documentId: 'blank-top' },
  }

  it('checks an http frame through its own URL, not the tab URL', async () => {
    const { requireFrameAccess, checked } = loadAccess({ frames })
    await requireFrameAccess(7, 5, { mode: 'whitelist' })
    assert.deepEqual(checked, ['https://embed.test/app'])
  })

  it('inherits the nearest ancestor URL for about:blank and uses a blob origin', async () => {
    const inherited = loadAccess({ frames })
    await inherited.requireFrameAccess(7, 6, { mode: 'whitelist' })
    assert.deepEqual(inherited.checked, ['https://embed.test/app'])
    const twoLevels = loadAccess({ frames })
    await twoLevels.requireFrameAccess(7, 9, { mode: 'whitelist' })
    assert.deepEqual(twoLevels.checked, ['https://top.test/page'])
    const blob = loadAccess({ frames })
    await blob.requireFrameAccess(7, 7, { mode: 'blacklist' })
    assert.deepEqual(blob.checked, ['https://cdn.test'])
  })

  it('uses the tab URL only for a URL-less top-level frame, and skips an off filter', async () => {
    const root = loadAccess({ frames, tabUrl: 'https://custom-tab.test/page' })
    await root.requireFrameAccess(7, 10, { mode: 'whitelist' })
    assert.deepEqual(root.checked, ['https://custom-tab.test/page'])
    const off = loadAccess({ frames })
    await off.requireFrameAccess(7, 5, { mode: 'off' })
    assert.deepEqual(off.checked, [])
  })

  it('fails closed when an ancestor frame cannot be read, the tab is missing, the walk is too deep, or the policy is missing', async () => {
    const missingAncestor = loadAccess({ frames: { 5: { url: 'about:blank', parentFrameId: 77, documentId: 'x' } } })
    await assert.rejects(missingAncestor.requireFrameAccess(7, 5, { mode: 'whitelist' }), /could not read an ancestor frame/u)
    const missingTab = loadAccess({ frames: { 8: { url: 'about:blank', parentFrameId: -1, documentId: 'x' } }, tabMissing: true })
    await assert.rejects(missingTab.requireFrameAccess(7, 8, { mode: 'whitelist' }), /could not read the tab URL/u)
    const deepFrames = {}
    for (let id = 100; id <= 120; id++) deepFrames[id] = { url: 'about:blank', parentFrameId: id === 120 ? -1 : id + 1, documentId: 'd' + String(id) }
    const deep = loadAccess({ frames: deepFrames })
    await assert.rejects(deep.requireFrameAccess(7, 100, { mode: 'whitelist' }), /could not determine the frame origin/u)
    await assert.rejects(deep.requireFrameDocumentAccess(7, { url: 'https://top.test/page', parentFrameId: -1, documentId: 'main' }), /policy is unavailable/u)
  })
})

describe('evaluateInFrame', () => {
  function loadEvaluate({ onAccess } = {}) {
    const calls = []
    const body = [extractFunction('shapeEvaluationRemote'), extractFunction('frameEvaluationReply'), extractFunction('evaluateInFrame'), 'return evaluateInFrame'].join('\n')
    const evaluate = compile(
      ['withDebugger', 'resolveFrameExecution', 'requireFrameAccess', 'debuggerSessionCommand',
        'PAGE_ERROR_PREFIX', 'sanitizeEvaluationValue', 'DEFAULT_EVALUATION_TIMEOUT_MS', 'FRAME_COMMAND_TIMEOUT_MS', body],
    )(
      async (tabId, operation) => operation({ tabId }),
      async (tabId, target, frameId, policy) => {
        calls.push('resolve')
        calls.policy = policy
        return { uniqueContextId: 'ctx-1', sessionId: 'session-1', cdpFrameId: 'cdp-1', url: 'https://embed.test/app' }
      },
      async (tabId, frameId, policy) => { calls.push('access'); onAccess?.(tabId, frameId, policy) },
      async (target, sessionId, method, params, budget) => {
        calls.push({ sessionId, method, params, budget })
        return { result: { type: 'string', value: 'Embedded' } }
      },
      'PAGE_ERROR: ',
      value => ({ value, sanitized: true }),
      10_000,
      10_000,
    )
    return { evaluate, calls }
  }

  it('checks access before resolving, forwards the policy, and shapes the frameId echo', async () => {
    const policy = { mode: 'blacklist' }
    const { evaluate, calls } = loadEvaluate()
    const result = await evaluate(7, 3, 'document.title', 100, 25_000, policy)
    assert.deepEqual(result, { frameId: 3, type: 'string', value: 'Embedded', sanitized: true })
    assert.deepEqual(calls.slice(0, 2), ['access', 'resolve'], 'a denied frame is never stamped or probed')
    assert.equal(calls.policy, policy, 'the resolver re-checks the same policy on its own frame record')
    assert.equal(calls[2].sessionId, 'session-1')
    assert.equal(calls[2].params.uniqueContextId, 'ctx-1')
    assert.equal(calls[2].params.timeout, 25_000)
    assert.equal(calls[2].budget, 30_000, 'the command budget covers the evaluation timeout plus margin')
  })

  it('fails closed when the frame is blocked by Site access', async () => {
    const { evaluate, calls } = loadEvaluate({ onAccess: () => { throw new Error('Blocked by the browser domain filter') } })
    await assert.rejects(evaluate(7, 3, '1', 100, 5_000, { mode: 'whitelist' }), /Blocked by the browser domain filter/u)
    assert.deepEqual(calls, ['access'])
  })

  it('fences a page exception thrown by the frame expression', async () => {
    const body = [extractFunction('shapeEvaluationRemote'), extractFunction('frameEvaluationReply'), extractFunction('evaluateInFrame'), 'return evaluateInFrame'].join('\n')
    const evaluate = compile(
      ['withDebugger', 'resolveFrameExecution', 'requireFrameAccess', 'debuggerSessionCommand',
        'PAGE_ERROR_PREFIX', 'sanitizeEvaluationValue', 'DEFAULT_EVALUATION_TIMEOUT_MS', 'FRAME_COMMAND_TIMEOUT_MS', body],
    )(
      async (tabId, operation) => operation({ tabId }),
      async () => ({ uniqueContextId: 'ctx-1', sessionId: 'session-1', url: 'https://embed.test/app' }),
      async () => {},
      async () => ({ exceptionDetails: { exception: { description: 'ReferenceError: nope is not defined' } } }),
      'PAGE_ERROR: ',
      value => ({ value }),
      10_000,
      10_000,
    )
    await assert.rejects(evaluate(7, 3, 'nope', 100, 5_000, { mode: 'off' }), /^Error: PAGE_ERROR: ReferenceError: nope is not defined/u)
  })
})

describe('uploadToFrameFileInput', () => {
  function loadUpload({
    matches = 1,
    metadataError = false,
    metadata = { tag: 'INPUT', type: 'file', multiple: false },
    nodeId = 12,
    filesError = false,
    documentChanged = false,
    swapBeforeAttach = false,
  } = {}) {
    const calls = []
    const probeCalls = []
    const tokenCalls = []
    const selector = '#file'
    const debuggerSessionCommand = async (target, sessionId, method, params) => {
      calls.push({ sessionId, method, params })
      if (method === 'Runtime.callFunctionOn') {
        if (metadataError) return { exceptionDetails: { text: 'metadata failed' } }
        if (String(params.functionDeclaration).includes('this.files')) {
          if (filesError) return { exceptionDetails: { text: 'files failed' } }
          return { result: { value: [{ name: 'invoice.pdf', size: 10, type: 'application/pdf' }] } }
        }
        return { result: { value: metadata } }
      }
      if (method === 'DOM.requestNode') return { nodeId }
      return {}
    }
    const evaluateInProbeWorld = async (target, tabId, sessionId, cdpFrameId, expression, params = {}) => {
      probeCalls.push({ sessionId, cdpFrameId, expression, params })
      if (documentChanged) {
        return { exceptionDetails: { exception: { description: 'The selected frame document changed, so nothing was sent' } } }
      }
      if (expression.includes('querySelectorAll')) {
        if (matches === 'invalid') return { exceptionDetails: { text: 'SyntaxError' } }
        return { result: { value: matches } }
      }
      return { result: { objectId: 'obj-1' } }
    }
    let documentChecks = 0
    const requireSameFrameDocument = async () => {
      documentChecks++
      if (swapBeforeAttach && documentChecks === 2) throw new Error('The selected frame navigated during the call, so nothing was sent.')
    }
    const body = [extractFunction('uploadToFrameFileInput'), 'return uploadToFrameFileInput'].join('\n')
    const order = []
    const upload = compile(
      ['withDebugger', 'requireFrameAccess', 'resolveFrameExecution', 'createFrameStamp', 'bindFrameDocument',
        'evaluateInProbeWorld', 'debuggerSessionCommand', 'frameSelectorCountExpression', 'frameSelectorExpression',
        'frameDocumentGuardExpression', 'frameDocumentChangedException', 'frameNavigatedError', 'requireSameFrameDocument',
        'requireAttachableFileInput', 'PAGE_ERROR_PREFIX', 'FRAME_OBJECT_GROUP', 'FILE_INPUT_METADATA_FUNCTION', 'FILE_INPUT_FILES_FUNCTION', body],
    )(
      async (tabId, operation) => operation({ tabId }),
      async (tabId, frameId, policy) => { order.push('access') },
      async () => {
        order.push('resolve')
        return { uniqueContextId: 'ctx-1', sessionId: 'session-1', cdpFrameId: 'cdp-1', frameId: 9, documentId: 'doc-1', url: 'https://embed.test/app' }
      },
      () => 'token-1',
      async (target, tabId, resolution, token) => {
        tokenCalls.push({ resolution, token })
        order.push('bind')
      },
      evaluateInProbeWorld,
      debuggerSessionCommand,
      frameSelectorCountExpression,
      frameSelectorExpression,
      (expression, token) => 'GUARD[' + token + ']' + expression,
      response => String(response?.exceptionDetails?.exception?.description ?? '').includes('frame document changed'),
      () => 'The selected frame navigated during the call, so nothing was sent.',
      requireSameFrameDocument,
      compile(['isRecord'], [extractFunction('requireAttachableFileInput'), 'return requireAttachableFileInput'].join('\n'))(isRecord),
      'PAGE_ERROR: ',
      'dsh-frame',
      'function () { return { tag: this.tagName, type: this.type, multiple: this.multiple === true } }',
      'function () { return Array.from(this.files || [], file => ({ name: file.name, size: file.size, type: file.type })) }',
    )
    return { upload, calls, probeCalls, order, tokenCalls }
  }

  it('binds the resolved document, resolves the element in the guarded isolated world, and attaches', async () => {
    const { upload, calls, probeCalls, order, tokenCalls } = loadUpload()
    const result = await upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\invoice.pdf'], { mode: 'off' })
    assert.equal(result.selectedCount, 1)
    assert.equal(result.frameId, 9)
    assert.deepEqual(result.files, [{ name: 'invoice.pdf', size: 10, type: 'application/pdf' }])
    assert.deepEqual(order, ['access', 'resolve', 'bind'])
    assert.equal(tokenCalls[0].token, 'token-1')
    assert.equal(tokenCalls[0].resolution.documentId, 'doc-1')
    assert.equal(probeCalls.length, 2)
    assert.equal(probeCalls[0].expression, 'GUARD[token-1]document.querySelectorAll("#file").length')
    assert.match(probeCalls[1].expression, /^GUARD\[token-1\]document\.querySelector\(/u)
    assert.equal(probeCalls[0].sessionId, 'session-1')
    assert.equal(probeCalls[0].cdpFrameId, 'cdp-1')
    assert.deepEqual(calls.map(call => call.method), [
      'Runtime.callFunctionOn',
      'DOM.getDocument',
      'DOM.requestNode',
      'DOM.setFileInputFiles',
      'Runtime.callFunctionOn',
      'Runtime.releaseObject',
    ])
    assert.ok(calls.every(call => call.sessionId === 'session-1'))
  })

  it('fails closed instead of attaching when the document changed during resolution or before attach', async () => {
    await assert.rejects(loadUpload({ documentChanged: true }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /navigated during the call/u)
    const swapped = loadUpload({ swapBeforeAttach: true })
    await assert.rejects(swapped.upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /navigated during the call/u)
    assert.equal(swapped.calls.some(call => call.method === 'DOM.setFileInputFiles'), false)
  })

  it('reports an invalid selector, no match, or several matches distinctly', async () => {
    await assert.rejects(loadUpload({ matches: 'invalid' }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /The CSS selector is invalid/u)
    await assert.rejects(loadUpload({ matches: 0 }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /did not match an element/u)
    await assert.rejects(loadUpload({ matches: 2 }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /matched more than one element/u)
  })

  it('refuses node id 0 instead of sending DOM.setFileInputFiles with it', async () => {
    const { upload, calls } = loadUpload({ nodeId: 0 })
    await assert.rejects(upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /could not be resolved to a DOM node/u)
    assert.equal(calls.some(call => call.method === 'DOM.setFileInputFiles'), false)
  })

  it('refuses a non-file input, several files for a single-file input, and fences page exceptions', async () => {
    await assert.rejects(loadUpload({ metadata: { tag: 'DIV', type: undefined, multiple: false } }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /is not a file input/u)
    await assert.rejects(loadUpload().upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf', 'C:\\tmp\\b.pdf'], undefined), /does not allow multiple files/u)
    await assert.rejects(loadUpload({ metadataError: true }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /PAGE_ERROR: metadata failed/u)
    await assert.rejects(loadUpload({ filesError: true }).upload({ tabId: 7 }, 9, '#file', ['C:\\tmp\\a.pdf'], undefined), /PAGE_ERROR: files failed/u)
  })
})

describe('frame wiring and contract', () => {
  it('imports the frame-context module and registers the child-target recorder once', () => {
    assert.match(wiringSource, /from '\.\/frame-context\.js'/u)
    assert.equal((wiringSource.match(/chrome\.debugger\.onEvent\.addListener\(recordFrameChildEvent\)/gu) ?? []).length, 1)
  })

  it('addresses child sessions through the debugger target object and bounds the commands', () => {
    const command = extractFunction('debuggerSessionCommand')
    assert.match(command, /const debuggee = sessionId === undefined \? target : \{ \.\.\.target, sessionId \}/u)
    assert.match(command, /chrome\.debugger\.sendCommand\(debuggee, method, params\)/u)
    assert.doesNotMatch(command, /sendCommand\([^)]*,\s*sessionId\)/u)
    assert.match(command, /timeoutMs = FRAME_COMMAND_TIMEOUT_MS/u)
  })

  it('resolves frames over the debugger with isolated-world probes and no Function constructor', () => {
    assert.doesNotMatch(wiringSource, /new Function\('return \(' \+ expression/u)
    assert.doesNotMatch(wiringSource, /function frameEvalPayload/u)
    const probe = extractFunction('probeFrameContexts')
    assert.match(probe, /evaluateInProbeWorld\(/u)
    const world = extractFunction('probeWorldContext')
    assert.match(world, /'Page\.createIsolatedWorld'/u)
    assert.match(world, /worldName: FRAME_PROBE_WORLD/u)
    assert.match(world, /frameProbeWorlds/u)
    const evaluateWorld = extractFunction('evaluateInProbeWorld')
    assert.match(evaluateWorld, /contextId/u)
    assert.match(evaluateWorld, /clearProbeWorld/u)
    const resolver = extractFunction('resolveFrameExecution')
    assert.match(resolver, /frameNavigatedError\(\)/u)
    assert.match(resolver, /frameUnstampPayload/u)
    assert.match(resolver, /requireFrameDocumentAccess\(tabId, frame, policy\)/u)
    assert.ok(
      resolver.indexOf('requireFrameDocumentAccess(tabId, frame, policy)') < resolver.indexOf('frameStampPayload'),
      'Site access is checked on the resolver frame record before the stamp',
    )
    const evaluate = extractFunction('evaluateInFrame')
    assert.match(evaluate, /await requireFrameAccess\(tabId, frameId, policy\)/u)
    assert.ok(evaluate.indexOf('requireFrameAccess(tabId, frameId, policy)') < evaluate.indexOf('resolveFrameExecution(tabId, target, frameId, policy)'),
      'access is checked before the frame is stamped or probed')
    assert.match(evaluate, /timeoutMs \?\? DEFAULT_EVALUATION_TIMEOUT_MS\) \+ 5_000/u)
    const upload = extractFunction('uploadToFrameFileInput')
    assert.match(upload, /resolveFrameExecution\(tabId, target, frameId, policy\)/u)
    assert.match(upload, /evaluateInProbeWorld\(/u)
    assert.doesNotMatch(upload, /uniqueContextId/u, 'upload resolves the element in the isolated world, not the page main world')
    assert.match(upload, /bindFrameDocument\(/u)
    assert.match(upload, /frameDocumentGuardExpression/u)
    assert.match(upload, /requireSameFrameDocument\(/u)
    assert.match(extractFunction('bindFrameDocument'), /frameDocumentTokenExpression/u)
  })

  it('routes frame actions through separate extension methods and echoes frameId', () => {
    assert.match(wiringSource, /case 'page\.frameEvaluate':/u)
    assert.match(wiringSource, /case 'page\.frameUpload':/u)
    assert.match(wiringSource, /'page\.frameEvaluate'\) \{/u)
    assert.match(wiringSource, /shapeEvaluationRemote\(response\.result, maxChars\)/u)
    assert.match(wiringSource, /FILE_INPUT_METADATA_FUNCTION/u)
    assert.match(wiringSource, /FILE_INPUT_FILES_FUNCTION/u)
    assert.match(wiringSource, /requireAttachableFileInput\(metadata, paths, 'The selected element'\)/u, 'the main-document upload uses the shared file-input validation')
    assert.match(wiringSource, /requireAttachableFileInput\(info, paths, 'The selected frame element'\)/u, 'the frame upload uses the same file-input validation')
    assert.match(wiringSource, /MAX_FRAME_PROBE_CONTEXTS/u)
    const frames = /name: 'dsh_browser_frames',[\s\S]*?description: '([^']*)'/u.exec(readLib())?.[1] ?? ''
    assert.match(frames, /upload/u, 'the frames tool names upload among the frame-aware tools')
  })

  function readLib() {
    return libSource
  }

  it('keeps frame state cleanup in one helper and drops it with the tab and the debugger', () => {
    assert.match(wiringSource, /function clearTabFrameState\(tabId\) \{\n\s+if \(!Number\.isSafeInteger\(tabId\)\) return\n\s+frameChildSessions\.delete\(tabId\)\n\s+frameChildSessionSupport\.delete\(tabId\)\n\s+frameTabContexts\.delete\(tabId\)\n\s+frameProbeWorlds\.delete\(tabId\)/u)
    const tabsRemoved = /chrome\.tabs\.onRemoved\.addListener\(tabId => \{[\s\S]*?\n\}\)/u.exec(wiringSource)?.[0] ?? ''
    assert.match(tabsRemoved, /clearTabFrameState\(tabId\)/u)
    const onDetach = /chrome\.debugger\.onDetach\.addListener\(source => \{[\s\S]*?\n\}\)/u.exec(wiringSource)?.[0] ?? ''
    assert.match(onDetach, /clearTabFrameState\(source\.tabId\)/u)
    assert.match(wiringSource, /async function detachAllDebuggerTargets\(\) \{[\s\S]*?frameChildSessions\.clear\(\)/u)
    assert.match(wiringSource, /async function detachAllDebuggerTargets\(\) \{[\s\S]*?frameChildSessionSupport\.clear\(\)/u)
    assert.match(wiringSource, /async function detachAllDebuggerTargets\(\) \{[\s\S]*?frameTabContexts\.clear\(\)/u)
    assert.match(wiringSource, /async function detachAllDebuggerTargets\(\) \{[\s\S]*?frameProbeWorlds\.clear\(\)/u)
  })

  it('does not latch child-session failures and retries enablement', () => {
    assert.doesNotMatch(extractFunction('ensureFrameChildSessions'), /frameChildSessionSupport\.set\(tabId, false\)/u)
    assert.match(extractFunction('enableFrameChildTarget'), /return false/u)
    assert.doesNotMatch(extractFunction('enableFrameChildTarget'), /frameChildSessions\.get\(tabId\)\?\.delete/u)
    assert.match(extractFunction('findFrameContext'), /ensureChildSessionsEnabled\(tabId\)/u)
  })

  it('agrees on the Chrome 125 minimum across the manifest and docs, with no runtime version gate', () => {
    assert.equal(manifest.minimum_chrome_version, '125')
    assert.match(packageJson.version, /^\d+\.\d+\.\d+$/u)
    assert.equal(packageJson.version, manifest.version, 'the plugin and extension ship the same version')
    assert.match(readme, /Chrome 125 or later/u)
    assert.match(skill, /Chrome 125 or later/u)
    assert.doesNotMatch(wiringSource, /supportsChildDebuggerSessions|chromeMajorVersion|CHILD_SESSION_MIN_CHROME/u)
  })

  it('gives a frame evaluation a bridge budget larger than its extension budget', () => {
    assert.match(libSource, /const FRAME_EVALUATION_TIMEOUT_MS = 30_000/u)
    assert.match(libSource, /const FRAME_EVALUATION_BRIDGE_GRACE_MS = 15_000/u)
    assert.match(libSource, /const FRAME_EVALUATION_EFFECTIVE_CAP_MS = 30_000/u)
    assert.match(libSource, /command\.bridgeTimeoutMs = Math\.max\(/u)
    assert.match(libSource, /requested \+ FRAME_EVALUATION_BRIDGE_GRACE_MS/u)
  })
})

