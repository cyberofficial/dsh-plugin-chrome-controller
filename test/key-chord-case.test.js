import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

// The service worker registers Chrome listeners at load, so the chord helpers
// are extracted and evaluated with the same minimal environment the other
// extension tests use.
const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')

function extractFunction(name) {
  const markers = ['async function ' + name + '(', 'function ' + name + '(']
  let start = -1
  for (const marker of markers) {
    const index = backgroundSource.indexOf(marker)
    if (index !== -1 && (start === -1 || index < start)) start = index
  }
  assert.ok(start >= 0, 'missing function ' + name)
  const end = backgroundSource.indexOf('\n}\n', start)
  assert.ok(end >= 0, 'unterminated function ' + name)
  return backgroundSource.slice(start, end + 3)
}

function between(startMarker, endMarker) {
  const start = backgroundSource.indexOf(startMarker)
  assert.ok(start >= 0, 'missing source marker ' + startMarker)
  const end = backgroundSource.indexOf(endMarker, start + startMarker.length)
  assert.ok(end >= 0, 'missing end marker for ' + startMarker)
  return backgroundSource.slice(start, end + endMarker.length)
}

const chordHelpers = new Function([
  between('const KEY_MODIFIER_BITS = ', '\n'),
  between('const KEYS = {', '\n}\n'),
  extractFunction('buildCharKeys'),
  between('const CHAR_KEYS = buildCharKeys()', '\n'),
  extractFunction('parseKeyChord'),
  extractFunction('keyChordCaseHint'),
  'return { parseKeyChord, keyChordCaseHint }',
].join('\n'))()
const { parseKeyChord, keyChordCaseHint } = chordHelpers

describe('key chord case hint', () => {
  it('parses an uppercase chord letter with Shift and a lowercase one without it', () => {
    const upper = parseKeyChord('Ctrl+C')
    assert.equal(upper.modifiers, 10)
    assert.equal(upper.key, 'C')
    const lower = parseKeyChord('Ctrl+c')
    assert.equal(lower.modifiers, 2)
    assert.equal(lower.key, 'c')
    const explicit = parseKeyChord('Ctrl+Shift+c')
    assert.equal(explicit.modifiers, 10)
  })

  it('names the sent chord and the lowercase alternative for an uppercase chord letter', () => {
    const hint = keyChordCaseHint('Ctrl+C')
    assert.match(hint, /uppercase letter C adds Shift/u)
    assert.match(hint, /"Ctrl\+C" is sent as Ctrl\+Shift\+C/u)
    assert.match(hint, /Use "Ctrl\+c" unless Shift is intended/u)

    assert.equal(keyChordCaseHint('Cmd+V'),
      'The uppercase letter V adds Shift to this chord, so "Cmd+V" is sent as Cmd+Shift+V. Use "Cmd+v" unless Shift is intended.')
    assert.equal(keyChordCaseHint('Control+C'),
      'The uppercase letter C adds Shift to this chord, so "Control+C" is sent as Control+Shift+C. Use "Control+c" unless Shift is intended.')
  })

  it('supports F-keys, Insert, arrow aliases, and sends Shift+Space without text', () => {
    const space = parseKeyChord('Space')
    assert.equal(space.text, ' ')
    const shiftedSpace = parseKeyChord('Shift+Space')
    assert.equal(shiftedSpace.modifiers, 8)
    assert.equal(shiftedSpace.code, 'Space')
    assert.equal(shiftedSpace.text, undefined)
    for (let index = 1; index <= 12; index += 1) {
      const key = parseKeyChord('F' + String(index))
      assert.equal(key.code, 'F' + String(index))
      assert.equal(key.virtualKey, 111 + index)
      assert.equal(key.text, undefined)
    }
    assert.equal(parseKeyChord('Ctrl+Insert').code, 'Insert')
    assert.equal(parseKeyChord('Shift+Insert').modifiers, 8)
    assert.equal(parseKeyChord('Alt+Shift+→').code, 'ArrowRight')
    assert.equal(parseKeyChord('Ctrl+Shift+=').modifiers, 10)
    assert.equal(parseKeyChord('Ctrl+Alt+-').key, '-')
    assert.equal(parseKeyChord('Ctrl+Shift+`').code, 'Backquote')
    const numpadAdd = parseKeyChord('Ctrl+NumpadAdd')
    assert.equal(numpadAdd.code, 'NumpadAdd')
    assert.equal(numpadAdd.virtualKey, 107)
    assert.equal(numpadAdd.modifiers, 2)
    assert.equal(numpadAdd.text, undefined)
    const numpadSubtract = parseKeyChord('Ctrl+Alt+NumpadSubtract')
    assert.equal(numpadSubtract.code, 'NumpadSubtract')
    assert.equal(numpadSubtract.virtualKey, 109)
    assert.equal(numpadSubtract.modifiers, 3)
  })

  it('stays quiet for lowercase chords, explicit Shift, plain capitals, and non-letter keys', () => {
    for (const chord of [
      'Ctrl+c', 'Ctrl+v', 'Ctrl+a', 'Ctrl+Shift+C', 'Control+Shift+ArrowRight',
      'C', 'Shift+C', 'Ctrl+Enter', 'Enter', 'Ctrl+1', 'Ctrl+Space', 'Ctrl+@', '',
    ]) {
      assert.equal(keyChordCaseHint(chord), undefined, 'unexpected hint for ' + JSON.stringify(chord))
    }
    assert.equal(keyChordCaseHint(undefined), undefined)
  })

  it('keeps the chord unchanged in the keypress result and appends only the hint', () => {
    const keypressCase = backgroundSource.slice(
      backgroundSource.indexOf("case 'page.keypress': {"),
      backgroundSource.indexOf("case 'page.screenshot': {"),
    )
    assert.match(keypressCase, /const hint = keyChordCaseHint\(params\.key\)/u)
    assert.match(keypressCase, /modifiers: key\.modifiers \?\? 0/u)
    assert.match(keypressCase, /\.\.\.\(hint === undefined \? \{\} : \{ hint \}\)/u)
  })

  it('sends a real lowercase paste chord in the paste tool', () => {
    assert.match(backgroundSource, /parseKeyChord\('Control\+v'\)/u)
    assert.equal(backgroundSource.includes("parseKeyChord('Control+V')"), false)
  })

  it('documents lowercase chord letters in the tool descriptions and skill', () => {
    const keypressTool = /name: 'dsh_browser_keypress'[\s\S]*?remote: \(\) => \(\{ method: 'page\.keypress' \}\)[\s\S]*?\n    \},/u.exec(libSource)?.[0] ?? ''
    assert.match(keypressTool, /Use lowercase letters in chords/u)
    assert.match(keypressTool, /Ctrl\+c copies while Ctrl\+C sends Ctrl\+Shift\+C/u)
    assert.match(keypressTool, /"Ctrl\+c"/u)
    assert.match(keypressTool, /hint/u)

    assert.match(skillSource, /To copy anything, write `Ctrl\+c` \(lowercase c\), never `Ctrl\+C`/u)
    assert.match(skillSource, /an uppercase letter adds Shift, so `Ctrl\+C` is sent as Ctrl\+Shift\+C and does not copy/u)
    assert.match(skillSource, /press `dsh_browser_keypress` with `Ctrl\+c` \(lowercase c; `Ctrl\+C` adds Shift and is not copy\)/u)
    assert.match(skillSource, /press `dsh_browser_keypress` with `Ctrl\+v` \(lowercase v\)/u)
    assert.match(libSource, /F1 through F12 and Insert are supported/u)
    assert.match(skillSource, /`F1`–`F12` and `Insert` are supported/u)
  })

  it('documents that spreadsheet grids may need a real click before copy and paste chords', () => {
    const keypressTool = /name: 'dsh_browser_keypress'[\s\S]*?remote: \(\) => \(\{ method: 'page\.keypress' \}\)[\s\S]*?\n    \},/u.exec(libSource)?.[0] ?? ''
    assert.match(keypressTool, /In Excel Online and Google Sheets, some browsers require an actual click inside the spreadsheet grid before Ctrl\+c and Ctrl\+v are delivered; click the target cell in the grid first\./u)

    const clipboardStart = libSource.indexOf('const BROWSER_CLIPBOARD_GUIDANCE = ')
    assert.ok(clipboardStart >= 0, 'BROWSER_CLIPBOARD_GUIDANCE exists')
    const clipboardGuidance = libSource.slice(clipboardStart, libSource.indexOf('\n', clipboardStart))
    assert.match(clipboardGuidance, /In Excel Online and Google Sheets, some browsers require an actual click inside the spreadsheet grid before Ctrl\+c and Ctrl\+v are delivered; workbook calls and clipboard reads can leave focus outside the grid, so click the target cell first and confirm the clipboard before pasting\./u)

    const browserStart = libSource.indexOf('const BROWSER_GUIDANCE = ')
    assert.ok(browserStart >= 0, 'BROWSER_GUIDANCE exists')
    const browserGuidance = libSource.slice(browserStart, libSource.indexOf('\n', browserStart))
    assert.match(browserGuidance, /In spreadsheet grids such as Excel Online and Google Sheets, some browsers require an actual click inside the sheet before Ctrl\+c and Ctrl\+v work; click the target cell in the grid first\./u)

    const sheetsStart = libSource.indexOf("name: 'dsh_browser_google_sheets',")
    assert.ok(sheetsStart >= 0, 'google sheets tool is defined')
    const sheetsTool = libSource.slice(sheetsStart, libSource.indexOf("name: 'dsh_browser_navigate',", sheetsStart))
    assert.match(sheetsTool, /click inside the Google Sheets grid first: some browsers require an actual click in the spreadsheet before clipboard shortcuts work\./u)

    assert.match(skillSource, /For Excel Online and Google Sheets, click the target cell in the grid before sending copy or paste chords: some browsers require an actual click inside the spreadsheet itself before `Ctrl\+c` and `Ctrl\+v` reach the sheet\./u)
    assert.match(skillSource, /\*\*Grid focus for keyboard copy and paste:\*\* Some browsers only deliver the copy and paste shortcuts to Excel Online or Google Sheets after an actual click inside the spreadsheet grid\./u)
    assert.match(skillSource, /In Excel Online and Google Sheets, some browsers require an actual click inside the spreadsheet grid before `Ctrl\+c` and `Ctrl\+v` are delivered\./u)
    assert.match(skillSource, /Click the target cell in the grid to give the sheet keyboard focus \(some browsers require an actual click inside the spreadsheet for clipboard shortcuts\), then press `dsh_browser_keypress` with `Ctrl\+c`/u)
    assert.match(skillSource, /Click the destination cell in the grid to ensure the sheet has keyboard focus, then press `dsh_browser_keypress` with `Ctrl\+v`/u)
    assert.match(skillSource, /When sending sheet copy or paste chords with `dsh_browser_keypress` instead of the dedicated range reads, click inside the Google Sheets grid first: some browsers require an actual click in the spreadsheet before `Ctrl\+c` and `Ctrl\+v` work\./u)
  })
})
