import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  DEFAULT_GOOGLE_SHEETS_AREA_CELLS,
  GOOGLE_SHEETS_SETTINGS_KEY,
  LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD,
  MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS,
  applyGoogleSheetsSettings,
  googleSheetsLargeReadsEnabled,
  loadGoogleSheetsSettingsInto,
  normalizeGoogleSheetsAreaCellLimit,
  normalizeGoogleSheetsSettings,
  readGoogleSheetsSettings,
  saveGoogleSheetsSettings,
} from '../extension/google-sheets-settings.js'

const optionsHtml = await readFile(new URL('../extension/options.html', import.meta.url), 'utf8')
const optionsJs = await readFile(new URL('../extension/options.js', import.meta.url), 'utf8')
const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const sheetsModuleSource = await readFile(new URL('../extension/google-sheets.js', import.meta.url), 'utf8')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')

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

describe('Google Sheets settings model', () => {
  it('defines a 10,000-cell default, a 10,000-cell opt-in threshold, and a 1020 x 1020 maximum', () => {
    assert.equal(GOOGLE_SHEETS_SETTINGS_KEY, 'dshBrowserGoogleSheetsSettings')
    assert.equal(DEFAULT_GOOGLE_SHEETS_AREA_CELLS, 10_000)
    assert.equal(LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD, 10_000)
    assert.equal(MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS, 1_040_400)
  })

  it('accepts whole limits from 1 to 1,040,400 and falls back to the default otherwise', () => {
    assert.equal(normalizeGoogleSheetsAreaCellLimit(1), 1)
    assert.equal(normalizeGoogleSheetsAreaCellLimit(500), 500)
    assert.equal(normalizeGoogleSheetsAreaCellLimit(10_000), 10_000)
    assert.equal(normalizeGoogleSheetsAreaCellLimit(1_040_400), 1_040_400)
    for (const bad of [
      undefined, null, 0, -1, 1.5, 1_040_401, 5_000_000, '500', Number.NaN,
      Number.POSITIVE_INFINITY, 2 ** 53,
    ]) {
      assert.equal(normalizeGoogleSheetsAreaCellLimit(bad), 10_000, String(bad) + ' falls back to the default')
    }
  })

  it('treats large reads as opt-in only', () => {
    assert.equal(googleSheetsLargeReadsEnabled({ allowLargeReads: true }), true)
    for (const stored of [undefined, null, [], 'true', {}, { allowLargeReads: false }, { allowLargeReads: 'true' }, { allowLargeReads: 1 }]) {
      assert.equal(googleSheetsLargeReadsEnabled(stored), false, String(stored) + ' is not opt-in')
    }
  })

  it('normalizes settings and caps a stored large limit when large reads are off', () => {
    assert.deepEqual(normalizeGoogleSheetsSettings(undefined), { areaCellLimit: 10_000, allowLargeReads: false })
    assert.deepEqual(normalizeGoogleSheetsSettings({ areaCellLimit: 500 }), { areaCellLimit: 500, allowLargeReads: false })
    assert.deepEqual(
      normalizeGoogleSheetsSettings({ areaCellLimit: 50_000, allowLargeReads: false }),
      { areaCellLimit: 10_000, allowLargeReads: false },
    )
    assert.deepEqual(
      normalizeGoogleSheetsSettings({ areaCellLimit: 50_000, allowLargeReads: true }),
      { areaCellLimit: 50_000, allowLargeReads: true },
    )
    assert.deepEqual(
      normalizeGoogleSheetsSettings({ areaCellLimit: 1_040_400, allowLargeReads: true }),
      { areaCellLimit: 1_040_400, allowLargeReads: true },
    )
    assert.deepEqual(normalizeGoogleSheetsSettings({ areaCellLimit: 0, allowLargeReads: true }), { areaCellLimit: 10_000, allowLargeReads: true })
    assert.deepEqual(normalizeGoogleSheetsSettings([]), { areaCellLimit: 10_000, allowLargeReads: false })
  })

  it('reads effective settings through storage and reports unreadable storage', async () => {
    const found = fakeStorage({ areaCellLimit: 50_000, allowLargeReads: true })
    assert.deepEqual(await readGoogleSheetsSettings(found.storage), { areaCellLimit: 50_000, allowLargeReads: true, available: true })
    assert.deepEqual(found.calls.get, [GOOGLE_SHEETS_SETTINGS_KEY])

    const missing = fakeStorage()
    assert.deepEqual(await readGoogleSheetsSettings(missing.storage), { areaCellLimit: 10_000, allowLargeReads: false, available: true })

    const largeButOff = fakeStorage({ areaCellLimit: 50_000 })
    assert.deepEqual(await readGoogleSheetsSettings(largeButOff.storage), { areaCellLimit: 10_000, allowLargeReads: false, available: true })

    const unreadable = fakeStorage(undefined, { rejects: true })
    assert.deepEqual(await readGoogleSheetsSettings(unreadable.storage), { areaCellLimit: 10_000, allowLargeReads: false, available: false })
  })

  it('saves valid settings and rejects limits over 10,000 without the opt-in', async () => {
    const small = fakeStorage()
    assert.deepEqual(
      await saveGoogleSheetsSettings(small.storage, { areaCellLimit: 500, allowLargeReads: false }),
      { areaCellLimit: 500, allowLargeReads: false },
    )
    assert.deepEqual(small.calls.set, [{ [GOOGLE_SHEETS_SETTINGS_KEY]: { areaCellLimit: 500, allowLargeReads: false } }])

    const large = fakeStorage()
    assert.deepEqual(
      await saveGoogleSheetsSettings(large.storage, { areaCellLimit: 1_040_400, allowLargeReads: true }),
      { areaCellLimit: 1_040_400, allowLargeReads: true },
    )
    assert.deepEqual(large.calls.set, [{ [GOOGLE_SHEETS_SETTINGS_KEY]: { areaCellLimit: 1_040_400, allowLargeReads: true } }])

    const blocked = fakeStorage()
    await assert.rejects(
      saveGoogleSheetsSettings(blocked.storage, { areaCellLimit: 50_000, allowLargeReads: false }),
      /must be 1 to 10000 cells unless large reads are enabled/u,
    )
    assert.deepEqual(blocked.calls.set, [])

    for (const entry of [
      { areaCellLimit: 0, allowLargeReads: true },
      { areaCellLimit: 1_040_401, allowLargeReads: true },
      { areaCellLimit: 1.5, allowLargeReads: true },
      { areaCellLimit: '500', allowLargeReads: true },
      { areaCellLimit: undefined, allowLargeReads: true },
      { areaCellLimit: 50_000, allowLargeReads: 'true' },
    ]) {
      const rejected = fakeStorage()
      await assert.rejects(
        saveGoogleSheetsSettings(rejected.storage, entry),
        /must be|whole number from 1 to 1040400/u,
        JSON.stringify(entry) + ' is rejected',
      )
      assert.deepEqual(rejected.calls.set, [], JSON.stringify(entry) + ' does not write')
    }
  })

  it('applies settings to the options controls and disables them when unreadable', async () => {
    const input = { value: '', max: '', disabled: false }
    const checkbox = { checked: true, disabled: false }
    applyGoogleSheetsSettings(input, checkbox, { areaCellLimit: 500, allowLargeReads: false })
    assert.equal(input.value, '500')
    assert.equal(input.max, '10000')
    assert.equal(checkbox.checked, false)

    applyGoogleSheetsSettings(input, checkbox, { areaCellLimit: 50_000, allowLargeReads: true })
    assert.equal(input.value, '50000')
    assert.equal(input.max, '1040400')
    assert.equal(checkbox.checked, true)

    assert.doesNotThrow(() => applyGoogleSheetsSettings(null, null, { areaCellLimit: 10_000, allowLargeReads: false }))

    const stored = fakeStorage({ areaCellLimit: 50_000, allowLargeReads: true })
    const loadedInput = { value: '', max: '', disabled: false }
    const loadedCheckbox = { checked: false, disabled: false }
    assert.deepEqual(
      await loadGoogleSheetsSettingsInto(stored.storage, loadedInput, loadedCheckbox),
      { areaCellLimit: 50_000, allowLargeReads: true, available: true },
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
      await loadGoogleSheetsSettingsInto(unreadable.storage, fallbackInput, fallbackCheckbox),
      { areaCellLimit: 10_000, allowLargeReads: false, available: false },
    )
    assert.equal(fallbackInput.value, '10000')
    assert.equal(fallbackInput.max, '10000')
    assert.equal(fallbackInput.disabled, true)
    assert.equal(fallbackCheckbox.checked, false)
    assert.equal(fallbackCheckbox.disabled, true)
  })
})

describe('spreadsheet settings extension wiring', () => {
  const panelStart = optionsHtml.indexOf('id="workbooks"')
  const panelEnd = optionsHtml.indexOf('id="notes"')
  const panel = optionsHtml.slice(panelStart, panelEnd)

  it('keeps one Spreadsheet Settings tab with separate Excel Online and Google Sheets subsections', () => {
    assert.match(optionsHtml, /id="tab-workbooks"[^>]*aria-controls="workbooks"[^>]*>Spreadsheet Settings<\/button>/u)
    assert.doesNotMatch(optionsHtml, /id="tab-google-sheets"/u)
    assert.doesNotMatch(optionsHtml, />Google Sheets Settings<\/button>/u)
    assert.match(panel, /id="excel-online-settings"/u)
    assert.match(panel, /id="google-sheets-settings"/u)
    assert.match(panel, /<form id="workbook-settings-form"/u)
    assert.match(panel, /<form id="google-sheets-settings-form"/u)
  })

  it('presents a Google Sheets read limit with an off-by-default large-read opt-in', () => {
    assert.match(panel, /<h3 id="google-sheets-settings-heading">Google Sheets range reads<\/h3>/u)
    assert.match(panel, /<input id="google-sheets-area-cell-limit"[^>]*type="number"[^>]*min="1" max="1040400" step="1"[^>]*value="10000"/u)
    assert.match(panel, /<input id="google-sheets-allow-large-reads" type="checkbox"/u)
    assert.doesNotMatch(panel, /id="google-sheets-allow-large-reads"[^>]*checked/u)
    assert.match(panel, /id="google-sheets-allow-large-reads-help"/u)
    assert.match(panel, /id="google-sheets-limit-note"/u)
    assert.match(panel, /id="google-sheets-settings-status"/u)
    assert.match(panel, /disabled by default/u)
    assert.match(panel, /Clipboard access must be enabled/u)
    assert.match(panel, /10,000 cells/u)
    assert.match(panel, /1,040,400 cells/u)
  })

  it('loads, updates, and saves the Google Sheets settings from the options page', () => {
    assert.match(optionsJs, /loadGoogleSheetsSettingsInto\(chrome\.storage, googleSheetsAreaCellLimitInput, googleSheetsAllowLargeReadsInput\)/u)
    assert.match(optionsJs, /saveGoogleSheetsSettings\(chrome\.storage, \{ areaCellLimit: limit, allowLargeReads \}\)/u)
    assert.match(optionsJs, /if \(!googleSheetsSettingsLoaded\)/u)
    assert.match(optionsJs, /googleSheetsAllowLargeReadsInput\.addEventListener\('change', updateGoogleSheetsLimitNote\)/u)
    assert.match(optionsJs, /googleSheetsAreaCellLimitInput\.max = String\(maximum\)/u)
    assert.match(optionsJs, /updateGoogleSheetsLimitNote\(\)/u)
  })

  it('reads Google Sheets settings in the range-read handler and passes them to area validation', () => {
    assert.match(backgroundSource, /import \{ readGoogleSheetsSettings \} from '\.\/google-sheets-settings\.js'/u)
    assert.match(backgroundSource, /readGoogleSheetsSettings\(chrome\.storage\)/u)
    assert.match(backgroundSource, /requireGoogleSheetsArea\(params\.address, sheetsSettings\.areaCellLimit, sheetsSettings\.allowLargeReads\)/u)
    assert.match(sheetsModuleSource, /Spreadsheet Settings tab, Google Sheets section/u)
  })

  it('documents both customizable spreadsheet settings', () => {
    assert.match(readmeSource, /Spreadsheet Settings tab, Excel Online section/u)
    assert.match(readmeSource, /Spreadsheet Settings tab, Google Sheets section/u)
    assert.match(readmeSource, /default 10,000 cells/u)
    const sheetsRow = skillSource.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_google_sheets` |'))
    assert.ok(sheetsRow, 'Google Sheets tool row exists')
    assert.match(sheetsRow, /Spreadsheet Settings tab, Google Sheets section/u)
    const definition = libSource.slice(libSource.indexOf("name: 'dsh_browser_google_sheets',"))
    assert.match(definition, /Spreadsheet Settings tab, Google Sheets section/u)
  })
})
