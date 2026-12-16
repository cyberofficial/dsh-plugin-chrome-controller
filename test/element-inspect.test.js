import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import {
  DEFAULT_INSPECT_CHARS, DEFAULT_INSPECT_COMPUTED, MAX_INSPECT_CHARS, MAX_INSPECT_RULES, MIN_INSPECT_CHARS,
  fitInspectResult, inspectElement, normalizeInspectComputed,
} from '../extension/element-inspect.js'
import {
  DEVTOOLS_SETTINGS_KEY, devtoolsInspectEnabled, loadDevtoolsInspectSettingInto, readDevtoolsInspectEnabled,
  saveDevtoolsInspectEnabled,
} from '../extension/devtools-settings.js'
import { FENCE_FULL_CHARS } from '../lib/trust.js'
import { applyPlugin, call, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

const DATA_URL = 'data:image/png;base64,' + 'A'.repeat(400)
const BOX_MODEL = {
  content: [10, 20, 40, 20, 40, 30, 10, 30],
  padding: [8, 18, 42, 18, 42, 32, 8, 32],
  border: [6, 16, 44, 16, 44, 34, 6, 34],
  margin: [4, 14, 46, 14, 46, 36, 4, 36],
  width: 34,
  height: 14,
}

function baseTransport(overrides = {}) {
  const commands = []
  const nodes = {
    7: { nodeId: 7, localName: 'button', nodeName: 'BUTTON', parentId: 3, attributes: ['id', 'save', 'class', 'primary'] },
    3: { nodeId: 3, localName: 'div', nodeName: 'DIV', parentId: 2, attributes: ['id', 'app'] },
    2: { nodeId: 2, localName: 'body', nodeName: 'BODY', parentId: 1, attributes: [] },
    1: { nodeId: 1, localName: 'html', nodeName: 'HTML', parentId: 0, attributes: [] },
    ...overrides.nodes,
  }
  const attributes = overrides.attributes ?? [
    'id', 'save', 'class', 'primary',
    'data-url', 'https://shop.test/?token=SECRET&keyword=cats',
    'data-large', DATA_URL,
  ]
  if (overrides.attributes !== undefined) nodes[7] = { ...nodes[7], attributes }
  for (const [id, node] of Object.entries(nodes)) {
    if (!Number.isSafeInteger(node.backendNodeId)) node.backendNodeId = Number(id) + 100
    if (overrides.omitParentIds === true) delete node.parentId
  }
  const html = { ...nodes[1], children: [{ ...nodes[2], children: [{ ...nodes[3], children: [{ ...nodes[7] }] }] }] }
  const documentRoot = overrides.documentRoot ?? {
    nodeId: 100,
    nodeName: '#document',
    backendNodeId: 100,
    children: overrides.documentTargetMissing === true ? [] : [html],
  }
  const computedStyle = overrides.computedStyle ?? [
    { name: 'display', value: 'inline-block' },
    { name: 'color', value: 'rgb(0, 0, 0)' },
    { name: 'width', value: '30px' },
    { name: '--unused', value: 'x' },
  ]
  const inlineProperties = overrides.inlineProperties ?? [
    { name: 'color', value: 'red' },
    { name: 'background-image', value: 'url(' + DATA_URL + ')' },
  ]
  const matchedCSSRules = overrides.matchedCSSRules ?? [
    {
      rule: {
        origin: 'regular',
        selectorList: {
          text: '#save, .primary',
          selectors: [{ text: '#save' }, { text: '.primary' }],
        },
        media: [{ text: 'screen' }],
        style: {
          cssProperties: [
            { name: 'color', value: 'blue', important: true },
            { name: 'background-image', value: 'url(https://shop.test/x?token=SECRET)' },
          ],
        },
      },
      matchingSelectors: [1],
    },
    {
      rule: {
        origin: 'user-agent',
        selectorList: { text: 'button', selectors: [{ text: 'button' }] },
        style: { cssProperties: [{ name: 'display', value: 'inline-block' }] },
      },
      matchingSelectors: [0],
    },
  ]
  const send = async (method, params = {}) => {
    commands.push({ method, params })
    if (overrides.handlers?.[method] !== undefined) return overrides.handlers[method](params, commands)
    switch (method) {
      case 'DOM.getDocument': return { root: documentRoot }
      case 'DOM.querySelector':
        if (overrides.noMatch === true) return { nodeId: 0 }
        return { nodeId: 7 }
      case 'DOM.describeNode': {
        const node = nodes[params.nodeId]
        if (node === undefined) throw new Error('No node with given id')
        return { node }
      }
      case 'DOM.getAttributes':
        return { attributes: params.nodeId === 7 ? attributes : (nodes[params.nodeId]?.attributes ?? []) }
      case 'DOM.getBoxModel':
        if (overrides.boxError === true) throw new Error('Could not compute box model')
        return { model: overrides.boxModel ?? BOX_MODEL }
      case 'CSS.enable':
        if (overrides.cssEnableError === true) throw new Error('CSS domain unavailable')
        return {}
      case 'CSS.disable': return {}
      case 'CSS.getComputedStyleForNode':
        if (overrides.computedError === true) throw new Error('No computed style')
        return { computedStyle }
      case 'CSS.getInlineStylesForNode':
        return { inlineStyle: { cssProperties: inlineProperties } }
      case 'CSS.getMatchedStylesForNode':
        if (overrides.rulesError === true) throw new Error('No matched styles')
        return {
          matchedCSSRules,
          inherited: [{
            matchedCSSRules: [{
              rule: {
                origin: 'regular',
                selectorList: { text: 'body', selectors: [{ text: 'body' }] },
                style: { cssProperties: [{ name: 'content', value: 'INHERITED-SECRET' }] },
              },
              matchingSelectors: [0],
            }],
          }],
        }
      default: throw new Error('Unexpected CDP method: ' + method)
    }
  }
  return { commands, send }
}

async function inspect(overrides = {}, options = {}) {
  const transport = baseTransport(overrides)
  const result = await inspectElement({
    send: transport.send,
    selector: '#save',
    ...options,
  })
  return { result, commands: transport.commands }
}

describe('inspectElement', () => {
  it('reads tag, path, box, attributes, computed, inline, and matched rules with the CSS lifecycle closed', async () => {
    const { result, commands } = await inspect()
    assert.equal(result.selector, '#save')
    assert.equal(result.tag, 'button')
    assert.equal(result.domPath, 'html > body > div#app > button#save.primary')
    assert.deepEqual(result.box.rects.content, { x: 10, y: 20, width: 30, height: 10 })
    assert.equal(result.box.width, 34)
    assert.equal(result.box.quads.content.length, 8)

    const url = result.attributes.find(entry => entry.name === 'data-url')
    assert.equal(url.value, 'https://shop.test/?token=<redacted>&keyword=cats')
    assert.equal(url.masked, true)
    const large = result.attributes.find(entry => entry.name === 'data-large')
    assert.equal(large.elided, true)
    assert.match(large.value, /^\[data URL elided, \d+ chars\]$/u)

    assert.deepEqual(result.computed.map(entry => entry.name), ['display', 'width', 'color'])
    assert.equal(result.inlineStyle[0].value, 'red')
    assert.equal(result.inlineStyle[1].elided, true)

    assert.equal(result.matchedRules.length, 2)
    assert.equal(result.matchedRules[0].origin, 'regular')
    assert.deepEqual(result.matchedRules[0].matchingSelectors, ['.primary'])
    assert.equal(result.matchedRules[0].declarations[0].important, true)
    assert.equal(result.matchedRules[0].masked, true)
    assert.deepEqual(result.matchedRules[0].media, ['screen'])
    assert.equal(result.matchedRules[1].origin, 'user-agent')
    assert.doesNotMatch(JSON.stringify(result), /INHERITED-SECRET/u)

    assert.ok(commands.some(command => command.method === 'CSS.enable'))
    assert.ok(commands.some(command => command.method === 'CSS.disable'))
    assert.equal(commands.some(command => command.method === 'Runtime.evaluate'), false)
    assert.equal(commands.some(command => /set|remove|addRule|insert/i.test(command.method) && /^DOM\.|^CSS\./.test(command.method)), false)
  })

  it('uses caller computed properties and skips matched rules when includeRules is false', async () => {
    const { result, commands } = await inspect({}, { computed: ['width', 'display'], includeRules: false })
    assert.deepEqual(result.computed.map(entry => entry.name), ['width', 'display'])
    assert.equal('matchedRules' in result, false)
    assert.equal(commands.some(command => command.method === 'CSS.getMatchedStylesForNode'), false)
  })

  it('rejects an invalid selector, a missing element, and a detached node', async () => {
    const invalid = baseTransport({ handlers: { 'DOM.querySelector': () => { throw new Error('SyntaxError') } } })
    await assert.rejects(inspectElement({ send: invalid.send, selector: '#save' }), /selector is invalid/u)
    await assert.rejects(inspectElement({ send: baseTransport({ noMatch: true }).send, selector: '#missing' }), /did not match an element/u)
    const detached = baseTransport({ handlers: { 'DOM.describeNode': () => { throw new Error('No node') } } })
    await assert.rejects(inspectElement({ send: detached.send, selector: '#save' }), /no longer attached/u)
  })

  it('keeps a missing layout box as null with a reason', async () => {
    const { result } = await inspect({ boxError: true })
    assert.equal(result.box, null)
    assert.match(result.boxReason, /no layout box/u)
  })

  it('disables CSS in finally when a style read fails', async () => {
    const transport = baseTransport({ computedError: true })
    await assert.rejects(inspectElement({ send: transport.send, selector: '#save' }), /CSS inspection is unavailable/u)
    assert.ok(transport.commands.some(command => command.method === 'CSS.disable'))
  })

  it('caps rules, declarations, selectors, and the total result', async () => {
    const many = []
    for (let index = 0; index < MAX_INSPECT_RULES + 5; index++) {
      many.push({
        rule: {
          origin: index === 0 ? 'future-origin' : 'regular',
          selectorList: {
            text: '.rule-' + String(index),
            selectors: Array.from({ length: index === 0 ? 12 : 1 }, (_, item) => ({
              text: '.rule-' + String(index) + '-' + String(item),
            })),
          },
          style: {
            cssProperties: Array.from({ length: index === 0 ? 45 : 3 }, (_, item) => ({
              name: '--item-' + String(item), value: 'x',
            })),
          },
        },
        matchingSelectors: Array.from({ length: index === 0 ? 12 : 1 }, (_, item) => item),
      })
    }
    const { result, commands } = await inspect({ matchedCSSRules: many })
    assert.equal(result.matchedRules.length, MAX_INSPECT_RULES)
    assert.equal(result.matchedRules[0].origin, 'future-origin')
    assert.equal(result.truncated.matchedRules, true)
    assert.equal(result.truncated.declarations, true)
    assert.equal(result.truncated.selectors, true)
    assert.equal(commands.some(command => command.method === 'CSS.getMatchedStylesForNode'), true)
    const serialized = JSON.stringify(result)
    assert.ok(serialized.length <= DEFAULT_INSPECT_CHARS)
    assert.equal(result.totalChars, serialized.length)
  })

  it('fits an oversized result into the caller limit and reports total truncation', async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({
      rule: {
        origin: 'regular',
        selectorList: { text: '.x' + String(index), selectors: [{ text: '.x' + String(index) }] },
        style: {
          cssProperties: Array.from({ length: 30 }, (_, item) => ({
            name: '--item-' + String(item), value: 'x'.repeat(400),
          })),
        },
      },
      matchingSelectors: [0],
    }))
    const { result } = await inspect({ matchedCSSRules: many }, { maxChars: 1200 })
    assert.equal(result.truncated.total, true)
    assert.ok(JSON.stringify(result).length <= 1200)
    assert.equal(result.totalChars, JSON.stringify(result).length)
  })

  it('sanitizes page-controlled id and class text inside domPath', async () => {
    const { result } = await inspect({
      attributes: [
        'id', 'access_token=PATHSECRET',
        'class', 'data:image/png;base64,' + 'A'.repeat(400),
      ],
    })
    assert.doesNotMatch(result.domPath, /PATHSECRET|AAAA/u)
    assert.match(result.domPath, /access_token=<redacted>/u)
    assert.match(result.domPath, /data URL elided/u)
    assert.equal(result.domPathMasked, true)
    assert.equal(result.domPathElided, true)
  })

  it('builds a complete path when describeNode omits parentId like Chrome can', async () => {
    const { result } = await inspect({ omitParentIds: true })
    assert.equal(result.domPath, 'html > body > div#app > button#save.primary')
    assert.equal(result.truncated.domPath, false)
  })

  it('returns no path rather than a misleading partial path when the target is outside the bounded document', async () => {
    const { result } = await inspect({ documentTargetMissing: true })
    assert.equal(result.domPath, null)
    assert.equal(result.truncated.domPath, true)
    assert.match(result.domPathReason, /bounded document read/u)
  })

  it('fails closed when a high-fan-out document exceeds the path traversal budget', async () => {
    const documentRoot = {
      nodeId: 100,
      nodeName: '#document',
      backendNodeId: 100,
      children: Array.from({ length: 25_000 }, (_, index) => ({
        nodeId: index + 1_000,
        backendNodeId: index + 1_000,
        nodeName: 'DIV',
        localName: 'div',
        attributes: [],
      })),
    }
    const { result } = await inspect({ documentRoot })
    assert.equal(result.domPath, null)
    assert.equal(result.truncated.domPath, true)
  })

  it('marks path qualifiers truncated when id/class are beyond the bounded attribute scan', async () => {
    const attributes = Array.from({ length: 400 }, () => 'x')
    attributes.push('id', 'save')
    const { result } = await inspect({ attributes })
    assert.equal(result.domPath, 'html > body > div#app > button')
    assert.equal(result.truncated.domPath, true)
  })

  it('enforces the cap and exact totalChars after tabId is included in the worker reply', async () => {
    const { result } = await inspect({}, { selector: 'x'.repeat(1000), maxChars: MIN_INSPECT_CHARS, tabId: 42 })
    assert.equal(result.tabId, 42)
    assert.ok(JSON.stringify(result).length <= MIN_INSPECT_CHARS)
    assert.equal(result.totalChars, JSON.stringify(result).length)
    assert.equal(result.truncated.total, true)
    assert.equal(result.truncated.selector, true)
  })

  it('elides a long base64 run even when ordinary text precedes it', async () => {
    const { result } = await inspect({
      attributes: ['data-base64', 'prefix! ' + 'A'.repeat(2_000_000)],
      matchedCSSRules: [],
    }, { includeRules: false })
    assert.equal(result.attributes[0].elided, true)
    assert.equal(result.attributes[0].truncated, true)
    assert.match(result.attributes[0].value, /base64 run elided/u)
    assert.doesNotMatch(JSON.stringify(result), /AAAA/u)
  })

  it('drops crafted credential metadata from a long data URL value', async () => {
    const { result } = await inspect({
      attributes: ['data-marker', 'data:access_token=MARKERSECRET;base64,' + 'A'.repeat(2_000)],
      matchedCSSRules: [],
    }, { includeRules: false })
    assert.equal(result.attributes[0].elided, true)
    assert.equal(result.attributes[0].truncated, true)
    assert.match(result.attributes[0].value, /^\[data URL elided, \d+ chars\]$/u)
    assert.doesNotMatch(JSON.stringify(result), /MARKERSECRET|AAAA/u)
  })

  it('elides crafted data URLs of any length, delimiter style, or metadata', async () => {
    const crafts = [
      'data:token=TOKENVALUE;base64,QUJD',
      'data:secret=SECRETVALUE;base64,QUJD',
      'data:password=PASSVALUE;base64,QUJD',
      'data:session=SESSIONVALUE;base64,QUJD',
      'data:api_key=APIKEYVALUE;base64,QUJD',
      'data:authorization=Bearer%20BEARERVALUE;base64,QUJD',
      'data:access_token="QUOTEVALUE";base64,QUJD',
      'data:token/criminalsecret;base64,QUJD',
      'background: url(data:image/png;base64,QUJDS1JFVAo=)',
    ]
    for (const crafted of crafts) {
      const { result } = await inspect({
        attributes: ['data-crafted', crafted],
        matchedCSSRules: [],
      }, { includeRules: false })
      assert.equal(result.attributes[0].elided, true, crafted)
      assert.match(result.attributes[0].value, /^\[data URL elided, \d+ chars\]$/u, crafted)
      assert.doesNotMatch(JSON.stringify(result), /TOKENVALUE|SECRETVALUE|PASSVALUE|SESSIONVALUE|APIKEYVALUE|BEARERVALUE|QUOTEVALUE|criminalsecret|QUJDS1JFVAo/u, crafted)
    }
  })

  it('bounds a long ordinary prefix before a data URL', async () => {
    const { result } = await inspect({
      attributes: ['data-long-prefix', 'x'.repeat(2_000_000) + DATA_URL],
      matchedCSSRules: [],
    }, { includeRules: false })
    assert.equal(result.attributes[0].elided, true)
    assert.equal(result.attributes[0].truncated, true)
    assert.ok(result.attributes[0].value.length <= 1000)
    assert.doesNotMatch(JSON.stringify(result), /AAAA/u)
  })

  it('reports when the tag itself was shortened', async () => {
    const { result } = await inspect({
      nodes: {
        7: { nodeId: 7, localName: 'x'.repeat(200), nodeName: 'X', parentId: 3, attributes: [] },
      },
    })
    assert.equal(result.tag.length, 128)
    assert.equal(result.truncated.tag, true)
  })

  it('masks secret-shaped text in the tag field as well as other page values', async () => {
    const { result } = await inspect({
      nodes: {
        7: { nodeId: 7, localName: 'access_token=TAGSECRET', nodeName: 'CUSTOM', parentId: 3, attributes: [] },
      },
    })
    assert.equal(result.tag, 'access_token=<redacted>')
    assert.equal(result.tagMasked, true)
    assert.doesNotMatch(JSON.stringify(result), /TAGSECRET/u)
  })

  it('bounds long page values before masking and does not return their contents', async () => {
    const { result } = await inspect({
      attributes: ['data-secret', '?token=' + 'S'.repeat(2_000_000)],
      matchedCSSRules: [],
    }, { includeRules: false })
    assert.equal(result.attributes.length, 1)
    assert.equal(result.attributes[0].masked, true)
    assert.equal(result.attributes[0].truncated, true)
    assert.ok(result.attributes[0].value.length <= 1000)
    assert.doesNotMatch(JSON.stringify(result), /SSSS/u)
  })

  it('does not report truncation merely because requested computed values are absent', async () => {
    const { result } = await inspect({}, { computed: ['not-a-real-property'] })
    assert.deepEqual(result.computed, [])
    assert.equal(result.truncated.computed, false)
  })

  it('attempts CSS cleanup even when enabling the CSS domain fails', async () => {
    const transport = baseTransport({ cssEnableError: true })
    await assert.rejects(inspectElement({ send: transport.send, selector: '#save' }), /CSS inspection is unavailable/u)
    assert.ok(transport.commands.some(command => command.method === 'CSS.disable'))
  })

  it('normalizes computed lists, accepts vendor prefixes, and rejects invalid names', () => {
    assert.deepEqual(normalizeInspectComputed(undefined), [...DEFAULT_INSPECT_COMPUTED])
    assert.deepEqual(normalizeInspectComputed(['color', '--custom', 'color']), ['color', '--custom'])
    assert.deepEqual(normalizeInspectComputed(['-webkit-transform', '-moz-appearance']), ['-webkit-transform', '-moz-appearance'])
    assert.deepEqual(normalizeInspectComputed([]), [...DEFAULT_INSPECT_COMPUTED])
    assert.throws(() => normalizeInspectComputed(['color; display']), /valid CSS property names/u)
    assert.throws(() => normalizeInspectComputed(Array.from({ length: 41 }, () => 'color')), /at most 40/u)
  })
})

describe('fitInspectResult', () => {
  it('keeps a small result unchanged and reports its serialized size', () => {
    const result = {
      selector: '#x', tag: 'div', domPath: 'html > body > div#x', attributes: [], box: null,
      inlineStyle: [], computed: [], matchedRules: [], truncated: { total: false }, totalChars: 0,
    }
    const fitted = fitInspectResult(result, 2000)
    assert.equal(fitted.truncated.total, false)
    assert.equal(fitted.totalChars, JSON.stringify(fitted).length)
  })
})

describe('devtools inspection setting', () => {
  function fakeStorage(value, fail = false) {
    return {
      local: {
        async get() {
          if (fail) throw new Error('storage unavailable')
          return value === undefined ? {} : { [DEVTOOLS_SETTINGS_KEY]: value }
        },
        async set(update) { this.last = update },
      },
    }
  }

  it('is disabled for absent or malformed values and only enabled by strict true', async () => {
    assert.equal(devtoolsInspectEnabled(undefined), false)
    assert.equal(devtoolsInspectEnabled({ inspectEnabled: 'yes' }), false)
    assert.equal(devtoolsInspectEnabled({ inspectEnabled: true }), true)
    assert.equal(await readDevtoolsInspectEnabled(fakeStorage(undefined)), false)
    assert.equal(await readDevtoolsInspectEnabled(fakeStorage({ inspectEnabled: true })), true)
    assert.equal(await readDevtoolsInspectEnabled(fakeStorage({ inspectEnabled: true }, true)), false)
  })

  it('loads and saves through the settings checkbox', async () => {
    const storage = fakeStorage({ inspectEnabled: true })
    const checkbox = { checked: false, disabled: false }
    const setting = await loadDevtoolsInspectSettingInto(storage, checkbox)
    assert.deepEqual(setting, { enabled: true, available: true })
    assert.equal(checkbox.checked, true)
    await saveDevtoolsInspectEnabled(storage, false)
    assert.deepEqual(storage.local.last, { [DEVTOOLS_SETTINGS_KEY]: { inspectEnabled: false, editEnabled: false } })
  })

  it('ships the setting UI and wires both the worker gate and the tool registration', async () => {
    const [html, options, background, lib] = await Promise.all([
      readFile(new URL('../extension/options.html', import.meta.url), 'utf8'),
      readFile(new URL('../extension/options.js', import.meta.url), 'utf8'),
      readFile(new URL('../extension/background.js', import.meta.url), 'utf8'),
      readFile(new URL('../lib/index.js', import.meta.url), 'utf8'),
    ])
    assert.match(html, /id="allow-devtools-inspect"/u)
    assert.match(html, /Allow DevTools-style element inspection/u)
    assert.match(html, /id="allow-devtools-edit"/u)
    assert.match(html, /Allow DevTools-style element editing/u)
    assert.match(options, /from '\.\/devtools-settings\.js'/u)
    assert.match(options, /loadDevtoolsSettingsInto/u)
    assert.match(background, /readDevtoolsInspectEnabled/u)
    assert.match(background, /readDevtoolsEditEnabled/u)
    assert.match(background, /case 'page\.inspect':/u)
    assert.match(background, /case 'page\.style':/u)
    assert.match(background, /case 'page\.setAttribute':/u)
    assert.match(lib, /name: 'dsh_browser_inspect'/u)
    assert.match(lib, /name: 'dsh_browser_style'/u)
    assert.match(lib, /name: 'dsh_browser_set_attribute'/u)
  })
})

describe('dsh_browser_inspect tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  const reply = {
    tabId: 42,
    selector: '#save',
    tag: 'button',
    domPath: 'html > body > button#save',
    attributes: [],
    box: null,
    inlineStyle: [],
    computed: [],
    matchedRules: [],
    truncated: { total: false },
    totalChars: 0,
  }
  for (let pass = 0; pass < 3; pass++) reply.totalChars = JSON.stringify(reply).length

  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_inspect') }
  }

  it('forwards a read-only inspection request with defaults and charges the fence cap', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({ tabId: 42, selector: '#save' }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.inspect')
      assert.deepEqual(command.params, {
        tabId: 42,
        selector: '#save',
        includeRules: true,
        maxChars: DEFAULT_INSPECT_CHARS - FENCE_FULL_CHARS,
      })
      assert.deepEqual(await pending, reply)
    } finally {
      await dispose(context)
    }
  })

  it('forwards computed properties, includeRules false, and a caller cap', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({
        tabId: 42, selector: '#save', computed: ['color', 'display'], includeRules: false, maxChars: 5000,
      }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.inspect')
      assert.deepEqual(command.params, {
        tabId: 42,
        selector: '#save',
        computed: ['color', 'display'],
        includeRules: false,
        maxChars: 5000 - FENCE_FULL_CHARS,
      })
      await pending
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid selectors, computed lists, booleans, and caps before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ tabId: 42, selector: ' ' }, exec()), /selector must be a non-empty/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', computed: Array.from({ length: 41 }, () => 'color') }, exec()), /at most 40/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', computed: ['bad; name'] }, exec()), /valid CSS property names/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', includeRules: 'yes' }, exec()), /Invalid browser argument: includeRules/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', maxChars: MIN_INSPECT_CHARS - 1 }, exec()), /maxChars must be an integer/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', maxChars: MAX_INSPECT_CHARS + 1 }, exec()), /maxChars must be an integer/u)
    } finally {
      await dispose(context)
    }
  })

  it('turns an unsupported old extension into a reload message and rejects an invalid result', async () => {
    const { context, tool } = await mount()
    try {
      const pairingCode = (await context.credentials.readRecord('dsh-plugin-chrome-controller/pairing-code')).key
      const { pairToken } = await call(context, 'authorize', { pairingCode })
      const { sessionToken } = await call(context, 'connect', { pairToken })
      const pending = tool.execute({ tabId: 42, selector: '#save' }, exec())
      let command
      while (command === undefined) {
        const { commands } = await call(context, 'poll', { sessionToken })
        if (commands.length > 0) command = commands[0]
      }
      await call(context, 'respond', {
        sessionToken, id: command.id, ok: false,
        error: { message: 'Unsupported Chrome browser operation: page.inspect' },
      })
      await assert.rejects(pending, /out of date: it does not support element inspection/u)
    } finally {
      await dispose(context)
    }
  })

  it('rejects malformed successful replies from an old extension', async () => {
    const { context, tool } = await mount()
    try {
      for (const malformed of [
        { tabId: 42 },
        { ...reply, box: undefined },
        { ...reply, totalChars: undefined },
        { ...reply, totalChars: '10' },
        { ...reply, totalChars: reply.totalChars + 1 },
        { ...reply, truncated: [] },
        { ...reply, tabId: 43 },
        (() => { const { tabId, ...withoutTabId } = reply; return withoutTabId })(),
      ]) {
        const answer = await pairAndAnswer(context, () => malformed)
        const pending = tool.execute({ tabId: 42, selector: '#save' }, exec())
        await answer()
        await assert.rejects(pending, /out of date: it returned an invalid element inspection result/u)
      }
    } finally {
      await dispose(context)
    }
  })

  it('fences page-authored errors instead of treating their text as an old extension', async () => {
    const { context, tool } = await mount()
    try {
      const pairingCode = (await context.credentials.readRecord('dsh-plugin-chrome-controller/pairing-code')).key
      const { pairToken } = await call(context, 'authorize', { pairingCode })
      const { sessionToken } = await call(context, 'connect', { pairToken })
      const pending = tool.execute({ tabId: 42, selector: '#save' }, exec())
      let command
      while (command === undefined) {
        const { commands } = await call(context, 'poll', { sessionToken })
        if (commands.length > 0) command = commands[0]
      }
      await call(context, 'respond', {
        sessionToken, id: command.id, ok: false,
        error: { message: 'Page error: Unsupported Chrome browser operation: page-authored detail' },
      })
      await assert.rejects(pending, error => {
        assert.match(String(error), /UNTRUSTED_PAGE_CONTENT/u)
        assert.match(String(error), /page-authored detail/u)
        assert.doesNotMatch(String(error), /out of date: it does not support element inspection/u)
        return true
      })
    } finally {
      await dispose(context)
    }
  })
})

describe('inspectElement name masking', () => {
  it('masks token-shaped attribute names and reports nameMasked', async () => {
    const { result } = await inspect({
      attributes: ['access_token=NAMESECRET', 'v', 'data:image/png;base64,QUJD', 'w'],
      matchedCSSRules: [],
    }, { includeRules: false })
    const first = result.attributes.find(entry => entry.name.startsWith('access_token'))
    assert.equal(first.name, 'access_token=<redacted>')
    assert.equal(first.nameMasked, true)
    const second = result.attributes.find(entry => entry.name.startsWith('[data URL elided, '))
    assert.equal(second.name, '[data URL elided, ' + String('data:image/png;base64,QUJD'.length) + ' chars]')
    assert.equal(second.nameElided, true)
    assert.doesNotMatch(JSON.stringify(result), /NAMESECRET/u)
  })

  it('masks token-shaped declaration names in inline styles and reports nameMasked', async () => {
    const { result } = await inspect({
      matchedCSSRules: [],
      inlineProperties: [
        { name: 'access_token=NAMESECRET', value: 'x' },
        { name: 'color', value: 'red' },
      ],
    }, { includeRules: false })
    const secret = result.inlineStyle.find(entry => entry.name !== 'color')
    assert.equal(secret.name, 'access_token=<redacted>')
    assert.equal(secret.nameMasked, true)
    assert.doesNotMatch(JSON.stringify(result), /NAMESECRET/u)
  })

  it('masks token-shaped declaration names in matched rules and flags the rule', async () => {
    const { result } = await inspect({
      matchedCSSRules: [{
        rule: {
          origin: 'regular',
          selectorList: { text: '.x', selectors: [{ text: '.x' }] },
          style: { cssProperties: [{ name: 'access_token=NAMESECRET', value: 'y' }] },
        },
        matchingSelectors: [0],
      }],
    })
    const declaration = result.matchedRules[0].declarations[0]
    assert.equal(declaration.name, 'access_token=<redacted>')
    assert.equal(declaration.nameMasked, true)
    assert.equal(result.matchedRules[0].masked, true)
    assert.doesNotMatch(JSON.stringify(result), /NAMESECRET/u)
  })
})
