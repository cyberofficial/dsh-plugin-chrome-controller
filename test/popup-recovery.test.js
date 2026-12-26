import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const EXTENSION_DIR = path.resolve(TEST_DIR, '..', 'extension')
const POPUP_HTML = readFileSync(path.join(EXTENSION_DIR, 'popup.html'), 'utf8')
const POPUP_JS = readFileSync(path.join(EXTENSION_DIR, 'popup.js'), 'utf8')
const POPUP_CSS = readFileSync(path.join(EXTENSION_DIR, 'popup.css'), 'utf8')

const POPUP_IDS = [
  'status', 'notes-feedback', 'connect', 'disconnect', 'settings',
  'note-mode', 'page-notes', 'all-notes', 'poi-feedback', 'poi-mode', 'page-pois', 'all-pois',
  'connection-panel', 'note-editor', 'all-notes-panel', 'poi-editor', 'all-pois-panel',
  'recovery-panel', 'recovery-transport', 'recovery-active', 'recovery-pending', 'recovery-total',
  'recovery-retry', 'recovery-reset', 'recovery-restart', 'recovery-feedback',
]

class FakeElement {
  constructor(id) {
    this.id = id
    this.textContent = ''
    this.hidden = false
    this.disabled = false
    this.title = ''
    this.value = ''
    this.className = ''
    this.dataset = {}
    this.style = {}
    this.listeners = new Map()
    this.attributes = new Map()
    this.children = []
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value))
  }

  getAttribute(name) {
    return this.attributes.get(name)
  }

  append(...nodes) {
    this.children.push(...nodes)
  }

  replaceChildren(...nodes) {
    this.children = [...nodes]
  }

  focus() {}
  setSelectionRange() {}

  async click() {
    if (this.disabled) return undefined
    let result
    for (const listener of this.listeners.get('click') ?? []) {
      result = await listener({ type: 'click', preventDefault() {}, isTrusted: true, button: 0, detail: 1 })
    }
    return result
  }
}

function createElements() {
  const elements = new Map(POPUP_IDS.map(id => [id, new FakeElement(id)]))
  elements.get('recovery-feedback').hidden = true
  elements.get('recovery-retry').disabled = true
  elements.get('recovery-reset').disabled = true
  elements.get('connect').hidden = true
  elements.get('disconnect').hidden = true
  return elements
}

async function flush(rounds = 8) {
  for (let index = 0; index < rounds; index++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function createBackground(initial = {}) {
  const state = {
    connected: false,
    transport: 'none',
    origin: 'http://127.0.0.1:3080',
    active: [],
    pending: [],
    totalStored: 0,
    legacy: false,
    pairTransport: 'websocket',
    pairError: undefined,
    disconnectError: undefined,
    stateError: undefined,
    retryResponse: undefined,
    retryError: undefined,
    resetResponse: undefined,
    resetError: undefined,
    ...initial,
  }
  const handlers = new Map()
  handlers.set('status', () => {
    if (state.legacy) return { connected: state.connected, origin: state.origin }
    return {
      connected: state.connected,
      origin: state.origin,
      transport: state.transport,
      operations: {
        active: state.active.length,
        pendingDelivery: state.pending.length,
        total: state.active.length + state.pending.length,
      },
    }
  })
  if (!state.legacy) {
    handlers.set('DSH_RECOVERY_STATE', () => {
      if (state.stateError !== undefined) return { ok: false, error: state.stateError }
      return {
        ok: true,
        connected: state.connected,
        transport: state.transport,
        active: state.active.map(entry => ({ ...entry })),
        pendingDelivery: state.pending.map(entry => ({ ...entry })),
        totalStored: state.totalStored,
      }
    })
    handlers.set('DSH_RECOVERY_RETRY', message => {
      if (state.retryError !== undefined) return new Error(state.retryError)
      if (typeof state.retryResponse === 'function') return state.retryResponse(message)
      if (state.retryResponse !== undefined) return state.retryResponse
      return { ok: true, pending: state.pending.length }
    })
    handlers.set('DSH_RECOVERY_RESET_TAB', message => {
      if (state.resetError !== undefined) return new Error(state.resetError)
      if (typeof state.resetResponse === 'function') return state.resetResponse(message)
      if (state.resetResponse !== undefined) return state.resetResponse
      return { ok: true, tabId: message.tabId, released: 0, aborted: 0, debuggerDetached: false, warnings: [] }
    })
  }
  handlers.set('pairAuto', () => {
    if (state.pairError !== undefined) return { ok: false, error: state.pairError }
    state.connected = true
    state.transport = state.pairTransport
    return { ok: true, origin: state.origin }
  })
  handlers.set('disconnect', () => {
    if (state.disconnectError !== undefined) return { ok: false, error: state.disconnectError }
    state.connected = false
    state.transport = 'none'
    state.active = []
    state.pending = []
    state.totalStored = 0
    return { ok: true }
  })
  for (const type of ['DSH_NOTE_MODE', 'DSH_NOTE_LIST', 'DSH_NOTE_ALL', 'DSH_POI_MODE', 'DSH_POI_LIST', 'DSH_POI_ALL']) {
    handlers.set(type, () => ({ ok: true }))
  }
  return { state, handlers }
}

async function bootPopup({ background, activeTabs = [{ id: 42 }], tabsError } = {}) {
  const elements = createElements()
  const sent = []
  const tabsQueries = []
  let currentTabs = activeTabs
  let currentTabsError = tabsError
  let optionsOpened = 0
  let closed = 0
  const handlers = background?.handlers ?? new Map()

  const chrome = {
    runtime: {
      lastError: undefined,
      reloadCalls: [],
      reload() { this.reloadCalls.push(true) },
      sendMessage(message, callback) {
        sent.push(clone(message))
        const handler = handlers.get(message.type)
        queueMicrotask(() => {
          if (handler === undefined) {
            chrome.runtime.lastError = { message: 'The message port closed before a response was received.' }
            callback(undefined)
            chrome.runtime.lastError = undefined
            return
          }
          const response = handler(message)
          if (response instanceof Error) {
            chrome.runtime.lastError = { message: response.message }
            callback(undefined)
            chrome.runtime.lastError = undefined
            return
          }
          callback(response)
        })
      },
      openOptionsPage() { optionsOpened++ },
    },
    tabs: {
      async query(queryInfo) {
        tabsQueries.push(clone(queryInfo))
        if (currentTabsError !== undefined) throw currentTabsError
        return currentTabs.map(tab => ({ ...tab }))
      },
    },
  }

  const document = {
    title: '',
    querySelector(selector) {
      if (selector.startsWith('#')) return elements.get(selector.slice(1)) ?? null
      return null
    },
    querySelectorAll() { return [] },
    createElement(tag) { return new FakeElement(tag) },
    addEventListener() {},
  }
  const window = { close() { closed++ } }
  const sandbox = {
    document,
    window,
    chrome,
    location: { search: '' },
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    queueMicrotask,
  }
  vm.createContext(sandbox)
  vm.runInContext(POPUP_JS, sandbox, { filename: 'popup.js' })
  await flush()

  return {
    sent,
    tabsQueries,
    chrome,
    element: id => elements.get(id),
    get optionsOpened() { return optionsOpened },
    get closed() { return closed },
    countSent(type) { return sent.filter(message => message.type === type).length },
    setActiveTabs(tabs) { currentTabs = tabs },
    setTabsError(error) { currentTabsError = error },
  }
}

function guardUnhandled(t) {
  const seen = []
  const listener = reason => seen.push(reason)
  process.on('unhandledRejection', listener)
  t.after(() => process.off('unhandledRejection', listener))
  return {
    async check() {
      await flush()
      assert.deepEqual(seen, [])
    },
  }
}

test('popup.html adds an accessible Recovery section after the connection bar', () => {
  for (const id of ['recovery-panel', 'recovery-transport', 'recovery-active', 'recovery-pending', 'recovery-total', 'recovery-retry', 'recovery-reset', 'recovery-feedback']) {
    assert.match(POPUP_HTML, new RegExp('id="' + id + '"'), 'missing #' + id)
  }
  assert.match(POPUP_HTML, /id="recovery-panel"[^>]*aria-labelledby="recovery-title"/)
  assert.match(POPUP_HTML, /<h2 id="recovery-title">Recovery<\/h2>/)
  assert.match(POPUP_HTML, /id="recovery-retry"[^>]*type="button"[^>]*disabled[^>]*>Retry pending results</)
  assert.match(POPUP_HTML, /id="recovery-reset"[^>]*type="button"[^>]*disabled[^>]*>Reset active tab</)
  assert.match(POPUP_HTML, /id="recovery-restart"[^>]*type="button"[^>]*>Restart extension</)
  assert.match(POPUP_HTML, /id="recovery-feedback"[^>]*role="status"[^>]*hidden/)
  for (const label of ['Active operations', 'Pending results', 'Stored operations']) {
    assert.ok(POPUP_HTML.includes('<dt>' + label + '</dt>'), 'missing count label ' + label)
  }
  const connectionPanelStart = POPUP_HTML.indexOf('<main id="connection-panel">')
  const connectionBarStart = POPUP_HTML.indexOf('class="connection-bar"', connectionPanelStart)
  const connectionBarEnd = POPUP_HTML.indexOf('</section>', connectionBarStart)
  const recoveryStart = POPUP_HTML.indexOf('id="recovery-panel"')
  const connectionPanelEnd = POPUP_HTML.indexOf('</main>', connectionPanelStart)
  assert.ok(connectionPanelStart !== -1 && connectionBarStart !== -1 && recoveryStart !== -1)
  assert.ok(recoveryStart > connectionBarEnd, 'Recovery must follow the connection bar')
  assert.ok(recoveryStart < connectionPanelEnd, 'Recovery must stay inside #connection-panel')
})

test('popup.css styles Recovery and keeps the [hidden] rule', () => {
  assert.match(POPUP_CSS, /\.recovery-panel\s*\{/)
  assert.match(POPUP_CSS, /\.recovery-counts\s*\{/)
  assert.match(POPUP_CSS, /\.recovery-actions\s*\{/)
  assert.match(POPUP_CSS, /#recovery-feedback\[data-state="error"\]/)
  assert.match(POPUP_CSS, /#recovery-feedback\[data-state="ok"\]/)
  assert.match(POPUP_CSS, /max-width:/)
  assert.match(POPUP_CSS, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/)
})

test('popup.js wires exact recovery messages and preserves existing popup entry points', () => {
  assert.match(POPUP_JS, /type:\s*'status'/)
  for (const type of ['DSH_RECOVERY_STATE', 'DSH_RECOVERY_RETRY', 'DSH_RECOVERY_RESET_TAB']) {
    assert.ok(POPUP_JS.includes("type: '" + type + "'"), 'missing message ' + type)
  }
  assert.match(POPUP_JS, /chrome\.tabs\.query\(\{\s*active:\s*true,\s*currentWindow:\s*true\s*\}\)/)
  assert.match(POPUP_JS, /type:\s*'DSH_RECOVERY_RESET_TAB',\s*tabId/)
  assert.ok(POPUP_JS.includes('Connected via WebSocket'))
  assert.ok(POPUP_JS.includes('Connected via polling'))
  assert.ok(POPUP_JS.includes("'Released ' + released + ' operation(s)'"))
  assert.match(POPUP_JS, /type:\s*'pairAuto'/)
  assert.match(POPUP_JS, /type:\s*'disconnect'/)
  assert.match(POPUP_JS, /openOptionsPage\(\)/)
  for (const type of ['DSH_NOTE_MODE', 'DSH_NOTE_LIST', 'DSH_NOTE_ALL', 'DSH_POI_MODE', 'DSH_POI_LIST', 'DSH_POI_ALL', 'DSH_NOTE_EDITOR', 'DSH_POI_EDITOR']) {
    assert.ok(POPUP_JS.includes(type), 'missing legacy message ' + type)
  }
  for (const fn of ['initializeNoteEditor', 'initializeAllNotes', 'initializePoiEditor', 'initializeAllPois']) {
    assert.ok(POPUP_JS.includes('async function ' + fn), 'missing legacy initializer ' + fn)
  }
  assert.match(POPUP_JS, /if \(popupParams\.has\('noteToken'\)\) void initializeNoteEditor\(popupParams\)/)
  assert.match(POPUP_JS, /else if \(popupParams\.get\('allNotes'\) === '1'\) void initializeAllNotes\(\)/)
  assert.match(POPUP_JS, /else if \(popupParams\.has\('poiToken'\)\) void initializePoiEditor\(popupParams\)/)
  assert.match(POPUP_JS, /else if \(popupParams\.get\('allPois'\) === '1'\) void initializeAllPois\(\)/)
  assert.match(POPUP_JS, /else void initializeRecovery\(\)/)
  for (const id of ['note-mode', 'page-notes', 'all-notes', 'poi-mode', 'page-pois', 'all-pois', 'note-editor', 'poi-editor', 'all-notes-panel', 'all-pois-panel']) {
    assert.ok(POPUP_HTML.includes('id="' + id + '"'), 'missing legacy UI #' + id)
  }
})

test('popup.js passes node --check', () => {
  const result = spawnSync(process.execPath, ['--check', path.join(EXTENSION_DIR, 'popup.js')], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.stdout)
})

test('load: sends status + recovery state, queries the active tab, shows WebSocket transport and counts', async () => {
  const background = createBackground({
    connected: true,
    transport: 'websocket',
    active: [
      { operationId: 'op-active-1', method: 'page.navigate', tabId: 42, state: 'running', startedAt: 1 },
      { operationId: 'op-active-2', method: 'page.click', tabId: 42, state: 'queued', startedAt: 2 },
    ],
    pending: [{ operationId: 'op-pending-1', method: 'page.evaluate', state: 'completed', attempts: 2, lastError: 'timeout' }],
    totalStored: 7,
  })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  assert.deepEqual(popup.sent.map(message => message.type), ['status', 'DSH_RECOVERY_STATE'])
  assert.deepEqual(popup.tabsQueries, [{ active: true, currentWindow: true }])
  assert.equal(popup.element('status').textContent, 'Connected via WebSocket')
  assert.equal(popup.element('status').dataset.state, 'connected')
  assert.equal(popup.element('status').title, 'http://127.0.0.1:3080')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: WebSocket')
  assert.equal(popup.element('recovery-active').textContent, '2')
  assert.equal(popup.element('recovery-pending').textContent, '1')
  assert.equal(popup.element('recovery-total').textContent, '7')
  assert.equal(popup.element('recovery-retry').disabled, false)
  assert.equal(popup.element('recovery-reset').disabled, false)
  assert.equal(popup.element('recovery-feedback').hidden, true)
  assert.equal(popup.element('connect').hidden, true)
  assert.equal(popup.element('disconnect').hidden, false)
})

test('load: polling and disconnected states show the right transport', async () => {
  const polling = await bootPopup({ background: createBackground({ connected: true, transport: 'poll' }) })
  assert.equal(polling.element('status').textContent, 'Connected via polling')
  assert.equal(polling.element('recovery-transport').textContent, 'Transport: polling')
  assert.equal(polling.element('recovery-active').textContent, '0')
  assert.equal(polling.element('recovery-pending').textContent, '0')
  assert.equal(polling.element('recovery-total').textContent, '0')

  const offline = await bootPopup({ background: createBackground({ connected: false, transport: 'none' }) })
  assert.equal(offline.element('status').textContent, 'Not connected')
  assert.equal(offline.element('status').dataset.state, 'idle')
  assert.equal(offline.element('recovery-transport').textContent, 'Transport: none')
  assert.equal(offline.element('connect').hidden, false)
  assert.equal(offline.element('disconnect').hidden, true)
})

test('popup restart button reloads the extension directly without a recovery worker message', async () => {
  const background = createBackground({ connected: true, transport: 'websocket' })
  const popup = await bootPopup({ background })
  assert.equal(popup.element('recovery-restart').disabled, false)
  await popup.element('recovery-restart').click()
  assert.equal(popup.chrome.runtime.reloadCalls.length, 1)
  assert.equal(popup.countSent('DSH_RECOVERY_RESTART'), 0)
})

test('legacy background: old status shape works and missing recovery messages are reported clearly', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({ connected: true, legacy: true })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  assert.equal(popup.element('status').textContent, 'Connected to DSH Web')
  assert.equal(popup.element('status').dataset.state, 'connected')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: unavailable')
  assert.equal(popup.element('recovery-active').textContent, '—')
  assert.equal(popup.element('recovery-pending').textContent, '—')
  assert.equal(popup.element('recovery-total').textContent, '—')
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'error')
  assert.match(feedback.textContent, /^Recovery is unavailable:/)
  assert.match(feedback.textContent, /Reload the extension/)
  assert.equal(popup.element('recovery-retry').disabled, true)
  assert.equal(popup.element('recovery-reset').disabled, true)
  await guard.check()
})

test('legacy background: silent recovery response is treated as unavailable', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({ connected: true, legacy: true })
  background.handlers.set('DSH_RECOVERY_STATE', () => undefined)
  const popup = await bootPopup({ background })
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'error')
  assert.match(feedback.textContent, /^Recovery is unavailable:/)
  assert.match(feedback.textContent, /Recovery state is unavailable/)
  assert.equal(popup.element('recovery-retry').disabled, true)
  assert.equal(popup.element('recovery-reset').disabled, true)
  await guard.check()
})

test('recovery state error response is shown while status-derived transport and controls stay usable', async () => {
  const background = createBackground({ connected: true, transport: 'websocket', stateError: 'ledger unavailable' })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'error')
  assert.equal(feedback.textContent, 'Recovery state unavailable: ledger unavailable')
  assert.equal(popup.element('status').textContent, 'Connected via WebSocket')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: WebSocket')
  assert.equal(popup.element('recovery-active').textContent, '—')
  assert.equal(popup.element('recovery-pending').textContent, '—')
  assert.equal(popup.element('recovery-total').textContent, '—')
  assert.equal(popup.element('recovery-retry').disabled, false)
  assert.equal(popup.element('recovery-reset').disabled, false)
})

test('reset: sends the active tab id, reports released/aborted/warnings, refreshes state', async () => {
  const background = createBackground({
    connected: true,
    transport: 'websocket',
    active: [
      { operationId: 'op-1', method: 'page.navigate', tabId: 42, state: 'running', startedAt: 1 },
      { operationId: 'op-2', method: 'page.click', tabId: 42, state: 'queued', startedAt: 2 },
    ],
    pending: [{ operationId: 'op-3', method: 'page.evaluate', state: 'completed', attempts: 1 }],
    totalStored: 5,
    resetResponse: message => {
      background.state.active = []
      return { ok: true, tabId: message.tabId, released: 3, aborted: 2, debuggerDetached: true, warnings: ['detach delayed'] }
    },
  })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  assert.equal(popup.element('recovery-active').textContent, '2')
  await popup.element('recovery-reset').click()
  assert.deepEqual(popup.sent.filter(message => message.type === 'DSH_RECOVERY_RESET_TAB'), [{ type: 'DSH_RECOVERY_RESET_TAB', tabId: 42 }])
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'ok')
  assert.equal(feedback.textContent, 'Released 3 operation(s); aborted 2; debugger detached; 1 warning(s): detach delayed')
  assert.equal(popup.element('recovery-active').textContent, '0')
  assert.equal(popup.element('recovery-pending').textContent, '1')
  assert.equal(popup.element('recovery-total').textContent, '5')
  assert.equal(popup.element('recovery-reset').disabled, false)
  assert.equal(popup.element('recovery-retry').disabled, false)
  assert.equal(popup.countSent('DSH_RECOVERY_STATE'), 2)
  assert.equal(popup.countSent('status'), 2)
  assert.equal(popup.tabsQueries.length, 3)
  for (const query of popup.tabsQueries) assert.deepEqual(query, { active: true, currentWindow: true })
})

test('reset: tolerates minimal response shape and reports zero released', async () => {
  const background = createBackground({ connected: true, transport: 'poll', resetResponse: { ok: true } })
  const popup = await bootPopup({ background, activeTabs: [{ id: 7 }] })
  await popup.element('recovery-reset').click()
  assert.deepEqual(popup.sent.find(message => message.type === 'DSH_RECOVERY_RESET_TAB'), { type: 'DSH_RECOVERY_RESET_TAB', tabId: 7 })
  assert.equal(popup.element('recovery-feedback').textContent, 'Released 0 operation(s)')
  assert.equal(popup.element('recovery-feedback').dataset.state, 'ok')
  assert.equal(popup.element('recovery-feedback').hidden, false)
})

test('reset: accepts released/aborted arrays as counts', async () => {
  const background = createBackground({
    connected: true,
    transport: 'websocket',
    resetResponse: { ok: true, tabId: 9, released: ['op-1', 'op-2'], aborted: ['op-3'], debuggerDetached: false, warnings: [] },
  })
  const popup = await bootPopup({ background, activeTabs: [{ id: 9 }] })
  await popup.element('recovery-reset').click()
  assert.equal(popup.element('recovery-feedback').textContent, 'Released 2 operation(s); aborted 1')
})

test('reset: disabled when there is no active tab, including failed lookups and bad ids', async () => {
  const noTab = createBackground({ connected: true, transport: 'websocket' })
  const empty = await bootPopup({ background: noTab, activeTabs: [] })
  assert.equal(empty.element('recovery-reset').disabled, true)
  assert.equal(empty.element('recovery-reset').title, 'No active tab to reset')
  assert.equal(empty.element('recovery-retry').disabled, false)
  await empty.element('recovery-reset').click()
  assert.equal(empty.countSent('DSH_RECOVERY_RESET_TAB'), 0)

  const failed = await bootPopup({ background: createBackground({ connected: true, transport: 'websocket' }), tabsError: new Error('tabs unavailable') })
  assert.equal(failed.element('recovery-reset').disabled, true)
  assert.equal(failed.element('recovery-retry').disabled, false)
  assert.equal(failed.element('status').textContent, 'Connected via WebSocket')

  for (const id of [-1, '42', 1.5, null]) {
    const invalid = await bootPopup({ background: createBackground({ connected: true, transport: 'websocket' }), activeTabs: [{ id }] })
    assert.equal(invalid.element('recovery-reset').disabled, true, 'tab id ' + String(id))
  }
})

test('reset: rechecks the active tab and reports when it disappeared', async () => {
  const background = createBackground({ connected: true, transport: 'websocket', active: [], pending: [] })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  assert.equal(popup.element('recovery-reset').disabled, false)
  popup.setActiveTabs([])
  await popup.element('recovery-reset').click()
  assert.equal(popup.countSent('DSH_RECOVERY_RESET_TAB'), 0)
  assert.equal(popup.element('recovery-feedback').textContent, 'Reset failed: No active tab to reset')
  assert.equal(popup.element('recovery-feedback').dataset.state, 'error')
  assert.equal(popup.element('recovery-reset').disabled, true)
  assert.equal(popup.element('recovery-retry').disabled, false)
})

test('reset: error response shows failure feedback and re-enables controls', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({ connected: true, transport: 'websocket', resetResponse: { ok: false, error: 'tab is gone' } })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  await popup.element('recovery-reset').click()
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'error')
  assert.equal(feedback.textContent, 'Reset failed: tab is gone')
  assert.equal(popup.element('recovery-reset').disabled, false)
  assert.equal(popup.element('recovery-retry').disabled, false)
  await guard.check()
})

test('reset: transport rejection shows error feedback without an unhandled rejection', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({ connected: true, transport: 'websocket', resetError: 'Could not reach background' })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  await popup.element('recovery-reset').click()
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.textContent, 'Reset failed: Could not reach background')
  assert.equal(feedback.dataset.state, 'error')
  assert.equal(popup.element('recovery-reset').disabled, false)
  await guard.check()
})

test('retry: sends DSH_RECOVERY_RETRY, reports pending, refreshes state', async () => {
  const background = createBackground({
    connected: true,
    transport: 'websocket',
    pending: [
      { operationId: 'op-1', method: 'page.evaluate', state: 'completed', attempts: 3, lastError: '503' },
      { operationId: 'op-2', method: 'page.click', state: 'completed', attempts: 1 },
    ],
    totalStored: 2,
    retryResponse: () => {
      background.state.pending = []
      return { ok: true, pending: 2 }
    },
  })
  const popup = await bootPopup({ background })
  assert.equal(popup.element('recovery-pending').textContent, '2')
  await popup.element('recovery-retry').click()
  assert.deepEqual(popup.sent.filter(message => message.type === 'DSH_RECOVERY_RETRY'), [{ type: 'DSH_RECOVERY_RETRY' }])
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.hidden, false)
  assert.equal(feedback.dataset.state, 'ok')
  assert.equal(feedback.textContent, 'Retry requested for 2 pending result(s).')
  assert.equal(popup.element('recovery-pending').textContent, '0')
  assert.equal(popup.element('recovery-active').textContent, '0')
  assert.equal(popup.element('recovery-retry').disabled, false)
  assert.equal(popup.element('recovery-reset').disabled, false)
  assert.equal(popup.countSent('DSH_RECOVERY_STATE'), 2)
  assert.equal(popup.countSent('status'), 2)
})

test('retry: zero pending is reported plainly', async () => {
  const popup = await bootPopup({ background: createBackground({ connected: true, transport: 'websocket' }) })
  await popup.element('recovery-retry').click()
  assert.equal(popup.element('recovery-feedback').textContent, 'No pending results to retry.')
  assert.equal(popup.element('recovery-feedback').dataset.state, 'ok')
  assert.equal(popup.element('recovery-feedback').hidden, false)
})

test('retry: error response shows failure feedback and re-enables controls', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({
    connected: true,
    transport: 'websocket',
    pending: [{ operationId: 'op-1', method: 'page.click', state: 'completed', attempts: 1 }],
    totalStored: 1,
    retryResponse: { ok: false, error: 'outbox busy' },
  })
  const popup = await bootPopup({ background })
  await popup.element('recovery-retry').click()
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.textContent, 'Retry failed: outbox busy')
  assert.equal(feedback.dataset.state, 'error')
  assert.equal(feedback.hidden, false)
  assert.equal(popup.element('recovery-retry').disabled, false)
  assert.equal(popup.element('recovery-reset').disabled, false)
  assert.equal(popup.element('recovery-pending').textContent, '1')
  await guard.check()
})

test('retry: transport rejection shows error feedback without an unhandled rejection', async t => {
  const guard = guardUnhandled(t)
  const background = createBackground({ connected: true, transport: 'websocket', retryError: 'background unavailable' })
  const popup = await bootPopup({ background })
  await popup.element('recovery-retry').click()
  const feedback = popup.element('recovery-feedback')
  assert.equal(feedback.textContent, 'Retry failed: background unavailable')
  assert.equal(feedback.dataset.state, 'error')
  assert.equal(popup.element('recovery-retry').disabled, false)
  await guard.check()
})

test('connect and disconnect preserve old behavior and refresh transport and counts', async () => {
  const background = createBackground({ connected: false, transport: 'none', pairTransport: 'websocket' })
  const popup = await bootPopup({ background, activeTabs: [{ id: 42 }] })
  assert.equal(popup.element('status').textContent, 'Not connected')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: none')
  assert.equal(popup.element('connect').hidden, false)
  assert.equal(popup.element('disconnect').hidden, true)
  await popup.element('connect').click()
  assert.equal(popup.element('status').textContent, 'Connected via WebSocket')
  assert.equal(popup.element('status').title, 'http://127.0.0.1:3080')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: WebSocket')
  assert.equal(popup.element('connect').hidden, true)
  assert.equal(popup.element('disconnect').hidden, false)
  assert.equal(popup.countSent('pairAuto'), 1)
  assert.equal(popup.countSent('status'), 2)
  assert.equal(popup.countSent('DSH_RECOVERY_STATE'), 2)
  await popup.element('disconnect').click()
  assert.equal(popup.element('status').textContent, 'Disconnected')
  assert.equal(popup.element('status').dataset.state, 'idle')
  assert.equal(popup.element('recovery-transport').textContent, 'Transport: none')
  assert.equal(popup.element('connect').hidden, false)
  assert.equal(popup.element('disconnect').hidden, true)
  assert.equal(popup.countSent('disconnect'), 1)
  assert.equal(popup.countSent('status'), 3)
  assert.equal(popup.countSent('DSH_RECOVERY_STATE'), 3)
  assert.equal(popup.tabsQueries.length, 3)
  for (const query of popup.tabsQueries) assert.deepEqual(query, { active: true, currentWindow: true })
})

test('connect failure keeps the existing error behavior', async () => {
  const background = createBackground({ connected: false, transport: 'none', pairError: 'Save the pairing code from DSH Web in extension Settings' })
  const popup = await bootPopup({ background })
  await popup.element('connect').click()
  assert.equal(popup.element('status').textContent, 'Save the pairing code from DSH Web in extension Settings')
  assert.equal(popup.element('status').dataset.state, 'error')
  assert.equal(popup.element('connect').hidden, false)
  assert.equal(popup.element('connect').disabled, false)
  assert.equal(popup.countSent('status'), 1)
})

test('existing note, POI, and settings controls still send their messages', async () => {
  const cases = [
    ['note-mode', { type: 'DSH_NOTE_MODE', action: 'open' }, 'notes-feedback'],
    ['page-notes', { type: 'DSH_NOTE_LIST', action: 'open' }, 'notes-feedback'],
    ['all-notes', { type: 'DSH_NOTE_ALL', action: 'open' }, 'notes-feedback'],
    ['poi-mode', { type: 'DSH_POI_MODE', action: 'open' }, 'poi-feedback'],
    ['page-pois', { type: 'DSH_POI_LIST', action: 'open' }, 'poi-feedback'],
    ['all-pois', { type: 'DSH_POI_ALL', action: 'open' }, 'poi-feedback'],
  ]
  for (const [id, expected, feedbackId] of cases) {
    const popup = await bootPopup({ background: createBackground({ connected: false, transport: 'none' }) })
    const before = popup.sent.length
    await popup.element(id).click()
    assert.deepEqual(popup.sent.slice(before), [expected], id)
    assert.equal(popup.closed, 1, id)
    assert.equal(popup.element(feedbackId).hidden, true, id)
  }
  const popup = await bootPopup({ background: createBackground({}) })
  await popup.element('settings').click()
  assert.equal(popup.optionsOpened, 1)
})
