import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MAX_EDIT_ATTRIBUTE_VALUE_CHARS, MAX_EDIT_DECLARATIONS, MAX_EDIT_VALUE_CHARS,
  clearEditDocumentPayload, editAttributeNameProblem, editAttributeValueProblem, editPropertyNameValid,
  markEditDocumentPayload, normalizeEditDeclarations, normalizeEditTarget, pageApplyAttribute, pageApplyStyles,
  shapeAttributeReply, shapeStyleReply,
} from '../extension/element-edit.js'
import {
  DEVTOOLS_SETTINGS_KEY, devtoolsEditEnabled, devtoolsInspectEnabled, loadDevtoolsSettingsInto,
  readDevtoolsEditEnabled, saveDevtoolsEditEnabled, saveDevtoolsSettings,
} from '../extension/devtools-settings.js'
import { isPageContentTool } from '../lib/trust.js'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

function makeStyle(initial = {}) {
  const values = new Map(Object.entries(initial).map(([name, value]) => [name, { value, priority: '' }]))
  return {
    values,
    setProperty(name, value, priority) {
      values.set(name, { value, priority: priority === 'important' ? 'important' : '' })
    },
    getPropertyValue(name) { return values.get(name)?.value ?? '' },
    getPropertyPriority(name) { return values.get(name)?.priority ?? '' },
    removeProperty(name) {
      const old = values.get(name)?.value ?? ''
      values.delete(name)
      return old
    },
  }
}

function withDocument(document, fn) {
  const previousDocument = globalThis.document
  const previousComputed = globalThis.getComputedStyle
  globalThis.document = document
  globalThis.getComputedStyle = element => ({
    getPropertyValue: name => element.style.getPropertyValue(name),
  })
  try {
    return fn()
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousComputed === undefined) delete globalThis.getComputedStyle
    else globalThis.getComputedStyle = previousComputed
  }
}

function fakeElement(attributes = {}) {
  const map = new Map(Object.entries(attributes))
  return {
    map,
    hasAttribute(name) { return map.has(name) },
    getAttribute(name) { return map.has(name) ? map.get(name) : null },
    setAttribute(name, value) { map.set(name, String(value)) },
    removeAttribute(name) { map.delete(name) },
  }
}

describe('element edit validators', () => {
  it('validates CSS property names and normalizes declaration lists', () => {
    assert.equal(editPropertyNameValid('color'), true)
    assert.equal(editPropertyNameValid('--brand-color'), true)
    assert.equal(editPropertyNameValid('-webkit-transform'), true)
    assert.equal(editPropertyNameValid('color; display'), false)
    assert.equal(editPropertyNameValid(''), false)
    assert.equal(editPropertyNameValid('x'.repeat(129)), false)
    assert.deepEqual(normalizeEditDeclarations([{ name: 'color', value: 'red', important: true }, { name: 'margin', value: '' }]), [
      { name: 'color', value: 'red', important: true },
      { name: 'margin', value: '' },
    ])
    assert.throws(() => normalizeEditDeclarations([]), /1 to 20/u)
    assert.throws(() => normalizeEditDeclarations(Array.from({ length: MAX_EDIT_DECLARATIONS + 1 }, () => ({ name: 'color', value: 'red' }))), /1 to 20/u)
    assert.throws(() => normalizeEditDeclarations([{ name: 'bad; name', value: 'red' }]), /declaration name must be a valid/u)
    assert.throws(() => normalizeEditDeclarations([{ name: 'color', value: 'x'.repeat(MAX_EDIT_VALUE_CHARS + 1) }]), /declaration value must be a string/u)
    assert.throws(() => normalizeEditDeclarations([{ name: 'color', value: 'red', important: 'yes' }]), /important must be a boolean/u)
    assert.throws(() => normalizeEditDeclarations([{ name: 'color', value: 'red', extra: 1 }]), /accepts only name, value/u)
  })

  it('validates targets and attribute names and values', () => {
    assert.equal(normalizeEditTarget(undefined), 'inline')
    assert.equal(normalizeEditTarget('rule'), 'rule')
    assert.throws(() => normalizeEditTarget('sheet'), /inline or rule/u)
    assert.equal(editAttributeNameProblem('data-state'), null)
    assert.equal(editAttributeNameProblem('xlink:href'), null)
    assert.match(editAttributeNameProblem('onclick'), /event handler/u)
    assert.match(editAttributeNameProblem('ONLOAD'), /event handler/u)
    assert.match(editAttributeNameProblem('srcdoc'), /srcdoc/u)
    assert.match(editAttributeNameProblem('bad name'), /valid attribute name/u)
    assert.match(editAttributeNameProblem('x'.repeat(129)), /valid attribute name/u)
    assert.equal(editAttributeValueProblem('title', 'hello'), null)
    assert.equal(editAttributeValueProblem('href', 'https://example.test/'), null)
    assert.equal(editAttributeValueProblem('title', 'data:anything'), null)
    assert.match(editAttributeValueProblem('src', 'data:image/png;base64,AAAA'), /data:/u)
    assert.match(editAttributeValueProblem('href', 'javascript:alert(1)'), /javascript:/u)
    assert.match(editAttributeValueProblem('href', '  JaVaScRiPt:alert(1)'), /javascript:/u)
    assert.match(editAttributeValueProblem('href', 'java\nscript:alert(1)'), /javascript:/u)
    assert.match(editAttributeValueProblem('href', 'java\tscript:alert(1)'), /javascript:/u)
    assert.match(editAttributeValueProblem('src', '\u0001vbscript:msgbox(1)'), /javascript:/u)
    assert.match(editAttributeValueProblem('srcset', 'https://example.test/a.png 1x, javascript:alert(1) 2x'), /javascript:, vbscript:, and data:/u)
    assert.match(editAttributeValueProblem('ping', 'https://example.test/a data:text/html,x'), /javascript:, vbscript:, and data:/u)
    assert.match(editAttributeValueProblem('archive', 'a.jar java\nscript:x'), /javascript:, vbscript:, and data:/u)
    assert.equal(editAttributeValueProblem('srcset', 'https://example.test/a.png 1x, https://example.test/b.png 2x'), null)
    assert.match(editAttributeValueProblem('http-equiv', ' refresh '), /meta refresh/u)
    assert.equal(editAttributeValueProblem('http-equiv', 'content-type'), null)
    assert.match(editAttributeValueProblem('title', 'x'.repeat(MAX_EDIT_ATTRIBUTE_VALUE_CHARS + 1)), /at most 4096/u)
  })
})

describe('pageApplyStyles', () => {
  it('edits inline style, reports previous and computed values, and removes empty declarations', () => {
    const inline = makeStyle({ color: 'red', margin: '4px' })
    const element = { tagName: 'BUTTON', style: inline, matches: () => true }
    const document = { querySelector: selector => selector === '#save' ? element : null, styleSheets: [], adoptedStyleSheets: [] }
    const reply = withDocument(document, () => pageApplyStyles({
      selector: '#save',
      target: 'inline',
      declarations: [
        { name: 'color', value: 'blue', important: true },
        { name: 'margin', value: '' },
      ],
    }))
    assert.equal(reply.ok, true)
    assert.equal(reply.target, 'inline')
    assert.equal(reply.tagName, 'button')
    assert.equal(reply.applied[0].previous, 'red')
    assert.equal(reply.applied[0].previousPriority, '')
    assert.equal(reply.applied[0].value, 'blue')
    assert.equal(reply.applied[0].priority, 'important')
    assert.equal(reply.applied[1].previous, '4px')
    assert.equal(reply.applied[1].value, '')
    assert.equal(reply.computed[0].value, 'blue')
    assert.equal(inline.values.get('color').value, 'blue')
    assert.equal(inline.values.has('margin'), false)
  })

  it('edits the first matching readable stylesheet rule and reports its sheet', () => {
    const inline = makeStyle({})
    const ruleStyle = makeStyle({ background: 'white' })
    const element = { tagName: 'DIV', style: inline, matches: selector => selector === '#app .primary' }
    const sheet = {
      href: 'https://example.test/app.css',
      ownerNode: { nodeName: 'LINK' },
      cssRules: [
        { selectorText: '#other', style: makeStyle({}) },
        { selectorText: '#app .primary', style: ruleStyle },
      ],
    }
    const document = { querySelector: () => element, styleSheets: [sheet], adoptedStyleSheets: [] }
    const reply = withDocument(document, () => pageApplyStyles({
      selector: '#save',
      target: 'rule',
      declarations: [{ name: 'background', value: 'black' }],
    }))
    assert.equal(reply.ok, true)
    assert.equal(reply.target, 'rule')
    assert.equal(reply.rule.selectorText, '#app .primary')
    assert.deepEqual(reply.rule.media, [])
    assert.equal(reply.rule.sheet.href, 'https://example.test/app.css')
    assert.equal(reply.rule.sheet.owner, 'link')
    assert.equal(ruleStyle.values.get('background').value, 'black')
    assert.equal(inline.values.size, 0)
  })

  it('finds rules inside readable @import sheets and reports the imported sheet', () => {
    const importedStyle = makeStyle({ color: 'gray' })
    const importedSheet = {
      href: 'https://cdn.test/imported.css',
      ownerNode: { nodeName: 'STYLE' },
      cssRules: [{ selectorText: '#save', style: importedStyle }],
    }
    const importRule = { media: { mediaText: 'print' }, styleSheet: importedSheet }
    const element = { tagName: 'BUTTON', style: makeStyle({}), matches: selector => selector === '#save' }
    const document = {
      querySelector: () => element,
      styleSheets: [{ href: null, ownerNode: { nodeName: 'STYLE' }, cssRules: [importRule] }],
      adoptedStyleSheets: [],
    }
    const reply = withDocument(document, () => pageApplyStyles({
      selector: '#save',
      target: 'rule',
      declarations: [{ name: 'color', value: 'black' }],
    }))
    assert.equal(reply.ok, true)
    assert.equal(reply.rule.selectorText, '#save')
    assert.deepEqual(reply.rule.media, ['print'])
    assert.equal(reply.rule.sheet.href, 'https://cdn.test/imported.css')
    assert.equal(importedStyle.values.get('color').value, 'black')
  })

  it('shares the rule scan budget and depth cap with @import sheets', () => {
    const element = { tagName: 'BUTTON', style: makeStyle({}), matches: selector => selector === '#save' }
    const tooManyRules = Array.from({ length: 5000 }, (_, index) => ({
      selectorText: '#other' + String(index),
      style: makeStyle({}),
    }))
    const budgetDocument = {
      querySelector: () => element,
      styleSheets: [{ cssRules: [{ styleSheet: { cssRules: tooManyRules } }] }],
      adoptedStyleSheets: [],
    }
    assert.deepEqual(
      withDocument(budgetDocument, () => pageApplyStyles({
        selector: '#save',
        target: 'rule',
        declarations: [{ name: 'color', value: 'red' }],
      })),
      { ok: false, code: 'RULE_SCAN_LIMIT' },
    )
    const nestedImports = layers => {
      let sheet = { cssRules: [{ selectorText: '#save', style: makeStyle({}) }] }
      for (let index = 0; index < layers; index += 1) {
        sheet = { cssRules: [{ styleSheet: sheet }] }
      }
      return { querySelector: () => element, styleSheets: [sheet], adoptedStyleSheets: [] }
    }
    const allowed = withDocument(nestedImports(16), () => pageApplyStyles({
      selector: '#save',
      target: 'rule',
      declarations: [{ name: 'color', value: 'red' }],
    }))
    assert.equal(allowed.ok, true)
    assert.deepEqual(
      withDocument(nestedImports(17), () => pageApplyStyles({
        selector: '#save',
        target: 'rule',
        declarations: [{ name: 'color', value: 'red' }],
      })),
      { ok: false, code: 'NO_MATCHING_RULE' },
    )
  })

  it('reports media conditions for nested rules and skips unreadable cross-origin sheets', () => {
    const ruleStyle = makeStyle({ color: 'gray' })
    const sheet = {
      href: null,
      ownerNode: { nodeName: 'STYLE' },
      cssRules: [
        { media: { mediaText: 'screen and (min-width: 600px)' }, cssRules: [{ selectorText: '#save', style: ruleStyle }] },
      ],
    }
    const element = { tagName: 'BUTTON', style: makeStyle({}), matches: () => true }
    const document = {
      querySelector: () => element,
      styleSheets: [{ get cssRules() { throw new Error('SecurityError') } }, sheet],
      adoptedStyleSheets: [],
    }
    const reply = withDocument(document, () => pageApplyStyles({
      selector: '#save',
      target: 'rule',
      declarations: [{ name: 'color', value: 'black' }],
    }))
    assert.equal(reply.ok, true)
    assert.deepEqual(reply.rule.media, ['screen and (min-width: 600px)'])
    assert.equal(reply.rule.unreadableSheets, 1)
    assert.equal(ruleStyle.values.get('color').value, 'black')
  })

  it('stops at the stylesheet rule scan budget', () => {
    const element = { tagName: 'BUTTON', style: makeStyle({}), matches: () => false }
    const rules = Array.from({ length: 5001 }, (_, index) => ({
      selectorText: '#other' + String(index),
      style: makeStyle({}),
    }))
    const document = {
      querySelector: () => element,
      styleSheets: [{ href: null, ownerNode: null, cssRules: rules }],
      adoptedStyleSheets: [],
    }
    const reply = withDocument(document, () => pageApplyStyles({
      selector: '#save',
      target: 'rule',
      declarations: [{ name: 'color', value: 'red' }],
    }))
    assert.deepEqual(reply, { ok: false, code: 'RULE_SCAN_LIMIT' })
  })

  it('returns page failure codes instead of throwing', () => {
    const element = { tagName: 'BUTTON', style: makeStyle({}), matches: () => true }
    const document = { querySelector: selector => { if (selector === '%%') throw new Error('bad selector'); return selector === '#save' ? element : null }, styleSheets: [], adoptedStyleSheets: [] }
    withDocument(document, () => {
      assert.deepEqual(pageApplyStyles({ selector: '#none', target: 'inline', declarations: [{ name: 'color', value: 'red' }] }), { ok: false, code: 'NO_MATCH' })
      assert.equal(pageApplyStyles({ selector: '%%', target: 'inline', declarations: [{ name: 'color', value: 'red' }] }).code, 'INVALID_SELECTOR')
      assert.equal(pageApplyStyles({ selector: '#save', target: 'rule', declarations: [{ name: 'color', value: 'red' }] }).code, 'NO_MATCHING_RULE')
      assert.equal(pageApplyStyles({ selector: '#save', target: 'inline', declarations: [{ name: 'bad name', value: 'red' }] }).code, 'INVALID_NAME')
      assert.equal(pageApplyStyles({ selector: '#save', target: 'inline', declarations: [{ name: 'color', value: 'x'.repeat(1001) }] }).code, 'VALUE_TOO_LARGE')
      assert.equal(pageApplyStyles({ selector: '#save', target: 'inline', declarations: [] }).code, 'BAD_DECLARATIONS')
    })
    const blocked = { querySelector: () => element, styleSheets: [{ get cssRules() { throw new Error('SecurityError') } }], adoptedStyleSheets: [] }
    assert.deepEqual(
      withDocument(blocked, () => pageApplyStyles({ selector: '#save', target: 'rule', declarations: [{ name: 'color', value: 'red' }] })),
      { ok: false, code: 'NO_MATCHING_RULE', unreadableSheets: 1 },
    )
    const unreadableImport = {
      querySelector: () => element,
      styleSheets: [{ cssRules: [{ styleSheet: { get cssRules() { throw new Error('SecurityError') } } }] }],
      adoptedStyleSheets: [],
    }
    assert.deepEqual(
      withDocument(unreadableImport, () => pageApplyStyles({ selector: '#save', target: 'rule', declarations: [{ name: 'color', value: 'red' }] })),
      { ok: false, code: 'NO_MATCHING_RULE', unreadableSheets: 1 },
    )
  })
})

describe('pageApplyAttribute', () => {
  it('sets, updates, removes, and reports the previous value', () => {
    const element = fakeElement({ 'data-state': 'old' })
    const document = { querySelector: selector => selector === '#save' ? element : null }
    withDocument(document, () => {
      const set = pageApplyAttribute({ selector: '#save', name: 'data-state', value: 'ready' })
      assert.deepEqual(set, {
        ok: true, selector: '#save', name: 'data-state', removed: false, previous: 'old', value: 'ready',
      })
      assert.equal(element.map.get('data-state'), 'ready')

      const added = pageApplyAttribute({ selector: '#save', name: 'aria-label', value: 'Save' })
      assert.equal(added.previous, null)
      assert.equal(element.map.get('aria-label'), 'Save')

      const removed = pageApplyAttribute({ selector: '#save', name: 'data-state', remove: true })
      assert.equal(removed.removed, true)
      assert.equal(removed.previous, 'ready')
      assert.equal(removed.value, null)
      assert.equal(element.map.has('data-state'), false)

      const missing = pageApplyAttribute({ selector: '#save', name: 'data-state', remove: true })
      assert.equal(missing.removed, false)
      assert.equal(missing.previous, null)
    })
  })

  it('blocks event handlers, srcdoc, and unsafe URLs, and reports page failure codes', () => {
    const element = fakeElement({})
    const document = { querySelector: selector => { if (selector === '%%') throw new Error('bad selector'); return selector === '#save' ? element : null } }
    withDocument(document, () => {
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'onclick', value: 'alert(1)' }).code, 'EVENT_HANDLER_ATTRIBUTE_BLOCKED')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'srcdoc', value: '<b>x</b>' }).code, 'SRCDOC_ATTRIBUTE_BLOCKED')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'href', value: 'javascript:alert(1)' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'href', value: 'java\nscript:alert(1)' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'href', value: 'vbscript:msgbox(1)' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'src', value: ' data:text/html,<script>alert(1)</script>' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'srcset', value: 'https://example.test/a.png 1x, javascript:alert(1) 2x' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'ping', value: 'https://example.test/a data:text/html,x' }).code, 'UNSAFE_URL_VALUE')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'http-equiv', value: ' Refresh ' }).code, 'META_REFRESH_BLOCKED')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'href', value: 'https://example.test/' }).ok, true)
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'src', value: 'https://example.test/a.png' }).ok, true)
      assert.equal(pageApplyAttribute({ selector: '#none', name: 'title', value: 'x' }).code, 'NO_MATCH')
      assert.equal(pageApplyAttribute({ selector: '%%', name: 'title', value: 'x' }).code, 'INVALID_SELECTOR')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'bad name', value: 'x' }).code, 'INVALID_NAME')
      assert.equal(pageApplyAttribute({ selector: '#save', name: 'title', value: 'x'.repeat(4097) }).code, 'VALUE_TOO_LARGE')
      assert.equal(element.map.size, 2)
    })
  })

  it('blocks rewriting the content of an existing meta refresh element', () => {
    const refreshMeta = fakeElement({ 'http-equiv': 'Refresh', content: '0;url=https://example.test/' })
    const document = { querySelector: () => refreshMeta }
    withDocument(document, () => {
      assert.equal(pageApplyAttribute({ selector: '#meta', name: 'content', value: '0;url=https://evil.test/' }).code, 'META_REFRESH_BLOCKED')
      assert.equal(pageApplyAttribute({ selector: '#meta', name: 'content', value: '' }).code, 'META_REFRESH_BLOCKED')
      assert.equal(pageApplyAttribute({ selector: '#meta', name: 'title', value: 'x' }).ok, true)
      assert.equal(pageApplyAttribute({ selector: '#meta', name: 'content', remove: true }).ok, true)
      assert.equal(refreshMeta.map.has('content'), false)
    })
  })

  it('runs page edits only in the document that holds the per-edit token', () => {
    const element = { ...fakeElement({}), tagName: 'BUTTON', style: makeStyle({}), matches: () => false }
    const document = { querySelector: () => element, styleSheets: [], adoptedStyleSheets: [] }
    const styleArgs = { selector: '#save', target: 'inline', declarations: [{ name: 'color', value: 'red' }] }
    const attributeArgs = { selector: '#save', name: 'title', value: 'ready' }
    withDocument(document, () => {
      clearEditDocumentPayload('edit-token')
      assert.deepEqual(pageApplyStyles(styleArgs, 'edit-token'), { ok: false, code: 'DOCUMENT_CHANGED' })
      assert.deepEqual(pageApplyAttribute(attributeArgs, 'edit-token'), { ok: false, code: 'DOCUMENT_CHANGED' })
      assert.equal(markEditDocumentPayload('edit-token'), true)
      assert.equal(markEditDocumentPayload('second-token'), true)
      assert.equal(pageApplyStyles(styleArgs, 'edit-token').ok, true)
      assert.equal(pageApplyAttribute(attributeArgs, 'second-token').ok, true)
      assert.equal(pageApplyStyles(styleArgs, 'other-token').code, 'DOCUMENT_CHANGED')
      assert.equal(pageApplyAttribute(attributeArgs, 'other-token').code, 'DOCUMENT_CHANGED')
      assert.equal(clearEditDocumentPayload('edit-token'), true)
      assert.equal(pageApplyStyles(styleArgs, 'edit-token').code, 'DOCUMENT_CHANGED')
      assert.equal(pageApplyAttribute(attributeArgs, 'second-token').ok, true)
      assert.equal(clearEditDocumentPayload('second-token'), true)
      assert.equal(pageApplyStyles(styleArgs, 'second-token').code, 'DOCUMENT_CHANGED')
      assert.equal(clearEditDocumentPayload('edit-token'), true)
      assert.equal(pageApplyStyles(styleArgs).ok, true)
    })
    clearEditDocumentPayload('edit-token')
    clearEditDocumentPayload('second-token')
  })

  it('refuses to mark a document that is still loading', () => {
    const previousDocument = globalThis.document
    globalThis.document = { readyState: 'loading' }
    try {
      assert.equal(markEditDocumentPayload('loading-token'), false)
      assert.equal(pageApplyStyles({ selector: '#save', target: 'inline', declarations: [{ name: 'color', value: 'red' }] }, 'loading-token').code, 'DOCUMENT_CHANGED')
    } finally {
      if (previousDocument === undefined) delete globalThis.document
      else globalThis.document = previousDocument
    }
  })
})

describe('edit reply shaping', () => {
  const styleArgs = {
    selector: '#save',
    target: 'inline',
    declarations: [{ name: 'color', value: 'blue' }],
  }
  const styleRaw = {
    ok: true,
    target: 'inline',
    selector: '#save',
    tagName: 'button',
    applied: [{ name: 'color', previous: '', previousPriority: '', value: 'blue', priority: '' }],
    computed: [{ name: 'color', value: 'blue' }],
  }

  it('masks tokens and elides data URLs in style reply values', () => {
    const shaped = shapeStyleReply({
      ...styleRaw,
      applied: [{ name: 'color', previous: 'url(https://x.test/?token=SECRET)', previousPriority: '', value: 'blue', priority: '' }],
      computed: [{ name: 'color', value: 'data:image/png;base64,AAAA' }],
    }, styleArgs)
    assert.match(shaped.applied[0].previous, /token=<redacted>/u)
    assert.equal(shaped.applied[0].masked, true)
    assert.equal(shaped.computed[0].elided, true)
    assert.match(shaped.computed[0].value, /^\[data URL elided, \d+ chars\]$/u)
    assert.equal(shaped.masked, true)
    assert.equal(shaped.elided, true)
    assert.doesNotMatch(JSON.stringify(shaped), /SECRET|AAAA/u)
    const tagged = shapeStyleReply({ ...styleRaw, tagName: 'data:tag' }, styleArgs)
    assert.equal(tagged.elided, true)
    assert.match(tagged.tagName, /^\[data URL elided, \d+ chars\]$/u)
  })

  it('requires the rule object for a rule target and rejects malformed replies', () => {
    const args = { ...styleArgs, target: 'rule' }
    assert.throws(() => shapeStyleReply(styleRaw, args), /invalid rule edit result/u)
    const ruleShaped = shapeStyleReply({
      ...styleRaw,
      target: 'rule',
      rule: { selectorText: '#save', media: ['screen'], sheet: { href: null, owner: 'style' } },
    }, args)
    assert.equal(ruleShaped.rule.selectorText, '#save')
    assert.deepEqual(ruleShaped.rule.media, ['screen'])
    assert.equal(ruleShaped.rule.sheet.owner, 'style')
    const importedShaped = shapeStyleReply({
      ...styleRaw,
      target: 'rule',
      rule: { selectorText: '#save', media: [], sheet: { href: 'https://cdn.test/a.css', owner: 'style' }, unreadableSheets: 2 },
    }, args)
    assert.equal(importedShaped.rule.unreadableSheets, 2)
    const inlineWithStrayCount = shapeStyleReply({ ...styleRaw, unreadableSheets: 3 }, styleArgs)
    assert.equal(inlineWithStrayCount.unreadableSheets, undefined)
    assert.throws(() => shapeStyleReply({ ...styleRaw, applied: [] }, styleArgs), /invalid style edit result/u)
    assert.throws(() => shapeStyleReply({ ...styleRaw, computed: [] }, styleArgs), /invalid style edit result/u)
    assert.throws(() => shapeStyleReply({ ok: false, code: 'NO_MATCH' }, styleArgs), /did not match an element/u)
    assert.throws(() => shapeStyleReply({ ok: false, code: 'NO_MATCHING_RULE', unreadableSheets: 2 }, args), /2 stylesheet\(s\) could not be read/u)
    assert.throws(() => shapeStyleReply(null, styleArgs), /returned no edit result/u)
  })

  it('masks and bounds attribute replies', () => {
    const args = { selector: '#save', name: 'data-state' }
    const shaped = shapeAttributeReply({
      ok: true,
      removed: false,
      previous: 'old https://x.test/?token=SECRET',
      value: 'data:image/png;base64,AAAA',
    }, args)
    assert.equal(shaped.previous, 'old https://x.test/?token=<redacted>')
    assert.equal(shaped.value, '[data URL elided, 26 chars]')
    assert.equal(shaped.masked, true)
    assert.equal(shaped.elided, true)
    assert.doesNotMatch(JSON.stringify(shaped), /SECRET|AAAA/u)
    assert.throws(() => shapeAttributeReply({ ok: true, removed: 'no', previous: null, value: 'x' }, args), /invalid attribute edit result/u)
    assert.throws(() => shapeAttributeReply({ ok: true, removed: false, previous: 4, value: 'x' }, args), /invalid attribute edit result/u)
    assert.throws(() => shapeAttributeReply({ ok: true, removed: false, previous: null, value: null }, args), /invalid attribute edit result/u)
    assert.throws(() => shapeAttributeReply({ ok: true, removed: true, previous: 'x', value: 'x' }, { ...args, remove: true }), /invalid attribute edit result/u)
    assert.equal(shapeAttributeReply({ ok: true, removed: false, previous: null, value: null }, { ...args, remove: true }).removed, false)
    assert.throws(() => shapeAttributeReply({ ok: false, code: 'UNSAFE_URL_VALUE' }, args), /javascript:, vbscript:, and data: URLs/u)
    assert.throws(() => shapeAttributeReply({ ok: false, code: 'META_REFRESH_BLOCKED' }, args), /Meta refresh/u)
    assert.throws(() => shapeAttributeReply({ ok: false, code: 'DOCUMENT_CHANGED' }, args), /document changed before the edit ran/u)
  })
})

describe('devtools editing setting', () => {
  function fakeStorage(value, fail = false) {
    let stored = value
    return {
      local: {
        async get() {
          if (fail) throw new Error('storage unavailable')
          return stored === undefined ? {} : { [DEVTOOLS_SETTINGS_KEY]: stored }
        },
        async set(update) {
          this.last = update
          stored = update[DEVTOOLS_SETTINGS_KEY]
        },
      },
    }
  }

  it('is disabled for absent or malformed values and only enabled by strict true', async () => {
    assert.equal(devtoolsEditEnabled(undefined), false)
    assert.equal(devtoolsEditEnabled({ editEnabled: 'yes' }), false)
    assert.equal(devtoolsEditEnabled([]), false)
    assert.equal(devtoolsEditEnabled({ editEnabled: true }), true)
    assert.equal(await readDevtoolsEditEnabled(fakeStorage(undefined)), false)
    assert.equal(await readDevtoolsEditEnabled(fakeStorage({ editEnabled: true })), true)
    assert.equal(await readDevtoolsEditEnabled(fakeStorage({ editEnabled: true }, true)), false)
  })

  it('loads both checkboxes and saves one flag without clobbering the other', async () => {
    const storage = fakeStorage({ inspectEnabled: true, editEnabled: false })
    const inspectBox = { checked: false, disabled: false }
    const editBox = { checked: true, disabled: false }
    const loaded = await loadDevtoolsSettingsInto(storage, inspectBox, editBox)
    assert.deepEqual(loaded, { available: true, inspectEnabled: true, editEnabled: false })
    assert.equal(inspectBox.checked, true)
    assert.equal(editBox.checked, false)
    await saveDevtoolsEditEnabled(storage, true)
    assert.deepEqual(storage.local.last, { [DEVTOOLS_SETTINGS_KEY]: { inspectEnabled: true, editEnabled: true } })
    await saveDevtoolsSettings(storage, { inspectEnabled: false })
    assert.deepEqual(storage.local.last, { [DEVTOOLS_SETTINGS_KEY]: { inspectEnabled: false, editEnabled: true } })
    assert.equal(devtoolsInspectEnabled(storage.local.last[DEVTOOLS_SETTINGS_KEY]), false)
    assert.equal(devtoolsEditEnabled(storage.local.last[DEVTOOLS_SETTINGS_KEY]), true)
    await assert.rejects(saveDevtoolsSettings(fakeStorage(undefined, true), { editEnabled: true }), /Could not read the developer tools settings/u)
    const future = fakeStorage({ inspectEnabled: true, editEnabled: false, futureFlag: 'keep' })
    await saveDevtoolsEditEnabled(future, true)
    assert.deepEqual(future.local.last, {
      [DEVTOOLS_SETTINGS_KEY]: { inspectEnabled: true, editEnabled: true, futureFlag: 'keep' },
    })
  })

  it('fences both new tools as page content', () => {
    assert.equal(isPageContentTool('dsh_browser_style'), true)
    assert.equal(isPageContentTool('dsh_browser_set_attribute'), true)
  })
})

describe('dsh_browser_style tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  const declarations = [{ name: 'color', value: 'blue' }]
  const reply = {
    tabId: 42,
    frameId: 0,
    selector: '#save',
    target: 'inline',
    tagName: 'button',
    applied: [{ name: 'color', previous: '', previousPriority: '', value: 'blue', priority: '' }],
    computed: [{ name: 'color', value: 'rgb(0, 0, 255)' }],
  }

  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_style') }
  }

  it('forwards a default inline edit', async () => {
    const { context, tool } = await mount()
    try {
      const answer = await pairAndAnswer(context, () => reply)
      const pending = tool.execute({ tabId: 42, selector: '#save', declarations }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.style')
      assert.deepEqual(command.params, { tabId: 42, selector: '#save', target: 'inline', declarations })
      assert.deepEqual(await pending, reply)
      for (const malformed of [
        { ...reply, selector: '#other' },
        { ...reply, tagName: 3 },
        { ...reply, unreadableSheets: 2 },
        { ...reply, rule: { selectorText: '#save', media: [], sheet: { href: null, owner: 'style' } } },
        { ...reply, computed: [] },
      ]) {
        const bad = await pairAndAnswer(context, () => malformed)
        const badPending = tool.execute({ tabId: 42, selector: '#save', declarations }, exec())
        await bad()
        await assert.rejects(badPending, /out of date: it returned an invalid element edit result/u)
      }
    } finally {
      await dispose(context)
    }
  })

  it('forwards a rule target and a frameId, and validates the echoed frame', async () => {
    const { context, tool } = await mount()
    try {
      const ruleReply = {
        ...reply,
        frameId: 9,
        target: 'rule',
        rule: { selectorText: '#save', media: [], sheet: { href: null, owner: 'style' } },
      }
      const answer = await pairAndAnswer(context, () => ruleReply)
      const pending = tool.execute({ tabId: 42, selector: '#save', declarations, target: 'rule', frameId: 9 }, exec())
      const command = await answer()
      assert.equal(command.method, 'page.style')
      assert.deepEqual(command.params, {
        tabId: 42, selector: '#save', target: 'rule', declarations, frameId: 9,
      })
      assert.deepEqual(await pending, ruleReply)
      for (const malformed of [
        { ...ruleReply, frameId: 8 },
        { ...ruleReply, tabId: 43 },
        { ...ruleReply, selector: '#other' },
        { ...ruleReply, tagName: 4 },
        { ...ruleReply, rule: undefined },
        { ...ruleReply, rule: { ...ruleReply.rule, media: [1] } },
        { ...ruleReply, rule: { ...ruleReply.rule, sheet: undefined } },
        { ...ruleReply, applied: [] },
      ]) {
        const bad = await pairAndAnswer(context, () => malformed)
        const badPending = tool.execute({ tabId: 42, selector: '#save', declarations, target: 'rule', frameId: 9 }, exec())
        await bad()
        await assert.rejects(badPending, /out of date: it returned an invalid element edit result/u)
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid declarations, targets, selectors, and frameIds before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ tabId: 42, selector: ' ', declarations }, exec()), /selector must be a non-empty/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations: [] }, exec()), /1 to 20/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations: [{ name: 'bad; name', value: 'red' }] }, exec()), /declaration name must be a valid/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations: [{ name: 'color', value: 'x'.repeat(MAX_EDIT_VALUE_CHARS + 1) }] }, exec()), /declaration value must be a string/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations: [{ name: 'color', value: 'red', important: 'yes' }] }, exec()), /important must be a boolean/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations, target: 'sheet' }, exec()), /target/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', declarations, frameId: -1 }, exec()), /frameId must be a non-negative integer/u)
    } finally {
      await dispose(context)
    }
  })

  it('turns an unsupported old extension into a reload message', async () => {
    const { context, tool } = await mount()
    try {
      const pairingCode = (await context.credentials.readRecord('dsh-plugin-chrome-controller/pairing-code')).key
      const { call } = await import('./helpers/plugin-harness.js')
      const { pairToken } = await call(context, 'authorize', { pairingCode })
      const { sessionToken } = await call(context, 'connect', { pairToken })
      const pending = tool.execute({ tabId: 42, selector: '#save', declarations }, exec())
      let command
      while (command === undefined) {
        const { commands } = await call(context, 'poll', { sessionToken })
        if (commands.length > 0) command = commands[0]
      }
      await call(context, 'respond', {
        sessionToken, id: command.id, ok: false,
        error: { message: 'Unsupported Chrome browser operation: page.style' },
      })
      await assert.rejects(pending, /out of date: it does not support element style editing/u)
    } finally {
      await dispose(context)
    }
  })
})

describe('dsh_browser_set_attribute tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  const reply = {
    tabId: 42,
    frameId: 0,
    selector: '#save',
    name: 'data-state',
    removed: false,
    previous: null,
    value: 'ready',
  }

  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_set_attribute') }
  }

  it('forwards a set and a remove request', async () => {
    const { context, tool } = await mount()
    try {
      let answer = await pairAndAnswer(context, () => reply)
      let pending = tool.execute({ tabId: 42, selector: '#save', name: 'data-state', value: 'ready' }, exec())
      let command = await answer()
      assert.equal(command.method, 'page.setAttribute')
      assert.deepEqual(command.params, { tabId: 42, selector: '#save', name: 'data-state', value: 'ready' })
      assert.deepEqual(await pending, reply)

      const removeReply = { ...reply, frameId: 5, removed: true, previous: 'ready', value: null }
      answer = await pairAndAnswer(context, () => removeReply)
      pending = tool.execute({ tabId: 42, selector: '#save', name: 'data-state', remove: true, frameId: 5 }, exec())
      command = await answer()
      assert.deepEqual(command.params, { tabId: 42, selector: '#save', name: 'data-state', remove: true, frameId: 5 })
      assert.deepEqual(await pending, removeReply)
      for (const malformed of [
        { ...removeReply, value: 'ready' },
        { ...removeReply, value: undefined },
        { ...removeReply, selector: '#other' },
        { ...removeReply, removed: 'yes' },
      ]) {
        const bad = await pairAndAnswer(context, () => malformed)
        const badPending = tool.execute({ tabId: 42, selector: '#save', name: 'data-state', remove: true, frameId: 5 }, exec())
        await bad()
        await assert.rejects(badPending, /out of date: it returned an invalid element edit result/u)
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid names, values, combinations, selectors, and frameIds before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ tabId: 42, selector: ' ', name: 'title', value: 'x' }, exec()), /selector must be a non-empty/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'onclick', value: 'alert(1)' }, exec()), /event handler attributes are not allowed/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'srcdoc', value: '<b>x</b>' }, exec()), /srcdoc attribute is not allowed/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'bad name', value: 'x' }, exec()), /valid attribute name/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'href', value: 'javascript:alert(1)' }, exec()), /javascript:, vbscript:, and data: URLs are not allowed/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'srcset', value: 'https://example.test/a.png 1x, javascript:alert(1) 2x' }, exec()), /javascript:, vbscript:, and data: URLs are not allowed/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'http-equiv', value: ' refresh ' }, exec()), /meta refresh is not allowed/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'title', value: 'x'.repeat(MAX_EDIT_ATTRIBUTE_VALUE_CHARS + 1) }, exec()), /at most 4096/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'title', value: 'x', remove: true }, exec()), /Provide either value or remove/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'title' }, exec()), /value is required unless remove is true/u)
      await assert.rejects(tool.execute({ tabId: 42, selector: '#x', name: 'title', value: 'x', frameId: 1.5 }, exec()), /frameId/u)
    } finally {
      await dispose(context)
    }
  })

  it('rejects malformed edit replies from an old extension', async () => {
    const { context, tool } = await mount()
    try {
      for (const malformed of [
        { ...reply, name: 'data-other' },
        { ...reply, removed: 'no' },
        { ...reply, removed: true },
        { ...reply, selector: '#other' },
        { ...reply, previous: 3 },
        { ...reply, frameId: undefined },
        { ...reply, tabId: 43 },
      ]) {
        const answer = await pairAndAnswer(context, () => malformed)
        const pending = tool.execute({ tabId: 42, selector: '#save', name: 'data-state', value: 'ready' }, exec())
        await answer()
        await assert.rejects(pending, /out of date: it returned an invalid element edit result/u)
      }
    } finally {
      await dispose(context)
    }
  })
})
