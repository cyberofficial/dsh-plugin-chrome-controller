import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  TYPE_FAST_SETTINGS_KEY,
  applyTypeFastSetting,
  loadTypeFastSettingInto,
  readTypeFastEnabled,
  readTypeFastSetting,
  saveTypeFastEnabled,
  saveTypeFastSettingOnSubmit,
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

  it('loads the stored value into the checkbox and disables it when unreadable', async () => {
    const checkbox = { checked: false, disabled: false }
    const enabled = await loadTypeFastSettingInto(fakeStorage({ stored: { enabled: true } }).storage, checkbox)
    assert.deepEqual(enabled, { enabled: true, available: true })
    assert.equal(checkbox.checked, true)
    assert.equal(checkbox.disabled, false)
    const unreadable = await loadTypeFastSettingInto(fakeStorage({ rejects: true }).storage, checkbox)
    assert.deepEqual(unreadable, { enabled: false, available: false })
    assert.equal(checkbox.checked, false)
    assert.equal(checkbox.disabled, true)
  })

  it('loads a default-off or stored-off setting as available and unchecked', async () => {
    const empty = { checked: true, disabled: true }
    assert.deepEqual(await loadTypeFastSettingInto(fakeStorage().storage, empty), { enabled: false, available: true })
    assert.equal(empty.checked, false)
    assert.equal(empty.disabled, false)
    const checkbox = { checked: true, disabled: true }
    const setting = await loadTypeFastSettingInto(fakeStorage({ stored: { enabled: false } }).storage, checkbox)
    assert.deepEqual(setting, { enabled: false, available: true })
    assert.equal(checkbox.checked, false)
    assert.equal(checkbox.disabled, false)
  })

  it('never writes the setting on submit when it could not be loaded', async () => {
    const { storage, calls } = fakeStorage()
    const refused = await saveTypeFastSettingOnSubmit(storage, { checked: true }, false)
    assert.deepEqual(refused, { saved: false })
    assert.deepEqual(calls.set, [])
    const saved = await saveTypeFastSettingOnSubmit(storage, { checked: true }, true)
    assert.deepEqual(saved, { saved: true })
    assert.deepEqual(calls.set, [{ [TYPE_FAST_SETTINGS_KEY]: { enabled: true } }])
    const unchecked = await saveTypeFastSettingOnSubmit(storage, { checked: false }, true)
    assert.deepEqual(unchecked, { saved: true })
    assert.deepEqual(calls.set[1], { [TYPE_FAST_SETTINGS_KEY]: { enabled: false } })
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
      /at most 2000 characters when fast typing is disabled\. Enable Allow dsh_browser_type_fast/u,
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

  it('pins the page.typeFast entry cap at the clipboard limit', async () => {
    const caseSource = extractSwitchCase(backgroundSource, "case 'page.typeFast': {")
    const body = caseSource.replace(/^case 'page\.typeFast': \{/u, '').replace(/\}\s*$/u, '')
    const handler = params => new Function(
      'params', 'requireTabId', 'requireCssSelector', 'typeFastOrHumanIntoField', 'MAX_CLIPBOARD_TEXT_CHARS', 'signal',
      'return (() => {' + body + '})()',
    )(
      params, () => 42, () => {}, async () => ({ hyper: true, typedCharacters: params.text.length }),
      MAX_CLIPBOARD_TEXT_CHARS, undefined,
    )
    const accepted = await handler({ text: 'a'.repeat(MAX_CLIPBOARD_TEXT_CHARS) })
    assert.equal(accepted.typedCharacters, MAX_CLIPBOARD_TEXT_CHARS)
    await assert.rejects(
      async () => handler({ text: 'a'.repeat(MAX_CLIPBOARD_TEXT_CHARS + 1) }),
      /at most 1000000 characters/u,
    )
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

  it('loads the setting before the storage access level can return early, and saves through the helper', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /from '\.\/type-fast-settings\.js'/u)
    const initialize = extractFunction(options, 'initialize')
    const loadAt = initialize.indexOf('loadTypeFastSettingInto(chrome.storage, allowTypeFastInput)')
    const accessAt = initialize.indexOf("setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })")
    assert.ok(loadAt >= 0, 'initialize loads the fast typing setting')
    assert.ok(accessAt >= 0, 'initialize sets the storage access level')
    assert.ok(loadAt < accessAt, 'the setting loads before the early-returning storage call')
    assert.match(initialize, /typeFastSettingLoaded = setting\.available/u)
    assert.match(options, /saveTypeFastSettingOnSubmit\(chrome\.storage, allowTypeFastInput, typeFastSettingLoaded\)/u)
    assert.match(options, /await saveTypeFastEnabled\(chrome\.storage, false\)/u)
  })

  it('warns when the setting cannot be read and does not let a later error hide it', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /const TYPE_FAST_UNREADABLE_MESSAGE = 'Could not load the fast typing setting\. Reload this page before changing it\.'/u)
    const initialize = extractFunction(options, 'initialize')
    assert.match(initialize, /fastTypingWarning = TYPE_FAST_UNREADABLE_MESSAGE/u)
    assert.match(initialize, /showStatus\(fastTypingWarning, true\)/u)
    assert.match(initialize, /fastTypingWarning \+ ' ' \+ message/u)
    assert.match(initialize, /if \(allowTypeFastInput !== null\)/u)
  })

  it('refuses to overwrite a setting it could not load until reset is explicit', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /The fast typing setting was not changed because it could not be loaded/u)
    assert.match(options,
      /await saveTypeFastEnabled\(chrome\.storage, false\)\s*\n\s*applyTypeFastSetting\(allowTypeFastInput, false\)\s*\n\s*typeFastSettingLoaded = true\s*\n\s*allowTypeFastInput\.disabled = false/u)
  })

  it('routes sequence type_fast steps through page.typeFast on both sides', async () => {
    const lib = await read('lib/index.js')
    const spec = /type_fast: \{ method: 'page\.typeFast', required: \['text'\], allowed: \['text', 'selector'\] \}/u
    assert.match(lib, spec)
    assert.match(backgroundSource, spec)
    const typeFastCase = extractSwitchCase(backgroundSource, "case 'page.typeFast': {")
    assert.match(typeFastCase, /return typeFastOrHumanIntoField\(tabId, params, signal\)/u)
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
    const html = await read('extension/options.html')
    assert.match(lib, /Allow dsh_browser_type_fast must be enabled/u)
    assert.match(lib, /silently use human keystroke timing instead/u)
    assert.match(lib, /at most 2,000 characters/u)
    assert.match(skill, /Requires the extension setting \*\*Allow dsh_browser_type_fast\*\*/u)
    assert.match(skill, /silently run with human keystroke timing instead/u)
    assert.match(skill, /at most 2,000 characters/u)
    assert.match(readme, /\*\*Allow dsh_browser_type_fast\*\* governs/u)
    assert.match(readme, /at most 2,000 characters/u)
    // The paste fallback boundary and the out-of-scope typing paths are stated
    // on every surface, not only in the tool descriptions.
    assert.match(lib, /If the clipboard is disabled, the clipboard write fails, or the paste does not land/u)
    assert.match(lib, /That fallback is independent of Allow dsh_browser_type_fast and still types at zero delay while that setting is off\./u)
    assert.match(lib, /The paste tool has its own separate fast fallback, which still types at zero delay while this setting is off\./u)
    assert.match(lib, /Setting delayMs to 0 is separate from Allow dsh_browser_type_fast/u)
    assert.match(lib, /may need a raised operationTimeoutMs because they type at human pace/u)
    assert.match(skill, /still types at zero delay while the setting is off/u)
    assert.match(skill, /`delayMs: 0` does not require \*\*Allow dsh_browser_type_fast\*\*/u)
    assert.match(skill, /raise `operationTimeoutMs` for more than a short paragraph/u)
    assert.match(readme, /still types at zero delay while this is off/u)
    assert.match(readme, /`delayMs: 0` is separate/u)
    assert.match(readme, /may need a raised `operationTimeoutMs`/u)
    assert.match(html, /still types at zero delay while this is off/u)
    assert.match(html, /with <code>delayMs: 0<\/code> is also separate/u)
    assert.match(html, /raise <code>operationTimeoutMs<\/code> for it/u)
    assert.match(skill, /an explicit hide lasts until the next movement or show/u)
    assert.match(readme, /an explicit hide lasts until the next movement or show/u)
  })
})
