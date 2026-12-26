import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')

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

const { KEYS, parseKeyChord } = new Function([
  between('const KEY_MODIFIER_BITS = ', '\n'),
  between('const KEYS = {', '\n}\n'),
  extractFunction('buildCharKeys'),
  between('const CHAR_KEYS = buildCharKeys()', '\n'),
  extractFunction('parseKeyChord'),
  'return { KEYS, parseKeyChord }',
].join('\n'))()

function createPressKeyRecorder() {
  const calls = []
  const debuggerCommand = async (target, method, params) => {
    calls.push({ target, method, params })
    return {}
  }
  const pressKey = new Function('debuggerCommand', [
    between('const MODIFIER_KEYS = [', '\n]\n'),
    extractFunction('dispatchKey'),
    extractFunction('pressKey'),
    'return pressKey',
  ].join('\n'))(debuggerCommand)
  return { calls, pressKey }
}

describe('Enter key dispatch', () => {
  it('carries the generated carriage return for plain Enter but suppresses it for command chords', () => {
    assert.equal(KEYS.Enter.text, '\r')
    assert.equal(parseKeyChord('Enter').text, '\r')
    assert.equal(parseKeyChord('Ctrl+Enter').text, undefined)
    assert.equal(parseKeyChord('Alt+Enter').text, undefined)
    assert.equal(parseKeyChord('Meta+Enter').text, undefined)
  })

  it('sends Enter text on the translated keyDown path and omits it on raw shortcut dispatch', async () => {
    const translated = createPressKeyRecorder()
    await translated.pressKey({}, parseKeyChord('Enter'))
    assert.deepEqual(translated.calls.map(call => call.params), [
      {
        type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 0,
        windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r',
      },
      {
        type: 'keyUp', key: 'Enter', code: 'Enter', modifiers: 0,
        windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
      },
    ])

    const raw = createPressKeyRecorder()
    await raw.pressKey({}, KEYS.Enter, { rawKeyDown: true })
    assert.equal(raw.calls[0].params.type, 'rawKeyDown')
    assert.equal(raw.calls[0].params.text, undefined)
    assert.equal(raw.calls[1].params.type, 'keyUp')
    assert.equal(raw.calls[1].params.text, undefined)
  })

  it('does not leak Enter text into Ctrl+Enter chord events', async () => {
    const { calls, pressKey } = createPressKeyRecorder()
    await pressKey({}, parseKeyChord('Ctrl+Enter'))
    assert.equal(calls.some(call => call.params.text === '\r'), false)
    assert.equal(calls.some(call => call.params.key === 'Enter' && call.params.modifiers === 2), true)
  })
})
