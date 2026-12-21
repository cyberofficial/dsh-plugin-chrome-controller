import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'
import { frameGoogleSheetsResizePayload, frameWorkbookResizePayload } from '../extension/workbook-resize-page.js'
import {
  EXCEL_RESIZE_SCAN_STEP_PX,
  GOOGLE_RESIZE_SCAN_STEP_PX,
  WORKBOOK_RESIZE_MAX_ABS_DELTA_PX,
  excelResizeCursorName,
  googleResizeOverlayMatch,
  resizeSelectionInfo,
  resizeSelectionIssue,
  verifyResizeBoundary,
  workbookResizeDragSteps,
  workbookResizeEndPoint,
  workbookResizeParamProblem,
  workbookResizePointInViewport,
  workbookResizeScanPlan,
  workbookResizeScanPoint,
} from '../extension/workbook-resize.js'

const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')

const googleLayout = {
  viewport: { width: 1920, height: 877 },
  columnHeader: { x: 0, y: 142, width: 1908, height: 24 },
  rowHeader: { x: 0, y: 142, width: 46, height: 685 },
}
const excelLayout = {
  viewport: { width: 1920, height: 877 },
  columnHeaders: { x: 43, y: 156, width: 1920, height: 30 },
  rowHeaders: { x: 0, y: 184, width: 43, height: 1122 },
  sheetContent: { x: 43, y: 186, width: 1862, height: 621 },
}

describe('spreadsheet resize validation and geometry helpers', () => {
  it('validates provider, action, axis, index, deltaPx, ids, and sheet names', () => {
    const base = { provider: 'google-sheets', axis: 'column', index: 1, deltaPx: 40, tabId: 7 }
    assert.equal(workbookResizeParamProblem(base), null)
    assert.equal(workbookResizeParamProblem({ ...base, action: 'resize' }), null)
    assert.equal(workbookResizeParamProblem({ ...base, action: 'autofit', deltaPx: undefined }), null)
    assert.equal(workbookResizeParamProblem({ ...base, provider: 'excel-online', axis: 'row', index: 1, deltaPx: -20, frameId: 22, sheetName: 'Sheet1' }), null)
    assert.equal(workbookResizeParamProblem({ ...base, sheetName: 'x'.repeat(100) }), null)
    assert.equal(workbookResizeParamProblem({ ...base, provider: 'excel-online', sheetName: 'x'.repeat(31) }), null)

    assert.match(workbookResizeParamProblem({ ...base, provider: 'microsoft' }), /provider/u)
    assert.match(workbookResizeParamProblem({ ...base, action: 'move' }), /action/u)
    assert.match(workbookResizeParamProblem({ ...base, axis: 'cell' }), /axis/u)
    assert.match(workbookResizeParamProblem({ ...base, index: 0 }), /index/u)
    assert.match(workbookResizeParamProblem({ ...base, index: 16385 }), /index/u)
    assert.match(workbookResizeParamProblem({ ...base, axis: 'row', index: 0 }), /index/u)
    assert.match(workbookResizeParamProblem({ ...base, axis: 'row', index: 1048577 }), /index/u)
    assert.match(workbookResizeParamProblem({ ...base, deltaPx: 0 }), /deltaPx/u)
    assert.match(workbookResizeParamProblem({ ...base, deltaPx: WORKBOOK_RESIZE_MAX_ABS_DELTA_PX + 1 }), /deltaPx/u)
    assert.match(workbookResizeParamProblem({ ...base, deltaPx: 1.5 }), /deltaPx/u)
    assert.match(workbookResizeParamProblem({ ...base, deltaPx: undefined }), /deltaPx/u)
    assert.match(workbookResizeParamProblem({ ...base, action: 'autofit', deltaPx: 10 }), /deltaPx/u)
    assert.match(workbookResizeParamProblem({ ...base, tabId: 0 }), /tabId/u)
    assert.match(workbookResizeParamProblem({ ...base, frameId: -1 }), /frameId/u)
    assert.match(workbookResizeParamProblem({ ...base, sheetName: 'x'.repeat(101) }), /sheetName/u)
    assert.match(workbookResizeParamProblem({ ...base, provider: 'excel-online', sheetName: 'x'.repeat(32) }), /sheetName/u)
  })

  it('plans header-band scans for Google Sheets and Excel Online', () => {
    assert.deepEqual(workbookResizeScanPlan('google-sheets', 'column', googleLayout), {
      stepAxis: 'x', from: 52, to: 1907, fixed: 154, step: GOOGLE_RESIZE_SCAN_STEP_PX,
    })
    assert.deepEqual(workbookResizeScanPlan('google-sheets', 'row', googleLayout), {
      stepAxis: 'y', from: 172, to: 826, fixed: 23, step: GOOGLE_RESIZE_SCAN_STEP_PX,
    })
    assert.deepEqual(workbookResizeScanPlan('excel-online', 'column', excelLayout), {
      stepAxis: 'x', from: 49, to: 1919, fixed: 171, step: EXCEL_RESIZE_SCAN_STEP_PX,
    })
    assert.deepEqual(workbookResizeScanPlan('excel-online', 'row', excelLayout), {
      stepAxis: 'y', from: 192, to: 876, fixed: 21.5, step: EXCEL_RESIZE_SCAN_STEP_PX,
    })
    assert.equal(workbookResizeScanPlan('google-sheets', 'column', { ...googleLayout, rowHeader: null }), null)
    assert.equal(workbookResizeScanPlan('excel-online', 'row', { ...excelLayout, rowHeaders: null }), null)
    assert.equal(workbookResizeScanPlan('excel-online', 'row', { ...excelLayout, viewport: { width: 0, height: 0 } }), null)
  })

  it('converts scan positions and drag endpoints and checks viewport bounds', () => {
    const columnPlan = workbookResizeScanPlan('google-sheets', 'column', googleLayout)
    const rowPlan = workbookResizeScanPlan('google-sheets', 'row', googleLayout)
    assert.deepEqual(workbookResizeScanPoint(columnPlan, 142), { x: 142, y: 154 })
    assert.deepEqual(workbookResizeScanPoint(rowPlan, 184), { x: 23, y: 184 })
    assert.deepEqual(workbookResizeEndPoint({ x: 146.5, y: 154 }, 'column', 40), { x: 186.5, y: 154 })
    assert.deepEqual(workbookResizeEndPoint({ x: 23, y: 186.5 }, 'row', -20), { x: 23, y: 166.5 })
    assert.equal(workbookResizePointInViewport({ x: 0, y: 0 }, { width: 1920, height: 877 }), true)
    assert.equal(workbookResizePointInViewport({ x: 1919, y: 876 }, { width: 1920, height: 877 }), true)
    assert.equal(workbookResizePointInViewport({ x: 1920, y: 100 }, { width: 1920, height: 877 }), false)
    assert.equal(workbookResizePointInViewport({ x: -1, y: 100 }, { width: 1920, height: 877 }), false)
  })

  it('matches only the expected Google overlay orientation and hit area', () => {
    const overlay = { recognized: true, orientation: 'vertical', rect: { x: 141, y: 146, width: 11, height: 16 } }
    assert.deepEqual(googleResizeOverlayMatch(overlay, 'column', { x: 146, y: 154 }), {
      positionPx: 146.5, startPoint: { x: 146.5, y: 154 },
    })
    assert.equal(googleResizeOverlayMatch(overlay, 'column', { x: 200, y: 154 }), null)
    assert.equal(googleResizeOverlayMatch({ ...overlay, orientation: 'horizontal' }, 'column', { x: 146, y: 154 }), null)
    assert.equal(googleResizeOverlayMatch({ ...overlay, recognized: false }, 'column', { x: 146, y: 154 }), null)
    assert.equal(googleResizeOverlayMatch(null, 'column', { x: 146, y: 154 }), null)
    assert.equal(excelResizeCursorName('column'), 'ew-resize')
    assert.equal(excelResizeCursorName('row'), 'ns-resize')
  })

  it('verifies drag results by direction and reports delta matching', () => {
    assert.deepEqual(verifyResizeBoundary({ action: 'resize', beforePx: 146.5, afterPx: 186.5, deltaPx: 40 }), {
      beforePx: 146.5,
      afterPx: 186.5,
      movedPx: 40,
      expectedAfterPx: 186.5,
      deltaMatched: true,
      verified: true,
      verification: 'matched-requested-delta',
    })
    const less = verifyResizeBoundary({ action: 'resize', beforePx: 206, afterPx: 226, deltaPx: 30 })
    assert.equal(less.movedPx, 20)
    assert.equal(less.deltaMatched, false)
    assert.equal(less.verified, true)
    assert.equal(less.verification, 'moved-less-than-requested')
    const more = verifyResizeBoundary({ action: 'resize', beforePx: 107, afterPx: 167, deltaPx: 40 })
    assert.equal(more.deltaMatched, false)
    assert.equal(more.verified, true)
    assert.equal(more.verification, 'moved-more-than-requested')
    const still = verifyResizeBoundary({ action: 'resize', beforePx: 146.5, afterPx: 146.5, deltaPx: 40 })
    assert.equal(still.deltaMatched, false)
    assert.equal(still.verified, false)
    assert.equal(still.verification, 'boundary-did-not-move')
    const wrong = verifyResizeBoundary({ action: 'resize', beforePx: 146.5, afterPx: 126.5, deltaPx: 40 })
    assert.equal(wrong.verified, false)
    assert.equal(wrong.verification, 'boundary-moved-wrong-direction')
    const missing = verifyResizeBoundary({ action: 'resize', beforePx: 146.5, afterPx: null, deltaPx: 40 })
    assert.equal(missing.verified, false)
    assert.equal(missing.verification, 'boundary-not-found-after-drag')
    assert.equal(missing.expectedAfterPx, 186.5)
    assert.equal(missing.deltaMatched, undefined)
    const multi = verifyResizeBoundary({
      action: 'resize', beforePx: 348.5, afterPx: 408.5, deltaPx: 20, selectionCount: 3,
    })
    assert.equal(multi.movedPx, 60)
    assert.equal(multi.expectedAfterPx, 408.5)
    assert.equal(multi.deltaMatched, true)
    assert.equal(multi.verified, true)
    assert.equal(multi.verification, 'matched-requested-delta')
    const multiShort = verifyResizeBoundary({
      action: 'resize', beforePx: 348.5, afterPx: 368.5, deltaPx: 20, selectionCount: 3,
    })
    assert.equal(multiShort.deltaMatched, false)
    assert.equal(multiShort.verified, true)
    assert.equal(multiShort.verification, 'moved-less-than-requested')
  })

  it('verifies auto-fit by observed movement only', () => {
    const moved = verifyResizeBoundary({ action: 'autofit', beforePx: 146.5, afterPx: 186.5 })
    assert.equal(moved.verified, true)
    assert.equal(moved.verification, 'boundary-moved')
    assert.equal('expectedAfterPx' in moved, false)
    assert.equal('deltaMatched' in moved, false)
    const unchanged = verifyResizeBoundary({ action: 'autofit', beforePx: 146.5, afterPx: 146.5 })
    assert.equal(unchanged.verified, false)
    assert.equal(unchanged.verification, 'boundary-did-not-move')
    const missing = verifyResizeBoundary({ action: 'autofit', beforePx: 146.5, afterPx: null })
    assert.equal(missing.verified, false)
    assert.equal(missing.verification, 'boundary-not-found-after-drag')
  })

  it('classifies highlighted whole columns and rows for group resizing', () => {
    assert.deepEqual(resizeSelectionInfo('A:A'), { type: 'columns', startIndex: 1, endIndex: 1, count: 1, issue: null })
    assert.deepEqual(resizeSelectionInfo('A:C'), { type: 'columns', startIndex: 1, endIndex: 3, count: 3, issue: null })
    assert.deepEqual(resizeSelectionInfo('$B:$D'), { type: 'columns', startIndex: 2, endIndex: 4, count: 3, issue: null })
    assert.deepEqual(resizeSelectionInfo('1:3'), { type: 'rows', startIndex: 1, endIndex: 3, count: 3, issue: null })
    assert.deepEqual(resizeSelectionInfo('1048576R x 3C'), {
      type: 'columns', startIndex: null, endIndex: null, count: 3, issue: null,
    })
    assert.deepEqual(resizeSelectionInfo('3R x 16384C'), {
      type: 'rows', startIndex: null, endIndex: null, count: 3, issue: null,
    })
    assert.deepEqual(resizeSelectionInfo('5R x 3C'), {
      type: 'cells', startIndex: null, endIndex: null, count: 1, issue: null,
    })
    assert.deepEqual(resizeSelectionInfo(''), { type: 'none', startIndex: null, endIndex: null, count: 0, issue: null })
    for (const address of ['A1', 'A1:C3', '', null]) {
      assert.equal(resizeSelectionIssue(address), null, String(address) + ' is allowed')
    }
  })

  it('rejects disjoint, whole-sheet, and full-height/full-width cell ranges', () => {
    for (const address of ['A1,C3', 'A1:A1048576', 'A1:XFD1', 'C:A', '3:1', '1048576R x 16384C']) {
      assert.ok(resizeSelectionIssue(address), address + ' is rejected')
    }
  })

  it('computes bounded drag steps', () => {
    assert.equal(workbookResizeDragSteps(1), 4)
    assert.equal(workbookResizeDragSteps(40), 8)
    assert.equal(workbookResizeDragSteps(-30), 6)
    assert.equal(workbookResizeDragSteps(1000), 20)
  })
})

function fakeRectElement(rect, options = {}) {
  return {
    isConnected: options.connected !== false,
    style: { display: 'block', visibility: 'visible', opacity: '1', cursor: options.cursor ?? '' },
    getBoundingClientRect() { return { ...rect } },
    getClientRects() { return options.connected === false ? [] : [{ ...rect }] },
    querySelector() { return null },
  }
}

function fakeResizerWrapper(orientation, rect) {
  const container = fakeRectElement(rect)
  return {
    isConnected: true,
    querySelector(selector) {
      if (orientation === 'vertical' && selector === '.resizer-vertical-container') return container
      if (orientation === 'horizontal' && selector === '.resizer-horizontal-container') return container
      return null
    },
  }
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

function makeGoogleEnv(options = {}) {
  const wrappers = options.wrappers ?? []
  const activeWrappers = options.activeWrappers ?? []
  const headerPrefix = options.headerPrefix ?? '0'
  const columnHeader = { ...fakeRectElement(googleLayout.columnHeader), id: headerPrefix + '-column-headers-background' }
  const rowHeader = { ...fakeRectElement(googleLayout.rowHeader), id: headerPrefix + '-row-headers-background' }
  const selectedColumn = options.selectedFirst
    ? { ...fakeRectElement({ x: 1, y: 1, width: 2, height: 2 }), id: headerPrefix + '-selected-column-headers-background' }
    : null
  const selectedRow = options.selectedFirst
    ? { ...fakeRectElement({ x: 1, y: 1, width: 2, height: 2 }), id: headerPrefix + '-selected-row-headers-background' }
    : null
  const headers = {
    [columnHeader.id]: columnHeader,
    [rowHeader.id]: rowHeader,
  }
  const document = {
    documentElement: { dir: options.dir ?? '' },
    body: {},
    getElementById(id) { return headers[id] ?? null },
    querySelectorAll(selector) {
      if (selector === '.resizer.resizer-hover') return wrappers
      if (selector === '.resizer.resizer-active') return activeWrappers
      if (selector === '[id$="-column-headers-background"]') {
        return options.selectedFirst ? [selectedColumn, columnHeader] : [columnHeader]
      }
      if (selector === '[id$="-row-headers-background"]') {
        return options.selectedFirst ? [selectedRow, rowHeader] : [rowHeader]
      }
      return []
    },
    querySelector() { return null },
  }
  const window = { top: null, innerWidth: 1920, innerHeight: 877 }
  window.top = window
  const location = {
    origin: options.origin ?? 'https://docs.google.com',
    pathname: options.pathname ?? '/spreadsheets/d/abc/edit',
  }
  const getComputedStyle = element => ({
    display: element?.style?.display ?? 'block',
    visibility: element?.style?.visibility ?? 'visible',
    opacity: element?.style?.opacity ?? '1',
    direction: options.direction ?? 'ltr',
    cursor: element?.style?.cursor ?? '',
  })
  return { window, location, document, getComputedStyle }
}

describe('Google Sheets resize page payload', () => {
  it('reports header bands, viewport, direction, and hover overlay rects', () => {
    const env = makeGoogleEnv({
      wrappers: [fakeResizerWrapper('vertical', { x: 141, y: 146, width: 11, height: 16 })],
      activeWrappers: [fakeRectElement({ x: 0, y: 0, width: 1, height: 1 })],
    })
    const context = withGlobals(env, () => frameGoogleSheetsResizePayload('context'))
    assert.deepEqual(context, {
      recognized: true,
      provider: 'google-sheets',
      columnHeader: googleLayout.columnHeader,
      rowHeader: googleLayout.rowHeader,
      viewport: { width: 1920, height: 877 },
      direction: 'ltr',
    })
    const overlay = withGlobals(env, () => frameGoogleSheetsResizePayload('overlay', 'vertical'))
    assert.deepEqual(overlay, {
      recognized: true,
      orientation: 'vertical',
      rect: { x: 141, y: 146, width: 11, height: 16 },
      centerX: 146.5,
      centerY: 154,
      active: true,
    })
    const wrong = withGlobals(env, () => frameGoogleSheetsResizePayload('overlay', 'horizontal'))
    assert.equal(wrong.orientation, null)
    assert.equal(wrong.rect, null)
    assert.equal(wrong.active, true)
    assert.deepEqual(withGlobals(env, () => frameGoogleSheetsResizePayload('activity')), { recognized: true, active: true })
  })

  it('finds dynamic header bands on non-first sheets and skips selected overlays', () => {
    const env = makeGoogleEnv({ headerPrefix: '398155162', selectedFirst: true })
    const context = withGlobals(env, () => frameGoogleSheetsResizePayload('context'))
    assert.deepEqual(context.columnHeader, googleLayout.columnHeader)
    assert.deepEqual(context.rowHeader, googleLayout.rowHeader)
  })

  it('returns no overlay when hidden and reports RTL and non-Sheets pages', () => {
    const env = makeGoogleEnv({ activeWrappers: [], wrappers: [] })
    assert.deepEqual(withGlobals(env, () => frameGoogleSheetsResizePayload('overlay', 'vertical')), {
      recognized: true, orientation: null, rect: null, centerX: null, centerY: null, active: false,
    })
    assert.deepEqual(withGlobals(env, () => frameGoogleSheetsResizePayload('activity')), { recognized: true, active: false })
    const rtl = makeGoogleEnv({ dir: 'rtl' })
    assert.equal(withGlobals(rtl, () => frameGoogleSheetsResizePayload('context')).direction, 'rtl')
    const other = makeGoogleEnv({ origin: 'https://example.test' })
    assert.equal(withGlobals(other, () => frameGoogleSheetsResizePayload('context')).recognized, false)
  })
})

function makeExcelEnv(options = {}) {
  const headers = {
    m_excelWebRenderer_ewaCtl_columnHeadersDiv: fakeRectElement(excelLayout.columnHeaders),
    m_excelWebRenderer_ewaCtl_rowHeadersDiv: fakeRectElement(excelLayout.rowHeaders),
    m_excelWebRenderer_ewaCtl_sheetContentDiv: fakeRectElement(excelLayout.sheetContent),
  }
  if (options.missingHeaders === true) {
    headers.m_excelWebRenderer_ewaCtl_columnHeadersDiv = null
  }
  const overlay = options.overlay === undefined ? null : options.overlay
  const cursorElement = options.cursorElement ?? {
    ...fakeRectElement({ x: 0, y: 0, width: 1, height: 1 }, { cursor: 'ew-resize' }),
    tagName: 'CANVAS',
    className: 'ewr-sheettable',
  }
  const document = {
    documentElement: { dir: options.dir ?? '' },
    body: {},
    getElementById(id) {
      if (id === 'ewa-rszrbg') return overlay
      return headers[id] ?? null
    },
    querySelector(selector) {
      if (selector === '.ewa-resizerbackground') return overlay
      return null
    },
    elementFromPoint() { return options.noElement === true ? null : cursorElement },
  }
  const window = { innerWidth: 1920, innerHeight: 877 }
  const getComputedStyle = element => ({
    display: element?.style?.display ?? 'block',
    visibility: element?.style?.visibility ?? 'visible',
    opacity: element?.style?.opacity ?? '1',
    direction: options.direction ?? 'ltr',
    cursor: options.computedCursor ?? element?.style?.cursor ?? '',
  })
  return { window, document, getComputedStyle }
}

describe('Excel Online resize page payload', () => {
  it('reports header geometry and reads the canvas cursor', () => {
    const env = makeExcelEnv()
    const context = withGlobals(env, () => frameWorkbookResizePayload('context'))
    assert.deepEqual(context, {
      recognized: true,
      provider: 'excel-online',
      columnHeaders: excelLayout.columnHeaders,
      rowHeaders: excelLayout.rowHeaders,
      sheetContent: excelLayout.sheetContent,
      viewport: { width: 1920, height: 877 },
      direction: 'ltr',
    })
    const cursor = withGlobals(env, () => frameWorkbookResizePayload('cursor', { x: 107, y: 170 }))
    assert.equal(cursor.recognized, true)
    assert.equal(cursor.cursor, 'ew-resize')
    assert.equal(cursor.tag, 'CANVAS')
    const missing = withGlobals(makeExcelEnv({ noElement: true }), () => frameWorkbookResizePayload('cursor', { x: 107, y: 170 }))
    assert.equal(missing.cursor, null)
    const invalid = withGlobals(env, () => frameWorkbookResizePayload('cursor', { x: 'x', y: 170 }))
    assert.match(invalid.error, /numeric coordinates/u)
  })

  it('falls back to the computed cursor and reports overlay activity', () => {
    const computedEnv = makeExcelEnv({
      cursorElement: fakeRectElement({ x: 0, y: 0, width: 1, height: 1 }, { cursor: '' }),
      computedCursor: 'ns-resize',
    })
    const cursor = withGlobals(computedEnv, () => frameWorkbookResizePayload('cursor', { x: 20, y: 206 }))
    assert.equal(cursor.styleCursor, null)
    assert.equal(cursor.computedCursor, 'ns-resize')
    assert.equal(cursor.cursor, 'ns-resize')
    const visibleOverlay = { ...fakeRectElement({ x: 0, y: 0, width: 1920, height: 877 }), id: 'ewa-rszrbg' }
    assert.equal(withGlobals(makeExcelEnv({ overlay: visibleOverlay }), () => frameWorkbookResizePayload('activity')).active, true)
    const hiddenOverlay = { ...fakeRectElement({ x: 0, y: 0, width: 1920, height: 877 }), style: { display: 'none', visibility: 'visible', opacity: '1' }, id: 'ewa-rszrbg' }
    assert.equal(withGlobals(makeExcelEnv({ overlay: hiddenOverlay }), () => frameWorkbookResizePayload('activity')).active, false)
    assert.equal(withGlobals(makeExcelEnv(), () => frameWorkbookResizePayload('activity')).active, false)
    const missing = withGlobals(makeExcelEnv({ missingHeaders: true }), () => frameWorkbookResizePayload('context'))
    assert.equal(missing.recognized, false)
    const rtl = withGlobals(makeExcelEnv({ dir: 'rtl' }), () => frameWorkbookResizePayload('context'))
    assert.equal(rtl.direction, 'rtl')
  })
})

describe('dsh_browser_workbook_resize plugin tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_resize') }
  }

  it('registers as its own tool and forwards both providers and actions', async () => {
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_workbook_resize is registered')
      assert.ok(context.registered.has('dsh_browser_workbook_status'), 'existing workbook tools remain registered')
      assert.ok(context.registered.has('dsh_browser_google_sheets'), 'Google Sheets tool remains registered')
      const cases = [
        { provider: 'google-sheets', axis: 'column', index: 1, deltaPx: 40, tabId: 7 },
        { action: 'resize', provider: 'excel-online', axis: 'row', index: 2, deltaPx: -20, tabId: 7, frameId: 22, sheetName: 'Sheet1' },
        { action: 'autofit', provider: 'google-sheets', axis: 'row', index: 3, tabId: 7, sheetName: 'Sheet1' },
      ]
      for (const args of cases) {
        const answer = await pairAndAnswer(context, () => ({ ok: true }))
        const pending = tool.execute(args, exec())
        const command = await answer()
        assert.equal(command.method, 'page.workbookResize', args.provider + ' method')
        assert.deepEqual(command.params, args, args.provider + ' params')
        await pending
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid providers, axes, actions, indices, deltas, ids, and sheet names before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      const base = { provider: 'google-sheets', axis: 'column', index: 1, deltaPx: 40, tabId: 7 }
      await assert.rejects(tool.execute({ ...base, provider: 'microsoft' }, exec()), /provider/u)
      await assert.rejects(tool.execute({ ...base, action: 'move' }, exec()), /action/u)
      await assert.rejects(tool.execute({ ...base, axis: 'cell' }, exec()), /axis/u)
      await assert.rejects(tool.execute({ ...base, index: 0 }, exec()), /index/u)
      await assert.rejects(tool.execute({ ...base, index: 16385 }, exec()), /index/u)
      await assert.rejects(tool.execute({ ...base, axis: 'row', index: 1048577 }, exec()), /index/u)
      await assert.rejects(tool.execute({ ...base, deltaPx: 0 }, exec()), /deltaPx/u)
      await assert.rejects(tool.execute({ ...base, deltaPx: 2001 }, exec()), /deltaPx/u)
      await assert.rejects(tool.execute({ ...base, action: 'autofit' }, exec()), /deltaPx/u)
      await assert.rejects(tool.execute({ ...base, tabId: 0 }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ ...base, frameId: -1 }, exec()), /frameId/u)
      await assert.rejects(tool.execute({ ...base, sheetName: 'x'.repeat(101) }, exec()), /sheetName/u)
      await assert.rejects(tool.execute({ ...base, provider: 'excel-online', sheetName: 'x'.repeat(32) }, exec()), /sheetName/u)
      await assert.rejects(tool.execute({ ...base, action: 'resize', deltaPx: undefined }, exec()), /deltaPx/u)
    } finally {
      await dispose(context)
    }
  })
})

describe('spreadsheet resize wiring and documentation', () => {
  it('routes page.workbookResize through trusted mouse gestures and verification', () => {
    assert.match(backgroundSource, /case 'page\.workbookResize':/u)
    assert.match(backgroundSource, /async function dispatchWorkbookResize\(/u)
    assert.match(backgroundSource, /async function performGoogleSheetsResize\(/u)
    assert.match(backgroundSource, /async function performExcelWorkbookResize\(/u)
    assert.match(backgroundSource, /Input\.dispatchMouseEvent/u)
    assert.match(backgroundSource, /type: 'mousePressed'/u)
    assert.match(backgroundSource, /type: 'mouseReleased'/u)
    assert.match(backgroundSource, /sendWorkbookResizeMousePress\(target, point, 2\)/u)
    assert.match(backgroundSource, /clickCount: clickCount \?\? 1/u)
    assert.match(backgroundSource, /frameGoogleSheetsResizePayload/u)
    assert.match(backgroundSource, /frameWorkbookResizePayload/u)
    assert.match(backgroundSource, /workbookResizeScanPlan/u)
    assert.match(backgroundSource, /workbookResizeParamProblem\(params\)/u)
    assert.match(backgroundSource, /resizeSelectionInfo\(selectionAddress\)/u)
    assert.match(backgroundSource, /waitForWorkbookResizeIdle/u)
    assert.match(backgroundSource, /verifyResizeBoundary/u)
    assert.match(backgroundSource, /Select a single cell before resizing/u)
  })

  it('documents the tool, provider switch, limits, and verification fields', () => {
    const start = libSource.indexOf("name: 'dsh_browser_workbook_resize',")
    assert.ok(start >= 0, 'workbook resize tool is defined')
    const next = libSource.indexOf("name: 'dsh_browser_", start + 10)
    const definition = libSource.slice(start, next === -1 ? undefined : next)
    assert.match(definition, /page\.workbookResize/u)
    assert.match(definition, /provider: \{ type: 'string', required: true, enum: WORKBOOK_RESIZE_PROVIDERS/u)
    assert.match(definition, /axis: \{ type: 'string', required: true, enum: WORKBOOK_RESIZE_AXES/u)
    assert.match(definition, /deltaPx:/u)
    assert.match(definition, /autofit/u)
    assert.match(definition, /Activates the target tab automatically/u)
    assert.match(definition, /visible top-left/u)
    assert.match(definition, /beforePx, afterPx, movedPx, expectedAfterPx, deltaMatched, verified, and verification/u)
    assert.match(definition, /sheetName optionally targets a visible sheet tab/u)
    assert.match(definition, /highlight whole columns/u)
    assert.match(definition, /selectionCount and selectedRange/u)
    assert.match(definition, /bridgeTimeoutMs: 120_000/u)

    const skillRow = skillSource.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_workbook_resize` |'))
    assert.ok(skillRow, 'dsh_browser_workbook_resize is documented in SKILL.md')
    assert.match(skillRow, /google-sheets/u)
    assert.match(skillRow, /excel-online/u)
    assert.match(skillRow, /deltaPx/u)
    assert.match(skillRow, /autofit/u)
    assert.match(skillRow, /verified/u)
    assert.match(skillRow, /visible `sheetName` target/u)
    assert.match(skillRow, /selectionCount/u)
    assert.match(skillSource, /dsh_browser_workbook_resize/u)
    assert.match(readmeSource, /dsh_browser_workbook_resize/u)
  })
})
