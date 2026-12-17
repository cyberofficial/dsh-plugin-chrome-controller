/**
 * Page-side edit operations for dsh_browser_style and dsh_browser_set_attribute,
 * plus the reply shaping used by the extension worker.
 *
 * The page functions (pageApplyStyles, pageApplyAttribute) are injected with
 * chrome.scripting.executeScript, so they must stay self-contained: no imports,
 * no closure references, only their arguments object and the optional
 * per-edit document token. Everything they read is page content; the worker
 * re-validates the reply shape and masks values before it leaves the
 * extension.
 */

import { maskAndCap } from './element-inspect.js'

export const MAX_EDIT_DECLARATIONS = 20
export const MAX_EDIT_VALUE_CHARS = 1_000
export const MAX_EDIT_ATTRIBUTE_VALUE_CHARS = 4_096
export const MAX_EDIT_NAME_CHARS = 128
export const MAX_EDIT_SELECTOR_CHARS = 1_000

const PROPERTY_NAME_PATTERN = /^(--[A-Za-z0-9_-]{1,120}|-?[A-Za-z][A-Za-z0-9-]{0,80})$/u
const ATTRIBUTE_NAME_PATTERN = /^[A-Za-z_:][A-Za-z0-9_.:-]{0,127}$/u
const URL_ATTRIBUTES = new Set([
  'href', 'src', 'srcset', 'imagesrcset', 'action', 'formaction', 'xlink:href', 'poster', 'data', 'cite',
  'background', 'codebase', 'longdesc', 'manifest', 'archive', 'classid', 'profile', 'ping', 'attributionsrc',
])
const MULTI_URL_ATTRIBUTES = new Set(['srcset', 'imagesrcset', 'archive', 'ping', 'attributionsrc'])

/** Validate a CSS declaration name. */
export function editPropertyNameValid(value) {
  return typeof value === 'string' && value.length <= MAX_EDIT_NAME_CHARS && PROPERTY_NAME_PATTERN.test(value)
}

/** Why an attribute name is rejected, or null when it is allowed. */
export function editAttributeNameProblem(name) {
  if (typeof name !== 'string' || name.length > MAX_EDIT_NAME_CHARS || !ATTRIBUTE_NAME_PATTERN.test(name)) {
    return 'name must be a valid attribute name of at most ' + String(MAX_EDIT_NAME_CHARS) + ' characters'
  }
  if (/^on/iu.test(name)) return 'event handler attributes are not allowed'
  if (name.toLowerCase() === 'srcdoc') return 'the srcdoc attribute is not allowed'
  return null
}

/** Why an attribute value is rejected, or null when it is allowed. */
export function editAttributeValueProblem(name, value) {
  if (typeof value !== 'string') return 'value must be a string'
  if (value.length > MAX_EDIT_ATTRIBUTE_VALUE_CHARS) {
    return 'value must be at most ' + String(MAX_EDIT_ATTRIBUTE_VALUE_CHARS) + ' characters'
  }
  const normalizedName = String(name).toLowerCase()
  if (normalizedName === 'http-equiv' && value.replace(/[\u0000-\u0020]+/gu, '').toLowerCase() === 'refresh') {
    return 'meta refresh is not allowed'
  }
  if (URL_ATTRIBUTES.has(normalizedName)) {
    // Browsers strip ASCII tab and newline characters anywhere in a URL scheme
    // before parsing it, so "java\nscript:" is still javascript:. Remove every
    // C0 control and space before checking instead of only the leading run.
    const normalized = value.replace(/[\u0000-\u0020]+/gu, '').toLowerCase()
    const unsafe = MULTI_URL_ATTRIBUTES.has(normalizedName)
      ? normalized.includes('javascript:') || normalized.includes('vbscript:') || normalized.includes('data:')
      : normalized.startsWith('javascript:') || normalized.startsWith('vbscript:') || normalized.startsWith('data:')
    if (unsafe) return 'javascript:, vbscript:, and data: URLs are not allowed in ' + String(name)
  }
  return null
}

/** Validate and normalize a declaration list; throws on invalid input. */
export function normalizeEditDeclarations(declarations) {
  if (!Array.isArray(declarations) || declarations.length < 1 || declarations.length > MAX_EDIT_DECLARATIONS) {
    throw new Error('declarations must be an array of 1 to ' + String(MAX_EDIT_DECLARATIONS) + ' CSS declarations')
  }
  const result = []
  for (const declaration of declarations) {
    if (declaration === null || typeof declaration !== 'object' || Array.isArray(declaration)) {
      throw new Error('Each declaration must be an object with name and value')
    }
    const keys = Object.keys(declaration)
    if (keys.some(key => !['name', 'value', 'important'].includes(key))) {
      throw new Error('Each declaration accepts only name, value, and optional important')
    }
    const { name, value, important } = declaration
    if (!editPropertyNameValid(name)) {
      throw new Error('declaration name must be a valid CSS property name of at most ' + String(MAX_EDIT_NAME_CHARS) + ' characters')
    }
    if (typeof value !== 'string' || value.length > MAX_EDIT_VALUE_CHARS) {
      throw new Error('declaration value must be a string of at most ' + String(MAX_EDIT_VALUE_CHARS) + ' characters')
    }
    if (important !== undefined && typeof important !== 'boolean') {
      throw new Error('important must be a boolean')
    }
    result.push({ name, value, ...(important === true ? { important: true } : {}) })
  }
  return result
}

/** Validate a target name, defaulting to inline. */
export function normalizeEditTarget(target) {
  const value = target ?? 'inline'
  if (value !== 'inline' && value !== 'rule') throw new Error('target must be inline or rule')
  return value
}

function editFailureMessage(code, subject, unreadableSheets = 0) {
  switch (code) {
    case 'INVALID_SELECTOR': return 'The CSS selector is invalid'
    case 'NO_MATCH': return 'The CSS selector did not match an element in the selected document'
    case 'NO_MATCHING_RULE': return unreadableSheets > 0
      ? 'No readable stylesheet rule matches the element; ' + String(unreadableSheets) + ' stylesheet(s) could not be read'
      : 'No readable stylesheet rule matches the element; use target inline or a different selector'
    case 'RULE_SCAN_LIMIT': return 'The stylesheet scan limit was reached before a matching rule was found; use target inline or a different selector'
    case 'INVALID_NAME': return subject === 'attribute'
      ? 'The attribute name is invalid'
      : 'The CSS property name is invalid'
    case 'VALUE_TOO_LARGE': return subject === 'attribute'
      ? 'The attribute value is too large'
      : 'The CSS declaration value is too large'
    case 'EVENT_HANDLER_ATTRIBUTE_BLOCKED': return 'Event handler attributes cannot be set or removed'
    case 'SRCDOC_ATTRIBUTE_BLOCKED': return 'The srcdoc attribute cannot be set or removed'
    case 'UNSAFE_URL_VALUE': return 'javascript:, vbscript:, and data: URLs are not allowed in URL attributes'
    case 'META_REFRESH_BLOCKED': return 'Meta refresh cannot be enabled or have its content changed'
    case 'DOCUMENT_CHANGED': return 'The selected frame document changed before the edit ran; call dsh_browser_frames again and retry'
    case 'BAD_DECLARATIONS': return 'The declaration list is invalid'
    default: return 'The page rejected the edit'
  }
}

function requireOkReply(raw, subject) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('The page returned no edit result; the frame may have navigated')
  }
  if (raw.ok !== true) {
    const unreadableSheets = Number.isSafeInteger(raw.unreadableSheets) && raw.unreadableSheets > 0 ? raw.unreadableSheets : 0
    throw new Error(editFailureMessage(typeof raw.code === 'string' ? raw.code : '', subject, unreadableSheets))
  }
  return raw
}

function annotated(value, maxChars) {
  const result = maskAndCap(value, maxChars)
  return result
}

/**
 * Validate and sanitize a pageApplyStyles reply. `args` is the already
 * validated request ({ selector, target, declarations }); the page reply is
 * treated as untrusted data.
 */
export function shapeStyleReply(raw, args) {
  const reply = requireOkReply(raw, 'style')
  const selector = args.selector
  const target = args.target
  if (!Array.isArray(reply.applied) || reply.applied.length !== args.declarations.length) {
    throw new Error('The page returned an invalid style edit result')
  }
  let masked = false
  let elided = false
  const applied = args.declarations.map((declaration, index) => {
    const entry = reply.applied[index]
    if (entry === null || typeof entry !== 'object'
      || typeof entry.previous !== 'string' || typeof entry.value !== 'string'
      || typeof entry.priority !== 'string' || typeof entry.previousPriority !== 'string') {
      throw new Error('The page returned an invalid style edit result')
    }
    const previous = annotated(entry.previous, 500)
    const value = annotated(entry.value, MAX_EDIT_VALUE_CHARS)
    const previousFlags = previous.truncated === true
    const valueFlags = value.truncated === true
    if (previous.masked || value.masked) masked = true
    if (previous.elided || value.elided) elided = true
    return {
      name: declaration.name,
      previous: previous.value,
      previousPriority: entry.previousPriority === 'important' ? 'important' : '',
      value: value.value,
      priority: entry.priority === 'important' ? 'important' : '',
      ...(previous.masked || value.masked ? { masked: true } : {}),
      ...(previous.elided || value.elided ? { elided: true } : {}),
      ...(previousFlags || valueFlags ? { truncated: true } : {}),
    }
  })
  if (!Array.isArray(reply.computed) || reply.computed.length !== args.declarations.length) {
    throw new Error('The page returned an invalid style edit result')
  }
  const computed = args.declarations.map((declaration, index) => {
    const entry = reply.computed[index]
    if (entry === null || typeof entry !== 'object' || typeof entry.value !== 'string') {
      throw new Error('The page returned an invalid style edit result')
    }
    const value = annotated(entry.value, 512)
    if (value.masked) masked = true
    if (value.elided) elided = true
    return {
      name: declaration.name,
      value: value.value,
      ...(value.masked ? { masked: true } : {}),
      ...(value.elided ? { elided: true } : {}),
      ...(value.truncated === true ? { truncated: true } : {}),
    }
  })
  const tagName = annotated(reply.tagName, 64)
  if (tagName.masked) masked = true
  if (tagName.elided) elided = true
  const result = {
    selector,
    target,
    tagName: tagName.value,
    applied,
    computed,
  }
  if (target === 'rule') {
    const rule = reply.rule
    if (rule === null || typeof rule !== 'object' || typeof rule.selectorText !== 'string' || !Array.isArray(rule.media)) {
      throw new Error('The page returned an invalid rule edit result')
    }
    const selectorText = annotated(rule.selectorText, 512)
    if (selectorText.masked) masked = true
    if (selectorText.elided) elided = true
    const media = rule.media.slice(0, 8).map(item => {
      const value = annotated(item, 256)
      if (value.masked) masked = true
      if (value.elided) elided = true
      return value.value
    })
    const sheet = rule.sheet !== null && typeof rule.sheet === 'object' ? rule.sheet : {}
    const href = typeof sheet.href === 'string' ? annotated(sheet.href, 512) : null
    if (href?.masked) masked = true
    if (href?.elided) elided = true
    const owner = typeof sheet.owner === 'string' ? annotated(sheet.owner, 64) : null
    if (owner?.masked) masked = true
    if (owner?.elided) elided = true
    result.rule = {
      selectorText: selectorText.value,
      media,
      sheet: {
        href: href === null ? null : href.value,
        owner: owner === null ? 'constructed' : owner.value,
      },
    }
    if (Number.isSafeInteger(rule.unreadableSheets) && rule.unreadableSheets > 0) {
      result.rule.unreadableSheets = rule.unreadableSheets
    }
  }
  if (masked) result.masked = true
  if (elided) result.elided = true
  return result
}

/** Validate and sanitize a pageApplyAttribute reply. */
export function shapeAttributeReply(raw, args) {
  const reply = requireOkReply(raw, 'attribute')
  const removing = args.remove === true
  if (typeof reply.removed !== 'boolean'
    || !(reply.previous === null || typeof reply.previous === 'string')
    || (removing ? reply.value !== null : reply.removed !== false || typeof reply.value !== 'string')) {
    throw new Error('The page returned an invalid attribute edit result')
  }
  const previous = reply.previous === null ? null : annotated(reply.previous, MAX_EDIT_ATTRIBUTE_VALUE_CHARS)
  const value = reply.value === null ? null : annotated(reply.value, MAX_EDIT_ATTRIBUTE_VALUE_CHARS)
  const masked = (previous?.masked === true) || (value?.masked === true)
  const elided = (previous?.elided === true) || (value?.elided === true)
  return {
    selector: args.selector,
    name: args.name,
    removed: reply.removed,
    previous: previous === null ? null : previous.value,
    value: value === null ? null : value.value,
    ...(masked ? { masked: true } : {}),
    ...(elided ? { elided: true } : {}),
    ...((previous?.truncated === true) || (value?.truncated === true) ? { truncated: true } : {}),
  }
}

/**
 * Write the per-edit document token into the frame's isolated world. Runs
 * through chrome.scripting.executeScript, so it must stay self-contained.
 * Page script cannot read or change extension isolated-world globals.
 */
export function markEditDocumentPayload(token) {
  if (typeof document === 'object' && document !== null && document.readyState === 'loading') return false
  const current = globalThis.__dshElementEditDocumentTokens
  const tokens = Array.isArray(current) ? current : []
  if (!tokens.includes(token)) tokens.push(token)
  globalThis.__dshElementEditDocumentTokens = tokens
  return true
}

/** Remove only this edit's token so concurrent edits remain valid. */
export function clearEditDocumentPayload(token) {
  const current = globalThis.__dshElementEditDocumentTokens
  if (!Array.isArray(current)) return true
  const tokens = current.filter(candidate => candidate !== token)
  try {
    if (tokens.length === 0) delete globalThis.__dshElementEditDocumentTokens
    else globalThis.__dshElementEditDocumentTokens = tokens
  } catch {
    globalThis.__dshElementEditDocumentTokens = tokens
  }
  return true
}

/**
 * Apply declarations to one element's inline style or a matching stylesheet
 * rule. Runs inside the page through chrome.scripting.executeScript; keep it
 * self-contained. Returns a plain object, never throws for page conditions.
 * When documentToken is given, the edit only runs in the isolated world where
 * markEditDocumentPayload wrote the same token; a navigation replaces that
 * world, so the edit fails closed instead of touching a new document.
 */
export function pageApplyStyles(args, documentToken) {
  const clip = (value, max) => {
    const text = typeof value === 'string' ? value : String(value ?? '')
    return text.length > max ? text.slice(0, max) : text
  }
  if (args === null || typeof args !== 'object') return { ok: false, code: 'BAD_ARGUMENTS' }
  if (typeof documentToken === 'string'
    && (!Array.isArray(globalThis.__dshElementEditDocumentTokens) || !globalThis.__dshElementEditDocumentTokens.includes(documentToken))) {
    return { ok: false, code: 'DOCUMENT_CHANGED' }
  }
  const selector = String(args.selector ?? '')
  if (selector === '' || selector.length > 1000) return { ok: false, code: 'INVALID_SELECTOR' }
  const target = args.target === 'rule' ? 'rule' : 'inline'
  const declarations = Array.isArray(args.declarations) ? args.declarations : []
  if (declarations.length < 1 || declarations.length > 20) return { ok: false, code: 'BAD_DECLARATIONS' }
  const namePattern = /^(--[A-Za-z0-9_-]{1,120}|-?[A-Za-z][A-Za-z0-9-]{0,80})$/
  for (const decl of declarations) {
    const name = typeof decl?.name === 'string' ? decl.name : ''
    if (name === '' || name.length > 128 || !namePattern.test(name)) {
      return { ok: false, code: 'INVALID_NAME' }
    }
    if (typeof decl?.value !== 'string' || decl.value.length > 1000) {
      return { ok: false, code: 'VALUE_TOO_LARGE' }
    }
  }

  let el
  try {
    el = document.querySelector(selector)
  } catch {
    return { ok: false, code: 'INVALID_SELECTOR' }
  }
  if (!el) return { ok: false, code: 'NO_MATCH' }

  const mediaText = rule => {
    const media = rule.media?.mediaText ?? rule.conditionText
    return typeof media === 'string' && media !== '' ? clip(media, 256) : ''
  }
  const isStyleRule = rule => typeof rule?.selectorText === 'string' && rule.style && typeof rule.style === 'object'
  const clipSheet = sheet => {
    const href = typeof sheet?.href === 'string' && sheet.href !== '' ? clip(sheet.href, 512) : null
    let owner = 'constructed'
    try {
      const ownerNode = sheet?.ownerNode
      owner = ownerNode && typeof ownerNode.nodeName === 'string' ? clip(ownerNode.nodeName.toLowerCase(), 64) : 'constructed'
    } catch {
      owner = 'constructed'
    }
    return { href, owner }
  }
  let scannedRules = 0
  let skippedSheets = 0
  let ruleScanLimitReached = false
  const MAX_SCANNED_RULES = 5000
  const MAX_RULE_DEPTH = 16
  const findInRules = (rules, path, depth, sheet) => {
    if (!rules || typeof rules.length !== 'number' || depth > MAX_RULE_DEPTH) return null
    for (let index = 0; index < rules.length; index += 1) {
      if (scannedRules >= MAX_SCANNED_RULES) {
        ruleScanLimitReached = true
        return null
      }
      scannedRules += 1
      const rule = rules[index]
      if (rule === null || typeof rule !== 'object') continue
      if (isStyleRule(rule)) {
        let matches = false
        try {
          matches = el.matches(rule.selectorText)
        } catch {
          matches = false
        }
        if (matches) return { rule, path, sheet }
        continue
      }
      let importedSheet = null
      try {
        importedSheet = rule.styleSheet
      } catch {
        importedSheet = null
      }
      if (importedSheet !== null && typeof importedSheet === 'object') {
        let importedRules
        try {
          importedRules = importedSheet.cssRules
        } catch {
          skippedSheets += 1
          continue
        }
        const condition = mediaText(rule)
        const found = findInRules(importedRules, condition === '' ? path : path.concat(condition), depth + 1, importedSheet)
        if (found !== null) return found
        if (ruleScanLimitReached) return null
        continue
      }
      let children
      try {
        children = rule.cssRules
      } catch {
        continue
      }
      const condition = mediaText(rule)
      const found = findInRules(children, condition === '' ? path : path.concat(condition), depth + 1, sheet)
      if (found !== null) return found
      if (ruleScanLimitReached) return null
    }
    return null
  }

  let match = null
  if (target === 'rule') {
    const sheets = []
    for (const sheet of Array.from(document.styleSheets ?? [])) sheets.push(sheet)
    for (const sheet of Array.from(document.adoptedStyleSheets ?? [])) sheets.push(sheet)
    for (const sheet of sheets) {
      let rules = null
      try {
        rules = sheet.cssRules
      } catch {
        skippedSheets += 1
        continue
      }
      const found = findInRules(rules, [], 0, sheet)
      if (found !== null) {
        match = { rule: found.rule, rulePath: found.path, sheet: found.sheet }
        break
      }
      if (ruleScanLimitReached) break
    }
    if (match === null) {
      return {
        ok: false,
        code: ruleScanLimitReached ? 'RULE_SCAN_LIMIT' : 'NO_MATCHING_RULE',
        ...(skippedSheets > 0 ? { unreadableSheets: skippedSheets } : {}),
      }
    }
  }

  const styleTarget = target === 'rule' ? match.rule.style : el.style
  const applied = []
  const computed = []
  for (const decl of declarations) {
    const name = decl.name
    const value = decl.value
    const priority = decl.important === true ? 'important' : ''
    const previousValue = clip(styleTarget.getPropertyValue(name), 2000)
    const previousPriority = styleTarget.getPropertyPriority(name) === 'important' ? 'important' : ''
    if (value === '') styleTarget.removeProperty(name)
    else styleTarget.setProperty(name, value, priority)
    const resulting = clip(String(styleTarget.getPropertyValue(name)), 2000)
    const resultingPriority = styleTarget.getPropertyPriority(name) === 'important' ? 'important' : ''
    applied.push({
      name,
      previous: previousValue,
      previousPriority,
      value: resulting,
      priority: resultingPriority,
    })
    let computedValue = ''
    try {
      computedValue = clip(String(getComputedStyle(el).getPropertyValue(name) ?? ''), 512)
    } catch {
      computedValue = ''
    }
    computed.push({ name, value: computedValue })
  }

  const result = {
    ok: true,
    target,
    selector,
    tagName: String(el.tagName ?? '').toLowerCase(),
    applied,
    computed,
  }
  if (target === 'rule' && match !== null) {
    result.rule = {
      selectorText: clip(String(match.rule.selectorText ?? ''), 512),
      media: match.rulePath.slice(0, 8),
      sheet: clipSheet(match.sheet),
    }
    if (skippedSheets > 0) result.rule.unreadableSheets = skippedSheets
  }
  return result
}

/**
 * Set or remove one attribute on one element. Runs inside the page through
 * chrome.scripting.executeScript; keep it self-contained. The optional
 * documentToken works as in pageApplyStyles.
 */
export function pageApplyAttribute(args, documentToken) {
  const clip = (value, max) => {
    const text = typeof value === 'string' ? value : String(value ?? '')
    return text.length > max ? text.slice(0, max) : text
  }
  if (args === null || typeof args !== 'object') return { ok: false, code: 'BAD_ARGUMENTS' }
  if (typeof documentToken === 'string'
    && (!Array.isArray(globalThis.__dshElementEditDocumentTokens) || !globalThis.__dshElementEditDocumentTokens.includes(documentToken))) {
    return { ok: false, code: 'DOCUMENT_CHANGED' }
  }
  const selector = String(args.selector ?? '')
  if (selector === '' || selector.length > 1000) return { ok: false, code: 'INVALID_SELECTOR' }
  const name = String(args.name ?? '')
  if (!/^[A-Za-z_:][A-Za-z0-9_.:-]{0,127}$/.test(name)) return { ok: false, code: 'INVALID_NAME' }
  if (/^on/iu.test(name)) return { ok: false, code: 'EVENT_HANDLER_ATTRIBUTE_BLOCKED' }
  const normalizedName = name.toLowerCase()
  if (normalizedName === 'srcdoc') return { ok: false, code: 'SRCDOC_ATTRIBUTE_BLOCKED' }
  const remove = args.remove === true
  const value = typeof args.value === 'string' ? args.value : ''
  if (!remove && value.length > 4096) return { ok: false, code: 'VALUE_TOO_LARGE' }
  if (!remove && normalizedName === 'http-equiv'
    && value.replace(/[\u0000-\u0020]+/gu, '').toLowerCase() === 'refresh') {
    return { ok: false, code: 'META_REFRESH_BLOCKED' }
  }
  const urlAttributes = [
    'href', 'src', 'srcset', 'imagesrcset', 'action', 'formaction', 'xlink:href', 'poster', 'data', 'cite',
    'background', 'codebase', 'longdesc', 'manifest', 'archive', 'classid', 'profile', 'ping', 'attributionsrc',
  ]
  const multiUrlAttributes = ['srcset', 'imagesrcset', 'archive', 'ping', 'attributionsrc']
  if (!remove && urlAttributes.includes(normalizedName)) {
    const normalized = value.replace(/[\u0000-\u0020]+/gu, '').toLowerCase()
    const unsafe = multiUrlAttributes.includes(normalizedName)
      ? normalized.includes('javascript:') || normalized.includes('vbscript:') || normalized.includes('data:')
      : normalized.startsWith('javascript:') || normalized.startsWith('vbscript:') || normalized.startsWith('data:')
    if (unsafe) return { ok: false, code: 'UNSAFE_URL_VALUE' }
  }

  let el
  try {
    el = document.querySelector(selector)
  } catch {
    return { ok: false, code: 'INVALID_SELECTOR' }
  }
  if (!el) return { ok: false, code: 'NO_MATCH' }
  if (!remove && normalizedName === 'content') {
    const httpEquiv = String(el.getAttribute('http-equiv') ?? '')
    if (httpEquiv.replace(/[\u0000-\u0020]+/gu, '').toLowerCase() === 'refresh') {
      return { ok: false, code: 'META_REFRESH_BLOCKED' }
    }
  }

  const had = el.hasAttribute(name)
  const previous = had ? String(el.getAttribute(name)) : null
  if (remove) {
    if (had) el.removeAttribute(name)
    return {
      ok: true,
      selector,
      name,
      removed: had,
      previous: previous === null ? null : clip(previous, 4096),
      value: null,
    }
  }
  el.setAttribute(name, value)
  return {
    ok: true,
    selector,
    name,
    removed: false,
    previous: previous === null ? null : clip(previous, 4096),
    value: clip(String(el.getAttribute(name)), 4096),
  }
}
