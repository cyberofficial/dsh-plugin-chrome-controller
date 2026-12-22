import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'
import { EXCEL_SHORTCUT_ACTIONS, EXCEL_SHORTCUT_CAPTURE } from '../extension/excel-shortcuts-data.js'
import {
  canonicalExcelShortcut,
  excelShortcutAfterWarnings,
  excelShortcutStateError,
  listExcelShortcuts,
  resolveExcelShortcut,
  splitExcelShortcutSequence,
} from '../extension/excel-shortcuts.js'

const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')

const GRID_STATE = Object.freeze({
  recognized: true,
  provider: 'excel-online',
  activeSheetName: 'Sheet1',
  address: 'A1',
  editing: false,
  dialogVisible: false,
  dialogTitle: null,
  focused: false,
  activeElementId: 'gridKeyboardContentEditable_textElement',
  documentFocused: true,
})

function resolverError(args, pattern, label) {
  assert.throws(() => resolveExcelShortcut(args), pattern, label)
}

describe('Excel shortcut catalog data', () => {
  it('captures the dialog totals, classes, categories, and help additions', () => {
    assert.equal(EXCEL_SHORTCUT_CAPTURE.dialogActions, 193)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.dialogSequences, 277)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.uniqueSequenceStrings, 272)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.multiSequenceActions, 61)
    assert.deepEqual(EXCEL_SHORTCUT_CAPTURE.sequenceClasses, { primary: 179, common: 93, disabled: 5 })
    assert.equal(EXCEL_SHORTCUT_CAPTURE.helpOnlyActions, 2)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.totalActions, 195)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.totalSequences, 279)
    assert.equal(EXCEL_SHORTCUT_CAPTURE.categories.length, 9)
    assert.equal(EXCEL_SHORTCUT_ACTIONS.length, 195)
    const ids = new Set()
    const names = new Set()
    for (const action of EXCEL_SHORTCUT_ACTIONS) {
      assert.equal(ids.has(action.id), false, action.name + ' unique id')
      assert.equal(names.has(action.name), false, action.name + ' unique name')
      ids.add(action.id)
      names.add(action.name)
      assert.ok(action.sequences.length > 0, action.name + ' has sequences')
    }
    const dialog = EXCEL_SHORTCUT_ACTIONS.filter(action => action.source === 'dialog')
    const help = EXCEL_SHORTCUT_ACTIONS.filter(action => action.source === 'help')
    assert.equal(dialog.length, 193)
    assert.equal(help.length, 2)
    assert.deepEqual(help.map(action => action.name).sort(), ['Close workbook', 'Select to the end of cell data'])
    assert.equal(dialog.flatMap(action => action.sequences).length, 277)
    const statuses = { primary: 0, common: 0, disabled: 0, help: 0 }
    for (const sequence of EXCEL_SHORTCUT_ACTIONS.flatMap(action => action.sequences)) statuses[sequence.status] += 1
    assert.deepEqual(statuses, { primary: 179, common: 93, disabled: 5, help: 2 })
    const contexts = {}
    for (const action of EXCEL_SHORTCUT_ACTIONS) contexts[action.context] = (contexts[action.context] || 0) + 1
    assert.deepEqual(contexts, { grid: 169, 'screen-reader': 6, dialog: 1, formula: 5, special: 11, comment: 3 })
    assert.equal(EXCEL_SHORTCUT_ACTIONS.filter(action => action.requiresConfirmation).length, 31)
    assert.equal(EXCEL_SHORTCUT_ACTIONS.filter(action => !action.sequences.some(sequence => sequence.status === 'primary')).length, 41)
    assert.equal(EXCEL_SHORTCUT_ACTIONS.filter(action => action.sequences.every(sequence => sequence.status === 'common')).length, 39)
    for (const name of ['Fill Right', 'Open shortcuts dialog', 'Open the View tab', 'Select a range of cells', 'Select an entire column', 'Select an entire row', 'Cancel cell entry']) {
      assert.equal(EXCEL_SHORTCUT_ACTIONS.find(action => action.name === name).liveVerified, true, name + ' liveVerified')
    }
  })

  it('contains the expected multi-sequence and disabled actions', () => {
    const byName = new Map(EXCEL_SHORTCUT_ACTIONS.map(action => [action.name, action]))
    assert.deepEqual(byName.get('Fill Down').sequences, [
      { keys: 'Ctrl+Alt+D', status: 'primary' },
      { keys: 'Ctrl+D', status: 'common' },
      { keys: 'Alt, E, I, D', status: 'common' },
    ])
    assert.deepEqual(byName.get('Open the View tab').sequences, [
      { keys: 'Alt+Windows, W', status: 'primary' },
      { keys: 'Alt, W', status: 'common' },
    ])
    assert.deepEqual(byName.get('Insert Table').sequences, [
      { keys: 'Ctrl+Alt+T', status: 'primary' },
      { keys: 'Ctrl+L', status: 'common' },
      { keys: 'Ctrl+T', status: 'disabled' },
    ])
    assert.equal(byName.get('Open').requiresConfirmation, false)
    assert.equal(byName.get('Insert 1 row above').requiresConfirmation, true)
    assert.equal(byName.get('Insert 1 row above').context, 'grid')
    assert.equal(byName.get('Insert comment').context, 'comment')
    assert.equal(byName.get('Access a dialog menu to move or size it').context, 'dialog')
    assert.match(byName.get('Open a filter menu, table total row functions menu or drill down').note, /PivotTable/u)
  })
})

describe('Excel shortcut sequence parsing', () => {
  it('parses held chords, keytip steps, Windows aliases, page keys, arrows, and numpad keys', () => {
    assert.deepEqual(splitExcelShortcutSequence('Alt, W'), ['Alt', 'W'])
    assert.deepEqual(splitExcelShortcutSequence('Alt, E, U'), ['Alt', 'E', 'U'])
    assert.deepEqual(canonicalExcelShortcut('alt, w'), ['Alt', 'w'])
    assert.deepEqual(canonicalExcelShortcut('Alt+Windows, W'), ['Alt+Meta', 'w'])
    assert.deepEqual(canonicalExcelShortcut('Ctrl+Alt+Page Down'), ['Ctrl+Alt+PageDown'])
    assert.deepEqual(canonicalExcelShortcut('ctrl+alt+d'), ['Ctrl+Alt+d'])
    assert.deepEqual(canonicalExcelShortcut('Shift+Space'), ['Shift+Space'])
    assert.deepEqual(canonicalExcelShortcut('Ctrl+NUMPADPLUS'), ['Ctrl+NumpadAdd'])
    assert.deepEqual(canonicalExcelShortcut('Alt, O, R, P'), ['Alt', 'o', 'r', 'p'])
    assert.deepEqual(canonicalExcelShortcut('Ctrl+,'), ['Ctrl+,'])
    assert.deepEqual(canonicalExcelShortcut('Alt+Shift+→'), ['Alt+Shift+ArrowRight'])
    assert.deepEqual(canonicalExcelShortcut('Ctrl+Alt+Page Up'), ['Ctrl+Alt+PageUp'])
    assert.notDeepEqual(canonicalExcelShortcut('Alt+W'), canonicalExcelShortcut('Alt, W'))
    assert.throws(() => canonicalExcelShortcut('Ctrl+MysteryKey'), /Unsupported Excel shortcut key/u)
    assert.throws(() => canonicalExcelShortcut('Hyper+M'), /Unsupported (?:Excel )?shortcut modifier/u)
    assert.throws(() => canonicalExcelShortcut(''), /non-empty/u)
  })
})

describe('Excel shortcut catalog search and default selection', () => {
  it('searches by description, category, and keys, and reports sequence metadata', () => {
    const fill = listExcelShortcuts({ query: 'fill' })
    assert.deepEqual(fill.actions.map(action => action.name), [
      'Fill the selected range with the current entry', 'Fill Down', 'Fill Right', 'Flash Fill',
    ])
    assert.equal(fill.total, 4)
    assert.equal(fill.provider, 'excel-online')
    assert.equal(fill.dialogActions, 193)
    assert.equal(fill.dialogSequences, 277)
    assert.equal(fill.helpOnlyActions, 2)
    assert.equal(listExcelShortcuts({ category: 'Selection' }).total, 14)
    assert.equal(listExcelShortcuts({ category: 'File commands' }).total, 5)
    assert.equal(listExcelShortcuts({ limit: 500 }).limit, 50)
    assert.equal(listExcelShortcuts().limit, 20)
    assert.equal(listExcelShortcuts({ query: 'Alt, W' }).actions.some(action => action.name === 'Open the View tab'), true)
    const fillDown = listExcelShortcuts({ query: 'Fill Down' }).actions[0]
    assert.equal(fillDown.id, 'fill-down')
    assert.equal(fillDown.sequences[0].preferred, true)
    assert.equal(fillDown.sequences[1].common, true)
    assert.equal(fillDown.sequences[1].preferred, false)
    const view = listExcelShortcuts({ query: 'Open the View tab' }).actions[0]
    assert.deepEqual(view.sequences.map(sequence => ({
      keys: sequence.keys, status: sequence.status, common: sequence.common,
      browserReserved: sequence.browserReserved, windowsKey: sequence.windowsKey, preferred: sequence.preferred,
    })), [
      { keys: 'Alt+Windows, W', status: 'primary', common: false, browserReserved: false, windowsKey: true, preferred: false },
      { keys: 'Alt, W', status: 'common', common: true, browserReserved: false, windowsKey: false, preferred: true },
    ])
    const help = listExcelShortcuts({ query: 'Open Excel Help pane' }).actions[0]
    assert.deepEqual(help.sequences.map(sequence => ({
      keys: sequence.keys, status: sequence.status, browserReserved: sequence.browserReserved, preferred: sequence.preferred,
    })), [
      { keys: 'Shift+F1', status: 'primary', browserReserved: false, preferred: true },
      { keys: 'F1', status: 'common', browserReserved: true, preferred: false },
    ])
    for (const name of ['Open', 'Close workbook']) {
      const action = listExcelShortcuts({ query: name }).actions.find(item => item.name === name)
      assert.ok(action, name + ' listed')
      assert.equal(action.sequences.every(sequence => sequence.browserReserved), true, name + ' browserReserved')
    }
    assert.match(listExcelShortcuts().notes.common, /Enable common shortcuts/u)
    assert.match(listExcelShortcuts().notes.keytips, /comma separates keytip steps/u)
  })

  it('prefers primary sequences, avoids Windows keys, and falls back to common alternatives with warnings', () => {
    const fill = resolveExcelShortcut({ shortcut: 'Fill Down' })
    assert.equal(fill.keys, 'Ctrl+Alt+D')
    assert.equal(fill.status, 'primary')
    assert.deepEqual(fill.steps, ['Ctrl+Alt+d'])
    assert.equal(fill.preferred, true)
    assert.deepEqual(fill.warnings, [])
    assert.equal(resolveExcelShortcut({ shortcut: 'fill-down' }).keys, 'Ctrl+Alt+D')
    assert.equal(resolveExcelShortcut({ shortcut: 'Fill Right' }).keys, 'Ctrl+R')
    assert.equal(resolveExcelShortcut({ shortcut: 'Undo' }).keys, 'Ctrl+Z')

    const view = resolveExcelShortcut({ shortcut: 'Open the View tab' })
    assert.equal(view.keys, 'Alt, W')
    assert.equal(view.status, 'common')
    assert.equal(view.common, true)
    assert.deepEqual(view.steps, ['Alt', 'w'])
    assert.equal(view.preferred, true)
    assert.match(view.warnings.join(' '), /Enable common shortcuts/u)

    const keyTips = resolveExcelShortcut({ shortcut: 'Display or hide Key Tips' })
    assert.equal(keyTips.keys, 'Alt+.')
    assert.equal(keyTips.steps[0], 'Alt+.')
    const tellMe = resolveExcelShortcut({ shortcut: 'Move to the Tell me box' })
    assert.equal(tellMe.keys, 'Alt+Q')
    assert.equal(tellMe.status, 'primary')
    const helpPane = resolveExcelShortcut({ shortcut: 'Open Excel Help pane' })
    assert.equal(helpPane.keys, 'Shift+F1')
    const fileApp = resolveExcelShortcut({ shortcut: 'Open the file in the Excel app' })
    assert.equal(fileApp.keys, 'Alt, O')
    assert.equal(fileApp.status, 'common')
  })

  it('gates common sequences behind allowCommon and reports common-only actions', () => {
    resolverError({ shortcut: 'Open the View tab', allowCommon: false }, /primary sequence.*Windows logo key.*common alternatives.*allowCommon: true/u, 'view without common')
    resolverError({ shortcut: 'Insert 1 row above', allowCommon: false }, /only has common.*Enable common shortcuts.*allowCommon: true/u, 'common-only without allowCommon')
    resolverError({ shortcut: 'Merge cells', allowCommon: false }, /only has common.*allowCommon: true/u, 'merge without common')
    assert.equal(resolveExcelShortcut({ shortcut: 'Fill Down', allowCommon: false }).keys, 'Ctrl+Alt+D')
    resolverError({ shortcut: 'Insert 1 row above', allowCommon: false, sequence: 0, confirm: true }, /common-only sequence/u, 'explicit common without allowCommon')
    const insert = resolveExcelShortcut({ shortcut: 'Insert 1 row above', confirm: true })
    assert.equal(insert.keys, 'Alt, I, R')
    assert.equal(insert.common, true)
    assert.match(insert.warnings.join(' '), /Enable common shortcuts/u)
  })

  it('supports explicit sequence selection, Windows-key warnings, and browser-reserved refusal', () => {
    const windows = resolveExcelShortcut({ shortcut: 'Open the View tab', sequence: 0 })
    assert.equal(windows.keys, 'Alt+Windows, W')
    assert.deepEqual(windows.steps, ['Alt+Meta', 'w'])
    assert.equal(windows.windowsKey, true)
    assert.match(windows.warnings.join(' '), /Windows logo key/u)
    assert.equal(resolveExcelShortcut({ shortcut: 'Bold', sequence: 1 }).keys, 'Ctrl+2')
    assert.equal(resolveExcelShortcut({ shortcut: 'Bold', sequence: 2 }).keys, 'Alt, O, B')
    resolverError({ shortcut: 'Insert Table', sequence: 2, confirm: true }, /always disabled.*never sent.*Ctrl\+Alt\+T.*Ctrl\+L/u, 'disabled Insert Table')
    resolverError({ shortcut: 'Open Excel Help pane', sequence: 1 }, /browser-reserved.*never sent.*Shift\+F1/u, 'common F1 refused')
    resolverError({ shortcut: 'Open' }, /browser-reserved or always disabled.*Ctrl\+O/u, 'Open refused')
    resolverError({ shortcut: 'Close workbook', confirm: true }, /browser-reserved or always disabled.*Ctrl\+W/u, 'Close workbook refused')
    resolverError({ shortcut: 'Fill Down', sequence: 3 }, /sequence must be an integer from 0 to 2/u, 'sequence out of range')
    resolverError({ shortcut: 'No Such Action' }, /No Excel shortcut named/u, 'unknown name')
    resolverError({ shortcut: 'Fill Down', category: 'Formatting' }, /No Excel shortcut named/u, 'wrong category')
  })

  it('resolves exact keys, rejects ambiguous shared sequences, and explains keytip syntax', () => {
    assert.equal(resolveExcelShortcut({ keys: 'ctrl+alt+d' }).keys, 'Ctrl+Alt+D')
    const rawView = resolveExcelShortcut({ keys: 'alt, w' })
    assert.equal(rawView.keys, 'Alt, W')
    assert.equal(rawView.matchedBy, 'keys')
    assert.match(rawView.warnings.join(' '), /Enable common shortcuts/u)
    resolverError({ keys: 'Alt+W' }, /No cataloged Excel shortcut uses keys "Alt\+W".*keytip steps use commas/u, 'held Alt+W does not match keytip')
    resolverError({ keys: 'Ctrl+T' }, /always disabled.*never sent.*Ctrl\+Alt\+T/u, 'raw Ctrl+T refused')
    resolverError({ keys: 'F4' }, /shared by multiple actions: Cycle through absolute and relative references.*Redo/u, 'raw F4 ambiguous')
    resolverError({ keys: 'Ctrl+Enter' }, /shared by multiple actions: Fill the selected range.*Follow hyperlink/u, 'raw Ctrl+Enter ambiguous')
    assert.equal(resolveExcelShortcut({ shortcut: 'Redo the last action or Repeat the last command, if possible', sequence: 1 }).keys, 'F4')
    assert.equal(resolveExcelShortcut({ shortcut: 'Fill the selected range with the current entry' }).keys, 'Ctrl+Enter')
    const help = resolveExcelShortcut({ keys: 'Shift+End' })
    assert.equal(help.status, 'help')
    assert.match(help.warnings.join(' '), /Help-page shortcut/u)
    resolverError({ keys: 'Ctrl+D', allowCommon: false }, /common-only sequence "Ctrl\+D"/u, 'raw common with allowCommon false')
    assert.equal(resolveExcelShortcut({ keys: 'Ctrl+D' }).keys, 'Ctrl+D')
    resolverError({ keys: 'Ctrl+O' }, /browser-reserved.*never sent/u, 'raw Ctrl+O refused')
    const numpad = resolveExcelShortcut({ keys: 'Ctrl+NumpadAdd', confirm: true })
    assert.equal(numpad.keys, 'Ctrl+NUMPADPLUS')
    assert.equal(numpad.status, 'common')
  })

  it('gates context acknowledgement and structural confirmations', () => {
    resolverError({ shortcut: 'Insert 1 row above' }, /can change workbook structure or content.*confirm: true/u, 'unconfirmed insert')
    resolverError({ shortcut: 'Insert new sheet' }, /confirm: true/u, 'unconfirmed new sheet')
    resolverError({ shortcut: 'Insert Chart' }, /confirm: true/u, 'unconfirmed chart')
    resolverError({ shortcut: 'Merge cells' }, /confirm: true/u, 'unconfirmed merge')
    resolverError({ shortcut: 'Clear format' }, /confirm: true/u, 'unconfirmed clear format')
    resolverError({ shortcut: 'Hide rows' }, /confirm: true/u, 'unconfirmed hide')
    resolverError({ shortcut: 'Turn on filtering for the selected cell' }, /confirm: true/u, 'unconfirmed filter')
    assert.equal(resolveExcelShortcut({ shortcut: 'Insert new sheet', confirm: true }).keys, 'Shift+F11')
    assert.equal(resolveExcelShortcut({ shortcut: 'Insert Chart', confirm: true }).keys, 'Alt+F1')
    assert.equal(resolveExcelShortcut({ shortcut: 'Fill Down' }).requiresConfirmation, false)

    resolverError({ shortcut: 'Insert comment' }, /note or comment context.*allowContext: true/u, 'comment context')
    resolverError({ shortcut: 'Insert comment', allowContext: true }, /confirm: true/u, 'comment confirm')
    const comment = resolveExcelShortcut({ shortcut: 'Insert comment', allowContext: true, confirm: true })
    assert.equal(comment.context, 'comment')
    assert.match(comment.warnings.join(' '), /Context acknowledged/u)
    resolverError({ shortcut: 'Read column header' }, /accessibility read action.*allowContext: true/u, 'screen reader context')
    const reader = resolveExcelShortcut({ shortcut: 'Read column header', allowContext: true })
    assert.equal(reader.keys, 'Ctrl+Alt+Shift+H')
    resolverError({ shortcut: 'Open a filter menu when a table cell is selected' }, /requires a specific context: Requires a table cell.*allowContext: true/u, 'special context')
    const special = resolveExcelShortcut({ shortcut: 'Open a filter menu when a table cell is selected', allowContext: true })
    assert.equal(special.keys, 'Alt+Shift+↓')
    resolverError({ shortcut: 'Access a dialog menu to move or size it' }, /open Excel dialog.*allowContext: true/u, 'dialog context')
    const dialog = resolveExcelShortcut({ shortcut: 'Access a dialog menu to move or size it', allowContext: true })
    assert.equal(dialog.context, 'dialog')
    const formula = resolveExcelShortcut({ shortcut: 'Cycle through absolute and relative references in a formula' })
    assert.equal(formula.context, 'formula')
    assert.equal(formula.keys, 'F4')
    assert.equal(formula.requiresConfirmation, false)
  })
})

describe('Excel shortcut state and post-action checks', () => {
  const grid = resolveExcelShortcut({ shortcut: 'Fill Down' })
  const formula = resolveExcelShortcut({ shortcut: 'Cycle through absolute and relative references in a formula' })
  const comment = resolveExcelShortcut({ shortcut: 'Insert comment', allowContext: true, confirm: true })
  const dialog = resolveExcelShortcut({ shortcut: 'Access a dialog menu to move or size it', allowContext: true })

  it('validates provider, dialog, edit, and context state', () => {
    assert.equal(excelShortcutStateError(grid, GRID_STATE), null)
    assert.equal(excelShortcutStateError(grid, { ...GRID_STATE, activeElementId: null }), null)
    assert.match(excelShortcutStateError(grid, { ...GRID_STATE, dialogVisible: true, dialogTitle: 'Keyboard Shortcuts' }), /Excel shows a dialog/u)
    assert.match(excelShortcutStateError(grid, { ...GRID_STATE, editing: true }), /editing a cell/u)
    assert.match(excelShortcutStateError(grid, { ...GRID_STATE, provider: 'google-sheets' }), /require an Excel Online workbook/u)
    assert.match(excelShortcutStateError(grid, { recognized: false }), /not a recognized Excel Online workbook/u)
    assert.match(excelShortcutStateError(formula, GRID_STATE), /requires an active cell or formula edit/u)
    assert.equal(excelShortcutStateError(formula, { ...GRID_STATE, editing: true }), null)
    assert.match(excelShortcutStateError(comment, { ...GRID_STATE, dialogVisible: true }), /Excel shows a dialog/u)
    assert.equal(excelShortcutStateError(comment, { ...GRID_STATE, allowContext: true }), null)
    assert.match(excelShortcutStateError(dialog, GRID_STATE), /requires an open Excel dialog/u)
    assert.match(excelShortcutStateError(dialog, { ...GRID_STATE, dialogVisible: true, dialogTitle: 'Keyboard Shortcuts' }), /Keyboard Shortcuts dialog is open/u)
    assert.equal(excelShortcutStateError(dialog, { ...GRID_STATE, dialogVisible: true, dialogTitle: 'Format Cells' }), null)
  })

  it('warns after dialogs, edits, focus loss, and unreadable state', () => {
    assert.deepEqual(excelShortcutAfterWarnings(grid, { ...GRID_STATE, editing: false, dialogVisible: false, activeElementId: 'gridKeyboardContentEditable_textElement' }), [])
    assert.match(excelShortcutAfterWarnings(grid, null).join(' '), /Could not read the Excel state/u)
    assert.match(excelShortcutAfterWarnings(grid, { ...GRID_STATE, dialogVisible: true, dialogTitle: 'Format Cells', activeElementId: null }).join(' '), /shows a dialog after this shortcut: Format Cells/u)
    assert.match(excelShortcutAfterWarnings(grid, { ...GRID_STATE, editing: true }).join(' '), /in edit mode/u)
    assert.match(excelShortcutAfterWarnings(grid, { ...GRID_STATE, activeElementId: null }).join(' '), /Keyboard focus left the Excel grid/u)
    assert.match(excelShortcutAfterWarnings(grid, { ...GRID_STATE, activeElementId: 'RibbonTab' }).join(' '), /Keyboard focus left the Excel grid.*RibbonTab/u)
    assert.deepEqual(excelShortcutAfterWarnings(formula, { ...GRID_STATE, editing: false, activeElementId: 'RibbonTab' }).filter(line => /edit mode/u.test(line)), [])
  })
})

describe('Excel shortcut extension and plugin wiring', () => {
  it('wires discovery, activation, execution, focus recovery, and dialog state', () => {
    assert.match(backgroundSource, /from '\.\/excel-shortcuts\.js'/u)
    assert.match(backgroundSource, /if \(method === 'page\.workbookShortcuts'\) return await dispatchWorkbookShortcuts\(params, signal\)/u)
    const bypass = backgroundSource.indexOf("if (method === 'page.workbookShortcuts') return await dispatchWorkbookShortcuts")
    const activation = backgroundSource.indexOf("if (typeof method === 'string' && (method.startsWith('page.workbook') || method === 'page.googleSheets'))")
    assert.ok(bypass >= 0 && activation > bypass, 'discovery bypasses tab activation')
    assert.match(backgroundSource, /case 'page\.workbookShortcut':/u)
    assert.match(backgroundSource, /async function dispatchWorkbookShortcut\(params, signal\)/u)
    assert.match(backgroundSource, /async function dispatchWorkbookShortcuts\(params, signal\)/u)
    assert.match(backgroundSource, /async function pressModifierChord\(target, modifiers\)/u)
    assert.match(backgroundSource, /focus-grid/u)
    assert.match(backgroundSource, /EXCEL_SHORTCUT_STEP_DELAY_MS = 260/u)
    assert.match(backgroundSource, /NumpadAdd: \{ key: '\+', code: 'NumpadAdd', virtualKey: 107 \}/u)
    assert.match(backgroundSource, /NumpadSubtract: \{ key: '-', code: 'NumpadSubtract', virtualKey: 109 \}/u)
    assert.match(backgroundSource, /role="dialog".*fui-DialogSurface/su)
    assert.match(backgroundSource, /dialogVisible: dialog !== null/u)
    assert.match(backgroundSource, /pressKey\(target, step\.key, \{ rawKeyDown: true \}\)/u)
    assert.match(backgroundSource, /if \(step\.kind === 'modifier'\) await pressModifierChord\(target, \[step\.modifier\]\)/u)
    assert.match(backgroundSource, /async function pressKeytipStep\(target, key, signal\)/u)
    assert.match(backgroundSource, /type: 'char', key: key\.key, code: key\.code, modifiers: key\.modifiers/u)
    assert.match(backgroundSource, /else if \(step\.keytip === true\) await pressKeytipStep\(target, step\.key, signal\)/u)
    assert.match(backgroundSource, /focusCleared = true/u)
    assert.match(backgroundSource, /await pressKey\(target, KEYS\.Escape\)/u)
    const escapeIndex = backgroundSource.indexOf('await pressKey(target, KEYS.Escape)')
    const focusGridIndex = backgroundSource.indexOf("['focus-grid']", escapeIndex)
    assert.ok(escapeIndex >= 0 && focusGridIndex > escapeIndex, 'ribbon Escape precedes focus-grid')
    assert.ok(backgroundSource.indexOf('await pressKey(target, KEYS.Escape)', focusGridIndex) > focusGridIndex, 'a second Escape follows focus-grid')
  })

  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_shortcuts') }
  }

  it('registers as its own tool and forwards discovery and execution actions', async () => {
    const cases = [
      { args: { action: 'shortcuts', query: 'fill', limit: 5 }, method: 'page.workbookShortcuts' },
      { args: { action: 'shortcuts', category: 'View' }, method: 'page.workbookShortcuts' },
      { args: { action: 'shortcut', tabId: 7, shortcut: 'Fill Down' }, method: 'page.workbookShortcut' },
      { args: { action: 'shortcut', tabId: 7, frameId: 22, sheetName: 'Sheet2', keys: 'Alt, W', sequence: 0, allowCommon: false, allowContext: true, confirm: true, category: 'Accessibility' }, method: 'page.workbookShortcut' },
    ]
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_workbook_shortcuts is registered')
      assert.ok(context.registered.has('dsh_browser_workbook_status'), 'workbook tools remain registered')
      for (const item of cases) {
        const answer = await pairAndAnswer(context, () => ({ ok: true }))
        const pending = tool.execute(item.args, exec())
        const command = await answer()
        assert.equal(command.method, item.method, item.args.action + ' method')
        assert.deepEqual(command.params, item.args, item.args.action + ' params')
        await pending
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid shortcut arguments before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ action: 'read' }, exec()), /action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', tabId: 7 }, exec()), /tabId does not apply to the shortcuts action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', frameId: 22 }, exec()), /frameId does not apply to the shortcuts action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', shortcut: 'Fill Down' }, exec()), /shortcut does not apply to the shortcuts action/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', query: 'x'.repeat(101) }, exec()), /query must be 1 to 100/u)
      await assert.rejects(tool.execute({ action: 'shortcuts', limit: 51 }, exec()), /limit must be an integer between 1 and 50/u)
      await assert.rejects(tool.execute({ action: 'shortcut', shortcut: 'Fill Down' }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 0, shortcut: 'Fill Down' }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, frameId: -1, shortcut: 'Fill Down' }, exec()), /frameId/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, sheetName: 'x'.repeat(32), shortcut: 'Fill Down' }, exec()), /sheetName/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7 }, exec()), /either shortcut.*or keys/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Fill Down', keys: 'Ctrl+Alt+D' }, exec()), /either shortcut.*or keys/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: '' }, exec()), /shortcut must be 1 to 120/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, keys: 'x'.repeat(121) }, exec()), /keys must be 1 to 120/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Fill Down', query: 'fill' }, exec()), /query does not apply to the shortcut action/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Fill Down', limit: 5 }, exec()), /limit does not apply to the shortcut action/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Fill Down', sequence: -1 }, exec()), /sequence/u)
      await assert.rejects(tool.execute({ action: 'shortcut', tabId: 7, shortcut: 'Fill Down', confirm: 'yes' }, exec()), /Invalid browser argument: confirm|confirm must be a boolean/u)
    } finally {
      await dispose(context)
    }
  })

  it('documents the tool, catalog classes, safety gates, and multi-sheet behavior', () => {
    const start = libSource.indexOf("name: 'dsh_browser_workbook_shortcuts',")
    assert.ok(start >= 0, 'workbook shortcuts tool is defined')
    const definition = libSource.slice(start, libSource.indexOf("name: 'dsh_browser_google_sheets',", start))
    for (const pattern of [
      /page\.workbookShortcut/u,
      /193 dialog actions \/ 277 sequences/u,
      /allowCommon defaults to true/u,
      /AllowContext|allowContext/u,
      /confirm/u,
      /browser-reserved/u,
      /Alt, W/u,
      /Switch to next\/previous sheet/u,
      /Name Box shows only the active cell/u,
      /bridgeTimeoutMs: 120_000/u,
    ]) assert.match(definition, pattern)
    const row = skillSource.split(/\r?\n/u).find(line => line.includes('dsh_browser_workbook_shortcuts') && line.startsWith('| '))
    assert.ok(row, 'workbook shortcut tool row in SKILL.md')
    assert.match(row, /keytip sequences/u)
    assert.match(row, /Name Box shows the active cell/u)
    assert.match(skillSource, /### Excel Online keyboard shortcuts/u)
    assert.match(skillSource, /Enable common shortcuts/u)
    assert.match(skillSource, /Switch to next sheet/u)
    assert.match(skillSource, /Alt\+Windows, W/u)
    assert.match(skillSource, /keyboard focus/iu)
    assert.match(readmeSource, /dsh_browser_workbook_shortcuts/u)
    assert.match(readmeSource, /193 dialog actions \/ 277 sequences/u)
  })
})
