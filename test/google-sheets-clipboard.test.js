import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { frameGoogleSheetsPayload } from '../extension/google-sheets-page.js'

class FakeInput {
  constructor() {
    this.id = 't-name-box'
    this.value = 'A1'
    this.isConnected = true
    this.disabled = false
    this.readOnly = false
    this.attributes = {}
  }
  getClientRects() { return [{ width: 100, height: 20 }] }
  getAttribute(name) { return this.attributes[name] ?? null }
}

class FakeTextArea {}

function installEnvironment() {
  const listeners = new Map()
  const listenerKey = (type, capture) => type + ':' + (capture ? 'capture' : 'bubble')
  const resolveCapture = options => options === true || options?.capture === true
  const window = {
    top: null,
    addEventListener(type, handler, options) {
      const key = listenerKey(type, resolveCapture(options))
      if (!listeners.has(key)) listeners.set(key, new Set())
      listeners.get(key).add(handler)
    },
    removeEventListener(type, handler, options) {
      listeners.get(listenerKey(type, resolveCapture(options)))?.delete(handler)
    },
  }
  window.top = window
  const nameBox = new FakeInput()
  const active = {
    id: 'waffle-rich-text-editor',
    offsetWidth: 0,
    textContent: '',
    isContentEditable: false,
    localName: 'div',
    getAttribute: () => null,
  }
  const location = {
    origin: 'https://docs.google.com',
    pathname: '/spreadsheets/d/abc123/edit',
    href: 'https://docs.google.com/spreadsheets/d/abc123/edit',
  }
  const activeTabs = [{ textContent: 'Summary' }]
  const document = {
    activeElement: active,
    title: 'Test sheet - Google Sheets',
    getElementById(id) { return id === 't-name-box' ? nameBox : null },
    querySelector() { return null },
    querySelectorAll(selector) {
      if (selector === '.docs-sheet-active-tab .docs-sheet-tab-name') return activeTabs
      return []
    },
    hasFocus() { return true },
  }
  const getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
  const globals = {
    window,
    location,
    document,
    getComputedStyle,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
  }
  const saved = new Map()
  for (const [key, value] of Object.entries(globals)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    listeners,
    listenerCount(type, phase) { return listeners.get(type + ':' + phase)?.size ?? 0 },
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
    },
  }
}

function dispatchEvent(environment, type, { types = [], text = '', files = [], defaultPrevented = false } = {}) {
  let stopped = false
  let immediateStopped = false
  const event = {
    type,
    defaultPrevented,
    preventDefault() { event.defaultPrevented = true },
    stopPropagation() { stopped = true },
    stopImmediatePropagation() { stopped = true; immediateStopped = true },
    clipboardData: {
      types,
      items: types.map(itemType => ({ type: itemType })),
      files,
      getData(format) { return format === 'text/plain' ? text : '' },
    },
  }
  const runListeners = phase => {
    for (const handler of [...(environment.listeners.get(type + ':' + phase) ?? [])]) {
      handler(event)
      if (immediateStopped) break
    }
  }
  runListeners('capture')
  if (!stopped) runListeners('bubble')
  return event
}

describe('Google Sheets clipboard event probe', () => {
  it('captures copy, cut, and paste event formats and text length without returning content', async () => {
    const environment = installEnvironment()
    try {
      const state = await frameGoogleSheetsPayload('state')
      assert.equal(state.recognized, true)
      assert.deepEqual(await frameGoogleSheetsPayload('arm-clipboard'), { armed: true })
      assert.deepEqual([...environment.listeners.keys()].sort(), ['copy:bubble', 'cut:bubble', 'paste:bubble'])
      assert.equal(environment.listenerCount('paste', 'capture'), 0)

      dispatchEvent(environment, 'copy', {
        types: ['text/plain', 'text/html', 'application/x-vnd.google-docs-internal-clip-id'],
        text: 'alpha\tbeta',
      })
      dispatchEvent(environment, 'cut', {
        types: ['text/plain', 'application/x-vnd.google-spreadsheet-compact-table+json'],
        text: 'gamma',
      })
      dispatchEvent(environment, 'paste', { types: [], text: '', defaultPrevented: false })

      const probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.armed, true)
      assert.deepEqual(probe.events, [
        {
          type: 'copy',
          types: ['text/plain', 'text/html', 'application/x-vnd.google-docs-internal-clip-id'],
          textLength: 'alpha\tbeta'.length,
          fileCount: 0,
          defaultPrevented: false,
        },
        {
          type: 'cut',
          types: ['text/plain', 'application/x-vnd.google-spreadsheet-compact-table+json'],
          textLength: 'gamma'.length,
          fileCount: 0,
          defaultPrevented: false,
        },
        {
          type: 'paste',
          types: [],
          textLength: 0,
          fileCount: 0,
          defaultPrevented: false,
        },
      ])
      assert.ok(!JSON.stringify(probe).includes('alpha'), 'clipboard text is not returned')
      assert.ok(!JSON.stringify(probe).includes('gamma'), 'cut text is not returned')
    } finally {
      environment.restore()
    }
  })

  it('clears listeners and replaces both passive and guard handlers on re-arm', async () => {
    const environment = installEnvironment()
    try {
      await frameGoogleSheetsPayload('arm-clipboard')
      await frameGoogleSheetsPayload('arm-clipboard')
      for (const handlers of environment.listeners.values()) assert.equal(handlers.size, 1)
      assert.equal(environment.listenerCount('paste', 'capture'), 0)

      await frameGoogleSheetsPayload('arm-clipboard', true)
      assert.equal(environment.listenerCount('paste', 'capture'), 1)
      assert.equal(environment.listenerCount('paste', 'bubble'), 1)

      await frameGoogleSheetsPayload('arm-clipboard')
      assert.equal(environment.listenerCount('paste', 'capture'), 0)
      assert.equal(environment.listenerCount('paste', 'bubble'), 1)

      dispatchEvent(environment, 'copy', { types: ['text/plain'], text: 'x' })
      const first = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(first.events.length, 1)

      assert.deepEqual(await frameGoogleSheetsPayload('clear-clipboard-probe'), { cleared: true })
      for (const handlers of environment.listeners.values()) assert.equal(handlers.size, 0)
      const cleared = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(cleared.armed, false)
      assert.deepEqual(cleared.events, [])
    } finally {
      environment.restore()
    }
  })

  it('blocks entirely empty pastes in capture phase while allowing text, internal, and file pastes', async () => {
    const environment = installEnvironment()
    try {
      await frameGoogleSheetsPayload('arm-clipboard', true)
      assert.equal(environment.listenerCount('paste', 'capture'), 1)
      assert.equal(environment.listenerCount('paste', 'bubble'), 1)

      const empty = dispatchEvent(environment, 'paste', { types: [], text: '' })
      assert.equal(empty.defaultPrevented, true)
      let probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.deepEqual(probe.events, [
        { type: 'paste', types: [], textLength: 0, fileCount: 0, defaultPrevented: true },
      ])

      const text = dispatchEvent(environment, 'paste', { types: ['text/plain'], text: 'x' })
      assert.equal(text.defaultPrevented, false)
      probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.events.length, 2)
      assert.deepEqual(probe.events[1], {
        type: 'paste', types: ['text/plain'], textLength: 1, fileCount: 0, defaultPrevented: false,
      })

      const internal = dispatchEvent(environment, 'paste', {
        types: ['application/x-vnd.google-docs-internal-clip-id'], text: '',
      })
      assert.equal(internal.defaultPrevented, false)
      probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.events.length, 3)
      assert.deepEqual(probe.events[2].types, ['application/x-vnd.google-docs-internal-clip-id'])

      const emptyTextWithFormat = dispatchEvent(environment, 'paste', { types: ['text/plain'], text: '' })
      assert.equal(emptyTextWithFormat.defaultPrevented, false)
      probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.events.length, 4)
      assert.equal(probe.events[3].textLength, 0)

      const file = dispatchEvent(environment, 'paste', { types: ['Files'], text: '', files: [{ name: 'a.png' }] })
      assert.equal(file.defaultPrevented, false)
      probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.events.length, 5)
      assert.equal(probe.events[4].fileCount, 1)

      const fileWithoutTypes = dispatchEvent(environment, 'paste', { types: [], text: '', files: [{ name: 'a.png' }] })
      assert.equal(fileWithoutTypes.defaultPrevented, false)
      probe = await frameGoogleSheetsPayload('read-clipboard-probe')
      assert.equal(probe.events.length, 6)
      assert.equal(probe.events[5].fileCount, 1)
    } finally {
      environment.restore()
    }
  })
})
