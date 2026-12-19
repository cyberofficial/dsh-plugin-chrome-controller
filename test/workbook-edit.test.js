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
    getAttribute: name => (name === 'aria-expanded' ? 'false' : null),
  }
}

function makePayload({
  editing = false,
  activeControl = 'grid',
  gridMissing = false,
  gridDisconnected = false,
  gridFocusThrows = false,
  gridFocusNoop = false,
  editingAfterFocus = false,
} = {}) {
  const calls = { nameBoxBlur: 0, gridFocus: 0 }
  let editingState = editing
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
    getAttribute(name) { return name === 'aria-expanded' ? 'false' : null }
    focus() { active = this }
    blur() {
      if (this === nameBox) calls.nameBoxBlur += 1
      if (active === this) active = null
    }
  }
  class FakeTextArea extends FakeInput {}
  const nameBox = new FakeInput()
  const ribbonInput = {
    id: 'NumberFormatNew-input',
    tagName: 'INPUT',
    isConnected: true,
    isContentEditable: false,
    getClientRects: () => [{ width: 120, height: 20 }],
    getAttribute: name => (name === 'aria-expanded' ? 'false' : null),
  }
  const formula = {
    id: 'formulaBarTextDivId_textElement',
    isConnected: true,
    isContentEditable: true,
    textContent: 'Finance Reconciliation',
    getClientRects: () => [{ width: 1147, height: 18 }],
    contains: () => false,
    getAttribute: name => (name === 'aria-expanded' ? 'false' : null),
    focus() {},
  }
  const grid = {
    id: 'gridKeyboardContentEditable_textElement',
    isConnected: !gridDisconnected,
    isContentEditable: true,
    offsetWidth: 0,
    textContent: '',
    getClientRects: () => [{ width: 1, height: 1 }],
    getAttribute: name => name === 'role' ? 'textbox' : null,
    focus() {
      calls.gridFocus += 1
      if (gridFocusThrows) throw new Error('focus blocked')
      if (gridFocusNoop) return
      active = this
      if (editingAfterFocus) editingState = true
    },
  }
  let active = activeControl === 'ribbon' ? ribbonInput : activeControl === 'nameBox' ? nameBox : grid
  const document = {
    activeElement: null,
    hasFocus: () => true,
    querySelector(selector) {
      if (selector === '#FormulaBar-NameBox-input') return nameBox
      if (selector === '#formulaBarTextDivId_textElement') return formula
      if (selector === '#gridKeyboardContentEditable_textElement') return gridMissing ? null : grid
      if (selector === '#m_excelWebRenderer_ewaCtl_m_workbookContextJson') {
        return { value: JSON.stringify({ ActiveSheetName: PANEL }) }
      }
      if (selector === '#m_excelWebRenderer_ewaCtl_okboxButton') return makeButton(!editingState)
      if (selector === '#m_excelWebRenderer_ewaCtl_cancelboxButton') return makeButton(!editingState)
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
  payload.calls = calls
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

  it('surfaces aria-expanded and active element id from the real payload', () => {
    const state = makePayload()('inspect')
    assert.equal(state.ariaExpanded, 'false')
    assert.equal(state.activeElementId, 'gridKeyboardContentEditable_textElement')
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

describe('workbook focus-grid recovery action', () => {
  it('moves focus from a retained Name Box to the grid keyboard sink', () => {
    const payload = makePayload({ activeControl: 'nameBox' })
    const state = payload('focus-grid')
    assert.equal(state.error, undefined)
    assert.equal(state.focused, false)
    assert.equal(state.activeElementId, 'gridKeyboardContentEditable_textElement')
    assert.equal(state.editing, false)
    assert.equal(payload.calls.nameBoxBlur, 1)
    assert.equal(payload.calls.gridFocus, 1)
  })

  it('refuses to move focus while a cell edit is active', () => {
    const state = makePayload({ editing: true })('focus-grid')
    assert.match(String(state.error), /cell edit is active/u)
  })

  it('reports an unavailable grid focus target when the grid is missing', () => {
    const payload = makePayload({ activeControl: 'nameBox', gridMissing: true })
    const state = payload('focus-grid')
    assert.match(String(state.error), /grid keyboard focus target is unavailable/u)
    assert.equal(state.activeElementId, null)
    assert.equal(state.focused, false)
    assert.equal(payload.calls.nameBoxBlur, 1)
  })

  it('reports an unavailable grid focus target when the grid is disconnected', () => {
    const payload = makePayload({ activeControl: 'nameBox', gridDisconnected: true })
    const state = payload('focus-grid')
    assert.match(String(state.error), /grid keyboard focus target is unavailable/u)
    assert.equal(state.activeElementId, null)
    assert.equal(state.focused, false)
    assert.equal(payload.calls.gridFocus, 0)
  })

  it('reports a grid focus exception and leaves focus off the grid', () => {
    const payload = makePayload({ activeControl: 'nameBox', gridFocusThrows: true })
    const state = payload('focus-grid')
    assert.match(String(state.error), /grid keyboard focus could not be restored: focus blocked/u)
    assert.equal(state.activeElementId, null)
    assert.equal(state.focused, false)
    assert.equal(payload.calls.gridFocus, 1)
  })

  it('reports when focusing the grid is a no-op and focus does not land on the grid', () => {
    const payload = makePayload({ activeControl: 'nameBox', gridFocusNoop: true })
    const state = payload('focus-grid')
    assert.equal(state.error, 'The Excel grid keyboard focus could not be restored')
    assert.equal(state.activeElementId, null)
    assert.equal(state.focused, false)
  })

  it('reports a cell edit that becomes active immediately after grid focus', () => {
    const payload = makePayload({ activeControl: 'nameBox', editingAfterFocus: true })
    const state = payload('focus-grid')
    assert.match(String(state.error), /workbook grid cannot be focused while a cell edit is active/u)
    assert.match(String(state.error), /editable-control-focus/u)
    assert.equal(state.editing, true)
    assert.equal(state.activeElementId, 'gridKeyboardContentEditable_textElement')
    assert.equal(state.focused, false)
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

// --- Issue #51: retained Name Box focus recovery, bounded retry, readback fallback ---

function extractWorkbookFunction(name) {
  const re = /(async )?function ([A-Za-z0-9_]+)\([\s\S]*?\r?\n\}\r?\n/gu
  let match
  while ((match = re.exec(source)) !== null) {
    if (match[2] === name) return match[0]
  }
  assert.fail(name + ' is present in background.js')
}

const WB_FN_NAMES = [
  'isRecord',
  'normalizeExcelAddress',
  'sameExcelSheetName',
  'workbookEditReadbackMatches',
  'excelWorkbookStateDiagnostics',
  'excelWorkbookDiagnosticsSummary',
  'excelFocusedNameBoxCommitted',
  'excelNameBoxFocusRetained',
  'workbookSelectionConfirmedResult',
  'isWorkbookSelectionRecoverable',
  'evaluateWorkbookReadback',
  'selectWorkbookCellWithRetry',
  'settleWorkbookNavigation',
]

const WB_PARAM_NAMES = [
  'runInFrame',
  'dispatchBrowserOperation',
  'delay',
  'frameWorkbookNavigationPayload',
  'EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS',
  'EXCEL_NAVIGATION_POLL_MS',
  'EXCEL_FOCUS_RETAINED_COMMIT_SAMPLES',
  'EXCEL_BLUR_RECOVERY_DELAY_MS',
]

function compileWorkbookHarness(stubs) {
  const overrides = stubs || {}
  const body = WB_FN_NAMES.map(extractWorkbookFunction).join('\n')
    + '\nreturn { settleWorkbookNavigation, selectWorkbookCellWithRetry, excelFocusedNameBoxCommitted, excelNameBoxFocusRetained, isWorkbookSelectionRecoverable, evaluateWorkbookReadback, excelWorkbookStateDiagnostics, workbookEditReadbackMatches };'
  const factory = new Function(...WB_PARAM_NAMES, body)
  const shortDelay = ms => new Promise(resolve => setTimeout(resolve, Math.min(Number(ms) || 0, 5)))
  const defaults = {
    runInFrame: async () => ({}),
    dispatchBrowserOperation: async () => ({ confirmed: true }),
    delay: shortDelay,
    frameWorkbookNavigationPayload: function frameWorkbookNavigationPayload() {},
    EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS: 1500,
    EXCEL_NAVIGATION_POLL_MS: 100,
    EXCEL_FOCUS_RETAINED_COMMIT_SAMPLES: 2,
    EXCEL_BLUR_RECOVERY_DELAY_MS: 150,
  }
  const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
  const args = WB_PARAM_NAMES.map(name => (has(overrides, name) ? overrides[name] : defaults[name]))
  return factory(...args)
}

const WB_SHEET = 'Sheet1'
function wbState(overrides) {
  return {
    recognized: true,
    provider: 'excel-online',
    activeSheetName: WB_SHEET,
    nameBoxReady: true,
    focused: false,
    editing: false,
    address: 'C56',
    formulaText: '42',
    ariaExpanded: 'false',
    selectionStart: 3,
    selectionEnd: 3,
    selectionRangeAvailable: true,
    activeElementId: 'gridKeyboardContentEditable_textElement',
    selectionBounds: null,
    ...(overrides || {}),
  }
}
const cellAddr = { address: 'C56', normalized: 'C56', anchor: 'C56', anchorCol: 3, anchorRow: 56 }
const rangeAddr = { address: 'A5:C5', normalized: 'A5:C5', anchor: 'A5', anchorCol: 1, anchorRow: 5 }
const d10Addr = { address: 'D10', normalized: 'D10', anchor: 'D10', anchorCol: 4, anchorRow: 10 }
// Excel CurrentVisibleSelection row/col bounds for C56 and the post-edit active cell J4.
const GRID_C56 = { colLeft: 3, rowTop: 56, colRight: 3, rowBottom: 56, activeCol: 3, activeRow: 56 }
const GRID_J4 = { colLeft: 10, rowTop: 4, colRight: 10, rowBottom: 4, activeCol: 10, activeRow: 4 }
const abortSignal = () => new AbortController().signal

describe('issue #51 retained Name Box focus helpers', () => {
  it('detects a committed Go To with focus retained, full selection, and collapsed popup', () => {
    const h = compileWorkbookHarness()
    const retained = wbState({ focused: true, address: 'C56', selectionStart: 0, selectionEnd: 3, ariaExpanded: 'false', activeElementId: 'FormulaBar-NameBox-input' })
    assert.equal(h.excelFocusedNameBoxCommitted(retained, 'C56'), true)
    const rangeRetained = wbState({ focused: true, address: 'A5', selectionStart: 0, selectionEnd: 2, ariaExpanded: 'false' })
    assert.equal(h.excelFocusedNameBoxCommitted(rangeRetained, 'A5'), true)
    assert.equal(h.excelFocusedNameBoxCommitted(wbState({ focused: false }), 'C56'), false)
    assert.equal(h.excelFocusedNameBoxCommitted(retained, 'D99'), false)
    assert.equal(h.excelFocusedNameBoxCommitted(wbState({ focused: true, editing: true, selectionStart: 0, selectionEnd: 3 }), 'C56'), false)
    assert.equal(h.excelFocusedNameBoxCommitted(wbState({ focused: true, ariaExpanded: 'true', selectionStart: 0, selectionEnd: 3 }), 'C56'), false)
    assert.equal(h.excelFocusedNameBoxCommitted(wbState({ focused: true, selectionStart: 3, selectionEnd: 3, ariaExpanded: 'false' }), 'C56'), false)
    assert.equal(h.excelFocusedNameBoxCommitted(wbState({ focused: true, nameBoxReady: false, selectionStart: 0, selectionEnd: 3 }), 'C56'), false)
  })

  it('detects recoverable results via flags or diagnostics inference', () => {
    const h = compileWorkbookHarness()
    assert.equal(h.isWorkbookSelectionRecoverable({ confirmed: true }, 'C56'), false)
    assert.equal(h.isWorkbookSelectionRecoverable({ confirmed: false, recoverable: true }, 'C56'), true)
    assert.equal(h.isWorkbookSelectionRecoverable({ confirmed: false, focusRetained: true }, 'C56'), true)
    const inferred = { confirmed: false, diagnostics: { focused: true, address: 'C56' }, selection: { address: 'C56' } }
    assert.equal(h.isWorkbookSelectionRecoverable(inferred, 'C56'), true)
    const wrong = { confirmed: false, diagnostics: { focused: true, address: 'D99' } }
    assert.equal(h.isWorkbookSelectionRecoverable(wrong, 'C56'), false)
    // A range navigation reports its top-left anchor in the Name Box.
    const rangeInferred = { confirmed: false, diagnostics: { focused: true, address: 'A5' }, selection: { address: 'A5' } }
    assert.equal(h.isWorkbookSelectionRecoverable(rangeInferred, 'A5:C5'), true)
    const rangeWrong = { confirmed: false, diagnostics: { focused: true, address: 'B9' } }
    assert.equal(h.isWorkbookSelectionRecoverable(rangeWrong, 'A5:C5'), false)
    assert.equal(h.isWorkbookSelectionRecoverable({ confirmed: false, diagnostics: { focused: false } }, 'C56'), false)
    assert.equal(h.isWorkbookSelectionRecoverable(null, 'C56'), false)
  })
})

describe('settleWorkbookNavigation focus recovery', () => {
  function settleHarness(opts) {
    const o = opts || {}
    const calls = []
    let inspectIdx = 0
    // settle only inspects after Enter; the unsafe post-Enter blur shortcut was removed.
    // states: array returned per inspect (clamped to last); stateFn: (idx)=>state; else preState.
    const runInFrame = async (tabId, frameId, func, args) => {
      const action = Array.isArray(args) ? args[0] : undefined
      calls.push(action)
      if (action === 'inspect') {
        const i = inspectIdx++
        if (typeof o.stateFn === 'function') return o.stateFn(i)
        if (Array.isArray(o.states)) return o.states[Math.min(i, o.states.length - 1)]
        return o.preState
      }
      return {}
    }
    const h = compileWorkbookHarness({
      runInFrame,
      EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS: o.timeout || 1500,
      EXCEL_FOCUS_RETAINED_COMMIT_SAMPLES: o.commitSamples || 2,
    })
    return { h, calls, blurCount: () => calls.filter(a => a === 'blur').length }
  }

  it('confirms a normal unfocused stable selection, including a range anchor', async () => {
    const state = wbState({ focused: false, address: 'A5', activeElementId: 'gridKeyboardContentEditable_textElement' })
    const { h, calls, blurCount } = settleHarness({ preState: state })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, rangeAddr, abortSignal())
    assert.equal(res.confirmed, true)
    assert.equal(res.confirmationSignal, 'stable-name-box-address-after-enter')
    assert.equal(res.selection.address, 'A5')
    assert.equal(res.selection.range, 'A5:C5')
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })

  it('confirms retained focus via the commit signal without blurring', async () => {
    const retained = wbState({ focused: true, address: 'C56', selectionStart: 0, selectionEnd: 3, ariaExpanded: 'false', activeElementId: 'FormulaBar-NameBox-input' })
    const { h, calls, blurCount } = settleHarness({ preState: retained })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, true)
    assert.equal(res.confirmationSignal, 'name-box-focused-commit')
    assert.equal(res.selection.address, 'C56')
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })

  it('never blur-confirms a lost-Enter typed address; it times out recoverable without blurring', async () => {
    // Enter was not processed: caret at end, popup open, focus retained, address
    // still the target. Blur + persisted text is not proof the grid selection
    // moved, so settle must not blur or confirm; it times out unconfirmed and
    // recoverable so the edit-layer bounded re-dispatch re-enters before typing.
    const retained = wbState({ focused: true, address: 'C56', selectionStart: 3, selectionEnd: 3, ariaExpanded: 'true', activeElementId: 'FormulaBar-NameBox-input' })
    const { h, calls, blurCount } = settleHarness({ preState: retained, timeout: 90 })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.equal(res.confirmationSignal, 'name-box-readback-unconfirmed')
    assert.equal(res.focusRetained, true)
    assert.equal(res.recoverable, true)
    assert.equal(res.selection.address, 'C56')
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })

  it('does not stable-confirm persisted text when the real grid selection is another cell', async () => {
    // Lost Enter: the box keeps the typed target and focus moves to the grid, but
    // authoritative Excel selection bounds stay on the old/active cell (J4), not
    // D10. The unfocused 3-sample path must NOT confirm this wrong-cell state.
    const focusedLost = wbState({ focused: true, address: 'D10', selectionStart: 3, selectionEnd: 3, ariaExpanded: 'true', activeElementId: 'FormulaBar-NameBox-input', selectionBounds: GRID_J4 })
    const unfocusedPersist = wbState({ focused: false, address: 'D10', selectionStart: 0, selectionEnd: 3, ariaExpanded: 'false', activeElementId: 'gridKeyboardContentEditable_textElement', selectionBounds: GRID_J4 })
    const { h, calls, blurCount } = settleHarness({ states: [focusedLost, focusedLost, unfocusedPersist], timeout: 120 })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, d10Addr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.equal(res.confirmationSignal, 'name-box-readback-unconfirmed')
    assert.equal(res.selection.address, 'D10')
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })

  it('confirms the unfocused stable path when grid bounds match the anchor', async () => {
    const state = wbState({ focused: false, address: 'C56', activeElementId: 'gridKeyboardContentEditable_textElement', selectionBounds: GRID_C56 })
    const { h } = settleHarness({ preState: state })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, true)
    assert.equal(res.confirmationSignal, 'stable-name-box-address-after-enter')
    assert.equal(res.selection.address, 'C56')
  })

  it('requires consecutive stable samples; an intervening reset restarts the count', async () => {
    // tests-seat: non-consecutive stable samples must not confirm. Every third
    // poll is a non-matching state hitting the else reset, so 3 consecutive
    // unfocused matches never occur before the deadline.
    const stable = wbState({ focused: false, address: 'C56', activeElementId: 'gridKeyboardContentEditable_textElement' })
    const reset = wbState({ focused: false, address: 'ZZ9', activeElementId: 'gridKeyboardContentEditable_textElement' })
    const stateFn = i => (i % 3 === 2 ? reset : stable)
    const { h } = settleHarness({ stateFn, timeout: 130 })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.equal(res.confirmationSignal, 'name-box-readback-unconfirmed')
  })

  it('returns a sheet-change reason without recovery', async () => {
    const changed = wbState({ activeSheetName: 'OtherSheet' })
    const { h, calls, blurCount } = settleHarness({ preState: changed })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.match(res.reason, /active sheet changed/u)
    assert.equal(res.focusRetained, false)
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })

  it('returns a frame-lost reason when the frame stops responding', async () => {
    const { h } = settleHarness({ preState: { recognized: false } })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.match(res.reason, /frame stopped responding/u)
  })

  it('times out with diagnostics and no recovery when the address never matches', async () => {
    const wrong = wbState({ focused: true, address: 'ZZ9', selectionStart: 3, selectionEnd: 3, ariaExpanded: 'true', activeElementId: 'FormulaBar-NameBox-input' })
    const { h, calls, blurCount } = settleHarness({ preState: wrong, timeout: 70 })
    const res = await h.settleWorkbookNavigation(7, 13, WB_SHEET, cellAddr, abortSignal())
    assert.equal(res.confirmed, false)
    assert.equal(res.focusRetained, false)
    assert.equal(res.recoverable, false)
    assert.match(res.reason, /did not expose a stable name-box selection/u)
    assert.ok(res.diagnostics, 'diagnostics are returned')
    assert.equal(res.diagnostics.focused, true)
    assert.equal(res.diagnostics.address, 'ZZ9')
    assert.equal(res.diagnostics.activeElementId, 'FormulaBar-NameBox-input')
    assert.equal(calls.includes('blur'), false)
    assert.equal(blurCount(), 0)
  })
})

describe('selectWorkbookCellWithRetry bounded selection retry', () => {
  function retryHarness(opts) {
    const o = opts || {}
    const dispatchCalls = []
    const blurCalls = []
    let dispatchCount = 0
    const dispatchBrowserOperation = async (method, params) => {
      dispatchCalls.push({ method, params })
      dispatchCount += 1
      return dispatchCount === 1 ? o.first : o.second
    }
    const runInFrame = async (tabId, frameId, func, args) => {
      const action = Array.isArray(args) ? args[0] : undefined
      if (action === 'blur') {
        blurCalls.push(args)
        if (o.blurError) throw new Error('blur failed')
        return {}
      }
      return {}
    }
    const h = compileWorkbookHarness({ dispatchBrowserOperation, runInFrame })
    return { h, dispatchCalls, blurCalls }
  }
  const failedNav = { confirmed: false, focusRetained: true, recoverable: true, reason: 'unconfirmed', selection: { address: 'C56', sheetName: WB_SHEET }, diagnostics: { focused: true, address: 'C56' } }
  const confirmedNav = { confirmed: true, selection: { address: 'C56', sheetName: WB_SHEET }, confirmationSignal: 'name-box-focused-commit' }

  it('retries once after retained focus and returns the confirmed selection', async () => {
    const { h, dispatchCalls, blurCalls } = retryHarness({ first: failedNav, second: confirmedNav })
    const res = await h.selectWorkbookCellWithRetry(7, 13, 'C56', WB_SHEET, abortSignal(), {})
    assert.equal(res.confirmed, true)
    assert.equal(res.confirmationSignal, 'name-box-focused-commit')
    assert.equal(dispatchCalls.length, 2)
    assert.equal(dispatchCalls[0].method, 'page.workbookNavigate')
    assert.equal(dispatchCalls[1].method, 'page.workbookNavigate')
    assert.equal(blurCalls.length, 1)
    assert.equal(blurCalls[0][0], 'blur')
  })

  it('does not retry when the first selection confirms', async () => {
    const { h, dispatchCalls, blurCalls } = retryHarness({ first: confirmedNav, second: confirmedNav })
    const res = await h.selectWorkbookCellWithRetry(7, 13, 'C56', WB_SHEET, abortSignal(), {})
    assert.equal(res.confirmed, true)
    assert.equal(dispatchCalls.length, 1)
    assert.equal(blurCalls.length, 0)
  })

  it('stops after one retry when recovery still fails', async () => {
    const { h, dispatchCalls, blurCalls } = retryHarness({ first: failedNav, second: failedNav })
    const res = await h.selectWorkbookCellWithRetry(7, 13, 'C56', WB_SHEET, abortSignal(), {})
    assert.equal(res.confirmed, false)
    assert.equal(dispatchCalls.length, 2)
    assert.equal(blurCalls.length, 1)
  })

  it('ignores a best-effort blur failure during retry', async () => {
    const { h, dispatchCalls } = retryHarness({ first: failedNav, second: confirmedNav, blurError: true })
    const res = await h.selectWorkbookCellWithRetry(7, 13, 'C56', WB_SHEET, abortSignal(), {})
    assert.equal(res.confirmed, true)
    assert.equal(dispatchCalls.length, 2)
  })
})

describe('evaluateWorkbookReadback for committed edits', () => {
  const evalRb = (h, overrides, addr, retainedOnly = true) => h.evaluateWorkbookReadback(wbState(overrides), WB_SHEET, addr || 'C56', retainedOnly === true)

  it('builds a readback from the retained committed signal with matching grid bounds', () => {
    const h = compileWorkbookHarness()
    const fb = evalRb(h, { focused: true, address: 'C56', ariaExpanded: 'false', selectionStart: 0, selectionEnd: 3, formulaText: '686.3', editing: false, selectionBounds: GRID_C56 })
    assert.equal(fb.readbackReason, null)
    assert.ok(fb.readback)
    assert.equal(fb.readback.text, '686.3')
    assert.equal(fb.readback.address, 'C56')
    assert.equal(fb.readback.editing, false)
    assert.equal(h.workbookEditReadbackMatches('686.30', fb.readback.text), true)
  })

  it('accepts the strong retained signal when grid bounds are unavailable (Sheets/older)', () => {
    const h = compileWorkbookHarness()
    const fb = evalRb(h, { focused: true, address: 'C56', ariaExpanded: 'false', selectionStart: 0, selectionEnd: 3, formulaText: '42', editing: false, selectionBounds: null })
    assert.equal(fb.readbackReason, null)
    assert.ok(fb.readback)
  })

  it('rejects an ambiguous retained state even when formula text matches', () => {
    const h = compileWorkbookHarness()
    // Popup open + caret at end = no committed signal (lost/unsubmitted Enter),
    // and formulaText can be the active/next cell value. A value match is not trust.
    const fb = evalRb(h, { focused: true, address: 'C56', ariaExpanded: 'true', selectionStart: 3, selectionEnd: 3, formulaText: 'DSH test 123', editing: false, selectionBounds: null })
    assert.equal(fb.readback, null)
    assert.equal(fb.readbackReason, 'selection-unconfirmed')
  })

  it('rejects a wrong/next-cell read with a coincidentally matching value', () => {
    const h = compileWorkbookHarness()
    // Name Box anchor C56 persisted, but the real grid selection is J4; the active
    // cell text happens to equal the requested value. Value match is not trust.
    const fb = evalRb(h, { focused: false, address: 'C56', formulaText: '42', editing: false, selectionBounds: GRID_J4 })
    assert.equal(fb.readback, null)
    assert.equal(fb.readbackReason, 'selection-unconfirmed')
  })

  it('refuses a readback when the name box address is a different cell', () => {
    const h = compileWorkbookHarness()
    const fb = evalRb(h, { focused: false, address: 'C57', formulaText: '42', selectionBounds: null })
    assert.equal(fb.readback, null)
    assert.equal(fb.readbackReason, 'selection-unconfirmed')
  })

  it('reports sheet, frame, edit-active, not-ready, and null-read reasons', () => {
    const h = compileWorkbookHarness()
    assert.equal(evalRb(h, { activeSheetName: 'OtherSheet' }).readbackReason, 'sheet-changed')
    assert.equal(h.evaluateWorkbookReadback(null, WB_SHEET, 'C56', cellAddr).readbackReason, 'frame-unavailable')
    assert.equal(h.evaluateWorkbookReadback({ recognized: false }, WB_SHEET, 'C56', cellAddr).readbackReason, 'frame-unavailable')
    // Lost write Enter: the cell is still in edit mode with the uncommitted buffer.
    assert.equal(evalRb(h, { editing: true, focused: false, formulaText: 'new value' }).readbackReason, 'edit-active')
    // Stale/hidden name box: its address is not a trustworthy anchor.
    assert.equal(evalRb(h, { nameBoxReady: false, focused: true }).readbackReason, 'selection-unconfirmed')
    // Committed-looking state but the formula editor read is null: unavailable, not an empty clear.
    assert.equal(evalRb(h, { focused: true, ariaExpanded: 'false', selectionStart: 0, selectionEnd: 3, formulaText: null, selectionBounds: GRID_C56 }).readbackReason, 'readback-unavailable')
  })

  it('never verifies a null/undefined readback, but verifies a genuine empty-cell read', () => {
    const h = compileWorkbookHarness()
    assert.equal(h.workbookEditReadbackMatches('', null), false)
    assert.equal(h.workbookEditReadbackMatches('', undefined), false)
    assert.equal(h.workbookEditReadbackMatches('', ''), true)
    assert.equal(h.workbookEditReadbackMatches('42', '42'), true)
  })
})

