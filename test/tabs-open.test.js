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
const match = /function waitForTabLoad\([\s\S]*?\n\}\n/u.exec(source)
assert.ok(match, 'waitForTabLoad is present in background.js')

function loadTabWaiter() {
  return new Function('chrome', match[0] + '\nreturn waitForTabLoad')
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
  it('resolves true when the created tab reports complete, ignoring other tabs and statuses', async () => {
    const fake = fakeChrome()
    const pending = loadTabWaiter()(fake.chrome)(42, 1_000)
    fake.emitUpdated(42, 'loading')
    fake.emitUpdated(7, 'complete')
    fake.emitUpdated(42, 'complete')
    assert.equal(await pending, true)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
  })

  it('resolves true when the tab is already complete before the wait starts', async () => {
    const fake = fakeChrome({ status: 'complete' })
    assert.equal(await loadTabWaiter()(fake.chrome)(42, 1_000), true)
  })

  it('resolves false when the tab is removed while waiting', async () => {
    const fake = fakeChrome()
    const pending = loadTabWaiter()(fake.chrome)(42, 1_000)
    fake.emitRemoved(42)
    assert.equal(await pending, false)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
  })

  it('resolves false at the timeout and removes both listeners', async () => {
    const fake = fakeChrome()
    assert.equal(await loadTabWaiter()(fake.chrome)(42, 20), false)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
  })

  it('rejects with the abort reason on cancellation and removes its listeners', async () => {
    const fake = fakeChrome()
    const controller = new AbortController()
    const pending = loadTabWaiter()(fake.chrome)(42, 60_000, controller.signal)
    controller.abort(new Error('caller cancelled'))
    await assert.rejects(pending, /caller cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
  })

  it('rejects at once when the signal is already cancelled', async () => {
    const fake = fakeChrome()
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    await assert.rejects(loadTabWaiter()(fake.chrome)(42, 1_000, controller.signal), /already cancelled/u)
    assert.deepEqual(fake.counts(), { updated: 0, removed: 0 })
  })

  it('resolves false rather than throwing when the tab is already gone', async () => {
    const fake = fakeChrome({ getThrows: true })
    assert.equal(await loadTabWaiter()(fake.chrome)(42, 1_000), false)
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
    const answer = await pairAndAnswer(context, () => ({ tabId: 43, url: 'https://shop.test', title: '', loaded: false }))
    const pending = context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'https://shop.test', timeoutMs: 5_000, waitForLoad: false }, exec())
    const command = await answer()
    assert.deepEqual(command.params, { url: 'https://shop.test', waitForLoad: false, timeoutMs: 5_000 })
    assert.equal((await pending).loaded, false)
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
async function tabsOpenWorker(filter) {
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
        async get() { return { ...tab } },
        async remove(id) { removed.push(id) },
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

  it('still allows waitForLoad: false', async () => {
    const worker = await tabsOpenWorker(undefined)
    const result = await worker.open({ url: 'https://shop.test/', waitForLoad: false })
    assert.equal(result.loaded, false)
    assert.deepEqual(worker.created, ['https://shop.test/'])
  })
})
