import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'
import { frameGoogleSheetsFillPayload, frameWorkbookFillPayload } from '../extension/workbook-fill-page.js'
import {
  EXCEL_FILL_TARGET_INSET_PX,
  WORKBOOK_FILL_DOWN_WINDOW_ROWS,
  changedFillCells,
  excelFillTargetPoint,
  extractFillMatrix,
  fillAddressForRect,
  fillMatricesEqual,
  fillMatrixHasData,
  fillRangeForChanges,
  normalizeFillMatrix,
  parseWorkbookFillAddress,
  workbookFillParamProblem,
  workbookFillPlan,
} from '../extension/workbook-fill.js'

const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const googlePageSource = await readFile(new URL('../extension/workbook-fill-page.js', import.meta.url), 'utf8')
const excelPageSource = googlePageSource

describe('spreadsheet fill validation and planning helpers', () => {
  it('parses A1 cells and ranges and formats addresses', () => {
    assert.deepEqual(parseWorkbookFillAddress('a1'), {
      startRow: 1, startColumn: 1, endRow: 1, endColumn: 1, rowCount: 1, columnCount: 1,
      isRange: false, normalized: 'A1', anchor: 'A1',
    })
    const range = parseWorkbookFillAddress('$B$2:D5')
    assert.equal(range.normalized, 'B2:D5')
    assert.equal(range.rowCount, 4)
    assert.equal(range.columnCount, 3)
    assert.equal(range.isRange, true)
    assert.equal(range.anchor, 'B2')
    assert.equal(parseWorkbookFillAddress('A0'), null)
    assert.equal(parseWorkbookFillAddress('A1:B'), null)
    assert.equal(parseWorkbookFillAddress('A1!B2'), null)
    assert.equal(parseWorkbookFillAddress('XFE1'), null)
    assert.equal(parseWorkbookFillAddress('A1048577'), null)
    assert.equal(fillAddressForRect({ startRow: 1, startColumn: 1, endRow: 1, endColumn: 1 }), 'A1')
    assert.equal(fillAddressForRect({ startRow: 1, startColumn: 1, endRow: 3, endColumn: 2 }), 'A1:B3')
  })

  it('validates source, destination, action, series mode, overwrite, ids, sheet names, and limits', () => {
    const base = { provider: 'excel-online', source: 'A1:A2', destination: 'A6', tabId: 7 }
    assert.equal(workbookFillParamProblem(base), null)
    assert.equal(workbookFillParamProblem({ ...base, provider: 'google-sheets' }), null)
    assert.equal(workbookFillParamProblem({ ...base, action: 'drag', seriesMode: 'copy' }), null)
    assert.equal(workbookFillParamProblem({ ...base, seriesMode: 'series', overwrite: true }), null)
    assert.equal(workbookFillParamProblem({ ...base, action: 'fill_down', destination: undefined }), null)
    assert.equal(workbookFillParamProblem({ ...base, action: 'fill_down', destination: undefined, provider: 'google-sheets' }), null)
    assert.equal(workbookFillParamProblem({ ...base, frameId: 22, sheetName: 'x'.repeat(31) }), null)
    assert.equal(workbookFillParamProblem({ ...base, provider: 'google-sheets', sheetName: 'x'.repeat(100) }), null)

    assert.match(workbookFillParamProblem({ ...base, provider: 'microsoft' }), /provider/u)
    assert.match(workbookFillParamProblem({ ...base, action: 'fill' }), /action/u)
    assert.match(workbookFillParamProblem({ ...base, source: undefined }), /source/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'A1:A' }), /source/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'A1:A2000' }), /at most 1020 rows/u)
    assert.match(workbookFillParamProblem({ ...base, destination: undefined }), /destination/u)
    assert.match(workbookFillParamProblem({ ...base, destination: 'A6:B7' }), /destination must be a single/u)
    assert.match(workbookFillParamProblem({ ...base, destination: 'A1' }), /destination must extend source/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'C1:D1', destination: 'B1' }), /destination must extend source/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'A1:B2', destination: 'A6' }), /destination must extend source/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'A1', destination: 'A2000' }), /resulting fill range must be at most 1020 rows/u)
    assert.match(workbookFillParamProblem({ ...base, source: 'A1:ZZ10', destination: 'ZZ100' }), /fill cell limit/u)
    assert.match(workbookFillParamProblem({ ...base, action: 'fill_down', destination: 'A6' }), /destination applies only to action drag/u)
    assert.match(workbookFillParamProblem({ ...base, action: 'fill_down', destination: undefined, source: 'A1048576' }), /last sheet row/u)
    assert.match(workbookFillParamProblem({ ...base, seriesMode: 'flash' }), /seriesMode/u)
    assert.match(workbookFillParamProblem({ ...base, provider: 'google-sheets', seriesMode: 'copy' }), /Excel Online drag fills/u)
    assert.match(workbookFillParamProblem({ ...base, action: 'fill_down', destination: undefined, seriesMode: 'series' }), /action drag/u)
    assert.match(workbookFillParamProblem({ ...base, overwrite: 'yes' }), /overwrite/u)
    assert.match(workbookFillParamProblem({ ...base, tabId: 0 }), /tabId/u)
    assert.match(workbookFillParamProblem({ ...base, frameId: -1 }), /frameId/u)
    assert.match(workbookFillParamProblem({ ...base, provider: 'google-sheets', sheetName: 'x'.repeat(101) }), /sheetName/u)
    assert.match(workbookFillParamProblem({ ...base, sheetName: 'x'.repeat(32) }), /sheetName/u)
  })

  it('plans drag-down, drag-right, and fill-down ranges', () => {
    const down = workbookFillPlan({ provider: 'google-sheets', source: 'A1:A2', destination: 'A6', tabId: 7 })
    assert.equal(down.action, 'drag')
    assert.equal(down.direction, 'down')
    assert.equal(down.resultRange, 'A1:A6')
    assert.deepEqual(down.resultRect, { startRow: 1, startColumn: 1, endRow: 6, endColumn: 1 })
    assert.equal(down.destinationRange, 'A6')
    assert.deepEqual(down.destinationRect, { startRow: 3, startColumn: 1, endRow: 6, endColumn: 1 })
    assert.deepEqual(down.tempRect, { startRow: 5, startColumn: 1, endRow: 6, endColumn: 1 })
    assert.equal(down.tempRange, 'A5:A6')

    const right = workbookFillPlan({ provider: 'excel-online', source: 'A1:B1', destination: 'D1', seriesMode: 'series', tabId: 7 })
    assert.equal(right.direction, 'right')
    assert.equal(right.resultRange, 'A1:D1')
    assert.deepEqual(right.destinationRect, { startRow: 1, startColumn: 3, endRow: 1, endColumn: 4 })
    assert.equal(right.tempRange, 'C1:D1')
    assert.equal(right.seriesMode, 'series')

    const fillDown = workbookFillPlan({ provider: 'google-sheets', action: 'fill_down', source: 'A1:A2', tabId: 7 })
    assert.equal(fillDown.windowRange, 'A1:A202')
    assert.equal(fillDown.windowRect.endRow, 2 + WORKBOOK_FILL_DOWN_WINDOW_ROWS)
    assert.equal(fillDown.destinationRange, undefined)

    const wideDown = workbookFillPlan({ provider: 'excel-online', action: 'fill_down', source: 'A1:B2', tabId: 7 })
    assert.equal(wideDown.windowRange, 'A1:B202')
    assert.throws(() => workbookFillPlan({ provider: 'google-sheets', source: 'A1', destination: 'A2', seriesMode: 'copy', tabId: 7 }), /Google Sheets has no post-fill options/u)
  })

  it('aims Excel targets inside the final destination cell', () => {
    assert.deepEqual(excelFillTargetPoint({ x: 107, y: 206 }, 'down'), { x: 107, y: 206 - EXCEL_FILL_TARGET_INSET_PX })
    assert.deepEqual(excelFillTargetPoint({ x: 107, y: 206 }, 'right'), { x: 107 - EXCEL_FILL_TARGET_INSET_PX, y: 206 })
  })

  it('extracts, compares, and diffs verification matrices', () => {
    const matrix = [['1', '2'], ['3', '4'], ['5', '6']]
    assert.deepEqual(extractFillMatrix(matrix, { startRow: 1, startColumn: 1, endRow: 3, endColumn: 2 },
      { startRow: 2, startColumn: 2, endRow: 3, endColumn: 2 }), [['4'], ['6']])
    assert.equal(fillMatricesEqual([['a'], ['b']], [['a'], ['b']]), true)
    assert.equal(fillMatricesEqual([['a']], [['b']]), false)
    assert.equal(fillMatrixHasData([[''], ['']]), false)
    assert.equal(fillMatrixHasData([[''], ['x']]), true)
    const windowRect = { startRow: 1, startColumn: 1, endRow: 4, endColumn: 1 }
    const sourceRect = { startRow: 1, startColumn: 1, endRow: 2, endColumn: 1 }
    const pre = [['1'], ['2'], [''], ['']]
    const post = [['1'], ['2'], ['3'], ['4']]
    const changes = changedFillCells(pre, post, windowRect, sourceRect)
    assert.deepEqual(changes, [{ row: 3, column: 1 }, { row: 4, column: 1 }])
    assert.deepEqual(fillRangeForChanges(sourceRect, changes), { startRow: 1, startColumn: 1, endRow: 4, endColumn: 1 })
    assert.equal(fillRangeForChanges(sourceRect, []), null)
    assert.deepEqual(normalizeFillMatrix([['a', 'b']], { startRow: 1, startColumn: 1, endRow: 2, endColumn: 2 }), [['a', 'b'], ['', '']])
  })
})

function fakeEl(rect, options = {}) {
  const className = options.className ?? ''
  const element = {
    isConnected: options.connected !== false,
    tagName: options.tagName ?? 'DIV',
    className,
    textContent: options.textContent ?? '',
    style: {
      display: options.display ?? 'block',
      visibility: options.visibility ?? 'visible',
      opacity: options.opacity ?? '1',
      cursor: options.cursor ?? '',
    },
    classList: { contains: name => className.split(/\s+/u).includes(name) },
    getBoundingClientRect() { return { ...rect } },
    getClientRects() { return options.connected === false ? [] : [{ ...rect }] },
    getAttribute() { return null },
    querySelector() { return null },
    contains(child) { return child === element },
  }
  return element
}

function fakeGoogleTab(name, options = {}) {
  const rect = options.rect ?? { x: 100, y: 850, width: 90, height: 35 }
  const label = { textContent: name }
  const tab = {
    isConnected: true,
    classList: { contains: cls => cls === 'docs-sheet-active-tab' && options.active === true },
    getBoundingClientRect() { return { ...rect } },
    getClientRects() { return [{ ...rect }] },
    querySelector(selector) { return selector === '.docs-sheet-tab-name' ? label : null },
    contains(child) { return child === tab || child === label },
  }
  return tab
}

function withGlobals(overrides, run) {
  const keys = Object.keys(overrides)
  const saved = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const key of keys) Object.defineProperty(globalThis, key, { value: overrides[key], configurable: true, writable: true })
  try {
    return run()
  } finally {
    for (const key of keys) {
      const descriptor = saved.get(key)
      if (descriptor === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  }
}

function makeGoogleFillEnv(options = {}) {
  const cover = options.noHandle === true
    ? null
    : fakeEl(options.coverRect ?? { x: 142, y: 181, width: 8, height: 8 },
      { className: 'autofill-cover', cursor: 'crosshair', tagName: 'DIV' })
  const visual = options.noHandle === true
    ? null
    : fakeEl(options.visualRect ?? { x: 143, y: 183, width: 10, height: 10 },
      { className: 'autofill-handle', tagName: 'DIV' })
  const tabs = options.tabs ?? []
  const hitElement = options.hitElement !== undefined ? options.hitElement : cover
  const document = {
    documentElement: { dir: options.dir ?? '' },
    body: {},
    querySelector(selector) {
      if (selector === '.autofill-cover') return cover
      if (selector === '.autofill-handle') return visual
      return null
    },
    querySelectorAll(selector) { return selector === '.docs-sheet-tab' ? tabs : [] },
    elementFromPoint() { return hitElement },
  }
  const window = { top: null, innerWidth: 1920, innerHeight: 877 }
  window.top = window
  const location = { origin: 'https://docs.google.com', pathname: '/spreadsheets/d/abc/edit' }
  const getComputedStyle = element => ({
    display: element?.style?.display ?? 'block',
    visibility: element?.style?.visibility ?? 'visible',
    opacity: element?.style?.opacity ?? '1',
    direction: options.direction ?? 'ltr',
    cursor: element?.style?.cursor ?? '',
  })
  return { window, location, document, getComputedStyle }
}

describe('Google Sheets fill-handle page payload', () => {
  it('reports the fill-handle cover, visual handle, center, and hit test', () => {
    const env = makeGoogleFillEnv()
    const payload = withGlobals(env, () => frameGoogleSheetsFillPayload('handle'))
    assert.equal(payload.recognized, true)
    assert.deepEqual(payload.cover, { x: 142, y: 181, width: 8, height: 8 })
    assert.deepEqual(payload.visual, { x: 143, y: 183, width: 10, height: 10 })
    assert.deepEqual(payload.center, { x: 146, y: 185 })
    assert.equal(payload.viewport.width, 1920)
    assert.equal(payload.direction, 'ltr')
    assert.equal(payload.hit.isHandle, true)
    assert.equal(payload.hit.className, 'autofill-cover')
    assert.equal(payload.hit.cursor, 'crosshair')
  })

  it('handles a missing handle, a non-handle hit, RTL, and sheet tabs', () => {
    const missing = withGlobals(makeGoogleFillEnv({ noHandle: true, hitElement: null }), () => frameGoogleSheetsFillPayload('handle'))
    assert.equal(missing.cover, null)
    assert.equal(missing.center, null)
    assert.equal(missing.hit, null)
    const other = fakeEl({ x: 0, y: 0, width: 10, height: 10 }, { className: 'grid' })
    const wrongHit = withGlobals(makeGoogleFillEnv({ hitElement: other }), () => frameGoogleSheetsFillPayload('handle'))
    assert.equal(wrongHit.hit.isHandle, false)
    const rtl = withGlobals(makeGoogleFillEnv({ dir: 'rtl' }), () => frameGoogleSheetsFillPayload('handle'))
    assert.equal(rtl.direction, 'rtl')

    const sheet1 = fakeGoogleTab('Sheet1', { active: true, rect: { x: 100, y: 850, width: 90, height: 35 } })
    const sheet2 = fakeGoogleTab('Sheet2', { rect: { x: 190, y: 850, width: 90, height: 35 } })
    const tabsEnv = makeGoogleFillEnv({ tabs: [sheet1, sheet2], hitElement: sheet2 })
    const tabs = withGlobals(tabsEnv, () => frameGoogleSheetsFillPayload('sheet-tab', { sheetName: 'Sheet2' }))
    assert.equal(tabs.tabs.length, 2)
    assert.equal(tabs.tabs[0].active, true)
    assert.equal(tabs.match.name, 'Sheet2')
    assert.equal(tabs.match.active, false)
    assert.equal(tabs.match.hit, true)
    assert.deepEqual(tabs.match.center, { x: 235, y: 867.5 })
  })
})

function fakeExcelAnchor(name, options = {}) {
  const rect = options.rect ?? { x: 96, y: 822, width: 60, height: 32 }
  const anchor = {
    isConnected: true,
    getAttribute(attribute) {
      if (attribute === 'aria-label') return 'Worksheet ' + name
      if (attribute === 'aria-selected') return options.active === true ? 'true' : 'false'
      return null
    },
    getBoundingClientRect() { return { ...rect } },
    getClientRects() { return [{ ...rect }] },
    contains(child) { return child === anchor },
  }
  return anchor
}

function makeExcelFillEnv(options = {}) {
  const handle = options.noHandle === true
    ? null
    : fakeEl(options.handleRect ?? { x: 104, y: 203, width: 6, height: 6 },
      { className: 'ewr-selection-fillhandle-after-fluent', cursor: 'crosshair', tagName: 'DIV' })
  const anchors = options.anchors ?? [fakeExcelAnchor('Sheet2', { active: true })]
  const selectedTab = options.selectedTab !== undefined
    ? options.selectedTab
    : anchors.find(anchor => anchor.getAttribute('aria-selected') === 'true') ?? null
  const button = options.button ?? fakeEl({ x: 108, y: 317, width: 44, height: 28 }, { textContent: 'Auto Fill Options', tagName: 'BUTTON' })
  const items = options.items ?? [
    fakeEl({ x: 108, y: 350, width: 122, height: 32 }, { textContent: 'Copy Cells', tagName: 'BUTTON' }),
    fakeEl({ x: 108, y: 382, width: 122, height: 32 }, { textContent: 'Fill Series', tagName: 'BUTTON' }),
    fakeEl({ x: 108, y: 414, width: 122, height: 32 }, { textContent: 'Flash Fill', tagName: 'BUTTON' }),
  ]
  const menu = options.menu === false ? null : { querySelectorAll: selector => selector === '[role="menuitem"]' ? items : [] }
  if (options.buttonHiddenByAncestor === true && button !== null) {
    button.parentElement = fakeEl({ x: 0, y: 0, width: 100, height: 100 }, { visibility: 'hidden', opacity: '0' })
  }
  if (options.menuHiddenLayerAncestor === true && menu !== null) {
    menu.parentElement = fakeEl({ x: 0, y: 0, width: 1920, height: 877 }, { visibility: 'hidden', opacity: '1' })
  }
  const selectors = {
    '.ewr-selection-fillhandle-after-fluent': handle,
    '[aria-label^="Worksheet "][aria-selected="true"]': selectedTab,
    '#DragRecoveryUI-Floatie': button,
    '#Floatie-DragRecoveryUI-FloatieDropdown': menu,
    '#m_excelWebRenderer_ewaCtl_m_workbookContextJson': { value: options.contextValue ?? JSON.stringify({ ActiveSheetName: 'Sheet1' }) },
  }
  const document = {
    documentElement: { dir: options.dir ?? '' },
    body: {},
    querySelector(selector) { return Object.prototype.hasOwnProperty.call(selectors, selector) ? selectors[selector] : null },
    querySelectorAll(selector) { return selector === '[aria-label^="Worksheet "]' ? anchors : [] },
    elementFromPoint(x, y) {
      if (typeof options.elementFromPoint === 'function') return options.elementFromPoint(x, y)
      return handle ?? selectedTab ?? null
    },
  }
  const window = { innerWidth: 1920, innerHeight: 877 }
  const getComputedStyle = element => ({
    display: element?.style?.display ?? 'block',
    visibility: element?.style?.visibility ?? 'visible',
    opacity: element?.style?.opacity ?? '1',
    direction: options.direction ?? 'ltr',
    cursor: element?.style?.cursor ?? '',
  })
  return { window, document, getComputedStyle, elements: { handle, anchors, button, items, menu } }
}

describe('Excel Online fill-handle and popup page payload', () => {
  it('reports the handle geometry, hit test, and live selected sheet tab', () => {
    const env = makeExcelFillEnv()
    const payload = withGlobals(env, () => frameWorkbookFillPayload('handle'))
    assert.equal(payload.recognized, true)
    assert.deepEqual(payload.handle, { x: 104, y: 203, width: 6, height: 6 })
    assert.deepEqual(payload.center, { x: 107, y: 206 })
    assert.equal(payload.viewport.width, 1920)
    assert.equal(payload.direction, 'ltr')
    assert.equal(payload.hit.isHandle, true)
    assert.equal(payload.hit.cursor, 'crosshair')
    assert.equal(payload.activeSheetName, 'Sheet2', 'selected tab wins over the stale workbook context')
    const fallback = makeExcelFillEnv({ selectedTab: null })
    assert.equal(withGlobals(fallback, () => frameWorkbookFillPayload('handle')).activeSheetName, 'Sheet1')
  })

  it('handles a missing handle, RTL, and popup menu items', () => {
    const missing = withGlobals(makeExcelFillEnv({ noHandle: true }), () => frameWorkbookFillPayload('handle'))
    assert.equal(missing.handle, null)
    assert.equal(missing.center, null)
    const rtl = withGlobals(makeExcelFillEnv({ dir: 'rtl' }), () => frameWorkbookFillPayload('handle'))
    assert.equal(rtl.direction, 'rtl')

    const env = makeExcelFillEnv()
    const popup = withGlobals(env, () => frameWorkbookFillPayload('popup'))
    assert.equal(popup.menuOpen, true)
    assert.deepEqual(popup.buttonCenter, { x: 130, y: 331 })
    assert.deepEqual(popup.items.map(item => item.label), ['Copy Cells', 'Fill Series', 'Flash Fill'])
    assert.deepEqual(popup.items[1].center, { x: 169, y: 398 })
    const closed = withGlobals(makeExcelFillEnv({ menu: false }), () => frameWorkbookFillPayload('popup'))
    assert.equal(closed.menuOpen, false)
    assert.deepEqual(closed.items, [])

    const hiddenAncestor = withGlobals(
      makeExcelFillEnv({ buttonHiddenByAncestor: true, menu: false }),
      () => frameWorkbookFillPayload('popup'))
    assert.equal(hiddenAncestor.button, null, 'a child of an opacity-0 callout is not a visible popup')
    assert.equal(hiddenAncestor.buttonCenter, null)
    assert.equal(hiddenAncestor.menuOpen, false)
    assert.deepEqual(hiddenAncestor.items, [])

    // Fluent UI menus sit under a layer whose own visibility is hidden while
    // the menu and its items override it to visible. That is a live menu.
    const layered = withGlobals(
      makeExcelFillEnv({ menuHiddenLayerAncestor: true }),
      () => frameWorkbookFillPayload('popup'))
    assert.equal(layered.menuOpen, true, 'a visible menu can have a visibility:hidden layer ancestor')
    assert.deepEqual(layered.items.map(item => item.label), ['Copy Cells', 'Fill Series', 'Flash Fill'])

    const hitEnv = makeExcelFillEnv()
    hitEnv.document.elementFromPoint = () => hitEnv.elements.items[1]
    const hitPopup = withGlobals(hitEnv, () => frameWorkbookFillPayload('popup'))
    assert.equal(hitPopup.items[1].hit, true)
    assert.equal(hitPopup.items[0].hit, false)
  })

  it('reports visible worksheet tabs for activation', () => {
    const sheet1 = fakeExcelAnchor('Sheet1', { active: true, rect: { x: 96, y: 822, width: 60, height: 32 } })
    const sheet2 = fakeExcelAnchor('Sheet2', { rect: { x: 156, y: 822, width: 60, height: 32 } })
    const env = makeExcelFillEnv({ anchors: [sheet1, sheet2], elementFromPoint: () => sheet2 })
    const tabs = withGlobals(env, () => frameWorkbookFillPayload('sheet-tab', { sheetName: 'Sheet2' }))
    assert.equal(tabs.tabs.length, 2)
    assert.equal(tabs.match.name, 'Sheet2')
    assert.equal(tabs.match.active, false)
    assert.equal(tabs.match.hit, true)
    assert.deepEqual(tabs.match.center, { x: 186, y: 838 })
  })
})

describe('dsh_browser_workbook_fill plugin tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_fill') }
  }

  it('registers as its own tool and forwards Google, Excel, drag, fill_down, and popup modes', async () => {
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_workbook_fill is registered')
      assert.ok(context.registered.has('dsh_browser_workbook_resize'), 'resize tool remains registered')
      assert.ok(context.registered.has('dsh_browser_google_sheets'), 'Google Sheets tool remains registered')
      const cases = [
        { provider: 'google-sheets', source: 'A1:A2', destination: 'A6', tabId: 7 },
        { action: 'drag', provider: 'excel-online', source: 'A1', destination: 'A3', seriesMode: 'series', overwrite: true, frameId: 22, sheetName: 'Sheet2', tabId: 7 },
        { action: 'drag', provider: 'excel-online', source: 'A1', destination: 'C1', seriesMode: 'copy', tabId: 7 },
        { action: 'fill_down', provider: 'google-sheets', source: 'B1', tabId: 7 },
        { action: 'fill_down', provider: 'excel-online', source: 'C1', tabId: 7 },
      ]
      for (const args of cases) {
        const answer = await pairAndAnswer(context, () => ({ ok: true }))
        const pending = tool.execute(args, exec())
        const command = await answer()
        assert.equal(command.method, 'page.workbookFill', args.provider + ' method')
        assert.deepEqual(command.params, args, args.provider + ' params')
        await pending
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid fill arguments before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      const base = { provider: 'excel-online', source: 'A1:A2', destination: 'A6', tabId: 7 }
      await assert.rejects(tool.execute({ ...base, provider: 'microsoft' }, exec()), /provider/u)
      await assert.rejects(tool.execute({ ...base, action: 'fill' }, exec()), /action/u)
      await assert.rejects(tool.execute({ ...base, source: undefined }, exec()), /source/u)
      await assert.rejects(tool.execute({ ...base, destination: undefined }, exec()), /destination/u)
      await assert.rejects(tool.execute({ ...base, destination: 'A6:B7' }, exec()), /single A1/u)
      await assert.rejects(tool.execute({ ...base, destination: 'A1' }, exec()), /destination must extend/u)
      await assert.rejects(tool.execute({ ...base, action: 'fill_down', destination: undefined, source: 'A1048576' }, exec()), /last sheet row/u)
      await assert.rejects(tool.execute({ ...base, action: 'fill_down' }, exec()), /destination applies only/u)
      await assert.rejects(tool.execute({ ...base, provider: 'google-sheets', seriesMode: 'series' }, exec()), /Excel Online drag fills/u)
      await assert.rejects(tool.execute({ ...base, action: 'fill_down', destination: undefined, seriesMode: 'copy' }, exec()), /action drag/u)
      await assert.rejects(tool.execute({ ...base, seriesMode: 'flash' }, exec()), /seriesMode/u)
      await assert.rejects(tool.execute({ ...base, overwrite: true, source: 'A1', destination: 'A2000' }, exec()), /at most 1020 rows/u)
      await assert.rejects(tool.execute({ ...base, overwrite: 'yes' }, exec()), /overwrite/u)
      await assert.rejects(tool.execute({ ...base, tabId: 0 }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ ...base, frameId: -1 }, exec()), /frameId/u)
      await assert.rejects(tool.execute({ ...base, sheetName: 'x'.repeat(32) }, exec()), /sheetName/u)
    } finally {
      await dispose(context)
    }
  })
})

describe('spreadsheet fill wiring and documentation', () => {
  it('routes page.workbookFill through handle discovery, trusted input, popup modes, and read-back', () => {
    assert.match(backgroundSource, /case 'page\.workbookFill':/u)
    assert.match(backgroundSource, /async function dispatchWorkbookFill\(/u)
    assert.match(backgroundSource, /frameGoogleSheetsFillPayload/u)
    assert.match(backgroundSource, /frameWorkbookFillPayload/u)
    assert.match(backgroundSource, /async function measureWorkbookFillDragTarget\(/u)
    assert.match(backgroundSource, /async function dragWorkbookFillHandle\(/u)
    assert.match(backgroundSource, /async function doubleClickWorkbookFillHandle\(/u)
    assert.match(backgroundSource, /sendWorkbookResizeMousePress\(target, pointTop, 2\)/u)
    assert.match(backgroundSource, /handleExcelFillPopupAfterDrag/u)
    assert.match(backgroundSource, /dispatchClickAt\(target, tabId, point\.x, point\.y\)/u)
    assert.match(backgroundSource, /dismissExcelFillPopup/u)
    assert.match(backgroundSource, /readGoogleSheetsArea/u)
    assert.match(backgroundSource, /confirmWorkbookClipboardWrite/u)
    assert.match(backgroundSource, /clipboardOperation\('write', originalText\)/u)
    assert.match(backgroundSource, /changedFillCells/u)
    assert.match(backgroundSource, /activateGoogleFillSheet/u)
    assert.match(backgroundSource, /activateExcelFillSheet/u)
    assert.match(backgroundSource, /\[aria-label\^="Worksheet "\]\[aria-selected="true"\]/u)
    assert.match(backgroundSource, /workbookFillParamProblem\(params\)/u)
    assert.match(backgroundSource, /if \(method === 'page\.workbookFill'\) return 60_000/u)
    assert.match(googlePageSource, /\.autofill-cover/u)
    assert.match(googlePageSource, /\.autofill-handle/u)
    assert.match(googlePageSource, /\.docs-sheet-tab/u)
    assert.match(excelPageSource, /\.ewr-selection-fillhandle-after-fluent/u)
    assert.match(excelPageSource, /#DragRecoveryUI-Floatie/u)
    assert.match(excelPageSource, /#Floatie-DragRecoveryUI-FloatieDropdown/u)
    assert.match(excelPageSource, /role="menuitem"/u)
    assert.match(excelPageSource, /ancestorRendered/u)
    assert.match(excelPageSource, /readPopupRect/u)
    assert.match(backgroundSource, /Require the same positioned center on two consecutive polls/u)
    assert.match(backgroundSource, /after clicking/u)
  })

  it('documents the tool, provider switch, limits, popup modes, and verification fields', () => {
    const start = libSource.indexOf("name: 'dsh_browser_workbook_fill',")
    assert.ok(start >= 0, 'workbook fill tool is defined')
    const next = libSource.indexOf("name: 'dsh_browser_", start + 10)
    const definition = libSource.slice(start, next === -1 ? undefined : next)
    assert.match(definition, /page\.workbookFill/u)
    assert.match(definition, /provider: \{ type: 'string', required: true, enum: WORKBOOK_FILL_PROVIDERS/u)
    assert.match(definition, /action: \{ type: 'string', enum: WORKBOOK_FILL_ACTIONS/u)
    assert.match(definition, /seriesMode: \{ type: 'string', enum: WORKBOOK_FILL_SERIES_MODES/u)
    assert.match(definition, /overwrite:/u)
    assert.match(definition, /source:/u)
    assert.match(definition, /destination:/u)
    assert.match(definition, /Activates the target tab automatically/u)
    assert.match(definition, /Clipboard access must be enabled/u)
    assert.match(definition, /visible sources and destinations/u)
    assert.match(definition, /verified/u)
    assert.match(definition, /bridgeTimeoutMs: 180_000/u)

    const skillRow = skillSource.split(/\r?\n/u)
      .find(line => line.startsWith('|') && line.includes('dsh_browser_workbook_fill'))
    assert.ok(skillRow, 'dsh_browser_workbook_fill is documented in SKILL.md')
    assert.match(skillRow, /google-sheets/u)
    assert.match(skillRow, /excel-online/u)
    assert.match(skillRow, /fill_down/u)
    assert.match(skillRow, /seriesMode/u)
    assert.match(skillRow, /verified/u)
    assert.match(skillSource, /dsh_browser_workbook_fill/u)
    assert.match(skillSource, /Fill formulas or series with/u)
    assert.match(readmeSource, /dsh_browser_workbook_fill/u)
  })
})
