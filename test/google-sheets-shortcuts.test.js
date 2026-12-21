import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  GOOGLE_SHEETS_SHORTCUT_ACTIONS,
  GOOGLE_SHEETS_SHORTCUT_CAPTURE,
} from '../extension/google-sheets-shortcuts-data.js'
import {
  canonicalShortcutChords,
  googleSheetsShortcutAfterWarnings,
  googleSheetsShortcutStateError,
  listGoogleSheetsShortcuts,
  resolveGoogleSheetsShortcut,
} from '../extension/google-sheets-shortcuts.js'

const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const pageSource = await readFile(new URL('../extension/google-sheets-page.js', import.meta.url), 'utf8')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')

const GRID_STATE = Object.freeze({
  recognized: true,
  dialogVisible: false,
  dialogText: null,
  nameBoxFocused: false,
  editing: false,
  documentFocused: true,
  activeElementId: 'waffle-rich-text-editor',
  activeSheetName: 'Sheet1',
  nameBox: 'A1',
})

function resolverError(args, pattern, message) {
  assert.throws(() => resolveGoogleSheetsShortcut(args), pattern, message)
}

describe('Google Sheets keyboard shortcut catalog', () => {
  it('contains the captured dialog and help-only catalog with unique ids and names', () => {
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.dialogActions, 132)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.dialogSequences, 173)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.dialogCompatibleSequences, 23)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.helpOnlyActions, 13)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.totalActions, 145)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.totalSequences, 188)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_CAPTURE.categories.length, 11)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_ACTIONS.length, 145)
    const ids = new Set()
    const names = new Set()
    for (const action of GOOGLE_SHEETS_SHORTCUT_ACTIONS) {
      assert.equal(ids.has(action.id), false, action.id + ' is unique')
      assert.equal(names.has(action.name), false, action.name + ' is unique')
      ids.add(action.id)
      names.add(action.name)
      assert.ok(action.sequences.length > 0, action.name + ' has sequences')
    }
    assert.equal(GOOGLE_SHEETS_SHORTCUT_ACTIONS.filter(action => action.source === 'help').length, 13)
    assert.equal(GOOGLE_SHEETS_SHORTCUT_ACTIONS.flatMap(action => action.sequences).filter(sequence => sequence.compatible).length, 23)
  })

  it('includes help-only rename, table, comment, and formula shortcuts', () => {
    const byName = new Map(GOOGLE_SHEETS_SHORTCUT_ACTIONS.map(action => [action.name, action]))
    assert.equal(byName.get('Rename sheet').sequences[0].keys, 'Alt+1')
    assert.equal(byName.get('Rename sheet').liveVerified, true)
    assert.equal(byName.get('Convert range to table').sequences[0].keys, 'Ctrl+Alt+T')
    assert.equal(byName.get('Reply to current comment').context, 'comment')
    assert.equal(byName.get('Move to next comment (selected comment)').sequences[0].keys, 'J')
    assert.equal(byName.get('Resolve current comment').sequences[0].keys, 'E')
    assert.equal(byName.get('Full/compact formula help').sequences[0].keys, 'F1')
    assert.equal(byName.get('Show/hide formula help').sequences[0].keys, 'Shift+F1')
    assert.deepEqual(byName.get('Toggle formula range selection').sequences.map(sequence => sequence.keys), ['F2', 'Ctrl+E'])
    assert.deepEqual(byName.get('Resize formula bar').sequences.map(sequence => sequence.keys), ['Ctrl+ArrowUp', 'Ctrl+ArrowDown'])
  })
})

describe('Google Sheets shortcut search and resolution', () => {
  it('searches names, categories, ids, and keys with an action limit', () => {
    const fill = listGoogleSheetsShortcuts({ query: 'fill' })
    assert.equal(fill.total, 6)
    assert.deepEqual(fill.actions.map(action => action.name), [
      'Accept Smart Fill suggestion', 'Fill down', 'Fill range', 'Fill right', 'Reject Smart Fill suggestion', 'Focus Smart Fill widget',
    ])
    assert.equal(fill.actions.find(action => action.name === 'Fill down').sequences[0].keys, 'Ctrl+D')
    assert.equal(listGoogleSheetsShortcuts({ category: 'selection' }).total, 3)
    assert.ok(listGoogleSheetsShortcuts({ query: 'Shift+Space' }).actions.some(action => action.name === 'Select row'))
    assert.ok(listGoogleSheetsShortcuts({ query: 'Alt+1' }).actions.some(action => action.name === 'Rename sheet'))
    const limited = listGoogleSheetsShortcuts({ query: 'fill', limit: 2 })
    assert.equal(limited.actions.length, 2)
    assert.equal(limited.returned, 2)
    assert.equal(limited.total, 6)
    assert.equal(listGoogleSheetsShortcuts({ limit: 500 }).limit, 50)
    assert.equal(listGoogleSheetsShortcuts().limit, 20)
    const bold = listGoogleSheetsShortcuts({ query: 'bold' }).actions.find(action => action.name === 'Bold')
    assert.deepEqual(bold.sequences, [
      { keys: 'Ctrl+B', compatible: false, browserReserved: false, preferred: true },
      { keys: 'Ctrl+2', compatible: true, browserReserved: true, preferred: false },
    ])
    assert.match(listGoogleSheetsShortcuts().notes.compatible, /Enable compatible spreadsheet shortcuts/u)
  })

  it('prefers default sequences and gates compatible-only, browser-reserved, and shared keys', () => {
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Fill down' }).keys, 'Ctrl+D')
    assert.deepEqual(resolveGoogleSheetsShortcut({ shortcut: 'Fill down' }).normalizedChords, ['Ctrl+d'])
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'fill-down' }).keys, 'Ctrl+D')
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Bold' }).keys, 'Ctrl+B')
    assert.deepEqual(resolveGoogleSheetsShortcut({ shortcut: 'Bold' }).normalizedChords, ['Ctrl+b'])
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Undo' }).keys, 'Ctrl+Z')
    resolverError({ shortcut: 'Undo', sequence: 1 }, /compatible-only sequence "Alt\+2"/u)
    const compat = resolveGoogleSheetsShortcut({ shortcut: 'Undo', sequence: 1, allowCompatible: true })
    assert.equal(compat.keys, 'Alt+2')
    assert.match(compat.warnings.join(' '), /Compatible-only/u)
    resolverError({ shortcut: 'Format menu', sequence: 2, allowCompatible: true }, /browser-reserved/u)
    resolverError({ shortcut: 'Go to range', allowCompatible: true }, /browser-reserved/u)
    resolverError({ shortcut: 'Spell check', allowCompatible: true }, /browser-reserved/u)
    resolverError({ shortcut: 'Undo', sequence: 9 }, /sequence must be an integer/u)
    resolverError({ shortcut: 'Fill down', category: 'Formatting' }, /No Google Sheets shortcut named/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Fill down', category: 'editing' }).keys, 'Ctrl+D')
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'Ctrl+B' }).keys, 'Ctrl+B')
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'ctrl+b' }).keys, 'Ctrl+B')
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'Shift+Space' }).keys, 'Shift+Space')
    resolverError({ keys: 'F4' }, /shared by multiple actions/u)
    resolverError({ keys: 'Ctrl+Shift+Y' }, /shared by multiple actions/u)
    resolverError({ keys: 'Ctrl+Alt+Shift+Q' }, /No cataloged Google Sheets shortcut/u)
    resolverError({ keys: 'Alt+2' }, /compatible-only sequence/u)
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'Alt+2', allowCompatible: true }).keys, 'Alt+2')
    resolverError({ keys: 'Ctrl+1', allowCompatible: true }, /browser-reserved/u)
    resolverError({ keys: 'F1' }, /shared by multiple actions/u)
    resolverError({ shortcut: 'Full/compact formula help' }, /browser-reserved/u)
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'Ctrl+Alt+A, Ctrl+Alt+C', allowContext: true }).action.name, 'Verbalize comment')
    assert.equal(resolveGoogleSheetsShortcut({ keys: 'Ctrl+Alt+A, Ctrl+Alt+C', allowContext: true }).normalizedChords.length, 2)
    resolverError({ shortcut: 'Fill down', keys: 'Ctrl+D' }, /not both/u)
    resolverError({}, /Provide a shortcut name\/id or an exact keys sequence/u)
    resolverError({ keys: 'Ctrl+B', sequence: 0 }, /sequence applies only/u)
  })

  it('requires context acknowledgement and confirmation where the catalog marks it', () => {
    resolverError({ shortcut: 'Accept Smart Fill suggestion' }, /smart-fill context/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Accept Smart Fill suggestion', allowContext: true }).keys, 'Ctrl+Shift+Y')
    resolverError({ shortcut: 'Reply to current comment' }, /comment context/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Reply to current comment', allowContext: true }).keys, 'R')
    resolverError({ shortcut: 'Verbalize column' }, /screen-reader context/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Verbalize column', allowContext: true }).keys, 'Ctrl+Alt+Shift+C')
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Toggle formula range selection' }).context, 'formula')
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Resize formula bar' }).keys, 'Ctrl+ArrowUp')
    resolverError({ shortcut: 'Delete rows/columns or Open delete menu' }, /confirm: true/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Delete rows/columns or Open delete menu', confirm: true }).keys, 'Ctrl+Alt+-')
    resolverError({ shortcut: 'Insert new sheet' }, /confirm: true/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Insert new sheet', confirm: true }).keys, 'Shift+F11')
    resolverError({ shortcut: 'Convert range to table' }, /confirm: true/u)
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Convert range to table', confirm: true }).keys, 'Ctrl+Alt+T')
    assert.equal(resolveGoogleSheetsShortcut({ shortcut: 'Bold' }).keys, 'Ctrl+B')
    resolverError({ shortcut: 'Full/compact formula help' }, /compatible-only|browser-reserved/u)
  })

  it('normalizes shortcut notation and arrow aliases', () => {
    assert.deepEqual(canonicalShortcutChords('ctrl+shift+y, Alt+Shift+→'), ['Ctrl+Shift+y', 'Alt+Shift+ArrowRight'])
    assert.deepEqual(canonicalShortcutChords('ctrl+alt+,'), ['Ctrl+Alt+,'])
    assert.deepEqual(canonicalShortcutChords('Ctrl+Shift+' + String.fromCharCode(96)), ['Ctrl+Shift+' + String.fromCharCode(96)])
  })
})

describe('Google Sheets shortcut live-state checks', () => {
  const grid = resolveGoogleSheetsShortcut({ shortcut: 'Fill down' })
  const formula = resolveGoogleSheetsShortcut({ shortcut: 'Toggle formula range selection' })
  const comment = resolveGoogleSheetsShortcut({ shortcut: 'Reply to current comment', allowContext: true })

  it('requires grid focus, no edit, and no dialog for grid shortcuts', () => {
    assert.equal(googleSheetsShortcutStateError(grid, GRID_STATE), null)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, dialogVisible: true }), /dialog/u)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, nameBoxFocused: true }), /Name Box/u)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, editing: true }), /editing a cell/u)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, activeElementId: null }), /grid keyboard focus/u)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, documentFocused: false }), /document focus/u)
    assert.match(googleSheetsShortcutStateError(grid, { ...GRID_STATE, recognized: false }), /not a recognized/u)
  })

  it('requires an active edit for formula shortcuts and lets acknowledged contexts proceed', () => {
    assert.match(googleSheetsShortcutStateError(formula, GRID_STATE), /formula/u)
    assert.equal(googleSheetsShortcutStateError(formula, { ...GRID_STATE, editing: true, activeElementId: null }), null)
    assert.equal(googleSheetsShortcutStateError(comment, { ...GRID_STATE, activeElementId: null, editing: true }), null)
    assert.match(googleSheetsShortcutStateError(comment, { ...GRID_STATE, nameBoxFocused: true }), /Name Box/u)
  })

  it('warns when a shortcut leaves edit mode or a dialog open or state cannot be read', () => {
    assert.deepEqual(googleSheetsShortcutAfterWarnings(grid, { ...GRID_STATE, editing: false, dialogVisible: false }), [])
    assert.match(googleSheetsShortcutAfterWarnings(grid, { ...GRID_STATE, editing: true }).join(' '), /edit mode/u)
    assert.match(googleSheetsShortcutAfterWarnings(grid, { ...GRID_STATE, dialogVisible: true, dialogText: 'Keyboard shortcuts' }).join(' '), /dialog/u)
    assert.match(googleSheetsShortcutAfterWarnings(grid, null).join(' '), /Could not read/u)
  })
})

describe('Google Sheets shortcut wiring and documentation', () => {
  it('routes shortcut discovery without tab activation and sends shortcuts in the extension', () => {
    assert.match(backgroundSource, /from '\.\/google-sheets-shortcuts\.js'/u)
    assert.match(backgroundSource, /Shortcut discovery is a read-only catalog lookup/u)
    const discovery = backgroundSource.indexOf("params?.action === 'shortcuts'")
    const activation = backgroundSource.indexOf("method.startsWith('page.workbook') || method === 'page.googleSheets'")
    assert.ok(discovery >= 0 && activation > discovery, 'shortcuts bypass the workbook activation path')
    assert.match(backgroundSource, /async function dispatchGoogleSheetsShortcut\(tabId, params, signal\)/u)
    assert.match(backgroundSource, /resolveGoogleSheetsShortcut\(/u)
    assert.match(backgroundSource, /googleSheetsShortcutStateError\(resolution, state\)/u)
    assert.match(backgroundSource, /googleSheetsShortcutAfterWarnings\(resolution, after\)/u)
    assert.match(backgroundSource, /pressKey\(target, \{ \.\.\.parsed, text: undefined \}, \{ rawKeyDown: true \}\)/u)
    assert.match(backgroundSource, /\{ bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 16 \}/u)
    assert.match(backgroundSource, /GOOGLE_SHEETS_SHORTCUT_CHORD_DELAY_MS = 200/u)
    assert.match(backgroundSource, /shortcuts: true, shortcut: true/u)
    assert.match(pageSource, /\.appsElementsKeyboardShortcutsDialogRoot/u)
  })

  it('documents and validates the shortcut actions in the plugin tool and skill', () => {
    const start = libSource.indexOf("name: 'dsh_browser_google_sheets',")
    assert.ok(start >= 0, 'google sheets tool is defined')
    const definition = libSource.slice(start, libSource.indexOf("name: 'dsh_browser_navigate',", start))
    assert.match(definition, /shortcuts \(search the embedded PC-layout Google Sheets keyboard-shortcut catalog/u)
    assert.match(definition, /shortcut \(press one cataloged Google Sheets keyboard shortcut/u)
    assert.match(definition, /allowCompatible/u)
    assert.match(definition, /allowContext/u)
    assert.match(definition, /confirm: true/u)
    assert.match(definition, /browser-reserved/u)
    assert.match(definition, /query: \{ type: 'string'/u)
    assert.match(definition, /shortcut: \{ type: 'string'/u)
    assert.match(definition, /keys: \{ type: 'string'/u)
    assert.match(definition, /sequence: \{ type: 'integer'/u)
    assert.match(definition, /tabId: \{ type: 'integer', description: 'Target Google Sheets tab\. Required for every action except shortcuts\.'/u)
    assert.match(definition, /'shortcut'\]\.includes\(args\.action\)/u)
    assert.match(definition, /Provide either shortcut or keys, not both/u)
    assert.match(definition, /bridgeTimeoutMs: 120_000/u)

    assert.match(skillSource, /### Google Sheets keyboard shortcuts/u)
    assert.match(skillSource, /shortcuts.{0,4} searches the catalog/u)
    assert.match(skillSource, /shortcut.{0,4} presses one catalog action/u)
    assert.match(skillSource, /Compatible-only sequences/u)
    assert.match(skillSource, /Browser-reserved sequences/u)
    assert.match(skillSource, /PC layout only/u)
    const row = skillSource.split(/\r?\n/u).find(line => line.startsWith('| ') && line.includes('dsh_browser_google_sheets'))
    assert.ok(row && row.includes('shortcuts') && row.includes('shortcut'), 'the Sheets skill row names the new actions')
  })
})
