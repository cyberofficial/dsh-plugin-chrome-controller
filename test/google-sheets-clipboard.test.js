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
  const window = {
    top: null,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(handler)
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler)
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
    restore() {
      for (const [key, descriptor] of saved) {
        if (descriptor === undefined) delete globalThis[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
    },
  }
}

function dispatchEvent(environment, type, { types = [], text = '', defaultPrevented = true } = {}) {
  const event = {
    type,
    defaultPrevented,
    clipboardData: {
      types,
      items: types.map(itemType => ({ type: itemType })),
      getData(format) { return format === 'text/plain' ? text : '' },
    },
  }
  for (const handler of [...(environment.listeners.get(type) ?? [])]) handler(event)
}

describe('Google Sheets clipboard event probe', () => {
  it('captures copy, cut, and paste event formats and text length without returning content', async () => {
    const environment = installEnvironment()
    try {
      const state = await frameGoogleSheetsPayload('state')
      assert.equal(state.recognized, true)
      assert.deepEqual(await frameGoogleSheetsPayload('arm-clipboard'), { armed: true })
      assert.deepEqual([...environment.listeners.keys()].sort(), ['copy', 'cut', 'paste'])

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
          defaultPrevented: true,
        },
        {
          type: 'cut',
          types: ['text/plain', 'application/x-vnd.google-spreadsheet-compact-table+json'],
          textLength: 'gamma'.length,
          defaultPrevented: true,
        },
        {
          type: 'paste',
          types: [],
          textLength: 0,
          defaultPrevented: false,
        },
      ])
      assert.ok(!JSON.stringify(probe).includes('alpha'), 'clipboard text is not returned')
      assert.ok(!JSON.stringify(probe).includes('gamma'), 'cut text is not returned')
    } finally {
      environment.restore()
    }
  })

  it('clears listeners on clear and replaces previous listeners when re-armed', async () => {
    const environment = installEnvironment()
    try {
      await frameGoogleSheetsPayload('arm-clipboard')
      await frameGoogleSheetsPayload('arm-clipboard')
      for (const handlers of environment.listeners.values()) assert.equal(handlers.size, 1)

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
})
