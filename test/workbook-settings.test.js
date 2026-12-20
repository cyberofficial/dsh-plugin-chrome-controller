import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  DEFAULT_WORKBOOK_AREA_CELLS,
  LARGE_WORKBOOK_AREA_CELL_THRESHOLD,
  MAX_WORKBOOK_AREA_COLUMNS,
  MAX_WORKBOOK_AREA_ROWS,
  MAX_WORKBOOK_AREA_SETTING_CELLS,
  WORKBOOK_AREA_ESTIMATE_BASE_MS,
  WORKBOOK_AREA_ESTIMATE_MS_PER_CELL,
  WORKBOOK_SETTINGS_KEY,
  applyWorkbookSettings,
  estimateWorkbookAreaScanMs,
  formatDurationMs,
  formatWorkbookAreaScanEstimate,
  loadWorkbookSettingsInto,
  normalizeWorkbookAreaCellLimit,
  normalizeWorkbookSettings,
  readWorkbookSettings,
  saveWorkbookSettings,
  workbookLargeScansEnabled,
} from '../extension/workbook-settings.js'

const optionsHtml = await readFile(new URL('../extension/options.html', import.meta.url), 'utf8')
const optionsJs = await readFile(new URL('../extension/options.js', import.meta.url), 'utf8')
const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'))
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))

function fakeStorage(stored, { rejects = false } = {}) {
  const calls = { get: [], set: [] }
  return {
    calls,
    storage: {
      local: {
        async get(key) {
          calls.get.push(key)
          if (rejects) throw new Error('storage unavailable')
          return stored === undefined ? {} : { [key]: stored }
        },
        async set(value) {
          calls.set.push(value)
        },
      },
    },
  }
}

describe('workbook settings model', () => {
  it('defines a 1020 x 1020 maximum with a default of 100 cells', () => {
    assert.equal(DEFAULT_WORKBOOK_AREA_CELLS, 100)
    assert.equal(MAX_WORKBOOK_AREA_ROWS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_COLUMNS, 1020)
    assert.equal(MAX_WORKBOOK_AREA_SETTING_CELLS, 1_040_400)
    assert.equal(LARGE_WORKBOOK_AREA_CELL_THRESHOLD, 10_000)
    assert.equal(WORKBOOK_SETTINGS_KEY, 'dshBrowserWorkbookSettings')
  })

  it('accepts whole limits from 1 to 1,040,400 and falls back to the default otherwise', () => {
    assert.equal(normalizeWorkbookAreaCellLimit(1), 1)
    assert.equal(normalizeWorkbookAreaCellLimit(100), 100)
    assert.equal(normalizeWorkbookAreaCellLimit(500), 500)
    assert.equal(normalizeWorkbookAreaCellLimit(10_000), 10_000)
    assert.equal(normalizeWorkbookAreaCellLimit(1_040_400), 1_040_400)
    for (const bad of [
      undefined, null, 0, -1, 1.5, 1_040_401, 5_000_000, '500', Number.NaN,
      Number.POSITIVE_INFINITY, 2 ** 53,
    ]) {
      assert.equal(normalizeWorkbookAreaCellLimit(bad), 100, String(bad) + ' falls back to the default')
    }
  })

  it('treats large scans as opt-in only', () => {
    assert.equal(workbookLargeScansEnabled({ allowLargeScans: true }), true)
    for (const stored of [undefined, null, [], 'true', {}, { allowLargeScans: false }, { allowLargeScans: 'true' }, { allowLargeScans: 1 }]) {
      assert.equal(workbookLargeScansEnabled(stored), false, String(stored) + ' is not opt-in')
    }
  })

  it('normalizes settings and caps a stored large limit when large scans are off', () => {
    assert.deepEqual(normalizeWorkbookSettings(undefined), { areaCellLimit: 100, allowLargeScans: false })
    assert.deepEqual(normalizeWorkbookSettings({ areaCellLimit: 500 }), { areaCellLimit: 500, allowLargeScans: false })
    assert.deepEqual(normalizeWorkbookSettings({ areaCellLimit: 50_000, allowLargeScans: false }), { areaCellLimit: 10_000, allowLargeScans: false })
    assert.deepEqual(normalizeWorkbookSettings({ areaCellLimit: 50_000, allowLargeScans: true }), { areaCellLimit: 50_000, allowLargeScans: true })
    assert.deepEqual(normalizeWorkbookSettings({ areaCellLimit: 1_040_400, allowLargeScans: true }), { areaCellLimit: 1_040_400, allowLargeScans: true })
    assert.deepEqual(normalizeWorkbookSettings({ areaCellLimit: 0, allowLargeScans: true }), { areaCellLimit: 100, allowLargeScans: true })
    assert.deepEqual(normalizeWorkbookSettings([]), { areaCellLimit: 100, allowLargeScans: false })
  })

  it('reads effective settings through storage and reports unreadable storage', async () => {
    const found = fakeStorage({ areaCellLimit: 50_000, allowLargeScans: true })
    assert.deepEqual(await readWorkbookSettings(found.storage), { areaCellLimit: 50_000, allowLargeScans: true, available: true })
    assert.deepEqual(found.calls.get, [WORKBOOK_SETTINGS_KEY])

    const missing = fakeStorage()
    assert.deepEqual(await readWorkbookSettings(missing.storage), { areaCellLimit: 100, allowLargeScans: false, available: true })

    const largeButOff = fakeStorage({ areaCellLimit: 50_000 })
    assert.deepEqual(await readWorkbookSettings(largeButOff.storage), { areaCellLimit: 10_000, allowLargeScans: false, available: true })

    const unreadable = fakeStorage(undefined, { rejects: true })
    assert.deepEqual(await readWorkbookSettings(unreadable.storage), { areaCellLimit: 100, allowLargeScans: false, available: false })
  })

  it('saves valid settings and rejects limits over 10,000 without the opt-in', async () => {
    const small = fakeStorage()
    assert.deepEqual(
      await saveWorkbookSettings(small.storage, { areaCellLimit: 500, allowLargeScans: false }),
      { areaCellLimit: 500, allowLargeScans: false },
    )
    assert.deepEqual(small.calls.set, [{ [WORKBOOK_SETTINGS_KEY]: { areaCellLimit: 500, allowLargeScans: false } }])

    const large = fakeStorage()
    assert.deepEqual(
      await saveWorkbookSettings(large.storage, { areaCellLimit: 1_040_400, allowLargeScans: true }),
      { areaCellLimit: 1_040_400, allowLargeScans: true },
    )
    assert.deepEqual(large.calls.set, [{ [WORKBOOK_SETTINGS_KEY]: { areaCellLimit: 1_040_400, allowLargeScans: true } }])

    const blocked = fakeStorage()
    await assert.rejects(
      saveWorkbookSettings(blocked.storage, { areaCellLimit: 50_000, allowLargeScans: false }),
      /must be 1 to 10000 cells unless large scans are enabled/u,
    )
    assert.deepEqual(blocked.calls.set, [])

    for (const entry of [
      { areaCellLimit: 0, allowLargeScans: true },
      { areaCellLimit: 1_040_401, allowLargeScans: true },
      { areaCellLimit: 1.5, allowLargeScans: true },
      { areaCellLimit: '500', allowLargeScans: true },
      { areaCellLimit: undefined, allowLargeScans: true },
      { areaCellLimit: 50_000, allowLargeScans: 'true' },
    ]) {
      const rejected = fakeStorage()
      await assert.rejects(
        saveWorkbookSettings(rejected.storage, entry),
        /must be|whole number from 1 to 1040400/u,
        JSON.stringify(entry) + ' is rejected',
      )
      assert.deepEqual(rejected.calls.set, [], JSON.stringify(entry) + ' does not write')
    }
  })

  it('applies settings to the options controls and disables them when unreadable', async () => {
    const input = { value: '', max: '', disabled: false }
    const checkbox = { checked: true, disabled: false }
    applyWorkbookSettings(input, checkbox, { areaCellLimit: 500, allowLargeScans: false })
    assert.equal(input.value, '500')
    assert.equal(input.max, '10000')
    assert.equal(checkbox.checked, false)

    applyWorkbookSettings(input, checkbox, { areaCellLimit: 50_000, allowLargeScans: true })
    assert.equal(input.value, '50000')
    assert.equal(input.max, '1040400')
    assert.equal(checkbox.checked, true)

    assert.doesNotThrow(() => applyWorkbookSettings(null, null, { areaCellLimit: 100, allowLargeScans: false }))

    const stored = fakeStorage({ areaCellLimit: 50_000, allowLargeScans: true })
    const loadedInput = { value: '', max: '', disabled: false }
    const loadedCheckbox = { checked: false, disabled: false }
    assert.deepEqual(
      await loadWorkbookSettingsInto(stored.storage, loadedInput, loadedCheckbox),
      { areaCellLimit: 50_000, allowLargeScans: true, available: true },
    )
    assert.equal(loadedInput.value, '50000')
    assert.equal(loadedInput.max, '1040400')
    assert.equal(loadedInput.disabled, false)
    assert.equal(loadedCheckbox.checked, true)
    assert.equal(loadedCheckbox.disabled, false)

    const unreadable = fakeStorage(undefined, { rejects: true })
    const fallbackInput = { value: '', max: '', disabled: false }
    const fallbackCheckbox = { checked: true, disabled: false }
    assert.deepEqual(
      await loadWorkbookSettingsInto(unreadable.storage, fallbackInput, fallbackCheckbox),
      { areaCellLimit: 100, allowLargeScans: false, available: false },
    )
    assert.equal(fallbackInput.value, '100')
    assert.equal(fallbackInput.max, '10000')
    assert.equal(fallbackInput.disabled, true)
    assert.equal(fallbackCheckbox.checked, false)
    assert.equal(fallbackCheckbox.disabled, true)
  })
})

describe('workbook area time estimates', () => {
  it('estimates a fixed selection cost plus about 0.6 seconds per cell', () => {
    assert.equal(WORKBOOK_AREA_ESTIMATE_BASE_MS, 2_000)
    assert.equal(WORKBOOK_AREA_ESTIMATE_MS_PER_CELL, 600)
    assert.equal(estimateWorkbookAreaScanMs(1), 2_600)
    assert.equal(estimateWorkbookAreaScanMs(100), 62_000)
    assert.equal(estimateWorkbookAreaScanMs(500), 302_000)
    assert.equal(estimateWorkbookAreaScanMs(10_000), 6_002_000)
    assert.equal(estimateWorkbookAreaScanMs(1_040_400), 624_242_000)
    for (const bad of [undefined, null, 0, -1, 1.5, '100']) {
      assert.equal(estimateWorkbookAreaScanMs(bad), null, String(bad) + ' has no estimate')
    }
  })

  it('formats concise durations for seconds through days', () => {
    assert.equal(formatDurationMs(1000), '1 second')
    assert.equal(formatDurationMs(59_000), '59 seconds')
    assert.equal(formatDurationMs(60_000), '1 minute')
    assert.equal(formatDurationMs(120_000), '2 minutes')
    assert.equal(formatDurationMs(3_600_000), '1 hour')
    assert.equal(formatDurationMs(6_002_000), '1 hour 40 minutes')
    assert.equal(formatDurationMs(86_400_000), '1 day')
    assert.equal(formatDurationMs(624_242_000), '7 days 5 hours')
  })

  it('gives the same headline estimates shown in the settings page', () => {
    assert.equal(formatWorkbookAreaScanEstimate(100), 'about 1 minute')
    assert.equal(formatWorkbookAreaScanEstimate(500), 'about 5 minutes')
    assert.equal(formatWorkbookAreaScanEstimate(10_000), 'about 1 hour 40 minutes')
    assert.equal(formatWorkbookAreaScanEstimate(1_040_400), 'about 7 days 5 hours')
    assert.equal(formatWorkbookAreaScanEstimate(0), 'unknown')
    assert.equal(formatWorkbookAreaScanEstimate('nonsense'), 'unknown')
  })
})

describe('workbook settings extension wiring', () => {
  it('presents one Spreadsheet Settings tab with Excel Online and Google Sheets subsections', () => {
    assert.match(optionsHtml, /id="tab-workbooks"[^>]*aria-controls="workbooks"[^>]*>Spreadsheet Settings<\/button>/u)
    assert.doesNotMatch(optionsHtml, /id="tab-workbooks"[^>]*>Workbooks<\/button>/u)
    assert.match(optionsHtml, /<h2>Spreadsheet settings<\/h2>/u)
    assert.match(optionsHtml, /id="excel-online-settings"/u)
    assert.match(optionsHtml, /<h3 id="excel-online-settings-heading">Excel Online area scans<\/h3>/u)
    assert.match(optionsHtml, /id="google-sheets-settings"/u)
    assert.match(optionsHtml, /<h3 id="google-sheets-settings-heading">Google Sheets range reads<\/h3>/u)
    assert.match(optionsHtml, /<section class="panel" id="workbooks" role="tabpanel" aria-labelledby="tab-workbooks"/u)
    assert.match(optionsHtml, /<form id="workbook-settings-form"/u)
    assert.match(optionsHtml, /<input id="workbook-area-cell-limit"[^>]*type="number"[^>]*min="1" max="1040400" step="1"[^>]*value="100"/u)
    assert.match(optionsHtml, /<input id="workbook-allow-large-scans" type="checkbox"/u)
    assert.doesNotMatch(optionsHtml, /id="workbook-allow-large-scans"[^>]*checked/u)
    assert.match(optionsHtml, /id="workbook-area-estimate"/u)
    assert.match(optionsHtml, /id="workbook-settings-status"/u)
    assert.ok(optionsHtml.includes(formatWorkbookAreaScanEstimate(100)), 'default estimate matches the helper')
    assert.ok(optionsHtml.includes(formatWorkbookAreaScanEstimate(1_040_400)), 'maximum estimate matches the helper')
    assert.match(optionsHtml, /disabled by default/u)
    assert.match(optionsHtml, /Designed|Large scans|large scans/u)
  })

  it('loads, estimates, and saves both settings from the options page', () => {
    assert.match(optionsJs, /loadWorkbookSettingsInto\(chrome\.storage, workbookAreaCellLimitInput, workbookAllowLargeScansInput\)/u)
    assert.match(optionsJs, /saveWorkbookSettings\(chrome\.storage, \{ areaCellLimit: limit, allowLargeScans \}\)/u)
    assert.match(optionsJs, /formatWorkbookAreaScanEstimate\(limit\)/u)
    assert.match(optionsJs, /formatWorkbookAreaScanEstimate\(MAX_WORKBOOK_AREA_SETTING_CELLS\)/u)
    assert.match(optionsJs, /workbookAllowLargeScansInput\.checked/u)
    assert.match(optionsJs, /workbookAreaCellLimitInput\.max = String\(maximum\)/u)
    assert.match(optionsJs, /workbookAllowLargeScansInput\.addEventListener\('change', updateWorkbookEstimate\)/u)
    assert.match(optionsJs, /if \(!workbookSettingsLoaded\)/u)
  })

  it('reads both settings in the workbook search handler and passes them to area validation', () => {
    assert.match(backgroundSource, /readWorkbookSettings\(chrome\.storage\)/u)
    assert.match(backgroundSource, /requireWorkbookArea\(\s*params\.address, workbookSettings\.areaCellLimit, workbookSettings\.allowLargeScans\)/u)
    assert.match(backgroundSource, /Chrome Controller settings \(Spreadsheet Settings tab, Excel Online section\)/u)
    assert.match(backgroundSource, /LARGE_WORKBOOK_AREA_CELL_THRESHOLD/u)
    assert.match(backgroundSource, /MAX_WORKBOOK_AREA_ROWS/u)
    assert.match(backgroundSource, /MAX_WORKBOOK_AREA_COLUMNS/u)
    assert.match(backgroundSource, /scanWorkbookAreaCells\(target, tabId, frameId, area, expectedSheetName, signal, scanBudgetMs\)/u)
  })

  it('documents the large-grid and estimate behavior in the README', () => {
    assert.match(readmeSource, /1020 x 1020/u)
    assert.match(readmeSource, /disabled by default/u)
    assert.match(readmeSource, /time estimate/u)
    assert.match(readmeSource, /Spreadsheet Settings tab, Excel Online section/u)
  })

  it('keeps the manifest and package versions in sync', () => {
    assert.equal(manifest.version, packageJson.version)
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/u)
  })
})
