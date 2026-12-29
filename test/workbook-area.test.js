import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, call, dispose, pairAndAnswer, PAIRING_KEY } from './helpers/plugin-harness.js'
import {
  DEFAULT_WORKBOOK_AREA_CELLS, LARGE_WORKBOOK_AREA_CELL_THRESHOLD, MAX_WORKBOOK_AREA_COLUMNS,
  MAX_WORKBOOK_AREA_ROWS, MAX_WORKBOOK_AREA_SETTING_CELLS, formatWorkbookAreaScanEstimate,
  readWorkbookSettings,
} from '../extension/workbook-settings.js'

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const indexSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')

const AREA_FN_NAMES = [
  'isRecord',
  'normalizeExcelAddress',
  'sameExcelSheetName',
  'excelColumnName',
  'excelColumnIndex',
  'requireExcelA1Address',
  'requireWorkbookArea',
  'selectWorkbookArea',
  'workbookAreaGuardReason',
  'workbookAreaScanBudget',
  'escapeMarkdownWorkbookCell',
  'renderWorkbookAreaTable',
  'scanWorkbookAreaCells',
]

function extractAreaFunction(name) {
  const re = /(async )?function ([A-Za-z0-9_]+)\([\s\S]*?\r?\n\}\r?\n/gu
  let match
  while ((match = re.exec(source)) !== null) {
    if (match[2] === name) return match[0]
  }
  assert.fail('Missing workbook area function in background.js: ' + name)
}

function backgroundConstant(name) {
  const match = new RegExp('^const ' + name + ' = ([0-9][0-9_]*)\\r?$', 'mu').exec(source)
  assert.ok(match, name + ' is defined in background.js')
  return Number(match[1].replace(/_/gu, ''))
}

function backgroundStringConstant(name) {
  const match = new RegExp("^const " + name + " = '([^']*)'\\r?$", 'mu').exec(source)
  assert.ok(match, name + ' is defined in background.js')
  return match[1]
}

function extractLine(pattern) {
  const found = pattern.exec(source)
  assert.ok(found, String(pattern) + ' is present in background.js')
  return found[0]
}

function loadResponseTimeoutMs() {
  const body = [
    extractLine(/^const WORKBOOK_AREA_RESPONSE_TIMEOUT_MS = [0-9_]+\r?\n/mu),
    extractLine(/^const WORKBOOK_AREA_RESPONSE_PER_MB_MS = [0-9_]+\r?\n/mu),
    extractAreaFunction('responseTimeoutMs'),
    'return responseTimeoutMs',
  ].join('\n')
  return new Function(body)()
}

function extractIndexFunction(name) {
  const re = /function ([A-Za-z0-9_]+)\([\s\S]*?\r?\n\}\r?\n/gu
  let match
  while ((match = re.exec(indexSource)) !== null) {
    if (match[1] === name) return match[0]
  }
  assert.fail(name + ' is present in lib/index.js')
}

function indexConstant(name) {
  const match = new RegExp('^const ' + name + ' = ([0-9][0-9_]*)\\r?$', 'mu').exec(indexSource)
  assert.ok(match, name + ' is defined in lib/index.js')
  return Number(match[1].replace(/_/gu, ''))
}

function loadLibTimeoutHelpers() {
  const names = [
    'WORKBOOK_AREA_BRIDGE_TIMEOUT_MS', 'WORKBOOK_AREA_BRIDGE_PER_CELL_MS',
    'WORKBOOK_AREA_BRIDGE_RESPONSE_PER_CELL_MS', 'WORKBOOK_AREA_BRIDGE_SELECTION_MARGIN_MS',
    'WORKBOOK_AREA_MAX_BRIDGE_TIMEOUT_MS',
  ]
  const body = [
    ...names.map(name => 'const ' + name + ' = ' + indexConstant(name)),
    extractIndexFunction('workbookAreaCellCount'),
    extractIndexFunction('workbookAreaBridgeTimeout'),
    'return { workbookAreaCellCount, workbookAreaBridgeTimeout }',
  ].join('\n')
  return new Function(body)()
}

function toolAreaDefinition() {
  const start = indexSource.indexOf("name: 'dsh_browser_workbook_search_area',")
  assert.ok(start >= 0, 'dsh_browser_workbook_search_area is defined in lib/index.js')
  return indexSource.slice(start)
}

function skillAreaRow() {
  const line = skillSource.split(/\r?\n/u)
    .find(candidate => candidate.startsWith('| `dsh_browser_workbook_search_area` |'))
  assert.ok(line !== undefined, 'dsh_browser_workbook_search_area is documented in SKILL.md')
  return line
}

const TAB_KEY = { key: 'Tab', code: 'Tab', virtualKey: 9 }
const GRID_KEYBOARD_ID = backgroundStringConstant('EXCEL_GRID_KEYBOARD_ID')
const SHEET = 'Sheet1'

function shortDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(resolve, Math.min(Number(ms) || 0, 2))
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }, { once: true })
  })
}

function stateFor(address, formulaText, overrides) {
  return {
    recognized: true,
    provider: 'excel-online',
    activeSheetName: SHEET,
    nameBoxReady: true,
    focused: false,
    editing: false,
    editGuard: null,
    address,
    formulaText,
    activeElementId: GRID_KEYBOARD_ID,
    ...(overrides || {}),
  }
}

function compileAreaHarness(stubs) {
  const overrides = stubs || {}
  const defaults = {
    Date,
    runInFrame: async () => stateFor('A1', ''),
    pressKey: async () => {},
    delay: shortDelay,
    frameWorkbookNavigationPayload: function frameWorkbookNavigationPayload() {},
    selectWorkbookCellWithRetry: async () => ({ confirmed: false, reason: 'not configured' }),
    KEYS: { Tab: TAB_KEY },
    EXCEL_GRID_KEYBOARD_ID: GRID_KEYBOARD_ID,
    DEFAULT_WORKBOOK_AREA_CELLS,
    LARGE_WORKBOOK_AREA_CELL_THRESHOLD,
    MAX_WORKBOOK_AREA_ROWS,
    MAX_WORKBOOK_AREA_COLUMNS,
    MAX_WORKBOOK_AREA_SETTING_CELLS,
    MAX_WORKBOOK_AREA_CELL_CHARS: backgroundConstant('MAX_WORKBOOK_AREA_CELL_CHARS'),
    formatWorkbookAreaScanEstimate,
    MAX_WORKBOOK_AREA_SCAN_MS: 3000,
    WORKBOOK_AREA_POLL_MS: 1,
    WORKBOOK_AREA_CELL_TIMEOUT_MS: 250,
    PAGE_ERROR_PREFIX: 'Page error: ',
  }
  for (const name of Object.keys(overrides)) {
    assert.ok(Object.hasOwn(defaults, name), 'Missing workbook area harness default: ' + name)
  }
  const params = { ...defaults, ...overrides }
  const body = AREA_FN_NAMES.map(extractAreaFunction).join('\n')
    + '\nreturn { ' + AREA_FN_NAMES.join(', ') + ' };'
  const factory = new Function(...Object.keys(params), body)
  return factory(...Object.values(params))
}

function makeHarness(options) {
  const o = options || {}
  const base = compileAreaHarness(o.constants || {})
  const area = base.requireWorkbookArea(o.areaAddress || 'A1:B2')
  const values = o.values || area.cells.map((_, index) => 'v' + String(index))
  const calls = { inspect: 0, tab: 0, focusGrid: 0, actions: [], keys: [], frames: [] }
  const payload = function frameWorkbookNavigationPayload() {}
  let index = 0
  const runInFrame = async (tabId, frameId, func, args, world) => {
    calls.frames.push({ tabId, frameId, func, args, world })
    const action = args[0]
    calls.actions.push(action)
    if (action === 'focus-grid') {
      calls.focusGrid += 1
      return o.onFocusGrid
        ? o.onFocusGrid({ calls, area, values, index })
        : stateFor(area.cells[index], values[index])
    }
    if (action !== 'inspect') return stateFor('', '')
    calls.inspect += 1
    return o.onInspect
      ? o.onInspect({ calls, area, values, index, inspectCount: calls.inspect, tabCount: calls.tab })
      : stateFor(area.cells[index], values[index])
  }
  const pressKey = async (target, key) => {
    calls.keys.push(key)
    calls.tab += 1
    if (o.onTab) await o.onTab({ calls, getIndex: () => index })
    index = Math.min(index + 1, area.cellCount - 1)
  }
  const h = compileAreaHarness({
    ...(o.constants || {}),
    runInFrame,
    pressKey,
    frameWorkbookNavigationPayload: payload,
  })
  return { h, area, values, calls, payload, getIndex: () => index }
}

function assertAreaCalls(calls, payload) {
  assert.ok(calls.frames.length > 0, 'at least one frame call was made')
  for (const frame of calls.frames) {
    assert.equal(frame.tabId, 7)
    assert.equal(frame.frameId, 13)
    assert.equal(frame.func, payload)
    assert.equal(frame.world, 'MAIN')
  }
  assert.ok(calls.keys.every(key => key === TAB_KEY), 'only Tab is ever pressed')
}

function loadAreaDispatch(options) {
  const o = options || {}
  const compiled = compileAreaHarness(o.constants || {})
  const calls = { getTab: 0, activate: [], windowFocus: [], delays: [], resolve: 0, settingsGet: 0, select: [], scan: [], withDebugger: 0 }
  const chrome = {
    tabs: {
      async get(tabId) {
        calls.getTab += 1
        if (o.tabGetError) throw o.tabGetError
        return o.tab ?? { id: tabId, active: true }
      },
      async update(tabId, props) {
        calls.activate.push({ tabId, props })
        if (o.tabUpdateError) throw o.tabUpdateError
        return { windowId: 21, ...(o.tab ?? { id: tabId }), ...props }
      },
    },
    windows: {
      async update(windowId, props) {
        calls.windowFocus.push({ windowId, props })
        if (o.windowUpdateError) throw o.windowUpdateError
        return { id: windowId, focused: props?.focused === true }
      },
    },
    storage: {
      local: {
        async get(key) {
          calls.settingsGet += 1
          if (o.workbookSettingsError) throw o.workbookSettingsError
          return o.workbookSettings === undefined ? {} : { [key]: o.workbookSettings }
        },
      },
    },
  }
  const resolveWorkbookFrame = async (tabId, requestedFrameId) => {
    calls.resolve += 1
    calls.requestedFrameId = requestedFrameId
    if (o.resolveError) throw o.resolveError
    return o.workbook ?? {
      frameId: 13,
      state: {
        provider: 'excel-online',
        activeSheetName: SHEET,
        editing: false,
        editGuard: null,
      },
    }
  }
  const selectWorkbookCellWithRetry = async (tabId, frameId, address, sheetName, signal, policy) => {
    calls.select.push({ tabId, frameId, address, sheetName, signal, policy })
    if (o.selectError) throw o.selectError
    if (typeof o.select === 'function') return o.select({ tabId, frameId, address, sheetName, signal, policy })
    if (o.select !== undefined) return o.select
    return {
      confirmed: true,
      selection: {
        sheetName: SHEET,
        address: address.split(':')[0],
        ...(address.includes(':') ? { range: address } : {}),
      },
    }
  }
  const withDebugger = async (tabId, operation) => {
    calls.withDebugger += 1
    if (o.withDebuggerError) throw o.withDebuggerError
    return operation({ tabId })
  }
  const scanWorkbookAreaCells = async (target, tabId, frameId, area, expectedSheetName, signal, budgetMs) => {
    calls.scan.push({ target, tabId, frameId, area, expectedSheetName, signal, budgetMs })
    if (o.scanError) throw o.scanError
    if (typeof o.scan === 'function') return o.scan({ target, tabId, frameId, area, expectedSheetName, signal, budgetMs })
    return { complete: true, cells: area.cells.map(cell => 'v:' + cell), cellsRead: area.cellCount }
  }
  const body = [
    extractAreaFunction('requireTabId'),
    extractAreaFunction('requireFrameId'),
    extractAreaFunction('activateTab'),
    extractAreaFunction('workbookNavigationEditError'),
    extractAreaFunction('selectWorkbookArea'),
    extractAreaFunction('dispatchBrowserOperation'),
    'return dispatchBrowserOperation',
  ].join('\n')
  const delayStub = async ms => { calls.delays.push(ms) }
  const params = {
    chrome, resolveWorkbookFrame, selectWorkbookCellWithRetry, withDebugger, scanWorkbookAreaCells,
    readWorkbookSettings,
    isRecord: compiled.isRecord,
    requireWorkbookArea: compiled.requireWorkbookArea,
    sameExcelSheetName: compiled.sameExcelSheetName,
    renderWorkbookAreaTable: compiled.renderWorkbookAreaTable,
    normalizeExcelAddress: compiled.normalizeExcelAddress,
    workbookAreaScanBudget: compiled.workbookAreaScanBudget,
    PAGE_ERROR_PREFIX: 'Page error: ',
    delay: delayStub,
    WORKBOOK_TAB_ACTIVATION_SETTLE_MS: 1_500,
  }
  for (const [name, value] of Object.entries(params)) {
    assert.notEqual(value, undefined, 'Missing workbook area dispatch dependency: ' + name)
  }
  const dispatch = new Function(...Object.keys(params), body)(...Object.values(params))
  return { dispatch, calls, compiled }
}

it('names missing workbook area harness dependencies', () => {
  assert.throws(() => compileAreaHarness({ missingStub: true }), /Missing workbook area harness default: missingStub/u)
  assert.throws(() => extractAreaFunction('missingHelper'), /Missing workbook area function in background\.js: missingHelper/u)
})

describe('workbook area parsing and columns', () => {
  it('names and indexes columns including AA, AZ, BBZ, and XFD', () => {
    const h = compileAreaHarness()
    assert.equal(h.excelColumnName(1), 'A')
    assert.equal(h.excelColumnName(26), 'Z')
    assert.equal(h.excelColumnName(27), 'AA')
    assert.equal(h.excelColumnName(52), 'AZ')
    assert.equal(h.excelColumnName(1430), 'BBZ')
    assert.equal(h.excelColumnName(16384), 'XFD')
    assert.equal(h.excelColumnIndex('A'), 1)
    assert.equal(h.excelColumnIndex('Z'), 26)
    assert.equal(h.excelColumnIndex('AA'), 27)
    assert.equal(h.excelColumnIndex('AZ'), 52)
    assert.equal(h.excelColumnIndex('BBZ'), 1430)
    assert.equal(h.excelColumnIndex('XFD'), 16384)
    assert.equal(h.excelColumnIndex('bbz'), 1430)
  })

  it('parses A1:C3 and orders expected cells row-major for Tab', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('A1:C3')
    assert.equal(area.normalized, 'A1:C3')
    assert.equal(area.anchor, 'A1')
    assert.equal(area.startRow, 1)
    assert.equal(area.rowCount, 3)
    assert.equal(area.columnCount, 3)
    assert.equal(area.cellCount, 9)
    assert.deepEqual(area.columnLabels, ['A', 'B', 'C'])
    assert.deepEqual(area.cells, ['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3', 'B3', 'C3'])
    for (const field of ['address', 'endRow', 'startColumn', 'endColumn']) {
      assert.equal(field in area, false, field + ' is not part of the returned area shape')
    }
  })

  it('accepts absolute and lowercase coordinates and single cells', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('$b$2:$c$3')
    assert.equal(area.normalized, 'B2:C3')
    assert.equal(area.anchor, 'B2')
    assert.deepEqual(area.cells, ['B2', 'C2', 'B3', 'C3'])
    const single = h.requireWorkbookArea('bbz7')
    assert.equal(single.normalized, 'BBZ7')
    assert.equal(single.cellCount, 1)
    assert.equal(single.rowCount, 1)
    assert.equal(single.columnCount, 1)
    assert.deepEqual(single.columnLabels, ['BBZ'])
    assert.deepEqual(single.cells, ['BBZ7'])
  })

  it('handles wide multi-letter ranges and the XFD limit', () => {
    const h = compileAreaHarness()
    const wide = h.requireWorkbookArea('AA1:AZ1')
    assert.equal(wide.columnLabels.length, 26)
    assert.equal(wide.columnLabels[0], 'AA')
    assert.equal(wide.columnLabels[25], 'AZ')
    assert.equal(wide.cells[0], 'AA1')
    assert.equal(wide.cells[25], 'AZ1')
    const last = h.requireWorkbookArea('XFD1048576')
    assert.equal(last.columnLabels[0], 'XFD')
    assert.equal(last.startRow, 1048576)
    assert.equal(last.cellCount, 1)
  })

  it('enforces the default limit, the 100 x 100 large-scan gate, and the 1020 x 1020 maximum', () => {
    const h = compileAreaHarness()
    assert.equal(DEFAULT_WORKBOOK_AREA_CELLS, 100)
    assert.equal(LARGE_WORKBOOK_AREA_CELL_THRESHOLD, 10_000)
    assert.equal(MAX_WORKBOOK_AREA_ROWS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_COLUMNS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_SETTING_CELLS, 1_040_400)
    assert.equal(h.requireWorkbookArea('A1:J10').cellCount, 100)
    assert.throws(() => h.requireWorkbookArea('A1:K10'), /110 cells/u)
    assert.throws(() => h.requireWorkbookArea('A1:K10'), /limit is 100 cells/u)
    assert.throws(() => h.requireWorkbookArea('A1:AA10'), /270 cells/u)
    // Non-large scans can use any limit up to the 100 x 100 gate.
    assert.equal(h.requireWorkbookArea('A1:AA5', 500).cellCount, 135)
    assert.equal(h.requireWorkbookArea('A1:J100', 10_000).cellCount, 1000)
    // Over 100 x 100 cells is rejected unless the large-scan opt-in is on.
    assert.throws(() => h.requireWorkbookArea('A1:AA400', 20_000), /disabled by default/u)
    assert.throws(() => h.requireWorkbookArea('A1:AA400', 20_000), /scans over 100 x 100 cells \(10,000 cells\) are disabled by default/u)
    assert.throws(() => h.requireWorkbookArea('A1:AA400', 20_000), /Estimated scan time: about 1 hour 48 minutes/u)
    assert.equal(h.requireWorkbookArea('A1:AA400', 20_000, true).cellCount, 10_800)
    assert.throws(() => h.requireWorkbookArea('A1:AA400', 5_000, true), /limit is 5000 cells/u)
    // 1020 rows and 1020 columns are allowed one at a time; one more of either is rejected.
    assert.equal(h.requireWorkbookArea('A1:A1020', 5_000, true).cellCount, 1020)
    assert.equal(h.requireWorkbookArea('A1:' + h.excelColumnName(1020) + '1', 5_000, true).cellCount, 1020)
    assert.throws(() => h.requireWorkbookArea('A1:A1021', 50_000, true), /1021 rows x 1 columns/u)
    assert.throws(() => h.requireWorkbookArea('A1:A1021', 50_000, true), /maximum workbook area is 1020 rows x 1020 columns/u)
    assert.throws(() => h.requireWorkbookArea('A1:' + h.excelColumnName(1021) + '1', 50_000, true), /1021 columns/u)
    // A malformed configured limit falls back to the default, never unlimited.
    for (const bad of [undefined, 0, -1, 1.5, '500', 1_040_401, null]) {
      assert.throws(() => h.requireWorkbookArea('A1:K10', bad), /limit is 100 cells/u)
    }
  })

  it('scales the scan time budget from the 45 s base up to the 1020 x 1020 maximum', () => {
    const h = compileAreaHarness({
      MAX_WORKBOOK_AREA_SCAN_MS: backgroundConstant('MAX_WORKBOOK_AREA_SCAN_MS'),
      WORKBOOK_AREA_CELL_TIMEOUT_MS: backgroundConstant('WORKBOOK_AREA_CELL_TIMEOUT_MS'),
    })
    assert.equal(h.workbookAreaScanBudget(1), 45_000)
    assert.equal(h.workbookAreaScanBudget(4), 45_000)
    assert.equal(h.workbookAreaScanBudget(100), 100_000)
    assert.equal(h.workbookAreaScanBudget(500), 500_000)
    assert.equal(h.workbookAreaScanBudget(10_800), 10_800_000)
    assert.equal(h.workbookAreaScanBudget(1_040_400), 1_040_400_000)
  })

  it('rejects out-of-bounds, reversed, union, and sheet-prefixed addresses', () => {
    const h = compileAreaHarness()
    assert.throws(() => h.requireWorkbookArea('XFE1'), /outside Excel limits/u)
    assert.throws(() => h.requireWorkbookArea('A1048577'), /outside Excel limits/u)
    assert.throws(() => h.requireWorkbookArea('C3:A1'), /outside Excel limits/u)
    assert.throws(() => h.requireWorkbookArea('A0'), /address must be an A1 cell or range/u)
    assert.throws(() => h.requireWorkbookArea('A1:B2,C3:D4'), /address must be an A1 cell or range/u)
    assert.throws(() => h.requireWorkbookArea('Sheet1!A1:B2'), /address must be an A1 cell or range/u)
    assert.throws(() => h.requireWorkbookArea('AAAA1'), /address must be an A1 cell or range/u)
  })
})

describe('workbook area selection preparation', () => {
  it('selects the anchor cell before the full multi-cell range', async () => {
    const calls = []
    const h = compileAreaHarness({
      selectWorkbookCellWithRetry: async (tabId, frameId, address) => {
        calls.push(address)
        return address === 'A1:B2'
          ? { confirmed: true, selection: { sheetName: SHEET, address: 'A1', range: 'A1:B2' } }
          : { confirmed: true, selection: { sheetName: SHEET, address } }
      },
    })
    const area = h.requireWorkbookArea('A1:B2')
    const navigation = await h.selectWorkbookArea(7, 13, area, SHEET)
    assert.deepEqual(calls, ['A1', 'A1:B2'])
    assert.equal(navigation.selection.range, 'A1:B2')
  })

  it('selects a single-cell area once without an anchor pre-step', async () => {
    const calls = []
    const h = compileAreaHarness({
      selectWorkbookCellWithRetry: async (tabId, frameId, address) => {
        calls.push(address)
        return { confirmed: true, selection: { sheetName: SHEET, address } }
      },
    })
    const area = h.requireWorkbookArea('C3')
    const navigation = await h.selectWorkbookArea(7, 13, area, SHEET)
    assert.deepEqual(calls, ['C3'])
    assert.equal(navigation.selection.address, 'C3')
  })

  it('does not select the range when the anchor preparation fails', async () => {
    const calls = []
    const h = compileAreaHarness({
      selectWorkbookCellWithRetry: async (tabId, frameId, address) => {
        calls.push(address)
        if (address === 'A1') return { confirmed: false, reason: 'anchor timeout' }
        return { confirmed: true, selection: { sheetName: SHEET, address: 'A1', range: 'A1:B2' } }
      },
    })
    const area = h.requireWorkbookArea('A1:B2')
    await assert.rejects(h.selectWorkbookArea(7, 13, area, SHEET), error => {
      assert.match(error.message, /^Page error: /u)
      assert.match(error.message, /could not prepare A1.*anchor timeout/u)
      return true
    })
    assert.deepEqual(calls, ['A1'])
  })

  it('throws when the range stays unconfirmed after the anchor preparation', async () => {
    const calls = []
    const h = compileAreaHarness({
      selectWorkbookCellWithRetry: async (tabId, frameId, address) => {
        calls.push(address)
        if (address === 'A1:B2') return { confirmed: false, reason: 'range timeout' }
        return { confirmed: true, selection: { sheetName: SHEET, address } }
      },
    })
    const area = h.requireWorkbookArea('A1:B2')
    await assert.rejects(h.selectWorkbookArea(7, 13, area, SHEET), error => {
      assert.match(error.message, /^Page error: /u)
      assert.match(error.message, /could not select A1:B2.*range timeout/u)
      return true
    })
    assert.deepEqual(calls, ['A1', 'A1:B2'])
  })

  it('throws when the confirmed range selection reports the wrong range', async () => {
    const h = compileAreaHarness({
      selectWorkbookCellWithRetry: async (tabId, frameId, address) => address === 'A1:B2'
        ? { confirmed: true, selection: { sheetName: SHEET, address: 'A1', range: 'A1:B1' } }
        : { confirmed: true, selection: { sheetName: SHEET, address } },
    })
    const area = h.requireWorkbookArea('A1:B2')
    await assert.rejects(h.selectWorkbookArea(7, 13, area, SHEET), /did not confirm the requested range A1:B2/u)
  })
})

describe('workbook area constants and documentation', () => {
  it('pins the production defaults, maximum grid, caps, and timeouts', () => {
    assert.equal(DEFAULT_WORKBOOK_AREA_CELLS, 100)
    assert.equal(LARGE_WORKBOOK_AREA_CELL_THRESHOLD, 10_000)
    assert.equal(MAX_WORKBOOK_AREA_ROWS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_COLUMNS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_SETTING_CELLS, 1_040_400)
    assert.equal(backgroundConstant('MAX_WORKBOOK_AREA_CELL_CHARS'), 500)
    assert.equal(backgroundConstant('MAX_WORKBOOK_AREA_SCAN_MS'), 45_000)
    assert.equal(backgroundConstant('WORKBOOK_AREA_RESPONSE_TIMEOUT_MS'), 30_000)
    assert.equal(backgroundConstant('WORKBOOK_AREA_RESPONSE_PER_MB_MS'), 15_000)
  })

  it('keeps the tool description and skill text consistent with the large-grid rules', () => {
    const cells = DEFAULT_WORKBOOK_AREA_CELLS
    const max = MAX_WORKBOOK_AREA_SETTING_CELLS
    const chars = backgroundConstant('MAX_WORKBOOK_AREA_CELL_CHARS')
    const definition = toolAreaDefinition()
    const description = /description: '([^']*)'/u.exec(definition)
    assert.ok(description, 'search_area has a single-quoted description')
    assert.match(description[1], /maximum grid 1020 rows by 1020 columns \(1,040,400 cells\)/u)
    assert.match(description[1], /configured in Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section; default 100 cells, maximum 1,040,400 cells\)/u)
    assert.match(description[1], /Scans over 100 x 100 cells \(10,000 cells\) are disabled by default and must be enabled in Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section\)/u)
    assert.match(description[1], /roughly 0\.6 seconds per cell/u)
    assert.match(description[1], /about 7 days 5 hours/u)
    assert.match(description[1], new RegExp(chars + ' characters per cell', 'u'))
    assert.match(description[1], new RegExp('capped at ' + chars + ' characters each', 'u'))
    assert.match(description[1], /truncatedCells/u)
    assert.doesNotMatch(description[1], /exact values matrix/u)
    assert.doesNotMatch(description[1], /leaves the requested range selected/u)
    assert.match(description[1], /does not restore the original range selection/u)
    const row = skillAreaRow()
    assert.match(row, /Maximum grid 1020 rows x 1020 columns \(1,040,400 cells\)/u)
    assert.match(row, /configurable in Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section; default 100 cells, maximum 1,040,400 cells\)/u)
    assert.match(row, /Scans over 100 x 100 cells \(10,000 cells\) are disabled by default and must be enabled in Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section\)/u)
    assert.match(row, /roughly 0\.6 seconds/u)
    assert.match(row, /about 7 days 5 hours/u)
    assert.match(row, new RegExp(chars + ' characters per cell', 'u'))
    assert.match(row, /truncatedCells/u)
    assert.doesNotMatch(row, /exact `values` matrix/u)
    assert.doesNotMatch(row, /leaves the requested range selected/u)
    assert.match(row, /does not restore the requested range selection/u)
    const bullet = skillSource.split(/\r?\n/u)
      .find(line => line.includes('dsh_browser_workbook_search_area') && line.includes('For a rectangle within the configured area limit'))
    assert.ok(bullet, 'the configured-area guidance is documented in SKILL.md')
    assert.match(bullet, /default 100 cells; maximum 1020 rows x 1020 columns = 1,040,400 cells; scans over 100 x 100 cells are disabled by default and must be enabled in Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section\)\)/u)
    assert.match(bullet, new RegExp('capped at ' + chars + ' characters', 'u'))
    assert.doesNotMatch(bullet, /exact `values`/u)
    assert.doesNotMatch(bullet, /leaves the range selected/u)
    assert.match(bullet, /does not restore the original range selection/u)
  })
})

describe('workbook area Markdown table', () => {
  it('renders the sample A1:C3 table and values matrix', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('A1:C3')
    const cells = ['Fruit', 'Price', 'Sales Price', 'Apple', '12.99', '0.45', 'Orange', '14.34', '0.55']
    const rendered = h.renderWorkbookAreaTable(area, cells)
    assert.equal(rendered.table, [
      '| × | A | B | C |',
      '| --- | --- | --- | --- |',
      '| 1 | Fruit | Price | Sales Price |',
      '| 2 | Apple | 12.99 | 0.45 |',
      '| 3 | Orange | 14.34 | 0.55 |',
    ].join('\n'))
    assert.deepEqual(rendered.values, [
      ['Fruit', 'Price', 'Sales Price'],
      ['Apple', '12.99', '0.45'],
      ['Orange', '14.34', '0.55'],
    ])
    assert.deepEqual(rendered.truncatedCells, [])
  })

  it('labels multi-letter columns and offset rows', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('AA5:AB6')
    const rendered = h.renderWorkbookAreaTable(area, ['1', '2', '3', '4'])
    assert.equal(rendered.table, [
      '| × | AA | AB |',
      '| --- | --- | --- |',
      '| 5 | 1 | 2 |',
      '| 6 | 3 | 4 |',
    ].join('\n'))
  })

  it('escapes pipes, backslashes, newlines, and tabs in the table only', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('A1:A4')
    const rendered = h.renderWorkbookAreaTable(area, ['a|b', 'c\\d', 'line1\nline2', 'x\ty'])
    assert.deepEqual(rendered.table.split('\n'), [
      '| × | A |',
      '| --- | --- |',
      '| 1 | a\\|b |',
      '| 2 | c\\\\d |',
      '| 3 | line1<br>line2 |',
      '| 4 | x y |',
    ])
    assert.deepEqual(rendered.values, [['a|b'], ['c\\d'], ['line1\nline2'], ['x\ty']])
  })

  it('caps long cell text, keeps blanks empty, and marks unread cells', () => {
    const h = compileAreaHarness({ MAX_WORKBOOK_AREA_CELL_CHARS: 5 })
    const area = h.requireWorkbookArea('A1:B2')
    const rendered = h.renderWorkbookAreaTable(area, ['abcdefgh', '', null])
    assert.equal(rendered.values[0][0], 'abcde')
    assert.equal(rendered.values[0][1], '')
    assert.equal(rendered.values[1][0], null)
    assert.equal(rendered.values[1][1], null)
    assert.deepEqual(rendered.truncatedCells, ['A1'])
    assert.equal(rendered.table.split('\n')[2], '| 1 | abcde... |  |')
    assert.equal(rendered.table.split('\n')[3], '| 2 | [unread] | [unread] |')
  })

  it('counts the cap in Unicode code points and never splits an astral character', () => {
    const h = compileAreaHarness({ MAX_WORKBOOK_AREA_CELL_CHARS: 4 })
    const emoji = '😀'
    const area = h.requireWorkbookArea('A1:B1')
    const rendered = h.renderWorkbookAreaTable(area, ['a' + emoji.repeat(4), 'x'])
    assert.equal(rendered.values[0][0], 'a' + emoji.repeat(3))
    assert.equal(Array.from(rendered.values[0][0]).length, 4)
    assert.equal(rendered.values[0][0].isWellFormed(), true)
    assert.deepEqual(rendered.truncatedCells, ['A1'])
    assert.equal(rendered.table.split('\n')[2], '| 1 | a😀😀😀... | x |')
    const fits = h.renderWorkbookAreaTable(h.requireWorkbookArea('A1'), ['a' + emoji.repeat(3)])
    assert.equal(fits.values[0][0], 'a' + emoji.repeat(3))
    assert.deepEqual(fits.truncatedCells, [])
  })

  it('caps at the production character limit at the exact boundary', () => {
    const h = compileAreaHarness()
    const cap = backgroundConstant('MAX_WORKBOOK_AREA_CELL_CHARS')
    assert.equal(cap, 500)
    const area = h.requireWorkbookArea('A1:C1')
    const exact = 'x'.repeat(cap)
    const over = 'x'.repeat(cap + 1)
    const astral = 'a' + '😀'.repeat(cap)
    const rendered = h.renderWorkbookAreaTable(area, [exact, over, astral])
    assert.equal(rendered.values[0][0], exact)
    assert.equal(rendered.values[0][1], 'x'.repeat(cap))
    assert.deepEqual(rendered.truncatedCells, ['B1', 'C1'])
    const astralKept = rendered.values[0][2]
    assert.equal(astralKept, 'a' + '😀'.repeat(cap - 1))
    assert.equal(Array.from(astralKept).length, cap)
    assert.equal(astralKept.isWellFormed(), true)
    const rowLine = rendered.table.split('\n')[2]
    assert.equal(rowLine.startsWith('| 1 | ' + exact + ' | ' + 'x'.repeat(cap) + '... | a'), true)
  })

  it('renders a single-cell table', () => {
    const h = compileAreaHarness()
    const area = h.requireWorkbookArea('B2')
    const rendered = h.renderWorkbookAreaTable(area, ['Solo'])
    assert.equal(rendered.table, ['| × | B |', '| --- | --- |', '| 2 | Solo |'].join('\n'))
    assert.deepEqual(rendered.values, [['Solo']])
  })
})

describe('workbook area guards', () => {
  const { workbookAreaGuardReason } = compileAreaHarness()

  for (const [phase, editReason, sheetReason] of [
    ['before', 'A cell edit became active before the scan could start (edit guard)', 'The active sheet changed before the scan could start'],
    // The real focus-grid payload returns an error for an edit before this guard runs.
    ['restore', 'A cell edit became active while restoring grid focus', 'The active sheet changed before the scan could start'],
    ['scan', 'A cell edit became active during the scan (edit guard)', 'The active sheet changed during the scan'],
  ]) {
    it('checks edits, sheet changes and Name Box focus in the ' + phase + ' phase', () => {
      const guard = overrides => workbookAreaGuardReason(stateFor('A1', '', overrides), SHEET, phase)
      assert.equal(guard({ editing: true, activeSheetName: 'Sheet2' }), editReason)
      assert.equal(guard({ activeSheetName: 'Sheet2', focused: true }), sheetReason)
      assert.equal(guard({ focused: true }), phase === 'scan' ? 'Focus moved back to the Name Box during the scan' : null)
      assert.equal(guard({}), null)
    })
  }
})

describe('workbook area timeout reasons', () => {
  const unavailable = stateFor('A1', null)
  const offGrid = stateFor('A1', '', { activeElementId: 'elsewhere' })
  const pollError = new Error('poll failed')

  for (const [name, first, second, reason, budget] of [
    ['budget before a poll error', unavailable, pollError, 'The area scan time budget was reached', 2],
    ['poll error before a missing formula', unavailable, pollError, 'The workbook state could not be read: poll failed'],
    ['missing formula before lost focus', unavailable, offGrid, 'The formula bar value was unavailable for A1'],
    ['unstable value', stateFor('A1', 'a'), stateFor('A1', 'b'), 'The formula bar value did not stabilize for A1 within 2 ms'],
    ['lost focus', offGrid, offGrid, 'Keyboard focus left the Excel grid during the scan'],
    ['Name Box not ready', offGrid, stateFor('A1', '', { nameBoxReady: false }), 'The Name Box was not ready for A1 within 2 ms'],
  ]) {
    it('reports ' + name, async () => {
      // Advance only on delay so each cell gets exactly two polls.
      let now = 0
      const { h, area } = makeHarness({
        areaAddress: 'A1',
        constants: {
          Date: { now: () => now },
          delay: async ms => { now += ms },
          WORKBOOK_AREA_CELL_TIMEOUT_MS: 2,
        },
        onInspect: ({ inspectCount }) => {
          if (inspectCount === 1) return stateFor('A1', '')
          const sample = inspectCount === 2 ? first : second
          if (sample instanceof Error) throw sample
          return sample
        },
      })
      const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET, undefined, budget)
      assert.deepEqual(result.failedAt, { address: 'A1', reason })
    })
  }
})

describe('workbook area scan traversal', () => {
  it('walks A1:B2 row-major with one Tab per remaining cell and records values', async () => {
    const { h, area, calls, values, payload } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.equal(result.cellsRead, 4)
    assert.deepEqual(result.cells, values)
    assert.equal(calls.tab, 3)
    assert.equal(calls.inspect, 9)
    assert.equal(calls.focusGrid, 0)
    assert.deepEqual(calls.keys, [TAB_KEY, TAB_KEY, TAB_KEY])
    assert.deepEqual(calls.actions, new Array(9).fill('inspect'))
    assertAreaCalls(calls, payload)
  })

  it('reads a single-cell area without pressing Tab', async () => {
    const { h, area, calls, payload } = makeHarness({ areaAddress: 'A1', values: ['Solo'] })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.deepEqual(result.cells, ['Solo'])
    assert.equal(calls.tab, 0)
    assert.equal(calls.inspect, 3)
    assert.deepEqual(calls.keys, [])
    assert.deepEqual(calls.actions, ['inspect', 'inspect', 'inspect'])
    assertAreaCalls(calls, payload)
  })

  it('uses focus-grid once when the Name Box retained focus, then scans', async () => {
    const { h, area, calls, payload } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onInspect: ({ area, values, index, inspectCount }) => inspectCount === 1
        ? stateFor('A1', '', { focused: true, activeElementId: 'FormulaBar-NameBox-input' })
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.equal(calls.focusGrid, 1)
    assert.equal(calls.tab, 3)
    assert.deepEqual(result.cells, ['Fruit', 'Price', 'Apple', '12.99'])
    assert.equal(calls.actions[0], 'inspect')
    assert.equal(calls.actions[1], 'focus-grid')
    assert.ok(calls.actions.slice(2).every(action => action === 'inspect'))
    assert.ok(calls.keys.every(key => key === TAB_KEY))
    assertAreaCalls(calls, payload)
  })

  it('returns incomplete without pressing Tab when grid focus cannot be restored', async () => {
    const { h, area, calls, payload } = makeHarness({
      areaAddress: 'A1',
      values: ['Solo'],
      onInspect: () => stateFor('A1', '', { focused: true, activeElementId: 'FormulaBar-NameBox-input' }),
      onFocusGrid: () => ({ ...stateFor('A1', ''), error: 'The Excel grid keyboard focus target is unavailable' }),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /focus target is unavailable/u)
    assert.equal(calls.focusGrid, 1)
    assert.equal(calls.tab, 0)
    assert.deepEqual(calls.actions, ['inspect', 'focus-grid'])
    assert.deepEqual(calls.keys, [])
    assertAreaCalls(calls, payload)
  })

  it('refuses to scan while a cell edit is already active', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1',
      values: ['Solo'],
      onInspect: () => stateFor('A1', '', { editing: true, editGuard: 'formula-bar-focus' }),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /cell edit is already active|cell edit became active/u)
    assert.equal(calls.tab, 0)
    assert.equal(calls.focusGrid, 0)
  })

  it('stops on an edit that appears mid-scan and leaves later cells unread', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onInspect: ({ area, values, index }) => index === 1
        ? stateFor(area.cells[index], values[index], { editing: true, editGuard: 'formula-bar-focus' })
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /cell edit became active/u)
    assert.equal(result.cells[0], 'Fruit')
    assert.equal(result.cells[1], null)
    assert.equal(calls.tab, 1)
    const rendered = h.renderWorkbookAreaTable(area, result.cells)
    assert.match(rendered.table, /\[unread\]/u)
  })

  it('stops on a sheet change mid-scan', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onInspect: ({ area, values, index }) => index === 1
        ? stateFor(area.cells[index], values[index], { activeSheetName: 'Other' })
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /active sheet changed/u)
    assert.equal(calls.tab, 1)
  })

  it('waits through a delayed Name Box update after Tab and records the new cell', async () => {
    let lag = 0
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onTab: () => { lag = 2 },
      onInspect: ({ calls, area, values, index }) => {
        if (calls.tab === 1 && index === 1 && lag > 0) {
          lag -= 1
          return stateFor(area.cells[0], values[0])
        }
        return stateFor(area.cells[index], values[index])
      },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.deepEqual(result.cells, ['Fruit', 'Price', 'Apple', '12.99'])
    assert.equal(calls.tab, 3)
  })

  it('treats a null formula-bar read as unread rather than an empty cell', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ area, values, index }) => index === 1
        ? stateFor(area.cells[index], null)
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /formula bar value was unavailable/u)
    assert.equal(result.cells[1], null)
    assert.equal(calls.tab, 1)
  })

  it('records a real empty-string cell as a value', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['', 'next'],
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.deepEqual(result.cells, ['', 'next'])
    assert.equal(calls.tab, 1)
  })

  it('stops when Tab shows a stable wrong address and never presses Tab again', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ area, values, index }) => index === 1
        ? stateFor('C1', 'wrong')
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /last shown: C1/u)
    assert.equal(calls.tab, 1)
    assert.equal(result.cells[1], null)
  })

  it('stops when keyboard focus leaves the grid during the scan', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ area, values, index }) => index === 1
        ? stateFor(area.cells[index], values[index], { activeElementId: 'somewhere-else' })
        : stateFor(area.cells[index], values[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /Keyboard focus left the Excel grid/u)
    assert.equal(calls.tab, 1)
  })

  it('stops before reading when the scan budget is already exhausted', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      constants: { MAX_WORKBOOK_AREA_SCAN_MS: 0 },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /time budget/u)
    assert.equal(calls.tab, 0)
  })

  it('throws promptly when the abort signal is already aborted', async () => {
    const { h, area, calls } = makeHarness({ areaAddress: 'A1:B2', values: ['a', 'b', 'c', 'd'] })
    const controller = new AbortController()
    controller.abort(new Error('area scan cancelled'))
    await assert.rejects(
      h.scanWorkbookAreaCells({}, 7, 13, area, SHEET, controller.signal),
      /area scan cancelled/u,
    )
    assert.equal(calls.inspect, 0)
    assert.equal(calls.tab, 0)
  })

  it('throws when the abort signal fires after the first cell', async () => {
    const controller = new AbortController()
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onTab: () => { controller.abort(new Error('area scan cancelled')) },
    })
    await assert.rejects(
      h.scanWorkbookAreaCells({}, 7, 13, area, SHEET, controller.signal),
      /area scan cancelled/u,
    )
    assert.equal(calls.tab, 1)
    assert.equal(calls.keys.length, 1)
    assert.equal(calls.inspect, 3)
  })

  it('returns incomplete when the initial workbook inspect throws', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      onInspect: () => { throw new Error('frame detached') },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /frame detached/u)
    assert.deepEqual(result.cells, [null, null])
    assert.equal(calls.tab, 0)
  })

  it('treats an unrecognized workbook state as unavailable', async () => {
    const { h, area } = makeHarness({
      areaAddress: 'A1',
      values: ['Solo'],
      onInspect: () => ({ recognized: false }),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /workbook state is unavailable/u)
  })

  it('retries a transient inspect failure during polling and completes the scan', async () => {
    const { h, area, calls, payload } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      onInspect: ({ calls: current, area: currentArea, values: currentValues, index }) => {
        if (current.inspect === 2) throw new Error('transient frame error')
        return stateFor(currentArea.cells[index], currentValues[index])
      },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.deepEqual(result.cells, ['Fruit', 'Price'])
    assert.ok(calls.inspect >= 6)
    assertAreaCalls(calls, payload)
  })

  it('reports the workbook read error when inspect keeps throwing during a cell', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ calls: current, area: currentArea, values: currentValues, index }) => {
        if (current.inspect === 1) return stateFor(currentArea.cells[index], currentValues[index])
        throw new Error('frame detached')
      },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /The workbook state could not be read: frame detached/u)
    assert.equal(calls.tab, 0)
  })

  it('attributes a Tab dispatch failure to the cell being read', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onTab: () => { throw new Error('Tab dispatch failed') },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /Tab dispatch failed/u)
    assert.equal(result.cells[0], 'Fruit')
    assert.equal(result.cells[1], null)
    assert.equal(calls.tab, 1)
  })

  it('stops when focus moves back to the Name Box mid-scan', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B2',
      values: ['Fruit', 'Price', 'Apple', '12.99'],
      onInspect: ({ area: currentArea, values: currentValues, index }) => index === 1
        ? stateFor(currentArea.cells[index], currentValues[index], { focused: true, activeElementId: 'FormulaBar-NameBox-input' })
        : stateFor(currentArea.cells[index], currentValues[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /Focus moved back to the Name Box during the scan/u)
    assert.equal(result.cells[1], null)
    assert.equal(calls.tab, 1)
  })

  it('stops with a Name Box not-ready reason when the address matches but the Name Box is not ready', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ area: currentArea, values: currentValues, index }) => index === 1
        ? stateFor(currentArea.cells[index], currentValues[index], { nameBoxReady: false })
        : stateFor(currentArea.cells[index], currentValues[index]),
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /Name Box was not ready for B1/u)
    assert.equal(calls.tab, 1)
  })

  it('reports a frame failure while requesting grid focus without pressing Tab', async () => {
    const { h, area, calls } = makeHarness({
      areaAddress: 'A1',
      values: ['Solo'],
      onInspect: () => stateFor('A1', '', { focused: true, activeElementId: 'FormulaBar-NameBox-input' }),
      onFocusGrid: () => { throw new Error('focus frame failed') },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /grid keyboard focus could not be restored: focus frame failed/u)
    assert.equal(calls.tab, 0)
  })

  it('ignores a stale formula-bar value at the expected address until two identical samples', async () => {
    const sequence = ['Fruit', 'Price', 'Other', 'Price', 'Price']
    let b1Polls = 0
    const { h, area, calls, payload } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      onInspect: ({ area: currentArea, values: currentValues, index }) => {
        if (index !== 1) return stateFor(currentArea.cells[index], currentValues[index])
        const value = sequence[Math.min(b1Polls, sequence.length - 1)]
        b1Polls += 1
        return stateFor(currentArea.cells[1], value)
      },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, true)
    assert.deepEqual(result.cells, ['Fruit', 'Price'])
    assert.equal(result.cells[1], 'Price')
    assert.equal(b1Polls, 5)
    assert.equal(calls.tab, 1)
    assert.deepEqual(calls.keys, [TAB_KEY])
    assertAreaCalls(calls, payload)
  })

  it('times out without recording flickering formula text that never repeats twice', async () => {
    let b1Polls = 0
    const { h, area } = makeHarness({
      areaAddress: 'A1:B1',
      values: ['Fruit', 'Price'],
      constants: { WORKBOOK_AREA_CELL_TIMEOUT_MS: 30 },
      onInspect: ({ area: currentArea, values: currentValues, index }) => {
        if (index !== 1) return stateFor(currentArea.cells[index], currentValues[index])
        b1Polls += 1
        return stateFor(currentArea.cells[1], b1Polls % 2 === 1 ? 'Price' : 'Other')
      },
    })
    const result = await h.scanWorkbookAreaCells({}, 7, 13, area, SHEET)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.equal(result.cells[1], null)
    assert.equal(result.failedAt.address, 'B1')
    assert.match(result.failedAt.reason, /formula bar value did not stabilize/u)
    assert.doesNotMatch(result.failedAt.reason, /Name Box did not show/u)
  })
})

describe('dsh_browser_workbook_search_area', () => {
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_search_area') }
  }

  const reply = {
    tabId: 7,
    frameId: 13,
    provider: 'excel-online',
    sheetName: SHEET,
    address: 'A1:C3',
    rowCount: 3,
    columnCount: 3,
    complete: true,
    cellsRead: 9,
    table: '| × | A | B | C |',
    values: [['x']],
  }
  const exec = () => ({ agent: {}, signal: new AbortController().signal })

  it('registers and forwards a basic scan to page.workbookSearchArea', async () => {
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_workbook_search_area is registered')
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({ tabId: 7, address: 'A1:C3' }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.workbookSearchArea')
      assert.equal(command.timeoutMs, 120_000)
      assert.deepEqual(command.params, { tabId: 7, address: 'A1:C3' })
      assert.deepEqual(await pending, reply)
    } finally {
      await dispose(context)
    }
  })

  it('reports reload guidance when an older extension rejects the area command', async () => {
    const { context, tool } = await mount()
    try {
      const pairingCode = (await context.credentials.readRecord(PAIRING_KEY)).key
      const { pairToken } = await call(context, 'authorize', { pairingCode })
      const { sessionToken } = await call(context, 'connect', { pairToken })
      const pending = tool.execute({ tabId: 7, address: 'A1:J10' }, exec())
      const { commands: [command] } = await call(context, 'poll', { sessionToken })
      const rejected = assert.rejects(pending, {
        message: 'The Chrome extension is out of date: it does not support workbook area scans. Reload the unpacked extension and try again.',
      })
      await call(context, 'respond', {
        sessionToken, id: command.id, ok: false,
        error: { message: 'Unsupported Chrome browser operation: page.workbookSearchArea' },
      })
      await rejected
      assert.equal(command.method, 'page.workbookSearchArea')
      assert.equal(command.timeoutMs, 165_000)
    } finally {
      await dispose(context)
    }
  })

  it('forwards multi-letter ranges with frameId and sheetName', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({
        tabId: 7, frameId: 13, address: 'AA1:AZ2', sheetName: SHEET,
      }, exec())
      const command = await answer()
      assert.deepEqual(command.params, {
        tabId: 7, frameId: 13, address: 'AA1:AZ2', sheetName: SHEET,
      })
      await pending
    } finally {
      await dispose(context)
    }
  })

  it('rejects malformed addresses and unions before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(
        tool.execute({ tabId: 7, address: 'A1:B2,C3:D4' }, exec()),
        /address must be an A1 cell or bounded rectangle/u,
      )
      await assert.rejects(
        tool.execute({ tabId: 7, address: 'Sheet1!A1:B2' }, exec()),
        /address must be an A1 cell or bounded rectangle/u,
      )
      await assert.rejects(
        tool.execute({ tabId: 7, address: 'AAAA1' }, exec()),
        /address must be an A1 cell or bounded rectangle/u,
      )
      await assert.rejects(
        tool.execute({ tabId: 7, address: 'A0' }, exec()),
        /address must be an A1 cell or bounded rectangle/u,
      )
      await assert.rejects(
        tool.execute({ tabId: 7 }, exec()),
        /Missing browser argument: address/u,
      )
    } finally {
      await dispose(context)
    }
  })
})

describe('workbook area timeouts', () => {
  it('returns the 30 s base response upload timeout plus 15 s per MB of scan payload', () => {
    const responseTimeoutMs = loadResponseTimeoutMs()
    assert.equal(responseTimeoutMs('page.workbookSearchArea', {}), 30_000)
    assert.equal(responseTimeoutMs('page.workbookSearchArea', { base64: 'x'.repeat(2 * 1024 * 1024) }), 30_000)
    assert.equal(responseTimeoutMs('page.workbookSearchArea', { table: 'x'.repeat(1024 * 1024) }), 45_000)
    assert.equal(responseTimeoutMs('page.workbookSearchArea', { values: [['x'.repeat(2 * 1024 * 1024)]] }), 60_000)
    assert.equal(responseTimeoutMs('page.screenshot', {}), 10_000)
    assert.equal(responseTimeoutMs('page.fetchFile', { base64: 'x'.repeat(1024 * 1024) }), 20_000)
  })

  it('scales the bridge timeout from the 120 s base up to the 1020 x 1020 maximum', () => {
    const helpers = loadLibTimeoutHelpers()
    assert.equal(indexConstant('WORKBOOK_AREA_BRIDGE_TIMEOUT_MS'), 120_000)
    assert.equal(indexConstant('WORKBOOK_AREA_MAX_BRIDGE_TIMEOUT_MS'), 1_100_000_000)
    assert.equal(helpers.workbookAreaCellCount('A1'), 1)
    assert.equal(helpers.workbookAreaCellCount('a1:aa5'), 135)
    assert.equal(helpers.workbookAreaCellCount('A1:AA400'), 10_800)
    assert.equal(helpers.workbookAreaCellCount('A1:AMF1020'), 1_040_400)
    assert.equal(helpers.workbookAreaCellCount('nonsense'), null)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1'), 120_000)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1:J10'), 165_000)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1:AA5'), 201_750)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1:AA400'), 11_400_000)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1:AMF1020'), 1_092_480_000)
    assert.equal(helpers.workbookAreaBridgeTimeout('A1:XFD1048576'), 1_100_000_000)
  })
})

describe('page.workbookSearchArea dispatch safety', () => {
  const activeWorkbook = (overrides) => ({
    frameId: 13,
    state: {
      provider: 'excel-online',
      activeSheetName: SHEET,
      editing: false,
      editGuard: null,
      ...(overrides || {}),
    },
  })

  it('assembles the Markdown table and values matrix after a confirmed selection', async () => {
    const { dispatch, calls } = loadAreaDispatch()
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2', sheetName: SHEET }, undefined, {})
    assert.equal(calls.getTab, 1)
    assert.deepEqual(calls.activate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(calls.windowFocus, [{ windowId: 21, props: { focused: true } }])
    assert.deepEqual(calls.delays, [])
    assert.equal(calls.resolve, 1)
    assert.equal(calls.settingsGet, 1)
    assert.deepEqual(calls.select.map(call => call.address), ['A1', 'A1:B2'])
    assert.equal(calls.select[0].sheetName, SHEET)
    assert.equal(calls.scan.length, 1)
    assert.equal(calls.scan[0].expectedSheetName, SHEET)
    assert.equal(calls.scan[0].area.normalized, 'A1:B2')
    assert.deepEqual(result, {
      tabId: 7,
      frameId: 13,
      provider: 'excel-online',
      sheetName: SHEET,
      address: 'A1:B2',
      rowCount: 2,
      columnCount: 2,
      complete: true,
      cellsRead: 4,
      table: [
        '| × | A | B |',
        '| --- | --- | --- |',
        '| 1 | v:A1 | v:B1 |',
        '| 2 | v:A2 | v:B2 |',
      ].join('\n'),
      values: [['v:A1', 'v:B1'], ['v:A2', 'v:B2']],
    })
  })

  it('reads the configured area limit and scales the scan budget', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbookSettings: { areaCellLimit: 500 },
      constants: {
        MAX_WORKBOOK_AREA_SCAN_MS: backgroundConstant('MAX_WORKBOOK_AREA_SCAN_MS'),
        WORKBOOK_AREA_CELL_TIMEOUT_MS: backgroundConstant('WORKBOOK_AREA_CELL_TIMEOUT_MS'),
      },
    })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:AA5' }, undefined, {})
    assert.equal(calls.settingsGet, 1)
    assert.equal(result.complete, true)
    assert.equal(result.cellsRead, 135)
    assert.equal(calls.scan[0].area.cellCount, 135)
    assert.equal(calls.scan[0].budgetMs, 135_000)
    assert.deepEqual(calls.select.map(call => call.address), ['A1', 'A1:AA5'])
  })

  it('rejects a large scan by default even when the stored cell limit is higher', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbookSettings: { areaCellLimit: 50_000, allowLargeScans: false },
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:AA400' }, undefined, {}),
      error => {
        assert.match(error.message, /scans over 100 x 100 cells \(10,000 cells\) are disabled by default/u)
        assert.match(error.message, /Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section\)/u)
        assert.match(error.message, /Estimated scan time: about 1 hour 48 minutes/u)
        return true
      },
    )
    assert.equal(calls.settingsGet, 1)
    assert.equal(calls.select.length, 0)
  })

  it('allows a large scan when enabled and scales its budget', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbookSettings: { areaCellLimit: 20_000, allowLargeScans: true },
      constants: {
        MAX_WORKBOOK_AREA_SCAN_MS: backgroundConstant('MAX_WORKBOOK_AREA_SCAN_MS'),
        WORKBOOK_AREA_CELL_TIMEOUT_MS: backgroundConstant('WORKBOOK_AREA_CELL_TIMEOUT_MS'),
      },
    })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:AA400' }, undefined, {})
    assert.equal(calls.settingsGet, 1)
    assert.equal(result.complete, true)
    assert.equal(result.cellsRead, 10_800)
    assert.equal(result.rowCount, 400)
    assert.equal(result.columnCount, 27)
    assert.equal(result.values.length, 400)
    assert.equal(result.values[399].length, 27)
    assert.equal(calls.scan[0].area.cellCount, 10_800)
    assert.equal(calls.scan[0].budgetMs, 10_800_000)
    assert.deepEqual(calls.select.map(call => call.address), ['A1', 'A1:AA400'])
  })

  it('falls back to the default limit when the stored setting is invalid', async () => {
    const { dispatch, calls } = loadAreaDispatch({ workbookSettings: { areaCellLimit: 1_100_000 } })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:AA5' }, undefined, {}),
      /limit is 100 cells/u,
    )
    assert.equal(calls.select.length, 0)
  })

  it('falls back to the default limit when the stored setting cannot be read', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbookSettingsError: new Error('storage unavailable'),
      constants: {
        MAX_WORKBOOK_AREA_SCAN_MS: backgroundConstant('MAX_WORKBOOK_AREA_SCAN_MS'),
        WORKBOOK_AREA_CELL_TIMEOUT_MS: backgroundConstant('WORKBOOK_AREA_CELL_TIMEOUT_MS'),
      },
    })
    const small = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:J10' }, undefined, {})
    assert.equal(small.complete, true)
    assert.equal(small.cellsRead, 100)
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:K10' }, undefined, {}),
      /limit is 100 cells/u,
    )
    assert.equal(calls.settingsGet, 2)
  })

  it('includes truncatedCells and failedAt in the assembled result when present', async () => {
    const cap = backgroundConstant('MAX_WORKBOOK_AREA_CELL_CHARS')
    const { dispatch } = loadAreaDispatch({
      scan: () => ({
        complete: false,
        cells: ['x'.repeat(cap + 1), null],
        cellsRead: 1,
        failedAt: { address: 'B1', reason: 'stopped' },
      }),
    })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B1' }, undefined, {})
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 1)
    assert.deepEqual(result.truncatedCells, ['A1'])
    assert.deepEqual(result.failedAt, { address: 'B1', reason: 'stopped' })
    assert.deepEqual(result.values, [['x'.repeat(cap), null]])
  })

  it('activates an inactive tab before resolving the workbook', async () => {
    const { dispatch, calls } = loadAreaDispatch({ tab: { id: 7, active: false } })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {})
    assert.equal(result.complete, true)
    assert.deepEqual(calls.activate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(calls.windowFocus, [{ windowId: 21, props: { focused: true } }])
    assert.deepEqual(calls.delays, [1_500])
    assert.equal(calls.resolve, 1)
    assert.equal(calls.select.length, 2)
    assert.equal(calls.scan.length, 1)
  })

  it('still scans when the window focus request is rejected', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      tab: { id: 7, active: false },
      windowUpdateError: new Error('window focus unavailable'),
    })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {})
    assert.equal(result.complete, true)
    assert.deepEqual(calls.activate, [{ tabId: 7, props: { active: true } }])
    assert.equal(calls.windowFocus.length, 1)
    assert.deepEqual(calls.delays, [1_500])
    assert.equal(calls.scan.length, 1)
  })

  it('rejects non-Excel providers', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbook: { frameId: 0, state: { provider: 'google-sheets', activeSheetName: SHEET, editing: false } },
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1' }, undefined, {}),
      /Workbook area reads are currently available only for Excel Online/u,
    )
    assert.equal(calls.select.length, 0)
  })

  it('validates the expected sheet name length and rejects a mismatch', async () => {
    const { dispatch, calls } = loadAreaDispatch()
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1', sheetName: 'x'.repeat(32) }, undefined, {}),
      /sheetName must be a non-empty Excel sheet name of at most 31 characters/u,
    )
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1', sheetName: '' }, undefined, {}),
      /sheetName must be a non-empty Excel sheet name of at most 31 characters/u,
    )
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1', sheetName: 'Other' }, undefined, {}),
      /requested sheet does not match the active Excel sheet/u,
    )
    assert.equal(calls.select.length, 0)
  })

  it('rejects an active edit guard', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      workbook: activeWorkbook({ editing: true, editGuard: 'formula-bar-focus' }),
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {}),
      error => {
        assert.match(error.message, /^Page error: /u)
        assert.match(error.message, /Workbook navigation stopped because focus is in an editable control/u)
        return true
      },
    )
    assert.equal(calls.select.length, 0)
  })

  it('rejects an unconfirmed navigation and reports its reason', async () => {
    const first = loadAreaDispatch({ select: { confirmed: false, reason: 'selection timed out' } })
    await assert.rejects(
      first.dispatch('page.workbookSearchArea', { tabId: 7, address: 'B2' }, undefined, {}),
      error => {
        assert.match(error.message, /^Page error: /u)
        assert.match(error.message, /Workbook area could not select B2: selection timed out/u)
        return true
      },
    )
    assert.equal(first.calls.scan.length, 0)
    const second = loadAreaDispatch({ select: { confirmed: false } })
    await assert.rejects(
      second.dispatch('page.workbookSearchArea', { tabId: 7, address: 'B2' }, undefined, {}),
      error => {
        assert.match(error.message, /^Page error: /u)
        assert.match(error.message, /Workbook area could not select B2: the selection was not confirmed/u)
        return true
      },
    )
    assert.equal(second.calls.scan.length, 0)
  })

  it('rejects a confirmed selection whose anchor is a different cell', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      select: ({ address }) => address === 'A1'
        ? { confirmed: true, selection: { sheetName: SHEET, address: 'A1' } }
        : { confirmed: true, selection: { sheetName: SHEET, address: 'A2', range: 'A1:B2' } },
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {}),
      /Workbook area selection did not confirm the requested range A1:B2/u,
    )
    assert.equal(calls.scan.length, 0)
  })

  it('rejects a mismatched anchor preparation selection', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      select: () => ({ confirmed: true, selection: { sheetName: SHEET, address: 'A2' } }),
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {}),
      /Workbook area anchor selection did not confirm A1/u,
    )
    assert.equal(calls.scan.length, 0)
  })

  it('rejects a confirmed multi-cell selection whose range does not match', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      select: ({ address }) => address === 'A1'
        ? { confirmed: true, selection: { sheetName: SHEET, address: 'A1' } }
        : { confirmed: true, selection: { sheetName: SHEET, address: 'A1', range: 'A1:B2' } },
    })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:C2' }, undefined, {}),
      /did not confirm the requested range A1:C2/u,
    )
    assert.equal(calls.scan.length, 0)
  })

  it('accepts a single-cell selection without a range field', async () => {
    const { dispatch, calls } = loadAreaDispatch({
      select: { confirmed: true, selection: { sheetName: SHEET, address: 'B2' } },
      scan: () => ({ complete: true, cells: ['Solo'], cellsRead: 1 }),
    })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'b2' }, undefined, {})
    assert.equal(calls.scan.length, 1)
    assert.equal(result.address, 'B2')
    assert.equal(result.complete, true)
    assert.equal(result.cellsRead, 1)
    assert.deepEqual(result.values, [['Solo']])
    assert.equal(result.failedAt, undefined)
  })

  it('returns an explicit incomplete table when the debugger cannot attach', async () => {
    const { dispatch, calls } = loadAreaDispatch({ withDebuggerError: new Error('debugger attach failed') })
    const result = await dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, undefined, {})
    assert.equal(calls.scan.length, 0)
    assert.equal(result.complete, false)
    assert.equal(result.cellsRead, 0)
    assert.equal(result.failedAt.address, 'A1')
    assert.match(result.failedAt.reason, /debugger attach failed/u)
    assert.deepEqual(result.values, [[null, null], [null, null]])
    assert.equal(result.table, [
      '| × | A | B |',
      '| --- | --- | --- |',
      '| 1 | [unread] | [unread] |',
      '| 2 | [unread] | [unread] |',
    ].join('\n'))
  })

  it('rethrows AbortError instead of returning a partial table', async () => {
    const abort = Object.assign(new Error('area scan cancelled'), { name: 'AbortError' })
    const { dispatch } = loadAreaDispatch({ withDebuggerError: abort })
    await assert.rejects(
      dispatch('page.workbookSearchArea', { tabId: 7, address: 'A1:B2' }, new AbortController().signal, {}),
      /area scan cancelled/u,
    )
  })
})
