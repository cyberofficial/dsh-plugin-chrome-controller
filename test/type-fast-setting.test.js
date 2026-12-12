import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  TYPE_FAST_SETTINGS_KEY,
  applyTypeFastSetting,
  readTypeFastEnabled,
  readTypeFastSetting,
  saveTypeFastEnabled,
  typeFastEnabled,
} from '../extension/type-fast-settings.js'

const backgroundSource = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const maxHumanMatch = /const MAX_HUMAN_TEXT_CHARS = ([\d_]+)/u.exec(backgroundSource)
assert.ok(maxHumanMatch, 'MAX_HUMAN_TEXT_CHARS is present in background.js')
const MAX_HUMAN_TEXT_CHARS = Number(maxHumanMatch[1].replaceAll('_', ''))
const maxClipboardMatch = /const MAX_CLIPBOARD_TEXT_CHARS = ([\d_]+)/u.exec(backgroundSource)
assert.ok(maxClipboardMatch, 'MAX_CLIPBOARD_TEXT_CHARS is present in background.js')
const MAX_CLIPBOARD_TEXT_CHARS = Number(maxClipboardMatch[1].replaceAll('_', ''))
const maxTypeDelayMatch = /const MAX_TYPE_DELAY_MS = ([\d_]+)/u.exec(backgroundSource)
assert.ok(maxTypeDelayMatch, 'MAX_TYPE_DELAY_MS is present in background.js')
const MAX_TYPE_DELAY_MS = Number(maxTypeDelayMatch[1].replaceAll('_', ''))

function fakeStorage({ stored, rejects = false } = {}) {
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

function extractFunction(source, name) {
  const start = source.indexOf('async function ' + name + '(')
  assert.ok(start >= 0, name + ' is present in background.js')
  let index = source.indexOf('{', start)
  let depth = 0
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error('could not extract ' + name)
}

function extractSwitchCase(source, marker) {
  const start = source.indexOf(marker)
  assert.ok(start >= 0, marker + ' is present in background.js')
  let index = source.indexOf('{', start)
  let depth = 0
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  throw new Error('could not extract ' + marker)
}

async function loadTypeFastField() {
  const humanSource = extractFunction(backgroundSource, 'typeHumanIntoField')
  const fnSource = extractFunction(backgroundSource, 'typeFastOrHumanIntoField')
  return (dependencies, text, selector, signal) => {
    const factory = new Function(
      'chrome', 'withDebugger', 'querySelectorNode', 'debuggerCommand', 'typeCharacter',
      'typeFastIntoTarget', 'readTypeFastEnabled', 'getBehaviorSettings', 'requireCssSelector',
      'MAX_HUMAN_TEXT_CHARS', 'MAX_CLIPBOARD_TEXT_CHARS', 'MAX_TYPE_DELAY_MS',
      humanSource + '\n' + fnSource + '\nreturn typeFastOrHumanIntoField',
    )
    return factory(
      { storage: {} },
      dependencies.withDebugger,
      dependencies.querySelectorNode,
      dependencies.debuggerCommand,
      dependencies.typeCharacter,
      dependencies.typeFastIntoTarget,
      dependencies.readTypeFastEnabled,
      dependencies.getBehaviorSettings,
      () => {},
      MAX_HUMAN_TEXT_CHARS,
      MAX_CLIPBOARD_TEXT_CHARS,
      MAX_TYPE_DELAY_MS,
    )(42, { text, selector }, signal)
  }
}

function typingFixture(enabled) {
  const calls = { characters: [], delayMs: [], focus: [], fast: 0 }
  const dependencies = {
    withDebugger: async (tabId, run) => run({ tabId }),
    querySelectorNode: async () => 7,
    debuggerCommand: async (_target, method, params) => {
      if (method === 'DOM.focus') calls.focus.push(params.nodeId)
    },
    typeCharacter: async (_target, char, _prevChar, delayMs) => {
      calls.characters.push(char)
      calls.delayMs.push(delayMs)
    },
    typeFastIntoTarget: async () => {
      calls.fast += 1
    },
    readTypeFastEnabled: async () => enabled,
    getBehaviorSettings: async () => ({ baseFlightDelayMs: 12, keyHoldMinMs: 50 }),
  }
  return { calls, dependencies }
}

describe('type fast setting value', () => {
  it('is off for an absent or malformed value', () => {
    for (const stored of [undefined, null, true, false, 'enabled', 1, [], {}]) {
      assert.equal(typeFastEnabled(stored), false, 'stored value: ' + String(stored))
    }
  })

  it('is off unless enabled is exactly true', () => {
    for (const stored of [{ enabled: 'yes' }, { enabled: 1 }, { enabled: false }, { other: true }]) {
      assert.equal(typeFastEnabled(stored), false, 'stored value: ' + JSON.stringify(stored))
    }
    assert.equal(typeFastEnabled({ enabled: true }), true)
  })
})

describe('type fast setting storage', () => {
  it('reads off when storage is empty', async () => {
    const { storage } = fakeStorage()
    assert.equal(await readTypeFastEnabled(storage), false)
  })

  it('distinguishes stored off from an unreadable setting', async () => {
    const empty = await readTypeFastSetting(fakeStorage().storage)
    assert.deepEqual(empty, { enabled: false, available: true })
    const unreadable = await readTypeFastSetting(fakeStorage({ rejects: true }).storage)
    assert.deepEqual(unreadable, { enabled: false, available: false })
    const enabled = await readTypeFastSetting(fakeStorage({ stored: { enabled: true } }).storage)
    assert.deepEqual(enabled, { enabled: true, available: true })
  })

  it('reads the stored enabled value', async () => {
    const { storage, calls } = fakeStorage({ stored: { enabled: true } })
    assert.equal(await readTypeFastEnabled(storage), true)
    assert.deepEqual(calls.get, [TYPE_FAST_SETTINGS_KEY])
  })

  it('reads off when storage fails', async () => {
    const { storage } = fakeStorage({ rejects: true })
    assert.equal(await readTypeFastEnabled(storage), false)
  })

  it('saves only a strict boolean as enabled', async () => {
    const { storage, calls } = fakeStorage()
    await saveTypeFastEnabled(storage, true)
    await saveTypeFastEnabled(storage, 'yes')
    assert.deepEqual(calls.set, [
      { [TYPE_FAST_SETTINGS_KEY]: { enabled: true } },
      { [TYPE_FAST_SETTINGS_KEY]: { enabled: false } },
    ])
  })

  it('applies the stored value to the checkbox', () => {
    const checkbox = { checked: true }
    applyTypeFastSetting(checkbox, false)
    assert.equal(checkbox.checked, false)
    applyTypeFastSetting(checkbox, true)
    assert.equal(checkbox.checked, true)
  })
})

const runTypeFast = await loadTypeFastField()

describe('type fast fallback behavior', () => {
  it('types per character with human settings and focuses the selector while disabled', async () => {
    const fixture = typingFixture(false)
    const result = await runTypeFast(fixture.dependencies, 'abc', '#field')
    assert.deepEqual(result, { tabId: 42, typedCharacters: 3, human: true, delayMs: 12, selector: '#field' })
    assert.deepEqual(fixture.calls.characters, ['a', 'b', 'c'])
    assert.deepEqual(fixture.calls.delayMs, [12, 12, 12])
    assert.deepEqual(fixture.calls.focus, [7])
    assert.equal(fixture.calls.fast, 0)
  })

  it('rejects text over the human limit before touching the page while disabled', async () => {
    const fixture = typingFixture(false)
    await assert.rejects(
      () => runTypeFast(fixture.dependencies, 'a'.repeat(MAX_HUMAN_TEXT_CHARS + 1), undefined),
      /at most 2000 characters when fast typing is disabled/u,
    )
    assert.deepEqual(fixture.calls.characters, [])
    assert.deepEqual(fixture.calls.focus, [])
    assert.equal(fixture.calls.fast, 0)
  })

  it('accepts exactly the human limit while disabled', async () => {
    const fixture = typingFixture(false)
    const text = 'a'.repeat(MAX_HUMAN_TEXT_CHARS)
    const result = await runTypeFast(fixture.dependencies, text, undefined)
    assert.equal(result.human, true)
    assert.equal(result.typedCharacters, MAX_HUMAN_TEXT_CHARS)
    assert.equal(fixture.calls.characters.length, MAX_HUMAN_TEXT_CHARS)
    assert.equal(fixture.calls.fast, 0)
  })

  it('uses the unchanged fast path and no per-character typing while enabled', async () => {
    const fixture = typingFixture(true)
    const result = await runTypeFast(fixture.dependencies, 'abc', '#field')
    assert.deepEqual(result, { tabId: 42, typedCharacters: 3, hyper: true, selector: '#field' })
    assert.equal(fixture.calls.fast, 1)
    assert.deepEqual(fixture.calls.characters, [])
    assert.deepEqual(fixture.calls.focus, [7])
  })

  it('keeps the enabled fast path for text over the human limit', async () => {
    const fixture = typingFixture(true)
    const text = 'a'.repeat(MAX_HUMAN_TEXT_CHARS + 1)
    const result = await runTypeFast(fixture.dependencies, text, undefined)
    assert.equal(result.hyper, true)
    assert.equal(result.typedCharacters, MAX_HUMAN_TEXT_CHARS + 1)
    assert.equal(fixture.calls.fast, 1)
    assert.deepEqual(fixture.calls.characters, [])
  })

  it('keeps the enabled fast path up to the clipboard limit', async () => {
    assert.equal(MAX_CLIPBOARD_TEXT_CHARS, 1_000_000)
    const fixture = typingFixture(true)
    const text = 'a'.repeat(MAX_CLIPBOARD_TEXT_CHARS)
    const result = await runTypeFast(fixture.dependencies, text, undefined)
    assert.equal(result.hyper, true)
    assert.equal(result.typedCharacters, MAX_CLIPBOARD_TEXT_CHARS)
    assert.equal(fixture.calls.fast, 1)
    assert.deepEqual(fixture.calls.characters, [])
  })

  it('honors the abort signal between fallback characters', async () => {
    const fixture = typingFixture(false)
    let checks = 0
    const signal = {
      throwIfAborted() {
        checks += 1
        if (checks >= 2) throw new Error('aborted')
      },
    }
    await assert.rejects(() => runTypeFast(fixture.dependencies, 'abc', undefined, signal), /aborted/u)
    assert.deepEqual(fixture.calls.characters, ['a'])
    assert.equal(fixture.calls.fast, 0)
  })
})

describe('type fast setting surface', () => {
  const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8')

  it('puts an unchecked Allow dsh_browser_type_fast toggle near the top of Interaction timing', async () => {
    const html = await read('extension/options.html')
    const interaction = html.indexOf('id="interaction"')
    const toggle = html.indexOf('id="allow-type-fast"')
    const preview = html.indexOf('id="typing-preview-title"')
    assert.ok(interaction >= 0 && toggle > interaction && preview > toggle)
    assert.match(html, /Allow <code>dsh_browser_type_fast<\/code>/u)
    assert.doesNotMatch(html.slice(toggle, toggle + 200), /\schecked[\s>]/u)
    assert.match(html, /silently use the human keystroke timing settings below/u)
  })

  it('loads, saves, and resets the toggle through the shared helper', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /from '\.\/type-fast-settings\.js'/u)
    assert.match(options, /const setting = await readTypeFastSetting\(chrome\.storage\)/u)
    assert.match(options, /typeFastSettingLoaded = setting\.available/u)
    assert.match(options, /allowTypeFastInput\.disabled = !setting\.available/u)
    assert.match(options, /if \(typeFastSettingLoaded\) \{/u)
    assert.match(options, /await saveTypeFastEnabled\(chrome\.storage, allowTypeFastInput\.checked\)/u)
    assert.match(options, /await saveTypeFastEnabled\(chrome\.storage, false\)/u)
    assert.match(options, /applyTypeFastSetting\(allowTypeFastInput, false\)/u)
  })

  it('refuses to overwrite a setting it could not load until reset is explicit', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /The fast typing setting was not changed because it could not be loaded/u)
    assert.match(options, /typeFastSettingLoaded = true/u)
  })

  it('gates the service worker typeFast handler and falls back to human typing', async () => {
    assert.equal(MAX_HUMAN_TEXT_CHARS, 2000)
    assert.match(backgroundSource, /import \{ readTypeFastEnabled \} from '\.\/type-fast-settings\.js'/u)
    assert.match(backgroundSource, /if \(!\(await readTypeFastEnabled\(chrome\.storage\)\)\)/u)
    assert.match(backgroundSource, /await typeCharacter\(target, char, prevChar, delayMs, settings, signal\)/u)
    const humanHelper = extractFunction(backgroundSource, 'typeHumanIntoField')
    assert.match(humanHelper, /human: true, delayMs/u)
    const typeFastCase = extractSwitchCase(backgroundSource, "case 'page.typeFast': {")
    assert.match(typeFastCase, /return typeFastOrHumanIntoField\(tabId, params, signal\)/u)
    assert.doesNotMatch(typeFastCase, /typeFastIntoTarget|typeCharacter/u)
    const helper = extractFunction(backgroundSource, 'typeFastOrHumanIntoField')
    assert.match(helper, /await typeHumanIntoField\(tabId, text, selector, undefined, signal\)/u)
    assert.doesNotMatch(helper, /typeCharacter/u)
    const humanCase = extractSwitchCase(backgroundSource, "case 'page.typeHuman': {")
    assert.match(humanCase, /return typeHumanIntoField\(tabId, params\.text, params\.selector, params\.delayMs, signal\)/u)
    assert.doesNotMatch(humanCase, /typeCharacter|withDebugger/u)
  })

  it('documents that the setting defaults off and silently falls back', async () => {
    const lib = await read('lib/index.js')
    const skill = await read('skills/chrome-browser/SKILL.md')
    const readme = await read('README.md')
    assert.match(lib, /Allow dsh_browser_type_fast must be enabled/u)
    assert.match(lib, /silently use human keystroke timing instead/u)
    assert.match(lib, /at most 2,000 characters/u)
    assert.match(skill, /Requires the extension setting \*\*Allow dsh_browser_type_fast\*\*/u)
    assert.match(skill, /silently run with human keystroke timing instead/u)
    assert.match(skill, /at most 2,000 characters/u)
    assert.match(readme, /\*\*Allow dsh_browser_type_fast\*\* governs/u)
    assert.match(readme, /at most 2,000 characters/u)
  })
})
