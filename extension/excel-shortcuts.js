import { EXCEL_SHORTCUT_ACTIONS, EXCEL_SHORTCUT_CAPTURE } from './excel-shortcuts-data.js'

export const EXCEL_SHORTCUT_LAYOUT = EXCEL_SHORTCUT_CAPTURE.layout
export const EXCEL_SHORTCUT_CAPTURE_DATE = EXCEL_SHORTCUT_CAPTURE.capturedAt
export const EXCEL_GRID_FOCUS_ID = 'gridKeyboardContentEditable_textElement'

const MODIFIER_ALIASES = {
  ctrl: 'Ctrl', control: 'Ctrl',
  alt: 'Alt', option: 'Alt',
  shift: 'Shift',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta',
  windows: 'Meta', win: 'Meta',
}
const MODIFIER_ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta']
const KEY_ALIASES = {
  '→': 'ArrowRight', '←': 'ArrowLeft', '↑': 'ArrowUp', '↓': 'ArrowDown',
  esc: 'Escape', escape: 'Escape',
  enter: 'Enter', return: 'Enter',
  tab: 'Tab',
  space: 'Space', spacebar: 'Space',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete',
  insert: 'Insert', ins: 'Insert',
  home: 'Home', end: 'End',
  pageup: 'PageUp', 'page up': 'PageUp',
  pagedown: 'PageDown', 'page down': 'PageDown',
  arrowup: 'ArrowUp', 'arrow up': 'ArrowUp',
  arrowdown: 'ArrowDown', 'arrow down': 'ArrowDown',
  arrowleft: 'ArrowLeft', 'arrow left': 'ArrowLeft',
  arrowright: 'ArrowRight', 'arrow right': 'ArrowRight',
  numpadplus: 'NumpadAdd', 'numpad plus': 'NumpadAdd', numpadadd: 'NumpadAdd', 'numpad add': 'NumpadAdd',
  numpadminus: 'NumpadSubtract', 'numpad minus': 'NumpadSubtract', numpadsubtract: 'NumpadSubtract', 'numpad subtract': 'NumpadSubtract',
  f1: 'F1', f2: 'F2', f3: 'F3', f4: 'F4', f5: 'F5', f6: 'F6',
  f7: 'F7', f8: 'F8', f9: 'F9', f10: 'F10', f11: 'F11', f12: 'F12',
}
const BROWSER_RESERVED_CHORDS = [
  /^Ctrl\+w$/u,
  /^Ctrl\+o$/u,
  /^F1$/u,
]
const ACK_CONTEXTS = new Set(['comment', 'screen-reader', 'special', 'dialog'])
const CONTEXT_NOTES = {
  grid: '',
  formula: 'Requires an active cell or formula edit.',
  comment: 'Requires a note or comment context; pass allowContext: true after confirming the intended cell/note.',
  'screen-reader': 'Accessibility read action; use screen reader support and pass allowContext: true after confirming that context.',
  special: 'Requires a specific selection or UI context; see the action note. Pass allowContext: true after confirming it.',
  dialog: 'Requires an open Excel dialog other than the Keyboard Shortcuts dialog; pass allowContext: true.',
}
const CAPTURE_NOTES = {
  common: 'Common (Excel Desktop-style) sequences require "Enable common shortcuts" in the Excel Keyboard Shortcuts dialog; it is ON by default. allowCommon defaults to true; pass allowCommon: false to resolve only primary/help sequences.',
  browserReserved: 'Refused sequences: the five always-disabled browser-reserved sequences (Ctrl+T, F12, Ctrl+Page Down, Ctrl+Page Up, F7), plus Open (Ctrl+O), the help-only Close workbook (Ctrl+W), and the common F1 Help alternative. Windows-logo-key sequences are avoided by default when another sequence exists but can be selected explicitly.',
  keytips: 'A comma separates keytip steps pressed in order (for example "Alt, W"); a plus holds keys together (for example "Ctrl+Alt+D"). The executor pauses between keytip steps. Default selection prefers primary sequences without the Windows logo key, then common sequences.',
  execution: 'Send one shortcut per call with action shortcut. Use shortcut (name or id) to disambiguate sequences shared by multiple actions; keys must match a cataloged sequence exactly, including comma-vs-plus step order.',
  verification: 'Excel Name Box shows the active cell even while a multi-cell range, column, or row is selected. Verify selection extent with a screenshot or by reading the range; do not infer range size from the Name Box.',
}
const ACTION_CONTEXT_NOTES = {
  'Open a filter menu, table total row functions menu or drill down': 'Requires an open filter menu, a table total-row cell, or a PivotTable cell.',
  'Open a filter menu when a table cell is selected': 'Requires a table cell to be selected.',
  'Drill up': 'Requires a PivotTable cell.',
  'Follow hyperlink': 'Requires a cell containing a hyperlink.',
  'Rotate a shape or a picture to the right': 'Requires a selected shape or picture.',
  'Rotate a shape or a picture to the left': 'Requires a selected shape or picture.',
  'Show the card for a linked data type': 'Requires a linked data type cell.',
  'Show the field list for a linked data type': 'Requires a linked data type cell.',
  'Show the error card when a cell has an error': 'Requires a cell with an error.',
  'Toggles the Python Marshal Mode': 'Requires Python in Excel mode/context.',
  'Enters the user into python formula mode.': 'Requires Python in Excel context.',
}

function fail(message) {
  throw new Error(message)
}

function canonicalKeyToken(token) {
  const trimmed = String(token).trim()
  if (trimmed === '') fail('Shortcut key token is empty')
  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(KEY_ALIASES, trimmed)) return KEY_ALIASES[trimmed]
  if (Object.hasOwn(KEY_ALIASES, lower)) return KEY_ALIASES[lower]
  if (trimmed.length === 1) {
    return /^[A-Z]$/u.test(trimmed) ? trimmed.toLowerCase() : trimmed
  }
  fail('Unsupported Excel shortcut key: ' + trimmed)
}

function parseShortcutStep(step) {
  const raw = String(step).trim()
  if (raw === '') fail('Shortcut step is empty')
  const parts = raw.split('+').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) fail('Shortcut step is empty')
  const modifierNames = parts.map(part => MODIFIER_ALIASES[part.toLowerCase()])
  if (modifierNames.every(name => name !== undefined)) {
    const modifiers = MODIFIER_ORDER.filter(name => modifierNames.includes(name))
    if (modifiers.length === 1) {
      return { kind: 'modifier', name: modifiers[0], modifiers, canonical: modifiers[0] }
    }
    return { kind: 'modifier-chord', modifiers, canonical: modifiers.join('+') }
  }
  const modifiers = []
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()]
    if (modifier === undefined) fail('Unsupported shortcut modifier: ' + part)
    modifiers.push(modifier)
  }
  const ordered = MODIFIER_ORDER.filter(name => modifiers.includes(name))
  const key = canonicalKeyToken(parts[parts.length - 1])
  return { kind: 'chord', modifiers: ordered, key, canonical: ordered.concat([key]).join('+') }
}

export function splitExcelShortcutSequence(keys) {
  if (typeof keys !== 'string' || keys.trim() === '') fail('Shortcut keys must be a non-empty string')
  const steps = keys.split(/,\s*(?=\S)/u).map(step => step.trim()).filter(step => step !== '')
  if (steps.length === 0) fail('Shortcut keys must be a non-empty string')
  return steps
}

export function parseExcelShortcutSequence(keys) {
  const steps = splitExcelShortcutSequence(keys).map(parseShortcutStep)
  return {
    keys,
    steps,
    stepStrings: steps.map(step => step.canonical),
    canonical: steps.map(step => step.canonical).join(', '),
  }
}

/** Canonical step strings for matching and tests, e.g. Alt, W -> ["Alt", "w"]. */
export function canonicalExcelShortcut(keys) {
  return parseExcelShortcutSequence(keys).stepStrings
}

function sequenceView(sequence) {
  const parsed = parseExcelShortcutSequence(sequence.keys)
  const disabled = sequence.status === 'disabled'
  const browserReserved = disabled || (parsed.steps.length === 1 && parsed.steps[0].kind === 'chord'
    && BROWSER_RESERVED_CHORDS.some(pattern => pattern.test(parsed.steps[0].canonical)))
  return {
    keys: sequence.keys,
    status: sequence.status,
    common: sequence.status === 'common',
    disabled,
    browserReserved,
    windowsKey: parsed.steps.some(step => step.modifiers.includes('Meta')),
    steps: parsed.steps,
    stepStrings: parsed.stepStrings,
    canonical: parsed.canonical,
  }
}

function rankSequence(sequence) {
  return sequence.common ? 1 : 0
}

function choosePreferredIndex(sequences, allowCommon) {
  const usable = sequences
    .map((sequence, index) => ({ sequence, index }))
    .filter(item => !item.sequence.browserReserved && (allowCommon || !item.sequence.common))
  const nonWindows = usable.filter(item => !item.sequence.windowsKey)
  if (nonWindows.length === 0) return -1
  nonWindows.sort((left, right) => rankSequence(left.sequence) - rankSequence(right.sequence) || left.index - right.index)
  return nonWindows[0].index
}

const ACTIONS = EXCEL_SHORTCUT_ACTIONS.map(action => {
  const sequences = action.sequences.map(sequenceView)
  return {
    ...action,
    sequences,
    preferredIndex: choosePreferredIndex(sequences, true),
  }
})

function contextNote(action) {
  return CONTEXT_NOTES[action.context] ?? ''
}

function publicAction(action) {
  return {
    id: action.id,
    name: action.name,
    category: action.category,
    context: action.context,
    source: action.source,
    requiresConfirmation: action.requiresConfirmation === true,
    ...(action.liveVerified === true ? { liveVerified: true } : {}),
    ...(action.note !== undefined ? { note: action.note } : {}),
    ...(contextNote(action) !== '' ? { contextNote: contextNote(action) } : {}),
  }
}

function publicSequence(sequence, action, index) {
  return {
    keys: sequence.keys,
    status: sequence.status,
    common: sequence.common,
    browserReserved: sequence.browserReserved,
    windowsKey: sequence.windowsKey,
    preferred: index === action.preferredIndex,
  }
}

/**
 * Search the embedded Excel Online shortcut catalog. Read-only; needs no tab.
 */
export function listExcelShortcuts(options = {}) {
  const q = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const category = typeof options.category === 'string' ? options.category.trim().toLowerCase() : ''
  const limit = Number.isSafeInteger(options.limit) ? Math.min(50, Math.max(1, options.limit)) : 20
  const matched = []
  for (const action of ACTIONS) {
    if (category !== '' && action.category.toLowerCase() !== category) continue
    if (q !== '') {
      const haystack = [action.name, action.category, action.id, ...action.sequences.map(sequence => sequence.keys)].join(' ').toLowerCase()
      if (!haystack.includes(q)) continue
    }
    matched.push({
      ...publicAction(action),
      sequences: action.sequences.map((sequence, index) => publicSequence(sequence, action, index)),
    })
  }
  return {
    provider: 'excel-online',
    layout: EXCEL_SHORTCUT_LAYOUT,
    capturedAt: EXCEL_SHORTCUT_CAPTURE_DATE,
    dialogActions: EXCEL_SHORTCUT_CAPTURE.dialogActions,
    dialogSequences: EXCEL_SHORTCUT_CAPTURE.dialogSequences,
    helpOnlyActions: EXCEL_SHORTCUT_CAPTURE.helpOnlyActions,
    totalActions: EXCEL_SHORTCUT_CAPTURE.totalActions,
    totalSequences: EXCEL_SHORTCUT_CAPTURE.totalSequences,
    query: q === '' ? null : options.query.trim(),
    category: category === '' ? null : options.category.trim(),
    total: matched.length,
    returned: Math.min(matched.length, limit),
    limit,
    actions: matched.slice(0, limit),
    notes: CAPTURE_NOTES,
  }
}

function findAction(value, category) {
  if (typeof value !== 'string' || value.trim() === '') fail('shortcut must be a non-empty Excel shortcut name or id')
  if (value.length > 120) fail('shortcut must be at most 120 characters')
  const needle = value.trim()
  const lower = needle.toLowerCase()
  const categoryLower = typeof category === 'string' ? category.trim().toLowerCase() : ''
  const matches = ACTIONS.filter(action => {
    if (categoryLower !== '' && action.category.toLowerCase() !== categoryLower) return false
    return action.id === lower || action.name.toLowerCase() === lower
  })
  if (matches.length === 0) {
    fail('No Excel shortcut named "' + needle + '"' + (categoryLower === '' ? '' : ' in category "' + category.trim() + '"') + '. Use action "shortcuts" to search the catalog.')
  }
  if (matches.length > 1) fail('The Excel shortcut name "' + needle + '" is ambiguous. Use its id from action "shortcuts".')
  return matches[0]
}

function browserReservedError(action, sequence) {
  const alternatives = action.sequences.filter(item => item !== sequence && !item.browserReserved)
  let message = '"' + sequence.keys + '" is '
    + (sequence.disabled
      ? "always disabled in Excel's Keyboard Shortcuts dialog (browser-reserved)"
      : 'browser-reserved')
    + ' and is never sent.'
  if (alternatives.length > 0) {
    message += ' Try ' + alternatives.slice(0, 4).map(item => '"' + item.keys + '"' + (item.common ? ' (common)' : '')).join(' or ') + ' instead.'
  } else {
    message += ' Use the Excel UI or another dedicated tool instead.'
  }
  return message
}

function contextRequiredError(action) {
  if (action.context === 'comment') {
    return '"' + action.name + '" requires a note or comment context. Select the intended cell or note, then pass allowContext: true only after confirming that context.'
  }
  if (action.context === 'screen-reader') {
    return '"' + action.name + '" is an accessibility read action. Use screen reader support as needed, then pass allowContext: true only after confirming that context.'
  }
  if (action.context === 'dialog') {
    return '"' + action.name + '" requires an open Excel dialog other than the Keyboard Shortcuts dialog. Open the target dialog, then pass allowContext: true.'
  }
  const note = action.note ?? ACTION_CONTEXT_NOTES[action.name] ?? 'This action requires a specific selection or UI context.'
  return '"' + action.name + '" requires a specific context: ' + note + ' Pass allowContext: true only after confirming that context.'
}

function validateSelected(action, index, sequence, options) {
  if (sequence.browserReserved) fail(browserReservedError(action, sequence))
  if (sequence.common && !options.allowCommon) {
    fail('"' + action.name + '" uses common-only sequence "' + sequence.keys + '". Common (Excel Desktop-style) shortcuts require "Enable common shortcuts" in the Excel Keyboard Shortcuts dialog (ON by default). Pass allowCommon: true, or choose a primary sequence.')
  }
  if (ACK_CONTEXTS.has(action.context) && options.allowContext !== true) {
    fail(contextRequiredError(action))
  }
  if (action.requiresConfirmation === true && options.confirm !== true) {
    fail('"' + action.name + '" can change workbook structure or content. Confirm the target selection and user intent, then retry with confirm: true.')
  }
}

function defaultChoiceError(action, allowCommon) {
  const available = action.sequences.filter(sequence => !sequence.browserReserved)
  if (available.length === 0) {
    return 'All cataloged sequences for "' + action.name + '" are browser-reserved or always disabled ('
      + action.sequences.map(sequence => sequence.keys).join(', ') + '). Use the Excel UI or another dedicated tool instead.'
  }
  if (allowCommon === false) {
    const common = available.filter(sequence => sequence.common)
    const primaryWindows = available.filter(sequence => !sequence.common && sequence.windowsKey)
    if (common.length > 0) {
      if (primaryWindows.length > 0) {
        return '"' + action.name + '" has primary sequence(s) that use the Windows logo key ('
          + primaryWindows.map(sequence => sequence.keys).join(', ') + ') and common alternatives ('
          + common.map(sequence => sequence.keys).join(', ') + '). Pass allowCommon: true to use a common sequence, or pass a sequence index explicitly.'
      }
      return '"' + action.name + '" only has common (Excel Desktop-style) sequences ('
        + common.map(sequence => sequence.keys).join(', ') + '). Common shortcuts require "Enable common shortcuts" (ON by default); pass allowCommon: true, or use the Excel UI.'
    }
  }
  const windows = available.filter(sequence => sequence.windowsKey)
  return 'All usable sequences for "' + action.name + '" use the Windows logo key ('
    + windows.map(sequence => sequence.keys).join(', ') + '). Pass a sequence index explicitly to send one, or use the Excel UI.'
}

function resolutionFor(action, index, sequence, matchedBy, options) {
  const warnings = []
  if (sequence.common) {
    warnings.push('Common (Excel Desktop-style) shortcut: it requires "Enable common shortcuts" in Excel\'s Keyboard Shortcuts dialog (ON by default). If that switch is off, use a primary sequence.')
  }
  if (sequence.windowsKey) {
    warnings.push('This sequence uses the Windows logo key; it may not work on non-Windows platforms.')
  }
  if (action.source === 'help') {
    warnings.push('Help-page shortcut not present in the in-app dialog; verify the effect before relying on it.')
  }
  if (ACK_CONTEXTS.has(action.context) && options.allowContext === true) {
    warnings.push('Context acknowledged with allowContext: true; the state check cannot verify this selection or UI context.')
  }
  return {
    action: publicAction(action),
    sequenceIndex: index,
    keys: sequence.keys,
    steps: sequence.stepStrings.slice(),
    stepDescriptors: sequence.steps.map(step => ({ ...step })),
    status: sequence.status,
    common: sequence.common,
    browserReserved: sequence.browserReserved,
    windowsKey: sequence.windowsKey,
    preferred: index === action.preferredIndex,
    context: action.context,
    requiresConfirmation: action.requiresConfirmation === true,
    warnings,
    matchedBy,
  }
}

/**
 * Resolve a named catalog shortcut or an exact catalog key sequence. Throws a
 * clear error for unknown/ambiguous sequences, disabled or browser-reserved
 * keys, common-shortcut gating, missing context acknowledgement, and
 * unconfirmed structural actions.
 */
export function resolveExcelShortcut(input = {}) {
  const hasShortcut = input.shortcut !== undefined && input.shortcut !== null
  const hasKeys = input.keys !== undefined && input.keys !== null
  if (hasShortcut && hasKeys) fail('Provide either shortcut (name or id) or keys, not both')
  if (!hasShortcut && !hasKeys) fail('Provide a shortcut name/id or an exact keys sequence from action "shortcuts"')
  const options = {
    allowCommon: input.allowCommon !== false,
    allowContext: input.allowContext === true,
    confirm: input.confirm === true,
  }
  const category = typeof input.category === 'string' ? input.category.trim() : ''
  if (hasShortcut) {
    const action = findAction(input.shortcut, category)
    const sequenceInput = input.sequence
    if (sequenceInput !== undefined && sequenceInput !== null) {
      if (!Number.isSafeInteger(sequenceInput) || sequenceInput < 0 || sequenceInput >= action.sequences.length) {
        fail('sequence must be an integer from 0 to ' + String(action.sequences.length - 1) + ' for "' + action.name + '"')
      }
      const sequence = action.sequences[sequenceInput]
      validateSelected(action, sequenceInput, sequence, options)
      return resolutionFor(action, sequenceInput, sequence, 'shortcut', options)
    }
    const chosen = choosePreferredIndex(action.sequences, options.allowCommon)
    if (chosen === -1) fail(defaultChoiceError(action, options.allowCommon))
    const sequence = action.sequences[chosen]
    validateSelected(action, chosen, sequence, options)
    return resolutionFor(action, chosen, sequence, 'shortcut', options)
  }
  if (input.sequence !== undefined && input.sequence !== null) fail('sequence applies only when resolving a shortcut by name or id')
  if (typeof input.keys !== 'string' || input.keys.trim() === '') fail('keys must be a non-empty shortcut sequence')
  if (input.keys.length > 120) fail('keys must be at most 120 characters')
  let canonical
  try {
    canonical = parseExcelShortcutSequence(input.keys).canonical
  } catch (error) {
    fail('Invalid shortcut keys "' + input.keys + '": ' + String(error.message ?? error))
  }
  const matches = []
  for (const action of ACTIONS) {
    if (category !== '' && action.category.toLowerCase() !== category.toLowerCase()) continue
    action.sequences.forEach((sequence, index) => {
      if (sequence.canonical === canonical) matches.push({ action, index, sequence })
    })
  }
  if (matches.length === 0) {
    fail('No cataloged Excel shortcut uses keys "' + input.keys + '". Use action "shortcuts" to search the catalog, or pass shortcut with the action name. Remember that keytip steps use commas (for example "Alt, W") while held chords use plus signs (for example "Ctrl+Alt+D").')
  }
  const names = [...new Set(matches.map(match => match.action.name))]
  if (names.length > 1) {
    fail('keys "' + input.keys + '" is shared by multiple actions: ' + matches.map(match => match.action.name + ' [' + match.action.category + ']').join(', ') + '. Pass shortcut with one action name instead.')
  }
  const match = matches.find(item => !item.sequence.browserReserved && !item.sequence.common && !item.sequence.windowsKey)
    ?? matches.find(item => !item.sequence.browserReserved && !item.sequence.windowsKey)
    ?? matches.find(item => !item.sequence.browserReserved)
    ?? matches[0]
  validateSelected(match.action, match.index, match.sequence, options)
  return resolutionFor(match.action, match.index, match.sequence, 'keys', options)
}

/**
 * Validate the live Excel focus/edit/dialog state before sending a shortcut.
 * Returns an error string, or null when the state is acceptable. Grid focus
 * itself is restored by the executor for non-formula, non-dialog shortcuts.
 */
export function excelShortcutStateError(resolution, state) {
  if (state === null || typeof state !== 'object' || state.recognized !== true) {
    return 'The active frame is not a recognized Excel Online workbook.'
  }
  if (state.provider !== 'excel-online') {
    return 'Excel Online shortcuts require an Excel Online workbook. For Google Sheets use dsh_browser_google_sheets actions shortcuts and shortcut.'
  }
  if (resolution.context === 'dialog') {
    if (state.dialogVisible !== true) {
      return 'This shortcut requires an open Excel dialog. Open the target dialog first, then retry with allowContext: true.'
    }
    const title = String(state.dialogTitle ?? state.dialogText ?? '')
    if (/keyboard shortcuts/iu.test(title)) {
      return 'The Excel Keyboard Shortcuts dialog is open. Close it (for example with its close button or Escape) before sending this dialog shortcut.'
    }
    return null
  }
  if (state.dialogVisible === true) {
    return 'Excel shows a dialog; handle or dismiss it before sending a shortcut.'
  }
  if (resolution.context === 'formula') {
    if (state.editing !== true) {
      return 'This shortcut requires an active cell or formula edit. Start editing the cell or formula, then retry.'
    }
    return null
  }
  if (state.editing === true) {
    return 'Excel is editing a cell. Commit or cancel the edit before sending this shortcut.'
  }
  return null
}

/** Warnings to return after the key sequence has been sent. */
export function excelShortcutAfterWarnings(resolution, after) {
  if (after === null || typeof after !== 'object') {
    return ['Could not read the Excel state after sending the shortcut; verify the workbook before continuing.']
  }
  const warnings = []
  if (after.dialogVisible === true) {
    const title = after.dialogTitle ?? after.dialogText ?? 'dialog'
    warnings.push('Excel shows a dialog after this shortcut: ' + String(title).slice(0, 200) + '. Handle or dismiss it before sending another shortcut.')
  }
  if (resolution.context !== 'formula' && resolution.context !== 'dialog' && after.editing === true) {
    warnings.push('Excel is in edit mode after this shortcut. Commit or cancel the edit before continuing.')
  }
  const gridFocused = after.activeElementId === EXCEL_GRID_FOCUS_ID
  if (after.dialogVisible !== true && after.editing !== true && !gridFocused) {
    warnings.push('Keyboard focus left the Excel grid after this shortcut (active element: ' + String(after.activeElementId ?? after.activeElementTag ?? 'unknown') + '). Check the ribbon, menu, or dialog before continuing.')
  }
  return warnings
}
