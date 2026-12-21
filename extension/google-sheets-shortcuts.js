import { GOOGLE_SHEETS_SHORTCUT_ACTIONS, GOOGLE_SHEETS_SHORTCUT_CAPTURE } from './google-sheets-shortcuts-data.js'

export const GOOGLE_SHEETS_SHORTCUT_LAYOUT = GOOGLE_SHEETS_SHORTCUT_CAPTURE.layout
export const GOOGLE_SHEETS_SHORTCUT_CAPTURE_DATE = GOOGLE_SHEETS_SHORTCUT_CAPTURE.capturedAt

const MODIFIER_ALIASES = {
  ctrl: 'Ctrl', control: 'Ctrl',
  alt: 'Alt', option: 'Alt',
  shift: 'Shift',
  meta: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta',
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
  home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
  arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  f1: 'F1', f2: 'F2', f3: 'F3', f4: 'F4', f5: 'F5', f6: 'F6',
  f7: 'F7', f8: 'F8', f9: 'F9', f10: 'F10', f11: 'F11', f12: 'F12',
}
const RESERVED_BROWSER_CHORDS = [
  /^Ctrl\+[1-5]$/u,
  /^Ctrl\+0$/u,
  /^F1$/u,
  /^F5$/u,
  /^F7$/u,
  /^Ctrl\+F1$/u,
  /^Ctrl\+F2$/u,
  /^Alt\+F1$/u,
]
const CONTEXT_NOTES = {
  grid: '',
  formula: 'Applies while entering or editing a formula in a cell; requires an active cell edit.',
  'smart-fill': 'Applies only while a Smart Fill suggestion is available; pass allowContext: true only after confirming that context.',
  comment: 'Applies only while a comment is selected or focused; pass allowContext: true only after confirming comment focus.',
  'screen-reader': 'Screen-reader shortcuts may require screen reader support; pass allowContext: true to acknowledge that context.',
}
const CONTEXT_REQUIRES_ACK = {
  'smart-fill': true,
  comment: true,
  'screen-reader': true,
}
const CAPTURE_NOTES = {
  compatible: 'Compatible-only sequences are inactive unless "Enable compatible spreadsheet shortcuts" is turned on in the Keyboard shortcuts dialog (Ctrl+/).',
  browserReserved: 'Sequences marked browserReserved use keys Chrome reserves (for example Ctrl+1..5, Ctrl+0, F1, F5, F7, Ctrl+F1, Ctrl+F2, Alt+F1); the shortcut executor refuses them because the browser may consume the key first.',
  execution: 'Send one shortcut per call with action shortcut. Use shortcut (name or id) to disambiguate sequences shared by multiple actions. The catalog uses the PC layout (Ctrl/Alt) captured from Google Sheets on Chromium.',
}

function canonicalKeyToken(token) {
  const trimmed = String(token).trim()
  if (/^[A-Za-z]$/u.test(trimmed)) return trimmed.toLowerCase()
  const lower = trimmed.toLowerCase()
  if (Object.hasOwn(KEY_ALIASES, trimmed)) return KEY_ALIASES[trimmed]
  if (Object.hasOwn(KEY_ALIASES, lower)) return KEY_ALIASES[lower]
  return trimmed
}

export function canonicalShortcutChord(chord) {
  const parts = String(chord).split('+').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) throw new Error('Shortcut chord is empty')
  const keyToken = parts[parts.length - 1]
  const modifiers = new Set()
  for (const part of parts.slice(0, -1)) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()]
    if (modifier === undefined) throw new Error('Unsupported shortcut modifier: ' + part)
    modifiers.add(modifier)
  }
  const ordered = MODIFIER_ORDER.filter(modifier => modifiers.has(modifier))
  return ordered.concat([canonicalKeyToken(keyToken)]).join('+')
}

export function splitShortcutSequence(keys) {
  if (typeof keys !== 'string' || keys.trim() === '') throw new Error('Shortcut keys must be a non-empty string')
  const chords = keys.split(/,\s*(?=\S)/u).map(chord => chord.trim()).filter(chord => chord !== '')
  if (chords.length === 0) throw new Error('Shortcut keys must be a non-empty string')
  return chords
}

export function canonicalShortcutChords(keys) {
  return splitShortcutSequence(keys).map(canonicalShortcutChord)
}

function canonicalSequenceKey(keys) {
  return canonicalShortcutChords(keys).join(', ')
}

function sequenceView(sequence) {
  const chords = canonicalShortcutChords(sequence.keys)
  const browserReserved = chords.some(chord => RESERVED_BROWSER_CHORDS.some(pattern => pattern.test(chord)))
  return {
    keys: sequence.keys,
    compatible: sequence.compatible === true,
    browserReserved,
    chords,
    canonical: chords.join(', '),
  }
}

const ACTIONS = GOOGLE_SHEETS_SHORTCUT_ACTIONS.map(action => {
  const sequences = action.sequences.map(sequenceView)
  const preferredIndex = sequences.findIndex(sequence => !sequence.compatible && !sequence.browserReserved)
  return { ...action, sequences, preferredIndex }
})

function actionNote(action) {
  return action.note ?? CONTEXT_NOTES[action.context] ?? ''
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
    ...(CONTEXT_NOTES[action.context] ? { contextNote: CONTEXT_NOTES[action.context] } : {}),
  }
}

function publicSequence(sequence, action, index) {
  return {
    keys: sequence.keys,
    compatible: sequence.compatible,
    browserReserved: sequence.browserReserved,
    preferred: index === action.preferredIndex,
  }
}

/**
 * Search the embedded Google Sheets shortcut catalog. This is read-only and
 * does not need a spreadsheet tab.
 */
export function listGoogleSheetsShortcuts(options = {}) {
  const q = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const category = typeof options.category === 'string' ? options.category.trim().toLowerCase() : ''
  const includeCompatible = options.includeCompatible !== false
  const limit = Number.isSafeInteger(options.limit) ? Math.min(50, Math.max(1, options.limit)) : 20
  const matched = []
  for (const action of ACTIONS) {
    if (category !== '' && action.category.toLowerCase() !== category) continue
    if (q !== '') {
      const haystack = [action.name, action.category, action.id, ...action.sequences.map(sequence => sequence.keys)].join(' ').toLowerCase()
      if (!haystack.includes(q)) continue
    }
    const sequences = action.sequences
      .map((sequence, index) => ({ sequence, index }))
      .filter(item => includeCompatible || !item.sequence.compatible)
    if (sequences.length === 0) continue
    matched.push({
      ...publicAction(action),
      sequences: sequences.map(item => publicSequence(item.sequence, action, item.index)),
    })
  }
  return {
    layout: GOOGLE_SHEETS_SHORTCUT_LAYOUT,
    capturedAt: GOOGLE_SHEETS_SHORTCUT_CAPTURE_DATE,
    query: q === '' ? null : options.query.trim(),
    category: category === '' ? null : options.category.trim(),
    total: matched.length,
    returned: Math.min(matched.length, limit),
    limit,
    actions: matched.slice(0, limit),
    notes: CAPTURE_NOTES,
  }
}

function fail(message) {
  throw new Error(message)
}

function findAction(value, category) {
  if (typeof value !== 'string' || value.trim() === '') fail('shortcut must be a non-empty Google Sheets shortcut name or id')
  if (value.length > 120) fail('shortcut must be at most 120 characters')
  const needle = value.trim()
  const lower = needle.toLowerCase()
  const categoryLower = typeof category === 'string' ? category.trim().toLowerCase() : ''
  const matches = ACTIONS.filter(action => {
    if (categoryLower !== '' && action.category.toLowerCase() !== categoryLower) return false
    return action.id === lower || action.name.toLowerCase() === lower
  })
  if (matches.length === 0) {
    fail('No Google Sheets shortcut named "' + needle + '"' + (categoryLower === '' ? '' : ' in category "' + category.trim() + '"') + '. Use action "shortcuts" to search the catalog.')
  }
  if (matches.length > 1) fail('The Google Sheets shortcut name "' + needle + '" is ambiguous. Use its id from action "shortcuts".')
  return matches[0]
}

function browserReservedError(action, sequence) {
  const alternatives = action.sequences
    .filter(item => !item.browserReserved && item !== sequence)
    .map(item => item.keys)
  let message = '"' + sequence.keys + '" is a browser-reserved key combination: Chrome may consume it before Google Sheets sees it.'
  if (alternatives.length > 0) message += ' Try ' + alternatives.join(' or ') + ' instead.'
  else message += ' Use the Google Sheets menu or another dedicated action instead.'
  return message
}

function validateSelected(action, index, sequence, options) {
  if (sequence.compatible && !options.allowCompatible) {
    fail('"' + action.name + '" uses compatible-only sequence "' + sequence.keys + '". In Google Sheets open Keyboard shortcuts (Ctrl+/), turn on "Enable compatible spreadsheet shortcuts", and retry with allowCompatible: true' + (action.sequences.some(item => !item.compatible) ? '; otherwise use one of the default sequences.' : '.'))
  }
  if (sequence.browserReserved) fail(browserReservedError(action, sequence))
  if (CONTEXT_REQUIRES_ACK[action.context] === true && options.allowContext !== true) {
    fail('"' + action.name + '" requires ' + action.context + ' context. ' + contextAdvice(action) + ' Pass allowContext: true only after confirming that context.')
  }
  if (action.requiresConfirmation === true && options.confirm !== true) {
    fail('"' + action.name + '" can change sheet structure or content. Confirm the target selection and user intent, then retry with confirm: true.')
  }
}

function contextAdvice(action) {
  if (action.context === 'comment') return 'Select or focus the intended comment first.'
  if (action.context === 'smart-fill') return 'Wait for a Smart Fill suggestion and make sure it is the intended one.'
  if (action.context === 'screen-reader') return 'Make sure screen reader support is enabled and the user expects this shortcut.'
  return ''
}

function resolutionFor(action, index, sequence, matchedBy) {
  const warnings = []
  if (sequence.compatible) warnings.push('Compatible-only shortcut: it only works after "Enable compatible spreadsheet shortcuts" is turned on in Google Sheets (Ctrl+/).')
  return {
    action: publicAction(action),
    sequenceIndex: index,
    keys: sequence.keys,
    normalizedChords: sequence.chords.slice(),
    compatible: sequence.compatible,
    browserReserved: sequence.browserReserved,
    preferred: index === action.preferredIndex,
    context: action.context,
    requiresConfirmation: action.requiresConfirmation === true,
    warnings,
    matchedBy,
  }
}

/**
 * Resolve a named catalog shortcut or an exact catalog key sequence. Throws a
 * clear error for unknown/ambiguous sequences, browser-reserved keys,
 * compatibility gating, missing context acknowledgement, and unconfirmed
 * structural actions.
 */
export function resolveGoogleSheetsShortcut(input = {}) {
  const hasShortcut = input.shortcut !== undefined && input.shortcut !== null
  const hasKeys = input.keys !== undefined && input.keys !== null
  if (hasShortcut && hasKeys) fail('Provide either shortcut (name or id) or keys, not both')
  if (!hasShortcut && !hasKeys) fail('Provide a shortcut name/id or an exact keys sequence from action "shortcuts"')
  const options = {
    allowCompatible: input.allowCompatible === true,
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
      if (sequence.preferred) return resolutionFor(action, sequenceInput, sequence, 'shortcut')
      return resolutionFor(action, sequenceInput, sequence, 'shortcut')
    }
    let chosen = action.preferredIndex
    if (chosen === -1) {
      const firstUsable = action.sequences.findIndex(sequence => !sequence.browserReserved)
      if (firstUsable === -1) {
        const firstSequence = action.sequences[0]
        fail('"' + action.name + '" only has browser-reserved sequences (' + action.sequences.map(sequence => sequence.keys).join(', ') + '). ' + browserReservedError(action, firstSequence))
      }
      chosen = firstUsable
      const sequence = action.sequences[chosen]
      validateSelected(action, chosen, sequence, options)
      return resolutionFor(action, chosen, sequence, 'shortcut')
    }
    const sequence = action.sequences[chosen]
    validateSelected(action, chosen, sequence, options)
    return resolutionFor(action, chosen, sequence, 'shortcut')
  }
  if (input.sequence !== undefined && input.sequence !== null) fail('sequence applies only when resolving a shortcut by name or id')
  if (typeof input.keys !== 'string' || input.keys.trim() === '') fail('keys must be a non-empty shortcut sequence')
  if (input.keys.length > 120) fail('keys must be at most 120 characters')
  let canonical
  try {
    canonical = canonicalSequenceKey(input.keys)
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
    fail('No cataloged Google Sheets shortcut uses keys "' + input.keys + '". Use action "shortcuts" to search the catalog, or pass shortcut with the action name.')
  }
  const names = [...new Set(matches.map(match => match.action.name))]
  if (names.length > 1) {
    fail('keys "' + input.keys + '" is shared by multiple actions: ' + matches.map(match => match.action.name + ' [' + match.action.category + ']').join(', ') + '. Pass shortcut with one action name instead.')
  }
  const match = matches.find(item => item.sequence.compatible === false && item.sequence.browserReserved === false)
    ?? matches.find(item => item.sequence.browserReserved === false)
    ?? matches[0]
  validateSelected(match.action, match.index, match.sequence, options)
  return resolutionFor(match.action, match.index, match.sequence, 'keys')
}

/**
 * Validate the live Google Sheets focus/edit state before sending a shortcut.
 * Returns an error string, or null when the state is safe.
 */
export function googleSheetsShortcutStateError(resolution, state) {
  if (state === null || typeof state !== 'object' || state.recognized !== true) {
    return 'The active tab is not a recognized Google Sheets spreadsheet.'
  }
  if (state.dialogVisible === true) {
    return 'Google Sheets shows a dialog; dismiss or respond to it before sending a shortcut.'
  }
  if (state.nameBoxFocused === true) {
    return 'The Google Sheets Name Box is focused. Select a cell in the grid (for example with the navigate action) before sending a shortcut.'
  }
  if (resolution.context === 'grid') {
    if (state.editing === true) return 'Google Sheets is editing a cell. Commit or cancel the edit before sending a grid shortcut.'
    if (state.documentFocused === false) return 'The Google Sheets tab does not have document focus; activate the tab and try again.'
    if (state.activeElementId !== 'waffle-rich-text-editor') {
      return 'Google Sheets does not have grid keyboard focus (active element: ' + String(state.activeElementId ?? 'none') + '). Select a cell in the grid (for example with the navigate action) before sending a shortcut.'
    }
    return null
  }
  if (resolution.context === 'formula') {
    if (state.editing !== true) return 'This shortcut applies while entering or editing a formula. Start a cell edit first, then retry.'
    return null
  }
  return null
}

/** Warnings to return after the key sequence has been sent. */
export function googleSheetsShortcutAfterWarnings(resolution, after) {
  const warnings = []
  if (after === null || typeof after !== 'object') {
    warnings.push('Could not read the Google Sheets state after sending the shortcut; verify the sheet before continuing.')
    return warnings
  }
  if (after.dialogVisible === true) {
    warnings.push('Google Sheets shows a dialog after this shortcut: ' + String(after.dialogText ?? '').slice(0, 200) + '. Handle or dismiss it before sending another sheet action.')
  }
  if (resolution.context === 'grid' && after.editing === true) {
    warnings.push('Google Sheets is in edit mode after this shortcut. Commit or cancel the edit before continuing.')
  }
  return warnings
}
