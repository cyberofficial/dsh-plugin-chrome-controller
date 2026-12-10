import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { replyReportsFailedLoad } from '../extension/tab-load.js'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

const exec = name => ({
  name,
  callId: 'c',
  agent: { session: { header: { cwd: '/workspace' } } },
  signal: new AbortController().signal,
})

/** Run one tool against a stubbed extension reply and return command + settled result. */
async function runWithReply(toolName, args, reply) {
  const context = await applyPlugin()
  try {
    const answer = await pairAndAnswer(context, reply)
    const pending = context.registered.get(toolName).execute(args, exec(toolName))
    const command = await answer()
    const settled = await pending.then(result => ({ result }), error => ({ error }))
    return { command, ...settled }
  } finally {
    await dispose(context)
  }
}

const STALE_ERROR_PAGE = 'chrome-error://chromewebdata/'

describe('sequence navigation reply guard', () => {
  it('fails a sequence whose navigate step reports the error page as loaded', async () => {
    const { command, error } = await runWithReply(
      'dsh_browser_sequence',
      { tabId: 7, steps: [{ action: 'navigate', url: 'https://example.com/dashboard' }] },
      () => ({
        ok: true,
        completedSteps: 1,
        results: [{ index: 1, action: 'navigate', result: { loaded: true, url: STALE_ERROR_PAGE } }],
      }),
    )
    assert.equal(command.method, 'page.sequence')
    assert.ok(error instanceof Error)
    assert.match(error.message, /Sequence step 1 \(navigate\) failed to load/u)
    assert.match(error.message, /error page/u)
  })

  it('fails a navigate step from an extension that reports no load state', async () => {
    const { error } = await runWithReply(
      'dsh_browser_sequence',
      { tabId: 7, steps: [{ action: 'navigate', url: 'https://example.com/dashboard' }] },
      () => ({
        ok: true,
        completedSteps: 1,
        results: [{ index: 1, action: 'navigate', result: { url: 'https://example.com/dashboard' } }],
      }),
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /out of date/u)
  })

  it('fails a history step that reports the error page as loaded', async () => {
    const { error } = await runWithReply(
      'dsh_browser_sequence',
      { tabId: 7, steps: [{ action: 'back' }] },
      () => ({
        ok: true,
        completedSteps: 1,
        results: [{ index: 1, action: 'back', result: { loaded: true, navigated: true, url: STALE_ERROR_PAGE } }],
      }),
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /Sequence step 1 \(back\) failed to load/u)
  })

  it('passes a sequence whose navigate step loaded normally', async () => {
    const reply = {
      ok: true,
      completedSteps: 1,
      results: [{ index: 1, action: 'navigate', result: { loaded: true, url: 'https://example.com/dashboard' } }],
    }
    const { result, error } = await runWithReply(
      'dsh_browser_sequence',
      { tabId: 7, steps: [{ action: 'navigate', url: 'https://example.com/dashboard' }] },
      () => reply,
    )
    assert.equal(error, undefined)
    assert.deepEqual(result, reply)
  })

  it('passes a sequence with no navigation step unchanged', async () => {
    const reply = { ok: true, completedSteps: 1, results: [{ index: 1, action: 'click', result: { clicked: true } }] }
    const { result } = await runWithReply(
      'dsh_browser_sequence',
      { tabId: 7, steps: [{ action: 'click', selector: '#go' }] },
      () => reply,
    )
    assert.deepEqual(result, reply)
  })

  it('fails a network capture whose steps report the error page as loaded', async () => {
    const { command, error } = await runWithReply(
      'dsh_browser_network',
      { tabId: 7, durationMs: 0, steps: [{ action: 'navigate', url: 'https://example.com/dashboard' }] },
      () => ({
        requests: [],
        truncated: false,
        sequenceResult: {
          ok: true,
          completedSteps: 1,
          results: [{ index: 1, action: 'navigate', result: { loaded: true, url: STALE_ERROR_PAGE } }],
        },
      }),
    )
    assert.equal(command.method, 'page.networkCapture')
    assert.ok(error instanceof Error)
    assert.match(error.message, /Sequence step 1 \(navigate\) failed to load/u)
  })

  it('passes a network capture without steps and without a sequence result', async () => {
    const reply = { requests: [], truncated: false }
    const { result } = await runWithReply('dsh_browser_network', { tabId: 7, durationMs: 0 }, () => reply)
    assert.deepEqual(result, reply)
  })
})

// The worker's sequence loop cannot be evaluated as a whole here, but its body
// is extracted with the shared failed-load rule injected: a step reply reporting
// loaded: true for Chrome's error page is a failed load, and only navigation
// steps carry that contract.
const workerSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

function loadSequenceNavigationMethods() {
  const methods = /const SEQUENCE_NAVIGATION_METHODS = new Set\(\[([^\]]*)\]\)/u.exec(workerSource)
  assert.ok(methods, 'SEQUENCE_NAVIGATION_METHODS is declared in background.js')
  const factory = new Function('return new Set([' + methods[1] + '])')
  return factory()
}

function loadRunPageSequence() {
  const runner = /async function runPageSequence\([\s\S]*?\r?\n\}\r?\n/u.exec(workerSource)
  assert.ok(runner, 'runPageSequence is present in background.js')
  const methods = /const SEQUENCE_NAVIGATION_METHODS = new Set\(\[([^\]]*)\]\)/u.exec(workerSource)
  assert.ok(methods, 'SEQUENCE_NAVIGATION_METHODS is declared in background.js')
  const body = 'const SEQUENCE_NAVIGATION_METHODS = new Set([' + methods[1] + '])\n'
    + runner[0] + '\nreturn runPageSequence'
  const factory = new Function('replyReportsFailedLoad', 'executeBrowserOperationNow', 'delay', body)
  return (sequence, signal) => factory(replyReportsFailedLoad, sequence.execute, sequence.delay ?? (async () => {}))(sequence.value, signal)
}

describe('worker runPageSequence loop', () => {
  it('stops at a failed navigation step and never runs later steps', async () => {
    const calls = []
    const run = loadRunPageSequence()
    const result = await run({
      value: {
        steps: [
          { action: 'navigate', method: 'page.navigate', params: { url: 'https://example.com/missing' } },
          { action: 'click', method: 'page.click', params: { selector: '#go' } },
        ],
        interActionDelayMs: 120,
      },
      execute: async method => {
        calls.push(method)
        return { loaded: true, url: 'chrome-error://chromewebdata/' }
      },
    })
    assert.deepEqual(calls, ['page.navigate'])
    assert.equal(result.ok, false)
    assert.equal(result.completedSteps, 0)
    assert.equal(result.failedStep, 1)
    assert.equal(result.failedAction, 'navigate')
    assert.deepEqual(result.results, [])
    assert.match(result.error, /error page/u)
  })

  it('returns ok: true with every result when all steps succeed', async () => {
    const calls = []
    const run = loadRunPageSequence()
    const result = await run({
      value: {
        steps: [
          { action: 'click', method: 'page.click', params: { selector: '#go' } },
          { action: 'navigate', method: 'page.navigate', params: { url: 'https://example.com/next' } },
        ],
        interActionDelayMs: 0,
      },
      execute: async method => {
        calls.push(method)
        return method === 'page.navigate' ? { loaded: true, url: 'https://example.com/next' } : { clicked: true }
      },
    })
    assert.deepEqual(calls, ['page.click', 'page.navigate'])
    assert.equal(result.ok, true)
    assert.equal(result.completedSteps, 2)
    assert.deepEqual(result.results.map(entry => entry.action), ['click', 'navigate'])
  })

  it('does not treat a non-navigation step with an error-page URL as a failed load', async () => {
    const run = loadRunPageSequence()
    const result = await run({
      value: {
        steps: [{ action: 'click', method: 'page.click', params: { selector: '#go' } }],
        interActionDelayMs: 0,
      },
      execute: async () => ({ loaded: true, url: 'chrome-error://chromewebdata/' }),
    })
    assert.equal(result.ok, true)
    assert.equal(result.completedSteps, 1)
  })

  it('reports a throwing step and skips the remaining steps', async () => {
    const calls = []
    const run = loadRunPageSequence()
    const result = await run({
      value: {
        steps: [
          { action: 'click', method: 'page.click', params: { selector: '#one' } },
          { action: 'click', method: 'page.click', params: { selector: '#two' } },
          { action: 'click', method: 'page.click', params: { selector: '#three' } },
        ],
        interActionDelayMs: 0,
      },
      execute: async method => {
        calls.push(method)
        if (calls.length === 2) throw new Error('element not found')
        return { clicked: true }
      },
    })
    assert.deepEqual(calls, ['page.click', 'page.click'])
    assert.equal(result.ok, false)
    assert.equal(result.completedSteps, 1)
    assert.equal(result.failedStep, 2)
    assert.equal(result.error, 'element not found')
    assert.equal(result.results.length, 1)
  })

  it('waits between steps only when an inter-action delay is set', async () => {
    const runAcross = async interActionDelayMs => {
      const delays = []
      const run = loadRunPageSequence()
      await run({
        value: {
          steps: [
            { action: 'click', method: 'page.click', params: { selector: '#one' } },
            { action: 'click', method: 'page.click', params: { selector: '#two' } },
          ],
          interActionDelayMs,
        },
        execute: async () => ({ clicked: true }),
        delay: async ms => { delays.push(ms) },
      })
      return delays
    }
    assert.deepEqual(await runAcross(0), [])
    assert.deepEqual(await runAcross(120), [120])
  })
})
describe('console step reply guard', () => {
  it('fails a console capture whose steps report the error page as loaded', async () => {
    const { command, error } = await runWithReply(
      'dsh_browser_console',
      { tabId: 7, durationMs: 0, steps: [{ action: 'navigate', url: 'https://example.com/dashboard' }] },
      () => ({
        tabId: 7,
        capturedMs: 0,
        entryCount: 0,
        truncated: false,
        entries: [],
        sequenceResult: {
          ok: true,
          completedSteps: 1,
          results: [{ index: 1, action: 'navigate', result: { loaded: true, url: STALE_ERROR_PAGE } }],
        },
      }),
    )
    assert.equal(command.method, 'page.consoleCapture')
    assert.ok(error instanceof Error)
    assert.match(error.message, /Sequence step 1 \(navigate\) failed to load/u)
  })

  it('passes a console capture without steps and without a sequence result', async () => {
    const reply = { tabId: 7, capturedMs: 0, entryCount: 0, truncated: false, entries: [] }
    const { result } = await runWithReply('dsh_browser_console', { tabId: 7, durationMs: 0 }, () => reply)
    assert.deepEqual(result, reply)
  })
})
describe('worker runPageSequence abort and wiring', () => {
  it('rethrows the caller abort instead of reporting a failed step', async () => {
    const run = loadRunPageSequence()
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    const signal = { aborted: false, throwIfAborted() { if (this.aborted) throw abort } }
    await assert.rejects(
      async () => run({
        value: {
          steps: [{ action: 'navigate', method: 'page.navigate', params: { url: 'https://example.com/' } }],
          interActionDelayMs: 0,
        },
        execute: async () => {
          signal.aborted = true
          throw abort
        },
      }, signal),
      error => error === abort,
    )
  })

  it('serves page.sequence through runPageSequence, not an inline loop', () => {
    assert.match(workerSource, /return runPageSequence\(normalizeSequenceCommand\(params, settings\.sequenceDelayMs\), signal\)/u)
    const inlineLoop = /case 'page\.sequence': \{[\s\S]{0,400}for \(let index/u.test(workerSource)
    assert.equal(inlineLoop, false, 'the dispatch case must not keep its own step loop')
  })
})
describe('direct history tool guard', () => {
  it('fails a back reply that reports the error page as loaded', async () => {
    const { command, error } = await runWithReply(
      'dsh_browser_back',
      { tabId: 7 },
      () => ({ loaded: true, navigated: true, url: STALE_ERROR_PAGE }),
    )
    assert.equal(command.method, 'page.back')
    assert.ok(error instanceof Error)
    assert.match(error.message, /history navigation failed/u)
  })

  it('fails a reload reply that reports the error page as loaded', async () => {
    const { error } = await runWithReply(
      'dsh_browser_reload',
      { tabId: 7 },
      () => ({ loaded: true, navigated: true, url: STALE_ERROR_PAGE }),
    )
    assert.ok(error instanceof Error)
    assert.match(error.message, /history navigation failed/u)
  })

  it('passes a normal history reply unchanged', async () => {
    const reply = { loaded: true, navigated: true, url: 'https://example.com/previous' }
    const { result } = await runWithReply('dsh_browser_forward', { tabId: 7 }, () => reply)
    assert.deepEqual(result, reply)
  })

  it('passes a no-history reply that did not navigate', async () => {
    const reply = { loaded: true, navigated: false, url: 'https://example.com/current' }
    const { result } = await runWithReply('dsh_browser_back', { tabId: 7 }, () => reply)
    assert.deepEqual(result, reply)
  })
})