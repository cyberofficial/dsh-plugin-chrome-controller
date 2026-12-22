import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'
import {
  GOOGLE_SHEETS_DEFAULT_AREA_CELLS,
  GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD,
  GOOGLE_SHEETS_MAX_AREA_CELL_CHARS,
  GOOGLE_SHEETS_MAX_AREA_COLUMNS,
  GOOGLE_SHEETS_MAX_AREA_ROWS,
  GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS,
  GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS,
  GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS,
  extractAreaCellsFromTsv,
  googleSheetsEditReadbackMatches,
  normalizeGoogleSheetsFormulaText,
  parseGoogleSheetsAddress,
  parseTsv,
  renderGoogleSheetsAreaTable,
  requireGoogleSheetsArea,
  truncateGoogleSheetsFileText,
} from '../extension/google-sheets.js'

const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')
const indexSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

describe('Google Sheets address and area helpers', () => {
  it('parses cells and ranges up to ZZZ and 9,999,999 rows', () => {
    assert.deepEqual(
      { ...parseGoogleSheetsAddress('b2:d9') },
      {
        address: 'b2:d9', normalized: 'B2:D9', anchor: 'B2', startRow: 2, endRow: 9, startColumn: 2, endColumn: 4,
        rowCount: 8, columnCount: 3, cellCount: 24, isRange: true,
      },
    )
    assert.equal(parseGoogleSheetsAddress('$A$1').normalized, 'A1')
    assert.equal(parseGoogleSheetsAddress('ZZZ9999999').endColumn, 18278)
    assert.equal(parseGoogleSheetsAddress('AMF1020').endColumn, 1020)
    for (const bad of ['', 'A0', 'AAAA1', 'A10485760', 'C3:A1', 'Sheet1!A1', 'A1:B2,C3:D4', 'A1:']) {
      assert.throws(() => parseGoogleSheetsAddress(bad), /address/u, bad + ' is rejected')
    }
  })

  it('enforces a configurable cell limit with a 10,000-cell default and a 1020 x 1020 shape cap', () => {
    assert.equal(GOOGLE_SHEETS_DEFAULT_AREA_CELLS, 10_000)
    assert.equal(GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD, 10_000)
    assert.equal(GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS, 1_040_400)
    assert.equal(GOOGLE_SHEETS_MAX_AREA_ROWS, 1020)
    assert.equal(GOOGLE_SHEETS_MAX_AREA_COLUMNS, 1020)
    const area = requireGoogleSheetsArea('A1:C3')
    assert.equal(area.cellCount, 9)
    assert.deepEqual(area.columnLabels, ['A', 'B', 'C'])
    assert.deepEqual(area.cells, ['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3', 'B3', 'C3'])
    assert.equal(requireGoogleSheetsArea('A1:CV100').cellCount, 10_000)
    assert.throws(() => requireGoogleSheetsArea('A1:CV100', 500, false), /10,000 cells; the Google Sheets read limit is 500 cells/u)
    assert.throws(
      () => requireGoogleSheetsArea('A1:CW100', 500, false),
      /10,100 cells; the Google Sheets read limit is 500 cells.*Allow large reads.*Google Sheets section.*raise the area read cell limit to at least 10,100 cells/u,
    )
    assert.equal(requireGoogleSheetsArea('A1:CW100', 50_000, true).cellCount, 10_100)
    assert.equal(requireGoogleSheetsArea('A1:AMF1020', 1_040_400, true).cellCount, 1_040_400)
    assert.throws(() => requireGoogleSheetsArea('A1:AMF1020'), /Allow large reads.*Google Sheets section/u)
    assert.throws(
      () => requireGoogleSheetsArea('A1:C3', 5, true),
      /9 cells; the Google Sheets read limit is 5 cells/u,
    )
    assert.throws(() => requireGoogleSheetsArea('A1:A1021'), /1021 rows x 1 columns.*1020 rows x 1020 columns/u)
    assert.throws(() => requireGoogleSheetsArea('A1:AMG1'), /1 rows x 1021 columns.*1020 rows x 1020 columns/u)
  })
})

describe('Google Sheets TSV parsing and area mapping', () => {
  it('parses plain and quoted TSV fields, including embedded tabs, newlines, and quotes', () => {
    assert.deepEqual(parseTsv('a\tb\nc\td'), [['a', 'b'], ['c', 'd']])
    assert.deepEqual(parseTsv('"a\tb"\t"c\nd"\n"e""f"\t'), [['a\tb', 'c\nd'], ['e"f', '']])
    assert.deepEqual(parseTsv('a\tb\n'), [['a', 'b']])
    assert.deepEqual(parseTsv(''), [])
    assert.throws(() => parseTsv('"unterminated'), /unterminated quoted cell/u)
  })

  it('maps exact TSV rectangles and pads missing rows or cells as empty', () => {
    const area = requireGoogleSheetsArea('B2:C3')
    assert.deepEqual(extractAreaCellsFromTsv('1\t2\n3\t4', area, 'B2:C3').cells, ['1', '2', '3', '4'])
    assert.deepEqual(extractAreaCellsFromTsv('1\t2', area, 'B2:C3').cells, ['1', '2', '', ''])
    assert.deepEqual(extractAreaCellsFromTsv('', area, 'B2:C3').cells, ['', '', '', ''])
    assert.deepEqual(extractAreaCellsFromTsv('a\tb\nc\td', area, 'B2:H4').cells, ['a', 'b', 'c', 'd'])
  })

  it('crops an expanded merged-cell selection back to the requested rectangle', () => {
    const area = requireGoogleSheetsArea('C3:D3')
    const tsv = [
      ['B2', 'C2', 'D2', 'E2', 'F2', 'G2', 'H2'],
      ['B3', 'C3', 'D3', 'E3', 'F3', 'G3', 'H3'],
    ].map(row => row.join('\t')).join('\n')
    assert.deepEqual(extractAreaCellsFromTsv(tsv, area, 'B2:H3').cells, ['C3', 'D3'])
  })

  it('rejects a selection that does not cover the requested rectangle', () => {
    const area = requireGoogleSheetsArea('C3:D4')
    assert.throws(
      () => extractAreaCellsFromTsv('a\tb\nc\td', area, 'B2:C3'),
      /selected a different range than requested/u,
    )
  })
})

describe('Google Sheets cell rendering and readback helpers', () => {
  it('renders a Markdown table with escaped cells and a values matrix', () => {
    const area = requireGoogleSheetsArea('A1:B2')
    const rendered = renderGoogleSheetsAreaTable(area, ['a|b', 'c\nd', '', 'x'])
    assert.equal(rendered.table, [
      '| × | A | B |',
      '| --- | --- | --- |',
      '| 1 | a\\|b | c<br>d |',
      '| 2 |  | x |',
    ].join('\n'))
    assert.deepEqual(rendered.values, [['a|b', 'c\nd'], ['', 'x']])
    assert.deepEqual(rendered.truncatedCells, [])
  })

  it('caps cells at 500 code points and reports truncated cells', () => {
    const area = requireGoogleSheetsArea('A1:A2')
    const long = '😀'.repeat(GOOGLE_SHEETS_MAX_AREA_CELL_CHARS + 1)
    const rendered = renderGoogleSheetsAreaTable(area, [long, 'ok'])
    assert.equal(Array.from(rendered.values[0][0]).length, GOOGLE_SHEETS_MAX_AREA_CELL_CHARS)
    assert.deepEqual(rendered.truncatedCells, ['A1'])
    assert.match(rendered.table, /…|\.\.\./u)
  })

  it('normalizes formula-bar text and compares readbacks', () => {
    assert.equal(normalizeGoogleSheetsFormulaText('\uFEFFhello'), 'hello')
    assert.equal(normalizeGoogleSheetsFormulaText(null), null)
    assert.equal(googleSheetsEditReadbackMatches('hello', 'hello'), true)
    assert.equal(googleSheetsEditReadbackMatches(' hello ', 'hello'), true)
    assert.equal(googleSheetsEditReadbackMatches('686.30', '686.3'), true)
    assert.equal(googleSheetsEditReadbackMatches('=SUM(A1:A2)', '=SUM(A1:A2)'), true)
    assert.equal(googleSheetsEditReadbackMatches('x', 'y'), false)
    assert.equal(googleSheetsEditReadbackMatches('1', null), false)
  })

  it('truncates CSV file text safely', () => {
    const short = truncateGoogleSheetsFileText('a,b')
    assert.deepEqual(short, { text: 'a,b', truncated: false })
    const long = truncateGoogleSheetsFileText('x'.repeat(GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS + 5))
    assert.equal(long.truncated, true)
    assert.equal(Array.from(long.text).length, GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS)
  })
})

describe('dsh_browser_google_sheets plugin tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_google_sheets') }
  }

  it('registers as its own tool and forwards status to page.googleSheets', async () => {
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_google_sheets is registered')
      assert.ok(context.registered.has('dsh_browser_workbook_status'), 'Excel workbook tools remain registered')
      const reply = { tabId: 7, provider: 'google-sheets', activeSheetName: 'Summary' }
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({ action: 'status', tabId: 7 }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.googleSheets')
      assert.deepEqual(command.params, { action: 'status', tabId: 7 })
      assert.deepEqual(await pending, reply)
    } finally {
      await dispose(context)
    }
  })

  it('forwards navigate, edit, clipboard, values, search_area, probe, file, and shortcut actions', async () => {
    const cases = [
      { args: { action: 'navigate', tabId: 7, address: 'A1:C3' } },
      { args: { action: 'edit', tabId: 7, address: 'B2', value: '=SUM(A1:A2)' } },
      { args: { action: 'copy', tabId: 7, address: 'A1:C3' } },
      { args: { action: 'cut', tabId: 7 } },
      { args: { action: 'paste', tabId: 7, address: 'B2:F5', sheetName: 'Summary' } },
      { args: { action: 'cancel', tabId: 7 } },
      { args: { action: 'values', tabId: 7, address: 'A1:C3', sheetName: 'Summary' } },
      { args: { action: 'search_area', tabId: 7, address: 'A1:C3' } },
      { args: { action: 'probe', tabId: 7 } },
      { args: { action: 'file', tabId: 7 } },
      { args: { action: 'edit', tabId: 7, address: 'B2', value: '', discardExistingEdit: true } },
      { args: { action: 'shortcuts', query: 'fill', limit: 5 } },
      { args: { action: 'shortcuts', category: 'Editing' } },
      { args: { action: 'shortcut', tabId: 7, shortcut: 'Fill down' } },
      { args: { action: 'shortcut', tabId: 7, keys: 'Shift+Space', category: 'Selection', sequence: 0, allowCompatible: true, allowContext: true, confirm: true } },
    ]
    const { context, tool } = await mount()
    try {
      for (const item of cases) {
        const answer = await pairAndAnswer(context, () => ({ ok: true }))
        const pending = tool.execute(item.args, exec())
        const command = await answer()
        assert.equal(command.method, 'page.googleSheets', item.args.action + ' method')
        assert.deepEqual(command.params, item.args, item.args.action + ' params')
        await pending
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid actions, tabIds, addresses, and edit values before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ action: 'read', tabId: 7 }, exec()), /action/u)
      await assert.rejects(tool.execute({ action: 'status', tabId: '7' }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'navigate', tabId: 7 }, exec()), /address must be an A1 cell/u)
      for (const address of ['AAAA1', 'Sheet1!A1', 'A1:B2,C3:D4', 'C3:A1']) {
        await assert.rejects(
          tool.execute({ action: 'nav' + 'igate', tabId: 7, address }, exec()),
          /address must be an A1 cell/u,
          address + ' is rejected',
        )
      }
      await assert.rejects(
        tool.execute({ action: 'edit', tabId: 7, address: 'A1:B2', value: 'x' }, exec()),
        /address must be a single Google Sheets cell/u,
      )
      for (const action of ['copy', 'cut', 'paste']) {
        await assert.rejects(
          tool.execute({ action, tabId: 7, address: 'AAAA1' }, exec()),
          /address must be an A1 cell/u,
          action + ' rejects an invalid address',
        )
        await assert.rejects(
          tool.execute({ action, tabId: 7, address: '' }, exec()),
          /address must be an A1 cell/u,
          action + ' rejects an empty address',
        )
      }
      await assert.rejects(
        tool.execute({ action: 'cancel', tabId: 7, address: 'A1' }, exec()),
        /address does not apply to the cancel action/u,
      )
      await assert.rejects(
        tool.execute({ action: 'edit', tabId: 7, address: 'B2', value: 'a\tb' }, exec()),
        /single line|control characters/u,
      )
      await assert.rejects(
        tool.execute({ action: 'edit', tabId: 7, address: 'B2', value: 'a\nb' }, exec()),
        /single line|control characters/u,
      )
      await assert.rejects(tool.execute({ action: 'edit', tabId: 7, address: 'B2' }, exec()), /value/u)
      await assert.rejects(
        tool.execute({ action: 'edit', tabId: 7, address: 'B2', value: 'x'.repeat(GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS + 1) }, exec()),
        /at most 32767 characters/u,
      )
      await assert.rejects(tool.execute({ action: 'shortcut', shortcut: 'Bold' }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7 }, exec()), /either shortcut or keys/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Bold', keys: 'Ctrl+B' }, exec()), /either shortcut or keys/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: '' }, exec()), /shortcut must be 1 to 120/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Bold', sequence: -1 }, exec()), /sequence/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Bold', confirm: 'yes' }, exec()), /Invalid browser argument: confirm|confirm must be a boolean/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Bold', address: 'A1' }, exec()), /address does not apply to the shortcut action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', address: 'A1' }, exec()), /address does not apply to the shortcuts action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', shortcut: 'Bold' }, exec()), /shortcut does not apply to the shortcuts action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', query: 'x'.repeat(101) }, exec()), /query must be 1 to 100/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', limit: 51 }, exec()), /limit must be an integer between 1 and 50/u)
      await assert.rejects(tool.execute({ action: 'status', tabId: 7, query: 'fill' }, exec()), /query does not apply to the status action/u)
    } finally {
      await dispose(context)
    }
  })
})

describe('Google Sheets tool wiring and documentation', () => {
  it('routes page.googleSheets through the automatic activation path', () => {
    assert.match(backgroundSource, /method\.startsWith\('page\.workbook'\) \|\| method === 'page\.googleSheets'/u)
    assert.match(backgroundSource, /case 'page\.googleSheets':/u)
    assert.match(backgroundSource, /async function dispatchGoogleSheets\(/u)
    assert.match(backgroundSource, /frameGoogleSheetsPayload/u)
    assert.match(backgroundSource, /GOOGLE_SHEETS_EDIT_DIALOG_GRACE_MS = 400/u)
    assert.match(backgroundSource, /const GOOGLE_SHEETS_CLIPBOARD_ACTIONS = \['copy', 'cut', 'paste', 'cancel'\]/u)
    assert.match(backgroundSource, /const GOOGLE_SHEETS_CLIPBOARD_SHORTCUTS = \{/u)
    assert.match(backgroundSource, /async function dispatchGoogleSheetsClipboard\(/u)
    assert.match(backgroundSource, /async function armGoogleSheetsClipboardProbe\(tabId, guardEmptyPaste = false\)/u)
    assert.match(backgroundSource, /guardEmptyPaste \? \['arm-clipboard', true\] : \['arm-clipboard'\]/u)
    assert.match(backgroundSource, /armGoogleSheetsClipboardProbe\(tabId, action === 'paste'\)/u)
    assert.match(backgroundSource, /clipboardEvent\.fileCount === 0/u)
    assert.match(backgroundSource, /\['read-clipboard-probe'\]/u)
    assert.match(backgroundSource, /\['clear-clipboard-probe'\]/u)
    assert.match(backgroundSource, /copy: \{ key: 'c', code: 'KeyC', virtualKey: 67, modifiers: 2 \}/u)
    assert.match(backgroundSource, /cut: \{ key: 'x', code: 'KeyX', virtualKey: 88, modifiers: 2 \}/u)
    assert.match(backgroundSource, /paste: \{ key: 'v', code: 'KeyV', virtualKey: 86, modifiers: 2 \}/u)
    assert.match(backgroundSource, /The clipboard is empty\. Copy a Google Sheets range or write text to the clipboard before pasting\./u)
  })

  it('documents the dedicated Sheets tool, clipboard dependency, and limits', () => {
    const start = indexSource.indexOf("name: 'dsh_browser_google_sheets',")
    assert.ok(start >= 0, 'google sheets tool is defined')
    const definition = indexSource.slice(start, indexSource.indexOf("name: 'dsh_browser_navigate',", start))
    assert.match(definition, /page\.googleSheets/u)
    assert.match(definition, /Clipboard access must be enabled/u)
    assert.match(definition, /10,000 cells/u)
    assert.match(definition, /1020 rows by 1020 columns/u)
    assert.match(definition, /Spreadsheet Settings tab, Google Sheets section/u)
    assert.match(definition, /large reads/u)
    assert.match(definition, /protected-range confirmation/u)
    assert.match(definition, /bridgeTimeoutMs: 120_000/u)
    assert.match(definition, /copy.*cut.*paste.*cancel/su)
    assert.match(definition, /Google internal formats/u)
    assert.match(definition, /hasInternalFormats|native clipboard event formats/u)
    assert.match(definition, /shortcuts \(search the embedded PC-layout Google Sheets keyboard-shortcut catalog/u)
    assert.match(definition, /shortcut \(press one cataloged Google Sheets keyboard shortcut/u)
    assert.match(definition, /allowCompatible/u)
    assert.match(definition, /allowContext/u)
    assert.match(definition, /browser-reserved/u)
    assert.match(definition, /Provide either shortcut or keys, not both/u)
    const row = skillSource.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_google_sheets` |'))
    assert.ok(row, 'dsh_browser_google_sheets is documented in SKILL.md')
    assert.match(row, /Clipboard access/u)
    assert.match(row, /copy.*cut.*paste.*cancel/su)
    assert.match(row, /hasInternalFormats/u)
    assert.match(row, /10,000 cells/u)
    assert.match(row, /Spreadsheet Settings tab, Google Sheets section/u)
    assert.match(row, /protected-range confirmation/u)
    assert.match(row, /shortcuts/u)
    assert.match(row, /shortcut/u)
    assert.match(skillSource, /### Google Sheets keyboard shortcuts/u)
    assert.match(readmeSource, /dsh_browser_google_sheets/u)
    assert.match(readmeSource, /keyboard-shortcut catalog/u)
    assert.match(readmeSource, /copy\/cut\/paste\/cancel through Google Sheets/u)
  })
})
