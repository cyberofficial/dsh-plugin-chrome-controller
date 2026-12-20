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
    assert.match(skillSource, /Press `dsh_browser_keypress` with `Ctrl\+c` \(lowercase c; `Ctrl\+C` adds Shift and is not copy\)/u)
    assert.match(skillSource, /Press `dsh_browser_keypress` with `Ctrl\+v` \(lowercase v\)/u)
  })
})
