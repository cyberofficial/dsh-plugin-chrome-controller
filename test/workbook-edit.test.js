import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const payloadMatch = /function frameWorkbookNavigationPayload\([\s\S]*?\r?\n\}\r?\n/u.exec(source)
assert.ok(payloadMatch, 'frameWorkbookNavigationPayload is present in background.js')

const PANEL = 'Balance Summary'

function makeButton(disabled) {
  return {
    isConnected: true,
    getClientRects: () => [{ width: 20, height: 20 }],
    classList: { contains: name => disabled && name === 'button-disabled' },
    matches: () => false,
    getAttribute: () => null,
  }
}

function makePayload({ editing = false, activeControl = 'grid' } = {}) {
  class FakeInput {
    constructor() {
      this.value = 'A1'
      this.isConnected = true
      this.disabled = false
      this.readOnly = false
      this.selectionStart = 0
      this.selectionEnd = 2
    }

    getClientRects() { return [{ width: 120, height: 20 }] }
    getAttribute() { return null }
    focus() { active = this }
  }
  class FakeTextArea extends FakeInput {}
  const nameBox = new FakeInput()
  const ribbonInput = {
    id: 'NumberFormatNew-input',
    tagName: 'INPUT',
    isConnected: true,
    isContentEditable: false,
    getClientRects: () => [{ width: 120, height: 20 }],
    getAttribute: () => null,
  }
  const formula = {
    id: 'formulaBarTextDivId_textElement',
    isConnected: true,
    isContentEditable: true,
    textContent: 'Finance Reconciliation',
    getClientRects: () => [{ width: 1147, height: 18 }],
    contains: () => false,
    getAttribute: () => null,
    focus() {},
  }
  const grid = {
    id: 'gridKeyboardContentEditable_textElement',
    isConnected: true,
    isContentEditable: true,
    offsetWidth: 0,
    textContent: '',
    getClientRects: () => [{ width: 1, height: 1 }],
    getAttribute: name => name === 'role' ? 'textbox' : null,
  }
  let active = activeControl === 'ribbon' ? ribbonInput : grid
  const document = {
    activeElement: null,
    hasFocus: () => true,
    querySelector(selector) {
      if (selector === '#FormulaBar-NameBox-input') return nameBox
      if (selector === '#formulaBarTextDivId_textElement') return formula
      if (selector === '#m_excelWebRenderer_ewaCtl_m_workbookContextJson') {
        return { value: JSON.stringify({ ActiveSheetName: PANEL }) }
      }
      if (selector === '#m_excelWebRenderer_ewaCtl_okboxButton') return makeButton(!editing)
      if (selector === '#m_excelWebRenderer_ewaCtl_cancelboxButton') return makeButton(!editing)
      return null
    },
  }
  Object.defineProperty(document, 'activeElement', { get() { return active } })
  const window = { top: {} }
  const location = { origin: 'https://excel.officeapps.live.com', pathname: '/xlviewerinternal.aspx' }
  const payload = new Function('window', 'location', 'document', 'HTMLInputElement', 'HTMLTextAreaElement', 'getComputedStyle',
    payloadMatch[0] + '\nreturn frameWorkbookNavigationPayload')(window, location, document, FakeInput, FakeTextArea, () => ({
    display: 'block', visibility: 'visible', opacity: '1',
  }))
  return payload
}

describe('workbook edit state detection', () => {
  it('does not treat the idle offscreen Excel grid keyboard sink as a cell edit', () => {
    const state = makePayload()('inspect')
    assert.equal(state.editing, false)
    assert.equal(state.editGuard, null)
    assert.equal(state.activeSheetName, PANEL)
    assert.equal(state.formulaText, 'Finance Reconciliation')
  })

  it('treats enabled edit controls as an active edit', () => {
    const state = makePayload({ editing: true })('inspect')
    assert.equal(state.editing, true)
    assert.equal(state.editGuard, 'editable-control-focus')
  })

  it('does not treat a ribbon input such as the number-format box as a cell edit', () => {
    const state = makePayload({ activeControl: 'ribbon' })('inspect')
    assert.equal(state.editing, false)
    assert.equal(state.editGuard, null)
  })

  it('compares numeric readbacks by value and text exactly', () => {
    const match = /function workbookEditReadbackMatches\(requested, actual\) \{[\s\S]*?\r?\n\}\r?\n/u.exec(source)
    assert.ok(match, 'workbookEditReadbackMatches is present in background.js')
    const matches = new Function(match[0] + '\nreturn workbookEditReadbackMatches')()
    assert.equal(matches('686.30', '686.3'), true)
    assert.equal(matches('-501.72', '-501.72'), true)
    assert.equal(matches('DSH test 123', 'DSH test 123'), true)
    assert.equal(matches('686.30', '686.31'), false)
    assert.equal(matches('DSH test 123', 'DSH test 123TEST'), false)
  })
})

describe('dsh_browser_workbook_edit', () => {
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_edit') }
  }

  const reply = { tabId: 7, frameId: 13, address: 'B2', sheetName: PANEL, committed: true, verified: true }
  const exec = () => ({ agent: {}, signal: new AbortController().signal })

  it('forwards a single cell edit to the extension', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({ tabId: 7, frameId: 13, address: 'B2', value: '=SUM(A1:A3)' }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.workbookEdit')
      assert.deepEqual(command.params, { tabId: 7, frameId: 13, address: 'B2', value: '=SUM(A1:A3)' })
      assert.deepEqual(await pending, reply)
    } finally {
      await dispose(context)
    }
  })

  it('forwards the discard flag and expected sheet', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({
        tabId: 7, frameId: 13, address: 'B2', value: '42', sheetName: PANEL, discardExistingEdit: true,
      }, exec())
      const command = await answer()
      assert.deepEqual(command.params, {
        tabId: 7, frameId: 13, address: 'B2', value: '42', sheetName: PANEL, discardExistingEdit: true,
      })
      await pending
    } finally {
      await dispose(context)
    }
  })

  it('rejects a range, a missing value, and a non-boolean discard flag before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ tabId: 7, address: 'A1:B2', value: 'x' }, exec()), /address must be a single A1 cell/u)
      await assert.rejects(tool.execute({ tabId: 7, address: 'A1' }, exec()), /Missing browser argument: value/u)
      await assert.rejects(tool.execute({ tabId: 7, address: 'A1', value: 'x', discardExistingEdit: 'yes' }, exec()), /Invalid browser argument: discardExistingEdit/u)
    } finally {
      await dispose(context)
    }
  })
})
