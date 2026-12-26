import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { connectExtensionSocket } from '../extension/extension-socket-client.js'
import { createMemoryLedgerStorage, openOperationLedger } from '../extension/operation-ledger.js'
import { DOMAIN_FILTER_KEY, compileDomainFilter } from '../extension/origin.js'
import { SENSITIVE_QUERY_KEY, sanitizeEvaluationValue } from '../extension/evaluation-sanitize.js'

// The service worker registers Chrome listeners at load, so these tests run its
// prefix in a VM with the Chrome APIs, fetch, and the new modules supplied.
const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const workerSource = backgroundSource.slice(0, backgroundSource.indexOf('chrome.runtime.onInstalled.addListener'))
  .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
const OUTBOX_ALARM = 'dsh-browser-outbox'
const RESPOND_PATH = '/dsh-browser-extension/respond'
const POLL_PATH = '/dsh-browser-extension/poll'

const accessorSource = [
  '({',
  '  receiveBrowserCommand, handleBrowserRequest, executeBrowserOperation, executeBrowserOperationNow,',
  '  runRecoveryCommand, resetTab, kickOutbox, ensureStartupRecovery, ensureLedger, pollWorker,',
  '  maybeStartWebSocket, handleWebSocketFrame, commandWatchdogMs, outboxRetryDelayMs, deliveryTimeoutMs,',
  '  operationStatusShape, operationSummaryShape, recoveryStateSnapshot, operationStatusSummary,',
  '  stopWebSocketTransport, stopPollLoop, pauseOutboxForSession, clearWsReconnectTimer,',
  '  clearInMemoryCommandState, detachAllDebuggerTargets, completeIncomingCommand,',
  '  initializeReliability, stopKeepalive,',
  '  getState: () => ({',
  '    activeSession, operationLedger, transportMode, wsReady, wsConnecting,',
  '    pendingAcks: [...pendingAcks], trace: extensionTrace.map(entry => ({ ...entry })),',
  '    commandRegistry: [...commandRegistry.keys()], inFlightCommands, completed: [...completedCommandIds],',
  '    activeTabOperations: [...activeTabOperations.keys()], tabOperationStates: [...tabOperationStates.keys()],',
  '    outboxInFlight: [...outboxInFlight.keys()], outboxRetryTimerCount: outboxRetryTimers.size,',
  '    wsResultWaiterCount: wsResultWaiters.size, wsReconnectPending: wsReconnectTimer !== undefined,',
  '  }),',
  '  __setLedger: value => { operationLedger = value; ledgerInitTask = undefined; startupRecoveryTask = undefined },',
  '  __setActiveSession: value => { activeSession = value },',
  '  __setInFlightCommands: value => { inFlightCommands = value },',
  '  __setDebuggerTarget: (tabId, target) => { activeDebuggerTargets.set(tabId, target ?? { tabId }) },',
  '  __clearDebuggerTargets: () => activeDebuggerTargets.clear(),',
  '})',
].join('\n')

function jsonResponse(value, { ok = true, status = 200 } = {}) {
  return { ok, status, async json() { return value } }
}

function flush(rounds = 6) {
  let pending = Promise.resolve()
  for (let index = 0; index < rounds; index++) {
    pending = pending.then(() => new Promise(resolve => setImmediate(resolve)))
  }
  return pending
}

async function waitFor(check, description = 'condition', timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for ' + description)
}

function createFakeTimers() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimeout(callback, ms) {
      const id = nextId++
      timers.set(id, { fn: callback, ms: Math.max(0, Number(ms) || 0) })
      return id
    },
    clearTimeout(id) { timers.delete(id) },
    advance(maxMs) {
      for (const [id, timer] of [...timers]) {
        if (!timers.has(id)) continue
        if (timer.ms <= maxMs) {
          timers.delete(id)
          timer.fn()
        }
      }
    },
    pendingMs() { return [...timers.values()].map(timer => timer.ms) },
  }
}

function toOuterPlain(value) {
  if (Array.isArray(value)) return value.map(toOuterPlain)
  if (value !== null && typeof value === 'object') {
    const copy = {}
    for (const key of Object.keys(value)) copy[key] = toOuterPlain(value[key])
    return copy
  }
  return value
}

// The worker runs in a VM realm, so objects it returns from updater functions
// have a different Object.prototype than the ledger module's own realm. Wrap
// the ledger only in the test harness to normalize those updater results.
function makeLedgerAdapter(realLedger) {
  return {
    async update(id, patchOrUpdater) {
      if (typeof patchOrUpdater !== 'function') return realLedger.update(id, toOuterPlain(patchOrUpdater))
      return realLedger.update(id, draft => {
        const returned = patchOrUpdater(draft)
        if (returned === undefined || returned === null) return returned
        return toOuterPlain(returned)
      })
    },
    get: id => realLedger.get(id),
    create: input => realLedger.create(input),
    list: options => realLedger.list(options),
    terminal: now => realLedger.terminal(now),
    pendingDeliveries: () => realLedger.pendingDeliveries(),
    markStaleInterrupted: options => realLedger.markStaleInterrupted(options),
    cleanup: options => realLedger.cleanup(options),
    clear: () => realLedger.clear(),
    close: () => realLedger.close?.(),
  }
}

async function createHarness(options = {}) {
  const ledger = options.ledger ?? await openOperationLedger({ storage: createMemoryLedgerStorage() })
  const adapter = makeLedgerAdapter(ledger)
  const calls = { fetch: [], attach: [], detach: [], sendCommand: [], reload: [], tabsQuery: 0, tabsGet: [] }
  const tabs = options.tabs ?? [{ id: 7, windowId: 1, active: true, title: 'Example', url: 'https://example.test/' }]
  const alarms = new Map()
  let fetchHandler = options.fetch ?? (async () => jsonResponse({ ok: true, status: 'resolved' }))
  const fetchImpl = async (input, init = {}) => {
    const parsed = new URL(String(input))
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.fetch.push({ path: parsed.pathname, body, init })
    return fetchHandler(parsed.pathname, body, init)
  }
  const timers = options.timers === 'fake' ? createFakeTimers() : undefined
  const sendCommand = options.sendCommand ?? (async (_target, method) => {
    throw new Error('Unexpected debugger command: ' + method)
  })
  const chrome = {
    runtime: {
      id: 'test-extension',
      reload() { calls.reload.push(true) },
      async getPlatformInfo() { return { os: 'linux', arch: 'x86-64' } },
    },
    storage: {
      onChanged: { addListener() {} },
      local: {
        async setAccessLevel() {},
        async get() { return {} },
        async set() {},
        async remove() {},
      },
      session: {
        async get() { return options.storedSession === undefined ? {} : { dshBrowserSession: options.storedSession } },
        async set() {},
        async remove() {},
      },
    },
    alarms: {
      async get(name) { return alarms.get(name) },
      async create(name, info) { alarms.set(name, { name, ...info }); return {} },
      async clear(name) { alarms.delete(name); return true },
    },
    tabs: {
      async query() { calls.tabsQuery += 1; return tabs.map(tab => ({ ...tab })) },
      async get(tabId) {
        calls.tabsGet.push(tabId)
        const tab = tabs.find(item => item.id === tabId)
        if (tab === undefined) throw new Error('No tab with id: ' + String(tabId))
        return { ...tab }
      },
      async remove() {},
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {}, removeListener() {} },
    },
    debugger: {
      async attach(target) { calls.attach.push(target) },
      async detach(target) { calls.detach.push(target) },
      async sendCommand(target, method, params) {
        calls.sendCommand.push({ target, method, params })
        return sendCommand(target, method, params)
      },
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
  }
  const context = createContext({
    SENSITIVE_QUERY_KEY,
    sanitizeEvaluationValue,
    DOMAIN_FILTER_KEY,
    compileDomainFilter,
    AbortController,
    AbortSignal,
    URL,
    crypto: globalThis.crypto,
    performance,
    setTimeout: timers === undefined ? setTimeout : timers.setTimeout,
    clearTimeout: timers === undefined ? clearTimeout : timers.clearTimeout,
    fetch: fetchImpl,
    openOperationLedger: async options => makeLedgerAdapter(await openOperationLedger(options)),
    createMemoryLedgerStorage,
    createIndexedDbLedgerStorage: options.createIndexedDbLedgerStorage ?? (() => { throw new Error('IndexedDB storage is unavailable') }),
    connectExtensionSocket: options.connectExtensionSocket ?? (() => Promise.reject(new Error('WebSocket is unavailable'))),
    chrome,
    console,
    setInterval,
    clearInterval,
    ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }),
    ...(options.indexedDB === undefined ? {} : { indexedDB: options.indexedDB }),
  })
  const api = runInContext(workerSource + '\n;(' + accessorSource + ')', context)
  if (options.presetLedger !== false) api.__setLedger(adapter)
  const session = options.session ?? { origin: 'https://dsh.test', sessionToken: 'test-session', features: [] }
  if (options.activeSession !== false) api.__setActiveSession(session)
  return {
    api,
    ledger,
    adapter,
    calls,
    alarms,
    tabs,
    timers,
    session,
    setFetch(handler) { fetchHandler = handler },
    async cleanup() {
      try { api.stopWebSocketTransport('test cleanup') } catch {}
      try { api.stopPollLoop('test cleanup') } catch {}
      try { api.stopKeepalive() } catch {}
      try { api.pauseOutboxForSession() } catch {}
      try { api.clearWsReconnectTimer() } catch {}
      try { api.clearInMemoryCommandState() } catch {}
      try { await api.detachAllDebuggerTargets() } catch {}
    },
  }
}

function makeFakeWebSocketClass() {
  const sockets = []
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.listeners = new Map()
      sockets.push(this)
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(listener)
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener)
    }
    send(text) { this.sent.push(JSON.parse(text)) }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', { code, reason })
    }
    emit(type, event) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
    }
    open() {
      this.readyState = 1
      this.emit('open', {})
    }
    receive(frame) {
      this.emit('message', { data: JSON.stringify(frame) })
    }
    serverClose(code = 1006, reason = '') {
      this.readyState = 3
      this.emit('close', { code, reason })
    }
  }
  return { FakeWebSocket, sockets }
}

describe('background reliability helpers', () => {
  it('derives bounded watchdogs, outbox backoff, and delivery timeouts', async () => {
    const harness = await createHarness()
    try {
      const { commandWatchdogMs, outboxRetryDelayMs, deliveryTimeoutMs } = harness.api
      assert.equal(commandWatchdogMs('page.wait', 10_000), 20_000)
      assert.equal(commandWatchdogMs('page.wait', 1_000_000), 300_000)
      assert.equal(commandWatchdogMs('page.wait', undefined), 60_000)
      assert.equal(commandWatchdogMs('page.workbookSearchArea', undefined), 300_000)
      assert.equal(commandWatchdogMs('page.workbookFill', undefined), 300_000)
      assert.equal(commandWatchdogMs('page.workbookClipboard', undefined), 300_000)
      assert.equal(commandWatchdogMs('page.workbookResize', undefined), 300_000)
      assert.deepEqual([0, 1, 2, 3, 4, 5, 9].map(outboxRetryDelayMs), [500, 2_000, 5_000, 15_000, 30_000, 30_000, 30_000])
      assert.equal(deliveryTimeoutMs({ resultChars: 100 }), 15_000)
      assert.equal(deliveryTimeoutMs({ resultChars: 1_500_000 }), 20_000)
      assert.equal(deliveryTimeoutMs({ resultChars: 2 * 1024 * 1024 }), 25_000)
      assert.equal(deliveryTimeoutMs({ resultChars: 20 * 1024 * 1024 }), 25_000)
    } finally {
      await harness.cleanup()
    }
  })
})

describe('background command lifecycle and outbox', () => {
  it('completes a command, delivers its result over HTTP, and records stages plus diagnostics', async () => {
    const harness = await createHarness()
    try {
      await harness.api.receiveBrowserCommand(harness.session, {
        id: 'op-1', method: 'tabs.list', params: {}, timeoutMs: 30_000,
      }, { transport: 'poll' })
      await waitFor(async () => {
        const record = await harness.ledger.get('op-1')
        return record?.delivery?.state === 'delivered'
      }, 'op-1 delivery')
      const record = await harness.ledger.get('op-1')
      assert.equal(record.state, 'completed')
      assert.equal(record.delivery.via, 'http')
      assert.equal(record.delivery.state, 'delivered')
      assert.equal(record.result.tabs[0].tabId, 7)
      assert.ok(record.stages.some(stage => stage.name === 'running'))
      assert.ok(record.stages.some(stage => stage.name === 'completed'))
      const respond = harness.calls.fetch.find(call => call.path === RESPOND_PATH)
      assert.deepEqual(respond.body, {
        sessionToken: 'test-session',
        id: 'op-1',
        ok: true,
        result: record.result,
      })
      const state = harness.api.getState()
      const events = state.trace.map(entry => entry.event)
      for (const event of ['ack', 'command-received', 'execute-start', 'execute-finish', 'delivery-attempt', 'delivery-success']) {
        assert.ok(events.includes(event), 'missing diagnostic ' + event)
      }
      const status = await harness.api.runRecoveryCommand('browser.operationStatus', { operationId: 'op-1' })
      assert.equal(status.found, true)
      assert.equal(status.operationId, 'op-1')
      assert.equal(status.method, 'tabs.list')
      assert.equal(status.state, 'completed')
      assert.deepEqual(status.result, record.result)
      assert.equal(status.delivery.state, 'delivered')
      assert.ok(Array.isArray(status.stages) && status.stages.length >= 2)
      assert.equal(status.timestamps.createdAt, record.createdAt)
      const missing = await harness.api.runRecoveryCommand('browser.operationStatus', { operationId: 'missing' })
      assert.equal(missing.found, false)
      assert.equal(missing.operationId, 'missing')
    } finally {
      await harness.cleanup()
    }
  })

  it('acks poll commands in the next poll body with protocol 2', async () => {
    let pollCalls = 0
    const polls = []
    const harness = await createHarness({
      fetch: async (path, body, init) => {
        if (path === POLL_PATH) {
          pollCalls += 1
          polls.push(body)
          if (pollCalls === 1) {
            return jsonResponse({
              commands: [{ id: 'poll-op', method: 'tabs.list', params: {}, timeoutMs: 30_000 }],
              cancelled: [],
            })
          }
          if (pollCalls === 2) return jsonResponse({ commands: [], cancelled: [] })
          return new Promise((_resolve, reject) => {
            if (init.signal.aborted) reject(init.signal.reason)
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
        if (path === RESPOND_PATH) return jsonResponse({ ok: true, status: 'resolved' })
        throw new Error('Unexpected fetch path: ' + path)
      },
    })
    try {
      const controller = new AbortController()
      const task = harness.api.pollWorker(harness.session, controller.signal)
      await waitFor(() => polls.some(body => Array.isArray(body.acknowledged) && body.acknowledged.includes('poll-op')), 'poll ack')
      await waitFor(async () => (await harness.ledger.get('poll-op'))?.delivery?.state === 'delivered', 'poll-op delivery')
      assert.ok(polls.every(body => body.sessionToken === 'test-session'))
      assert.ok(polls.every(body => body.protocol === 2))
      const record = await harness.ledger.get('poll-op')
      assert.equal(record.state, 'completed')
      const respond = harness.calls.fetch.find(call => call.path === RESPOND_PATH)
      assert.equal(respond.body.id, 'poll-op')
      assert.equal(respond.body.ok, true)
      controller.abort(new Error('test done'))
      await task
    } finally {
      await harness.cleanup()
    }
  })

  it('never reports a completed action as failed when result delivery times out, and retries later', async () => {
    let attempts = 0
    const harness = await createHarness({
      fetch: async path => {
        if (path !== RESPOND_PATH) throw new Error('Unexpected fetch path: ' + path)
        attempts += 1
        if (attempts === 1) throw new Error('Local DSH request timed out')
        return jsonResponse({ ok: true, status: 'resolved' })
      },
    })
    try {
      await harness.api.receiveBrowserCommand(harness.session, {
        id: 'deliver-1', method: 'tabs.list', params: {}, timeoutMs: 30_000,
      }, { transport: 'poll' })
      await waitFor(async () => {
        const record = await harness.ledger.get('deliver-1')
        return record?.state === 'completed' && record.delivery?.attempts === 1 && record.delivery?.state === 'pending'
      }, 'first delivery failure')
      const afterFailure = await harness.ledger.get('deliver-1')
      assert.equal(afterFailure.state, 'completed', 'completed action stays completed')
      assert.equal(afterFailure.error, undefined)
      assert.equal(afterFailure.result.tabs[0].tabId, 7)
      assert.match(afterFailure.delivery.lastError, /Local DSH request timed out/u)
      assert.ok(afterFailure.delivery.nextAttemptAt > afterFailure.delivery.lastAttemptAt)
      assert.equal(harness.alarms.has(OUTBOX_ALARM), true, 'outbox alarm armed for retries')
      const retryDiagnostic = harness.api.getState().trace.find(entry => entry.event === 'outbox-retry')
      assert.match(retryDiagnostic.detail, /retry in 500 ms/u)
      const status = await harness.api.runRecoveryCommand('browser.operationStatus', { operationId: 'deliver-1' })
      assert.equal(status.state, 'completed')
      assert.equal(status.error, undefined)
      const pending = await harness.api.kickOutbox({ reason: 'manual', immediate: true })
      assert.equal(pending, 1)
      await waitFor(async () => (await harness.ledger.get('deliver-1'))?.delivery?.state === 'delivered', 'retry delivery')
      const delivered = await harness.ledger.get('deliver-1')
      assert.equal(delivered.state, 'completed')
      assert.equal(delivered.delivery.attempts, 2)
      assert.equal(delivered.delivery.via, 'http')
      assert.equal(attempts, 2)
    } finally {
      await harness.cleanup()
    }
  })

  it('dedupes duplicate command ids and never executes or delivers them twice', async () => {
    let respondCalls = 0
    let releaseResponse
    const responseGate = new Promise(resolve => { releaseResponse = resolve })
    const harness = await createHarness({
      fetch: async path => {
        if (path !== RESPOND_PATH) throw new Error('Unexpected fetch path: ' + path)
        respondCalls += 1
        if (respondCalls === 1) await responseGate
        return jsonResponse({ ok: true, status: 'resolved' })
      },
    })
    try {
      const command = { id: 'dup-1', method: 'tabs.list', params: {}, timeoutMs: 30_000 }
      await harness.api.receiveBrowserCommand(harness.session, command, { transport: 'poll' })
      await waitFor(() => respondCalls === 1, 'first send in flight')
      // Duplicate while the first result delivery is still in flight.
      await harness.api.receiveBrowserCommand(harness.session, command, { transport: 'poll' })
      assert.equal(harness.calls.tabsQuery, 1, 'duplicate does not re-execute')
      assert.equal(respondCalls, 1, 'duplicate does not start a second delivery')
      releaseResponse()
      await waitFor(async () => (await harness.ledger.get('dup-1'))?.delivery?.state === 'delivered', 'first delivery')
      // Duplicate after the operation is terminal and delivered.
      await harness.api.receiveBrowserCommand(harness.session, command, { transport: 'websocket' })
      await flush()
      assert.equal(harness.calls.tabsQuery, 1)
      assert.equal(respondCalls, 1)
      const duplicates = harness.api.getState().trace.filter(entry => entry.event === 'duplicate-skipped')
      assert.ok(duplicates.length >= 2)
      assert.ok(duplicates.every(entry => entry.operationId === 'dup-1'))
    } finally {
      await harness.cleanup()
    }
  })
})

describe('tab operation recovery and watchdogs', () => {
  it('releases a stuck tab queue on browser.resetTab, detaches the debugger, and lets new commands run', async () => {
    let hangEvaluations = true
    const harness = await createHarness({
      sendCommand: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate' && String(params?.expression).includes('window.innerWidth')) {
          return { result: { value: { width: 800, height: 600 } } }
        }
        if (method === 'Runtime.evaluate') {
          if (hangEvaluations) return new Promise(() => {})
          return { result: { value: 'ok' } }
        }
        throw new Error('Unexpected debugger command: ' + method)
      },
    })
    try {
      harness.api.__setDebuggerTarget(7, { tabId: 7 })
      const stuck = harness.api.receiveBrowserCommand(harness.session, {
        id: 'stuck-1', method: 'page.evaluate', params: { tabId: 7, expression: 'secret-expression' }, timeoutMs: 60_000,
      }, { transport: 'poll' })
      await waitFor(async () => {
        const record = await harness.ledger.get('stuck-1')
        return record?.state === 'running' && harness.calls.sendCommand.some(call => call.params?.expression === 'secret-expression')
      }, 'stuck evaluation started')
      const queued = harness.api.receiveBrowserCommand(harness.session, {
        id: 'queued-1', method: 'page.evaluate', params: { tabId: 7, expression: 'queued-expression' }, timeoutMs: 60_000,
      }, { transport: 'poll' })
      await waitFor(async () => (await harness.ledger.get('queued-1'))?.state === 'running', 'queued ledger record')
      assert.equal(harness.calls.sendCommand.filter(call => call.method === 'Runtime.evaluate' && call.params?.expression === 'queued-expression').length, 0, 'queued op waits behind the stuck one')

      const reset = await harness.api.runRecoveryCommand('browser.resetTab', { tabId: 7 })
      assert.equal(reset.tabId, 7)
      assert.equal(reset.released, 2)
      assert.equal(reset.aborted, 2)
      assert.equal(reset.debuggerDetached, true)
      assert.equal(reset.warnings.length, 0)
      assert.deepEqual(harness.calls.detach, [{ tabId: 7 }])
      assert.equal(harness.api.getState().activeTabOperations.includes(7), false)
      assert.equal(harness.api.getState().tabOperationStates.includes(7), false)

      await stuck
      await queued
      await waitFor(async () => {
        const one = await harness.ledger.get('stuck-1')
        const two = await harness.ledger.get('queued-1')
        return one?.delivery?.state === 'delivered' && two?.delivery?.state === 'delivered'
      }, 'interrupted deliveries')
      const stuckRecord = await harness.ledger.get('stuck-1')
      const queuedRecord = await harness.ledger.get('queued-1')
      assert.equal(stuckRecord.state, 'interrupted')
      assert.match(stuckRecord.error.message, /tab was reset/u)
      assert.equal(queuedRecord.state, 'interrupted')
      assert.match(queuedRecord.error.message, /tab was reset/u)
      const errorResponses = harness.calls.fetch.filter(call => call.path === RESPOND_PATH && call.body?.ok === false)
      assert.equal(errorResponses.length, 2)
      assert.ok(errorResponses.every(call => /tab was reset/u.test(call.body.error.message)))
      const traceText = JSON.stringify(harness.api.getState().trace)
      assert.equal(traceText.includes('secret-expression'), false, 'params never enter diagnostics')
      assert.equal(traceText.includes('queued-expression'), false)

      // A new command after the reset does not wait on the stuck predecessor.
      hangEvaluations = false
      const after = await harness.api.executeBrowserOperation('page.evaluate', {
        tabId: 7, expression: 'after-reset',
      }, undefined, { operationId: 'after-1', timeoutMs: 30_000 })
      assert.equal(after.tabId, 7)
      assert.equal(after.value, 'ok')
      assert.equal(harness.calls.attach.length, 1, 'new command reattaches after the reset detach')
      // resetTab still detaches an idle attachment with no active operation.
      const idleReset = await harness.api.resetTab(7)
      assert.equal(idleReset.released, 0)
      assert.equal(idleReset.aborted, 0)
      assert.equal(idleReset.debuggerDetached, true)
      assert.equal(idleReset.warnings.length, 0)
      const idleAgain = await harness.api.resetTab(7)
      assert.equal(idleAgain.released, 0)
      assert.equal(idleAgain.aborted, 0)
      assert.equal(idleAgain.debuggerDetached, false)
    } finally {
      await harness.cleanup()
    }
  })

  it('restartExtension is an allowed recovery command and schedules runtime.reload', async () => {
    const harness = await createHarness()
    try {
      const result = await harness.api.runRecoveryCommand('browser.restartExtension', {})
      assert.equal(result.ok, true)
      assert.equal(result.reloading, true)
      assert.equal(result.reloadDelayMs, 750)
      await waitFor(() => harness.calls.reload.length === 1, 'runtime.reload call', 2000)
    } finally {
      await harness.cleanup()
    }
  })

  it('watchdog releases a stuck active operation and its queued followers', async () => {
    const harness = await createHarness({
      timers: 'fake',
      sendCommand: async (_target, method) => {
        if (method === 'Runtime.evaluate') return new Promise(() => {})
        throw new Error('Unexpected debugger command: ' + method)
      },
    })
    try {
      harness.api.__setDebuggerTarget(7, { tabId: 7 })
      const first = harness.api.executeBrowserOperation('page.evaluate', { tabId: 7, expression: 'one' }, undefined, {
        operationId: 'wd-1', timeoutMs: 1,
      })
      const second = harness.api.executeBrowserOperation('page.evaluate', { tabId: 7, expression: 'two' }, undefined, {
        operationId: 'wd-2', timeoutMs: 1,
      })
      const firstError = first.then(() => undefined, error => error)
      const secondError = second.then(() => undefined, error => error)
      await waitFor(() => harness.api.getState().tabOperationStates.includes(7), 'tab queue active')
      assert.ok(harness.timers.pendingMs().includes(10_001), 'watchdog armed for timeoutMs + 10s')
      harness.timers.advance(10_001)
      const [one, two] = await Promise.all([firstError, secondError])
      assert.equal(one.code, 'operation-timeout')
      assert.match(one.message, /Chrome browser operation timed out after 10001 ms/u)
      assert.equal(one.operationId, 'wd-1')
      assert.equal(two.code, 'operation-timeout')
      assert.equal(two.operationId, 'wd-2')
      assert.deepEqual(harness.calls.detach, [{ tabId: 7 }])
      assert.equal(harness.api.getState().tabOperationStates.length, 0)
      assert.ok(harness.api.getState().trace.some(entry => entry.event === 'watchdog-timeout' && entry.operationId === 'wd-1'))

      // New commands no longer wait on the released state.
      harness.api.__setDebuggerTarget(7, { tabId: 7 })
      const third = harness.api.executeBrowserOperation('page.evaluate', { tabId: 7, expression: 'three' }, undefined, {
        operationId: 'wd-3', timeoutMs: 1,
      })
      const thirdError = third.then(() => undefined, error => error)
      await waitFor(() => harness.api.getState().tabOperationStates.includes(7), 'new operation queued')
      harness.timers.advance(10_001)
      const three = await thirdError
      assert.equal(three.code, 'operation-timeout')
      assert.equal(three.operationId, 'wd-3')
    } finally {
      await harness.cleanup()
    }
  })

  it('times out a queued operation on its own deadline without releasing the active one', async () => {
    const harness = await createHarness({
      timers: 'fake',
      sendCommand: async (_target, method) => {
        if (method === 'Runtime.evaluate') return new Promise(() => {})
        throw new Error('Unexpected debugger command: ' + method)
      },
    })
    try {
      harness.api.__setDebuggerTarget(7, { tabId: 7 })
      const active = harness.api.executeBrowserOperation('page.evaluate', { tabId: 7, expression: 'active' }, undefined, {
        operationId: 'active-1', timeoutMs: 60_000,
      })
      const queued = harness.api.executeBrowserOperation('page.evaluate', { tabId: 7, expression: 'queued' }, undefined, {
        operationId: 'queued-2', timeoutMs: 1,
      })
      const activeError = active.then(() => undefined, error => error)
      let queuedSettled = false
      const queuedError = queued.then(() => undefined, error => { queuedSettled = true; return error })
      await waitFor(() => harness.api.getState().tabOperationStates.includes(7), 'queue active')
      harness.timers.advance(10_001)
      const queuedResult = await queuedError
      assert.equal(queuedSettled, true)
      assert.equal(queuedResult.code, 'operation-timeout')
      assert.equal(queuedResult.operationId, 'queued-2')
      assert.equal(harness.calls.sendCommand.filter(call => call.params?.expression === 'queued').length, 0, 'timed-out queued op never executes')
      const stateAfterQueued = harness.api.getState()
      assert.equal(stateAfterQueued.tabOperationStates.includes(7), true, 'active operation still holds the tab')
      assert.equal(stateAfterQueued.activeTabOperations.includes(7), true)
      assert.equal(harness.calls.detach.length, 0)
      harness.timers.advance(70_000)
      const activeResult = await activeError
      assert.equal(activeResult.code, 'operation-timeout')
      assert.equal(activeResult.operationId, 'active-1')
      assert.deepEqual(harness.calls.detach, [{ tabId: 7 }])
      assert.equal(harness.api.getState().tabOperationStates.length, 0)
    } finally {
      await harness.cleanup()
    }
  })
})

describe('startup recovery and recovery commands', () => {
  it('marks stale queued/running records interrupted and delivers both interrupted and pending results', async () => {
    const storage = createMemoryLedgerStorage()
    const ledger = await openOperationLedger({ storage })
    await ledger.create({ id: 'stale-queued', method: 'page.wait', tabId: 7 })
    await ledger.create({ id: 'stale-running', method: 'tabs.list', tabId: 8 })
    await ledger.update('stale-running', { state: 'running', startedAt: Date.now() - 1000 })
    await ledger.create({ id: 'done-pending', method: 'tabs.list' })
    await ledger.update('done-pending', { state: 'completed', result: { tabs: [] }, completedAt: Date.now() - 10 })
    await ledger.create({ id: 'done-delivered', method: 'tabs.list' })
    await ledger.update('done-delivered', record => ({
      ...record,
      state: 'completed',
      result: { tabs: [] },
      delivery: { ...record.delivery, state: 'delivered', attempts: 1 },
    }))
    const harness = await createHarness({ ledger, activeSession: false })
    try {
      const opened = await harness.api.ensureStartupRecovery()
      assert.equal(opened, harness.adapter)
      const queued = await ledger.get('stale-queued')
      const running = await ledger.get('stale-running')
      assert.equal(queued.state, 'interrupted')
      assert.equal(running.state, 'interrupted')
      assert.match(queued.error.message, /service worker restarted/u)
      assert.match(running.error.message, /service worker restarted/u)
      assert.equal(queued.delivery.state, 'pending')
      assert.equal(running.delivery.state, 'pending')
      assert.equal((await ledger.get('done-pending')).state, 'completed')
      assert.equal((await ledger.get('done-delivered')).delivery.state, 'delivered')
      const interruptedEvents = harness.api.getState().trace.filter(entry => entry.event === 'startup-interrupted')
      assert.equal(interruptedEvents.length, 2)
      // Calling recovery again is idempotent: no more records flip state.
      await harness.api.ensureStartupRecovery()
      assert.equal(harness.api.getState().trace.filter(entry => entry.event === 'startup-interrupted').length, 2)

      harness.api.__setActiveSession({ origin: 'https://dsh.test', sessionToken: 'recovered', features: [] })
      const pending = await harness.api.kickOutbox({ reason: 'test-startup' })
      assert.equal(pending, 3)
      await waitFor(async () => {
        const ids = ['stale-queued', 'stale-running', 'done-pending']
        for (const id of ids) {
          if ((await ledger.get(id))?.delivery?.state !== 'delivered') return false
        }
        return true
      }, 'startup pending deliveries')
      const delivered = harness.calls.fetch.filter(call => call.path === RESPOND_PATH)
      assert.equal(delivered.length, 3)
      const queuedReply = delivered.find(call => call.body.id === 'stale-queued')
      assert.equal(queuedReply.body.ok, false)
      assert.match(queuedReply.body.error.message, /service worker restarted/u)
      const doneReply = delivered.find(call => call.body.id === 'done-pending')
      assert.equal(doneReply.body.ok, true)
      assert.deepEqual(doneReply.body.result, { tabs: [] })
      assert.equal(delivered.some(call => call.body.id === 'done-delivered'), false)
    } finally {
      await harness.cleanup()
    }
  })

  it('lists operations newest first without recovery commands, and validates recovery params', async () => {
    const harness = await createHarness()
    try {
      await harness.api.receiveBrowserCommand(harness.session, { id: 'list-a', method: 'tabs.list', params: {} }, { transport: 'poll' })
      await waitFor(async () => (await harness.ledger.get('list-a'))?.delivery?.state === 'delivered', 'list-a')
      await new Promise(resolve => setTimeout(resolve, 8))
      await harness.api.receiveBrowserCommand(harness.session, { id: 'list-b', method: 'tabs.list', params: {} }, { transport: 'poll' })
      await waitFor(async () => (await harness.ledger.get('list-b'))?.delivery?.state === 'delivered', 'list-b')
      const listed = await harness.api.runRecoveryCommand('browser.operationList', { limit: 10 })
      assert.deepEqual(listed.operations.map(item => item.operationId), ['list-b', 'list-a'])
      assert.equal(listed.operations[0].hasResult, true)
      assert.equal('result' in listed.operations[0], false)
      assert.equal('result' in listed.operations[1], false)
      const limited = await harness.api.runRecoveryCommand('browser.operationList', { limit: 1 })
      assert.deepEqual(limited.operations.map(item => item.operationId), ['list-b'])
      const bounded = await harness.api.runRecoveryCommand('browser.operationList', { limit: 50 })
      assert.equal(bounded.operations.some(item => item.method?.startsWith('browser.operation')), false)
      assert.equal((await harness.api.runRecoveryCommand('browser.operationList', {})).operations.length, 2)

      const diagnostics = await harness.api.runRecoveryCommand('browser.operationDiagnostics', { limit: 2 })
      assert.equal(diagnostics.events.length, 2)
      assert.ok(diagnostics.events[0].at <= diagnostics.events[1].at)
      await assert.rejects(harness.api.runRecoveryCommand('browser.operationList', { limit: 0 }), /between 1 and 50/u)
      await assert.rejects(harness.api.runRecoveryCommand('browser.operationList', { limit: 51 }), /between 1 and 50/u)
      await assert.rejects(harness.api.runRecoveryCommand('browser.operationDiagnostics', { limit: 201 }), /between 1 and 200/u)
      await assert.rejects(harness.api.runRecoveryCommand('browser.operationStatus', { operationId: '' }), /operationId/u)
      await assert.rejects(harness.api.resetTab('7'), /valid Chrome tabId/u)
      await assert.rejects(harness.api.resetTab(-1), /valid Chrome tabId/u)
    } finally {
      await harness.cleanup()
    }
  })

  it('accepts recovery commands while all 32 command slots are occupied', async () => {
    const harness = await createHarness()
    try {
      harness.api.__setInFlightCommands(32)
      const pending = harness.api.receiveBrowserCommand(harness.session, {
        id: 'recovery-1', method: 'browser.operationDiagnostics', params: { limit: 5 },
      }, { transport: 'poll' })
      await waitFor(async () => {
        const record = await harness.ledger.get('recovery-1')
        return record?.delivery?.state === 'delivered'
      }, 'recovery command bypass', 1500)
      await pending
      const respond = harness.calls.fetch.find(call => call.path === RESPOND_PATH && call.body.id === 'recovery-1')
      assert.equal(respond.body.ok, true)
      assert.ok(Array.isArray(respond.body.result.events))
      assert.equal(harness.api.getState().inFlightCommands, 32)
    } finally {
      await harness.cleanup()
    }
  })
})


describe('startup initialization', () => {
  it('recovers stale records, restores the stored session, and delivers pending results on startup', async () => {
    const storage = createMemoryLedgerStorage()
    const ledger = await openOperationLedger({ storage })
    await ledger.create({ id: 'init-stale', method: 'tabs.list' })
    await ledger.update('init-stale', { state: 'running', startedAt: Date.now() - 1000 })
    const harness = await createHarness({
      ledger,
      activeSession: false,
      storedSession: { origin: 'https://dsh.test', sessionToken: 'stored-token', features: [] },
      fetch: async (path, body, init) => {
        if (path === POLL_PATH) {
          return new Promise((_resolve, reject) => {
            if (init.signal.aborted) reject(init.signal.reason)
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
        if (path === RESPOND_PATH) return jsonResponse({ ok: true, status: 'resolved' })
        throw new Error('Unexpected fetch path: ' + path)
      },
    })
    try {
      await harness.api.initializeReliability()
      await waitFor(async () => (await ledger.get('init-stale'))?.delivery?.state === 'delivered', 'startup delivery')
      const state = harness.api.getState()
      assert.equal(state.activeSession.sessionToken, 'stored-token')
      assert.equal(harness.alarms.has(OUTBOX_ALARM), true)
      const record = await ledger.get('init-stale')
      assert.equal(record.state, 'interrupted')
      assert.match(record.error.message, /service worker restarted/u)
      assert.equal(record.delivery.via, 'http')
      const respond = harness.calls.fetch.find(call => call.path === RESPOND_PATH)
      assert.equal(respond.body.ok, false)
      assert.match(respond.body.error.message, /service worker restarted/u)
      assert.ok(state.trace.some(entry => entry.event === 'startup-interrupted' && entry.operationId === 'init-stale'))
    } finally {
      await harness.cleanup()
    }
  })
})

describe('WebSocket transport', () => {
  it('uses WebSocket for acks and results first, then falls back to polling and HTTP on close', async () => {
    const { FakeWebSocket, sockets } = makeFakeWebSocketClass()
    let pollFetches = 0
    const harness = await createHarness({
      WebSocket: FakeWebSocket,
      connectExtensionSocket,
      session: { origin: 'https://dsh.test', sessionToken: 'ws-token', features: ['websocket'] },
      fetch: async (path, _body, init) => {
        if (path === POLL_PATH) {
          pollFetches += 1
          return new Promise((_resolve, reject) => {
            if (init.signal.aborted) reject(init.signal.reason)
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
        if (path === RESPOND_PATH) return jsonResponse({ ok: true, status: 'resolved' })
        throw new Error('Unexpected fetch path: ' + path)
      },
    })
    try {
      harness.api.maybeStartWebSocket(harness.session)
      assert.equal(sockets.length, 1)
      const socket = sockets[0]
      assert.equal(socket.url, 'wss://dsh.test/dsh-browser-extension/socket')
      socket.open()
      await waitFor(() => socket.sent.length === 1, 'auth frame')
      assert.deepEqual(socket.sent[0], { type: 'authenticate', protocol: 2, sessionToken: 'ws-token' })
      socket.receive({ type: 'ready', protocol: 2 })
      await waitFor(() => harness.api.getState().wsReady === true, 'ws ready')
      assert.equal(harness.api.getState().transportMode, 'websocket')

      harness.api.handleWebSocketFrame({
        type: 'command',
        command: { id: 'ws-op', method: 'tabs.list', params: {}, timeoutMs: 30_000 },
      }, harness.session)
      await waitFor(() => socket.sent.some(frame => frame.type === 'ack' && Array.isArray(frame.ids) && frame.ids.includes('ws-op')), 'ws ack')
      await waitFor(() => socket.sent.some(frame => frame.type === 'result' && frame.id === 'ws-op'), 'ws result')
      assert.equal(harness.calls.fetch.filter(call => call.path === RESPOND_PATH).length, 0, 'result not sent over HTTP while WS is primary')
      socket.receive({ type: 'result-accepted', id: 'ws-op', status: 'resolved' })
      await waitFor(async () => (await harness.ledger.get('ws-op'))?.delivery?.state === 'delivered', 'ws delivery')
      const first = await harness.ledger.get('ws-op')
      assert.equal(first.delivery.via, 'websocket')
      assert.equal(first.state, 'completed')
      assert.ok(socket.sent.some(frame => frame.type === 'result' && frame.id === 'ws-op' && frame.ok === true))

      // Close the socket while a second result is waiting for its accepted frame.
      harness.api.handleWebSocketFrame({
        type: 'command',
        command: { id: 'ws-op-2', method: 'tabs.list', params: {}, timeoutMs: 30_000 },
      }, harness.session)
      await waitFor(() => socket.sent.some(frame => frame.type === 'result' && frame.id === 'ws-op-2'), 'second result frame')
      socket.serverClose(1006, 'network drop')
      assert.equal(harness.api.getState().transportMode, 'poll')
      await waitFor(() => harness.api.getState().wsReconnectPending === true, 'ws reconnect scheduled')
      await waitFor(async () => (await harness.ledger.get('ws-op-2'))?.delivery?.state === 'delivered', 'http fallback delivery')
      const second = await harness.ledger.get('ws-op-2')
      assert.equal(second.state, 'completed')
      assert.equal(second.delivery.via, 'http')
      const fallback = harness.calls.fetch.find(call => call.path === RESPOND_PATH && call.body.id === 'ws-op-2')
      assert.equal(fallback.body.ok, true)
      assert.ok(pollFetches >= 1, 'poll loop restarted after WS close')
      assert.ok(harness.api.getState().trace.some(entry => entry.event === 'ws-close'))
    } finally {
      await harness.cleanup()
    }
  })

  it('falls back to polling once when the WebSocket fails before ready without unhandled rejections', async () => {
    const { FakeWebSocket, sockets } = makeFakeWebSocketClass()
    let pollFetches = 0
    const harness = await createHarness({
      WebSocket: FakeWebSocket,
      connectExtensionSocket,
      session: { origin: 'https://dsh.test', sessionToken: 'ws-token', features: ['websocket'] },
      fetch: async (path, _body, init) => {
        if (path === POLL_PATH) {
          pollFetches += 1
          return new Promise((_resolve, reject) => {
            if (init.signal.aborted) reject(init.signal.reason)
            else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
          })
        }
        throw new Error('Unexpected fetch path: ' + path)
      },
    })
    try {
      harness.api.maybeStartWebSocket(harness.session)
      const socket = sockets[0]
      socket.open()
      await flush()
      socket.receive({ type: 'error', error: 'authentication rejected' })
      await waitFor(() => harness.api.getState().transportMode === 'poll', 'poll fallback')
      await waitFor(() => pollFetches === 2, 'two poll workers')
      await flush(10)
      assert.equal(pollFetches, 2, 'no duplicate poll loop from onClose plus rejection')
      assert.equal(harness.api.getState().wsConnecting, false)
      assert.equal(harness.api.getState().wsReady, false)
      assert.equal(harness.api.getState().wsReconnectPending, true)
    } finally {
      await harness.cleanup()
    }
  })
})

describe('extension guards and popup handlers', () => {
  it('falls back to the memory ledger when IndexedDB is unavailable and no-ops WebSocket without a WebSocket global', async () => {
    const harness = await createHarness({
      presetLedger: false,
      indexedDB: {},
      createIndexedDbLedgerStorage: () => { throw new Error('IndexedDB storage is unavailable') },
      session: { origin: 'https://dsh.test', sessionToken: 'tok', features: ['websocket'] },
    })
    try {
      const ledger = await harness.api.ensureStartupRecovery()
      assert.ok(ledger)
      assert.equal(harness.api.getState().operationLedger, ledger)
      harness.api.maybeStartWebSocket(harness.session)
      assert.equal(harness.api.getState().wsConnecting, false)
      assert.equal(harness.api.getState().wsReady, false)
      await harness.api.receiveBrowserCommand(harness.session, {
        id: 'memory-1', method: 'tabs.list', params: {},
      }, { transport: 'poll' })
      await waitFor(async () => (await ledger.get('memory-1'))?.delivery?.state === 'delivered', 'memory ledger delivery')
      const record = await ledger.get('memory-1')
      assert.equal(record.state, 'completed')
      const trace = harness.api.getState().trace
      assert.ok(trace.some(entry => entry.event === 'ledger-fallback'))
      assert.ok(trace.some(entry => entry.event === 'delivery-success' && entry.operationId === 'memory-1'))
    } finally {
      await harness.cleanup()
    }
  })

  it('answers popup status and recovery messages with the contract shapes without throwing', async () => {
    const start = backgroundSource.indexOf('chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {')
    const end = backgroundSource.indexOf('chrome.runtime.onMessage.addListener(message => {', start)
    assert.ok(start > 0 && end > start, 'popup message listener is present')
    const listenerSource = backgroundSource.slice(start, end)
    let captured
    const calls = { kickOutbox: [], resetTab: [] }
    const context = createContext({
      chrome: {
        runtime: {
          id: 'test-extension',
          getURL: path => 'chrome-extension://test-extension/' + path,
          onMessage: { addListener(listener) { captured = listener } },
        },
      },
      activeSession: { origin: 'https://dsh.test', sessionToken: 'tok' },
      restoreSession: async () => {},
      transportName: () => 'websocket',
      operationStatusSummary: async () => ({ transport: 'websocket', operations: { active: 1, pendingDelivery: 2, total: 3 } }),
      recoveryStateSnapshot: async () => ({
        ok: true,
        connected: true,
        transport: 'websocket',
        active: [{ operationId: 'active-1', method: 'tabs.list', tabId: 7, state: 'running', startedAt: 10 }],
        pendingDelivery: [{ operationId: 'pending-1', method: 'tabs.list', state: 'failed', attempts: 1, lastError: 'timeout' }],
        totalStored: 2,
      }),
      kickOutbox: async options => { calls.kickOutbox.push(options); return 2 },
      resetTab: async tabId => {
        calls.resetTab.push(tabId)
        if (tabId === 9) throw new Error('reset failed')
        return { tabId, released: 1, aborted: 1, debuggerDetached: true, warnings: [] }
      },
      stopReconnect: () => {},
      disconnect: async () => {},
      readConnectionSettings: async () => ({}),
      attemptAutoReconnect: async () => {},
      scheduleReconnect: async () => {},
      PAIRING_CODE_PATTERN: /^[A-Za-z0-9_-]{24}$/u,
      handlePoiMessage: async () => ({}),
      handleElementNoteMessage: async () => ({}),
      typingPreviewSteps: () => [],
      typingExamplePlans: () => [],
      console,
    })
    runInContext('let reconnectWanted = false;\n' + listenerSource, context)
    assert.equal(typeof captured, 'function')
    const send = message => new Promise(resolve => {
      const handled = captured(message, { id: 'test-extension' }, value => resolve(value))
      if (handled !== true) resolve(undefined)
    })
    const normalize = value => JSON.parse(JSON.stringify(value))
    const status = await send({ type: 'status' })
    assert.equal(status.connected, true)
    assert.equal(status.origin, 'https://dsh.test')
    assert.equal(status.transport, 'websocket')
    assert.deepEqual(normalize(status.operations), { active: 1, pendingDelivery: 2, total: 3 })
    const state = await send({ type: 'DSH_RECOVERY_STATE' })
    assert.equal(state.ok, true)
    assert.equal(state.transport, 'websocket')
    assert.equal(state.totalStored, 2)
    assert.equal(state.active[0].operationId, 'active-1')
    assert.equal(state.pendingDelivery[0].attempts, 1)
    const retry = await send({ type: 'DSH_RECOVERY_RETRY' })
    assert.deepEqual(normalize(retry), { ok: true, pending: 2 })
    assert.equal(calls.kickOutbox.length, 1)
    assert.equal(calls.kickOutbox[0].immediate, true)
    const reset = await send({ type: 'DSH_RECOVERY_RESET_TAB', tabId: 7 })
    assert.deepEqual(normalize(reset), { ok: true, tabId: 7, released: 1, aborted: 1, debuggerDetached: true, warnings: [] })
    assert.deepEqual(calls.resetTab, [7])
    const invalid = await send({ type: 'DSH_RECOVERY_RESET_TAB', tabId: '7' })
    assert.equal(invalid.ok, false)
    assert.match(invalid.error, /valid Chrome tabId/u)
    assert.equal((await send({ type: 'DSH_RECOVERY_RESET_TAB', tabId: -1 })).ok, false)
    const failed = await send({ type: 'DSH_RECOVERY_RESET_TAB', tabId: 9 })
    assert.equal(failed.ok, false)
    assert.match(failed.error, /reset failed/u)
    assert.deepEqual(calls.resetTab, [7, 9])
    assert.equal(captured({ type: 'UNKNOWN_MESSAGE' }, {}, () => {}), false)
  })
})
