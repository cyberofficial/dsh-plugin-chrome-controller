import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_QUERY_KEY } from '../extension/evaluation-sanitize.js'
import { DOMAIN_FILTER_KEY, compileDomainFilter } from '../extension/origin.js'
import { apply } from '../lib/index.js'
import { call, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. waitForTabLoad is self-contained, so its source can be
// evaluated with a fake chrome.tabs event surface.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
// \r?\n so a checkout with CRLF line endings still extracts the function.
const extractTabWaiter = text => /function waitForTabLoad\([\s\S]*?\r?\n\}\r?\n/u.exec(text)?.[0]
const waiterSource = extractTabWaiter(source)
assert.ok(waiterSource, 'waitForTabLoad is present in background.js')

// Timers are injected so a test can see whether the wait cleared its timer.
// They still fire for real, so the timeout path runs as in the extension.
function trackedTimers() {
  const pending = new Set()
  return {
    setTimeout(callback, ms) {
      const id = setTimeout(() => { pending.delete(id); callback() }, ms)
      pending.add(id)
      return id
    },
    clearTimeout(id) {
      pending.delete(id)
      clearTimeout(id)
    },
    pendingCount: () => pending.size,
  }
}

function loadTabWaiter(timers = trackedTimers(), text = waiterSource) {
  const factory = new Function('setTimeout', 'clearTimeout', 'chrome', text + '\nreturn waitForTabLoad')
  return chrome => factory(timers.setTimeout, timers.clearTimeout, chrome)
}

// A real AbortController whose signal counts its abort listeners. Only the
// paths that do not abort can leak one: a fired once-listener is gone anyway.
function trackedAbort() {
  const controller = new AbortController()
  const listeners = new Set()
  const { signal } = controller
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  signal.addEventListener = (type, listener, options) => {
    if (type === 'abort') listeners.add(listener)
    add(type, listener, options)
  }
  signal.removeEventListener = (type, listener, options) => {
    if (type === 'abort') listeners.delete(listener)
    remove(type, listener, options)
  }
  return { controller, signal, abortListenerCount: () => listeners.size }
}

function fakeChrome({ status = 'loading', getThrows = false } = {}) {
  const updated = new Set()
  const removed = new Set()
  const chrome = {
    tabs: {
      onUpdated: {
        addListener(listener) { updated.add(listener) },
        removeListener(listener) { updated.delete(listener) },
      },
      onRemoved: {
        addListener(listener) { removed.add(listener) },
        removeListener(listener) { removed.delete(listener) },
      },
      async get() {
        if (getThrows) throw new Error('No tab with id: 42')
        return { id: 42, status }
      },
    },
  }
  return {
    chrome,
    emitUpdated(tabId, nextStatus) { for (const listener of [...updated]) listener(tabId, { status: nextStatus }) },
    emitRemoved(tabId) { for (const listener of [...removed]) listener(tabId) },
    counts() { return { updated: updated.size, removed: removed.size } },
  }
}

describe('extension waitForTabLoad', () => {
  it('extracts from a CRLF checkout too', () => {
    const crlf = extractTabWaiter(source.replace(/\r?\n/gu, '\r\n'))
    assert.ok(crlf, 'waitForTabLoad extracts from CRLF source')
    assert.equal(typeof loadTabWaiter(trackedTimers(), crlf)(fakeChrome().chrome), 'function')
  })

  it('resolves true when the created tab reports complete, ignoring other tabs and statuses', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    fake.emitUpdated(42, 'loading')
    fake.emitUpdated(7, 'complete')
    fake.emitUpdated(42, 'complete')
    assert.equal(await pending, true)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0, 'the timeout timer is cleared')
    assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed')
  })

  it('resolves true when the tab is already complete before the wait starts', async () => {
    const fake = fakeChrome({ status: 'complete' })
    const timers = trackedTimers()
    const abort = trackedAbort()
    assert.equal(await loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal), true)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('resolves false when the tab is removed while waiting', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    fake.emitRemoved(42)
    assert.equal(await pending, false)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('resolves false at the timeout and removes its listeners', async () => {
    const fake = fakeChrome()
    const abort = trackedAbort()
    assert.equal(await loadTabWaiter()(fake.chrome)(42, 20, abort.signal), false)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(abort.abortListenerCount(), 0, 'the abort listener is removed after a timeout')
  })

  it('rejects with the abort reason on cancellation and clears its listeners and timer', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    const pending = loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal)
    assert.equal(timers.pendingCount(), 1)
    abort.controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0, 'cancellation clears the timeout timer')
  })

  it('rejects at once when the signal is already cancelled, registering nothing', async () => {
    const fake = fakeChrome()
    const timers = trackedTimers()
    const abort = trackedAbort()
    abort.controller.abort(new Error('already cancelled'))
    await assert.rejects(loadTabWaiter(timers)(fake.chrome)(42, 1_000, abort.signal), /already cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })

  it('resolves false rather than throwing when the tab is already gone', async () => {
    const fake = fakeChrome({ getThrows: true })
    const timers = trackedTimers()
    const abort = trackedAbort()
    assert.equal(await loadTabWaiter(timers)(fake.chrome)(42, 60_000, abort.signal), false)
    assert.equal(timers.pendingCount(), 0)
    assert.equal(abort.abortListenerCount(), 0)
  })
})


describe('dsh_browser_tabs open', () => {
  let context
  const exec = () => ({ name: 'dsh_browser_tabs', callId: 'call-1', agent: { session: { header: { cwd: '/tmp' } } }, signal: new AbortController().signal })

  beforeEach(async () => {
    context = fakePluginContext({ root: '/tmp' })
    await apply(context)
  })

  afterEach(async () => {
    for (const dispose of context?.disposers ?? []) await dispose?.()
  })

  it('waits for the load by default and passes the default timeout', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 42, url: 'https://shop.test/login', title: 'Sign in', loaded: true }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test/dashboard' }, exec())
    const command = await answer()
    assert.equal(command.method, 'tabs.open')
    assert.deepEqual(command.params, { url: 'https://shop.test/dashboard', waitForLoad: true, timeoutMs: 15_000 })
    assert.deepEqual(await pending, { tabId: 42, url: 'https://shop.test/login', title: 'Sign in', loaded: true })
  })

  it('passes an explicit timeoutMs and waitForLoad: false through', async () => {
    const answer = await pairAndAnswer(context, () => ({ tabId: 43, url: 'https://shop.test', title: '', waited: false }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test', timeoutMs: 5_000, waitForLoad: false }, exec())
    const command = await answer()
    assert.deepEqual(command.params, { url: 'https://shop.test', waitForLoad: false, timeoutMs: 5_000 })
    assert.equal((await pending).waited, false)
  })

  it('rejects an out-of-range timeout before contacting the extension', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'open', url: 'https://shop.test', timeoutMs: 0 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
    await assert.rejects(tool.execute({ action: 'open', url: 'https://shop.test', timeoutMs: 25_001 }, exec()), /timeoutMs must be an integer between 1 and 25000/u)
  })

  it('rejects waitForLoad and timeoutMs on actions that do not open a tab', async () => {
    const tool = context.registered.get('dsh_browser_tabs')
    await assert.rejects(tool.execute({ action: 'activate', tabId: 7, waitForLoad: true }, exec()), /only apply to tabs action open/u)
  })
})


async function browserWorkerSource() {
  const worker = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  return worker.slice(0, worker.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
}

// Runs tabs.open through the service worker. The fake tab starts loading at
// the requested URL; the test then drives its updates (redirect, completion)
// or leaves it loading to exercise the timeout and cancellation paths.
async function tabsOpenWorker(filter, { removeFails = false } = {}) {
  const listeners = { updated: new Set(), removed: new Set() }
  const created = []
  const removed = []
  let tab
  const context = createContext({
    SENSITIVE_QUERY_KEY, AbortController, AbortSignal, URL, performance, setTimeout, clearTimeout,
    DOMAIN_FILTER_KEY, compileDomainFilter,
    chrome: {
      storage: {
        onChanged: { addListener() {} },
        local: { async setAccessLevel() {}, async get() { return filter === undefined ? {} : { [DOMAIN_FILTER_KEY]: filter } } },
      },
      tabs: {
        async create({ url }) {
          tab = { id: 42, url: '', pendingUrl: url, status: 'loading', title: '' }
          created.push(url)
          return { ...tab }
        },
        async get() {
          if (tab === undefined) throw new Error('No tab with id: 42')
          return { ...tab }
        },
        async remove(id) {
          if (removeFails) throw new Error('Tabs cannot be edited right now')
          removed.push(id)
          tab = undefined
        },
        onUpdated: { addListener(l) { listeners.updated.add(l) }, removeListener(l) { listeners.updated.delete(l) } },
        onRemoved: { addListener(l) { listeners.removed.add(l) }, removeListener(l) { listeners.removed.delete(l) } },
      },
    },
  })
  const run = runInContext(await browserWorkerSource() + '\n;executeBrowserOperationNow', context)
  return {
    open: (params, signal) => run('tabs.open', params, signal),
    land(url, title = 'Landed') {
      tab = { id: 42, url, status: 'complete', title }
      for (const listener of [...listeners.updated]) listener(42, { status: 'complete' }, { ...tab })
    },
    closeByUser() {
      tab = undefined
      for (const listener of [...listeners.removed]) listener(42)
    },
    get created() { return created },
    get removed() { return removed },
    listenerCount: () => listeners.updated.size + listeners.removed.size,
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const WHITELIST = { mode: 'whitelist', domains: ['shop.test'] }

describe('extension tabs.open with Site access', () => {
  it('reports an allowed redirect as loaded with its final URL', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('https://shop.test/', 'Sign in')
    assert.deepEqual({ ...await pending }, { tabId: 42, url: 'https://shop.test/', title: 'Sign in', loaded: true })
    assert.equal(worker.listenerCount(), 0)
  })

  it('rejects a redirect to a denied destination instead of reporting it', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('https://login.other.test/', 'Other sign in')
    await assert.rejects(pending, /Blocked by the browser domain filter/u)
    assert.deepEqual(worker.removed, [42], 'the tab on the denied page is closed')
  })

  it('honors a short caller timeout and never reports the tab as loaded', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const started = Date.now()
    await assert.rejects(worker.open({ url: 'https://shop.test/slow', timeoutMs: 30 }), /did not finish before timeout/u)
    assert.ok(Date.now() - started < 5_000)
    assert.deepEqual(worker.removed, [42], 'the unchecked tab is closed')
    assert.equal(worker.listenerCount(), 0)
  })

  it('stops waiting and clears its listeners when the caller cancels during the load', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 }, controller.signal)
    await tick()
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assert.equal(worker.listenerCount(), 0)
    assert.deepEqual(worker.removed, [42], 'a cancelled, unchecked tab is closed')
  })

  it('reports a tab the user closed instead of waiting out the timeout', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    const started = Date.now()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 })
    await tick()
    worker.closeByUser()
    await assert.rejects(pending, /tab was closed before the page finished loading/u)
    assert.ok(Date.now() - started < 5_000)
    assert.equal(worker.listenerCount(), 0)
  })

  it('says the denied tab is still open when closing it fails', async () => {
    const worker = await tabsOpenWorker(WHITELIST, { removeFails: true })
    const pending = worker.open({ url: 'https://shop.test/dashboard', timeoutMs: 5_000 })
    await tick()
    worker.land('https://login.other.test/', 'Other sign in')
    await assert.rejects(pending, error => {
      assert.match(error.message, /Blocked by the browser domain filter/u)
      assert.match(error.message, /tabId 42\) could not be closed and is still open; ask the user to close it/u)
      return true
    })
  })

  it('rejects waitForLoad: false before opening a tab', async () => {
    const worker = await tabsOpenWorker(WHITELIST)
    await assert.rejects(worker.open({ url: 'https://shop.test/', waitForLoad: false }), /waitForLoad: false is unavailable while Site access is enabled/u)
    assert.deepEqual(worker.created, [])
  })
})

describe('extension tabs.open without Site access', () => {
  it('stops waiting and clears its listeners when the caller cancels during the load', async () => {
    const worker = await tabsOpenWorker(undefined)
    const controller = new AbortController()
    const pending = worker.open({ url: 'https://shop.test/slow', timeoutMs: 20_000 }, controller.signal)
    await tick()
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assert.equal(worker.listenerCount(), 0)
  })

  it('reports loaded: false, not loaded, when the caller timeout expires', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://shop.test/slow', timeoutMs: 30 })
    assert.equal(result.loaded, false)
    assert.equal(worker.listenerCount(), 0)
  })

  it('still allows waitForLoad: false, reporting that it did not wait', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://shop.test/', waitForLoad: false })
    assert.equal(result.waited, false)
    assert.equal('loaded' in result, false, 'no load state is claimed for a call that never waited')
    assert.deepEqual(worker.created, ['https://shop.test/'])
  })
})
