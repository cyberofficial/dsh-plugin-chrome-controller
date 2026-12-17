/**
 * Read-only element inspection for dsh_browser_inspect.
 *
 * The module takes a small CDP transport so the DOM/CSS request sequence,
 * result caps, masking, and cleanup can be tested without Chrome. It works on
 * the main document only and never sends a mutation command.
 */

import { sanitizeInspectionText } from './evaluation-sanitize.js'

export const MAX_INSPECT_SELECTOR_CHARS = 1_000
export const MAX_INSPECT_CHARS = 30_000
export const DEFAULT_INSPECT_CHARS = 20_000
export const MIN_INSPECT_CHARS = 1_024
export const MAX_INSPECT_COMPUTED = 40
export const MAX_INSPECT_ATTRIBUTES = 100
export const MAX_INSPECT_INLINE_DECLARATIONS = 100
export const MAX_INSPECT_RULES = 40
export const MAX_INSPECT_DECLARATIONS_PER_RULE = 40
export const MAX_INSPECT_SELECTORS_PER_RULE = 10
export const MAX_INSPECT_MEDIA_PER_RULE = 5
export const MAX_INSPECT_VALUE_CHARS = 1_000
export const MAX_INSPECT_NAME_CHARS = 128
export const MAX_INSPECT_PATH_DEPTH = 32
export const MAX_INSPECT_PATH_NODES = 20_000
export const MAX_INSPECT_PATH_ATTRIBUTE_ITEMS = 400
export const MAX_INSPECT_PATH_CHARS = 1_000

export const DEFAULT_INSPECT_COMPUTED = Object.freeze([
  'display', 'position', 'visibility', 'opacity', 'overflow', 'z-index', 'box-sizing',
  'width', 'height', 'margin', 'padding', 'border', 'color', 'background-color',
  'font-family', 'font-size', 'font-weight', 'line-height', 'text-align', 'text-overflow',
  'white-space', 'transform', 'flex', 'grid', 'gap',
])

const PROPERTY_NAME_PATTERN = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/u

/** Validate an optional caller computed-property list; undefined means defaults. */
export function normalizeInspectComputed(computed) {
  if (computed === undefined) return [...DEFAULT_INSPECT_COMPUTED]
  if (!Array.isArray(computed) || computed.length > MAX_INSPECT_COMPUTED) {
    throw new Error('computed must be an array of at most ' + String(MAX_INSPECT_COMPUTED) + ' CSS property names')
  }
  const properties = []
  const seen = new Set()
  for (const entry of computed) {
    if (typeof entry !== 'string' || entry.length > 100 || !PROPERTY_NAME_PATTERN.test(entry)) {
      throw new Error('computed must contain valid CSS property names')
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      properties.push(entry)
    }
  }
  return properties.length === 0 ? [...DEFAULT_INSPECT_COMPUTED] : properties
}

function requireSelector(selector) {
  if (typeof selector !== 'string' || selector.trim() === '' || selector.length > MAX_INSPECT_SELECTOR_CHARS) {
    throw new Error('selector must be a non-empty CSS selector of at most ' + String(MAX_INSPECT_SELECTOR_CHARS) + ' characters')
  }
  return selector
}

function capName(value) {
  const capped = maskAndCap(value, MAX_INSPECT_NAME_CHARS)
  return {
    name: capped.value,
    ...(capped.masked ? { nameMasked: true } : {}),
    ...(capped.elided ? { nameElided: true } : {}),
    ...(capped.truncated ? { nameTruncated: true } : {}),
  }
}

export function maskAndCap(value, maxChars = MAX_INSPECT_VALUE_CHARS) {
  const raw = String(value ?? '')
  let text
  let masked = false
  let elided = false
  if (/data:/iu.test(raw)) {
    // A page-controlled data URL is replaced wholesale at any length. Its
    // metadata can hide secrets behind any delimiter, quote style, or a
    // valid-looking MIME subtype, so no part of the value is shown.
    return {
      value: '[data URL elided, ' + String(raw.length) + ' chars]',
      elided: true,
      ...(raw.length > maxChars ? { truncated: true } : {}),
    }
  } else if (raw.length > 1_024) {
    // Detect long base64 runs even after an ordinary prefix. Only a bounded
    // probe is scanned; the payload itself is discarded rather than sliced.
    const probe = raw.slice(0, Math.min(raw.length, maxChars + 1_024))
    const run = /[A-Za-z0-9+/_-]{1024,}/u.exec(probe)
    const queryPrefix = run === null ? '' : raw.slice(0, run.index + 1)
    if (run !== null && run.index < maxChars && !/[?&]/u.test(queryPrefix)) {
      const before = sanitizeInspectionText(raw.slice(0, run.index))
      text = before.text + '…[base64 run elided]'
      masked = before.masked
      elided = true
    } else {
      const sanitized = sanitizeInspectionText(raw.slice(0, maxChars))
      text = sanitized.text
      masked = sanitized.masked
      elided = sanitized.elided
    }
  } else {
    const sanitized = sanitizeInspectionText(raw)
    text = sanitized.text
    masked = sanitized.masked
    elided = sanitized.elided
  }
  const truncated = raw.length > maxChars || text.length > maxChars
  if (text.length > maxChars) text = text.slice(0, maxChars)
  return {
    value: text,
    ...(masked ? { masked: true } : {}),
    ...(elided ? { elided: true } : {}),
    ...(truncated ? { truncated: true } : {}),
  }
}

function pathAttributes(attributes) {
  let id
  let className
  let capped = false
  if (!Array.isArray(attributes)) return { id, className, capped }
  const limit = Math.min(attributes.length, MAX_INSPECT_PATH_ATTRIBUTE_ITEMS)
  for (let index = 0; index + 1 < limit; index += 2) {
    const name = String(attributes[index] ?? '')
    if (name === 'id') id = String(attributes[index + 1] ?? '')
    else if (name === 'class') className = String(attributes[index + 1] ?? '')
    if (id !== undefined && className !== undefined) break
  }
  if (attributes.length > MAX_INSPECT_PATH_ATTRIBUTE_ITEMS && (id === undefined || className === undefined)) capped = true
  return { id, className, capped }
}

function pathPart(tag, attributes, truncated) {
  const local = /^[a-z][a-z0-9-]*$/iu.test(tag) ? tag.toLowerCase() : 'node'
  const path = pathAttributes(attributes)
  if (path.capped) truncated.domPath = true
  let part = local
  let masked = false
  let elided = false
  const id = path.id
  if (id !== undefined && id !== '') {
    const value = maskAndCap(id, 64)
    part += '#' + value.value.replace(/\s+/gu, '_')
    if (value.truncated) truncated.domPath = true
    if (value.masked) masked = true
    if (value.elided) elided = true
  }
  const classes = (path.className ?? '').split(/\s+/u).filter(Boolean).slice(0, 8)
  for (const className of classes) {
    const value = maskAndCap(className, 64)
    part += '.' + value.value
    if (value.truncated) truncated.domPath = true
    if (value.masked) masked = true
    if (value.elided) elided = true
  }
  return { value: part, masked, elided }
}

function rectFromQuad(quad) {
  if (!Array.isArray(quad) || quad.length < 8 || quad.length % 2 !== 0) return null
  const xs = []
  const ys = []
  for (let index = 0; index < quad.length; index += 2) {
    if (!Number.isFinite(quad[index]) || !Number.isFinite(quad[index + 1])) return null
    xs.push(quad[index])
    ys.push(quad[index + 1])
  }
  const x = Math.min(...xs)
  const y = Math.min(...ys)
  return {
    x,
    y,
    width: Math.max(...xs) - x,
    height: Math.max(...ys) - y,
  }
}

function boxFromModel(model) {
  if (model === null || typeof model !== 'object') return null
  const quads = {}
  const rects = {}
  for (const name of ['content', 'padding', 'border', 'margin']) {
    const quad = Array.isArray(model[name]) ? model[name] : null
    quads[name] = quad
    rects[name] = rectFromQuad(quad)
  }
  return {
    ...(Number.isFinite(model.width) ? { width: model.width } : {}),
    ...(Number.isFinite(model.height) ? { height: model.height } : {}),
    quads,
    rects,
  }
}

function declarationsFromStyle(style, truncated, limit) {
  const properties = Array.isArray(style?.cssProperties) ? style.cssProperties : []
  if (properties.length > limit) truncated.inlineStyle = true
  return properties.slice(0, limit).map(property => {
    const name = capName(property?.name)
    const value = maskAndCap(property?.value)
    if (value.truncated) truncated.values = true
    return {
      ...name,
      ...value,
      ...(property?.important === true ? { important: true } : {}),
      ...(property?.disabled === true ? { disabled: true } : {}),
    }
  })
}

function initializeTruncated() {
  return {
    domPath: false,
    attributes: false,
    inlineStyle: false,
    computed: false,
    matchedRules: false,
    declarations: false,
    selectors: false,
    media: false,
    values: false,
    selector: false,
    tag: false,
    total: false,
  }
}

async function describeNode(send, nodeId) {
  const described = await send('DOM.describeNode', { nodeId, depth: 0 })
  const node = described?.node
  if (node === null || typeof node !== 'object') {
    throw new Error('The element is no longer attached to the document or the page navigated')
  }
  return node
}

function inspectNodeKey(node) {
  if (Number.isSafeInteger(node?.backendNodeId)) return 'b:' + String(node.backendNodeId)
  if (Number.isSafeInteger(node?.nodeId)) return 'n:' + String(node.nodeId)
  return null
}

/** Build the path from the same bounded document tree used for resolution. */
function buildDomPathFromDocument(root, targetNode, truncated) {
  const targetKey = inspectNodeKey(targetNode)
  if (targetKey === null) {
    truncated.domPath = true
    return { path: null, reason: 'The element has no stable document identity', masked: false, elided: false }
  }
  const parents = new Map()
  const queue = [{ node: root, parentKey: null }]
  let foundKey = null
  for (let index = 0; index < queue.length && index < MAX_INSPECT_PATH_NODES; index++) {
    const entry = queue[index]
    const key = inspectNodeKey(entry.node)
    if (key === null || parents.has(key)) continue
    parents.set(key, entry)
    if (key === targetKey) {
      foundKey = key
      break
    }
    const children = Array.isArray(entry.node?.children) ? entry.node.children : []
    const shadowRoots = Array.isArray(entry.node?.shadowRoots) ? entry.node.shadowRoots : []
    for (const child of children) {
      if (queue.length >= MAX_INSPECT_PATH_NODES) break
      queue.push({ node: child, parentKey: key })
    }
    for (const child of shadowRoots) {
      if (queue.length >= MAX_INSPECT_PATH_NODES) break
      queue.push({ node: child, parentKey: key })
    }
  }
  if (foundKey === null) {
    truncated.domPath = true
    return {
      path: null,
      reason: 'The element was not found within the bounded document read; it may be deeper than the path limit or its document changed',
      masked: false,
      elided: false,
    }
  }

  const parts = []
  let masked = false
  let elided = false
  let currentKey = foundKey
  while (currentKey !== null) {
    const entry = parents.get(currentKey)
    const node = entry?.node
    const nodeName = typeof node?.nodeName === 'string' ? node.nodeName : ''
    if (nodeName === '#document' || nodeName === '#document-fragment') {
      const path = parts.reverse().join(' > ')
      if (path.length > MAX_INSPECT_PATH_CHARS) {
        truncated.domPath = true
        return {
          path: null,
          reason: 'The DOM path exceeds ' + String(MAX_INSPECT_PATH_CHARS) + ' characters',
          masked,
          elided,
        }
      }
      return { path, reason: null, masked, elided }
    }
    if (parts.length >= MAX_INSPECT_PATH_DEPTH) {
      truncated.domPath = true
      return {
        path: null,
        reason: 'The element is deeper than the ' + String(MAX_INSPECT_PATH_DEPTH) + '-level DOM path limit',
        masked,
        elided,
      }
    }
    const local = typeof node?.localName === 'string' && node.localName !== ''
      ? node.localName
      : nodeName.toLowerCase()
    const part = pathPart(local, Array.isArray(node?.attributes) ? node.attributes : [], truncated)
    parts.push(part.value)
    if (part.masked) masked = true
    if (part.elided) elided = true
    currentKey = entry?.parentKey ?? null
  }
  truncated.domPath = true
  return { path: null, reason: 'The ancestor chain does not reach a document', masked, elided }
}

function matchEntry(match, truncated) {
  const rule = match?.rule
  if (rule === null || typeof rule !== 'object') return null
  const origin = typeof rule.origin === 'string' && rule.origin !== '' ? rule.origin : 'unknown'
  const selectorList = rule.selectorList !== null && typeof rule.selectorList === 'object'
    ? rule.selectorList
    : {}
  const selectorText = maskAndCap(selectorList.text ?? '')
  if (selectorText.truncated) truncated.values = true
  const selectorValues = Array.isArray(selectorList.selectors) ? selectorList.selectors : []
  const matchingIndices = Array.isArray(match.matchingSelectors) ? match.matchingSelectors : []
  const matchedTexts = []
  let masked = selectorText.masked === true || selectorText.elided === true
  for (const index of matchingIndices) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= selectorValues.length) continue
    if (matchedTexts.length >= MAX_INSPECT_SELECTORS_PER_RULE) {
      truncated.selectors = true
      break
    }
    const selector = maskAndCap(selectorValues[index]?.text ?? '')
    if (selector.masked === true || selector.elided === true) masked = true
    if (selector.truncated) truncated.values = true
    matchedTexts.push(selector.value)
  }
  if (matchingIndices.length > MAX_INSPECT_SELECTORS_PER_RULE) truncated.selectors = true

  const media = []
  const rawMedia = Array.isArray(rule.media) ? rule.media : []
  if (rawMedia.length > MAX_INSPECT_MEDIA_PER_RULE) truncated.media = true
  for (const entry of rawMedia.slice(0, MAX_INSPECT_MEDIA_PER_RULE)) {
    const text = maskAndCap(entry?.text ?? '')
    if (text.masked === true || text.elided === true) masked = true
    if (text.truncated) truncated.values = true
    media.push(text.value)
  }

  const rawProperties = Array.isArray(rule.style?.cssProperties) ? rule.style.cssProperties : []
  if (rawProperties.length > MAX_INSPECT_DECLARATIONS_PER_RULE) truncated.declarations = true
  const declarations = rawProperties.slice(0, MAX_INSPECT_DECLARATIONS_PER_RULE).map(property => {
    const name = capName(property?.name)
    const value = maskAndCap(property?.value)
    if (value.masked === true || value.elided === true) masked = true
    if (name.nameMasked === true || name.nameElided === true) masked = true
    if (value.truncated) truncated.values = true
    return {
      ...name,
      ...value,
      ...(property?.important === true ? { important: true } : {}),
    }
  })
  return {
    origin,
    selectorText: selectorText.value,
    ...(matchingIndices.length > 0 ? { matchingSelectors: matchedTexts } : {}),
    ...(media.length > 0 ? { media } : {}),
    declarations,
    ...(masked ? { masked: true } : {}),
  }
}

/** Set totalChars to the exact serialized length, including totalChars itself. */
function settleInspectTotalChars(result) {
  let totalChars = 0
  for (let pass = 0; pass < 8; pass++) {
    result.totalChars = totalChars
    const length = JSON.stringify(result).length
    if (length === totalChars) return length
    totalChars = length
  }
  result.totalChars = totalChars
  return totalChars
}

/**
 * Fit the result into the caller's character budget. Collections are trimmed
 * with a binary search, rather than one serialization per removed item. If
 * non-collection fields dominate, the path and box are dropped and the echoed
 * selector is shortened with an explicit flag. The returned result never
 * exceeds the limit, and totalChars is its exact serialized length.
 */
export function fitInspectResult(result, maxChars) {
  const limit = Math.max(64, maxChars)
  result.truncated = result.truncated !== null && typeof result.truncated === 'object'
    ? result.truncated
    : {}
  const fits = () => settleInspectTotalChars(result) <= limit
  if (fits()) return result
  result.truncated.total = true

  const trimCollection = (key, flag) => {
    const values = result[key]
    if (!Array.isArray(values) || values.length === 0 || fits()) return
    const originalLength = values.length
    result.truncated[flag] = true
    let low = 0
    let high = originalLength
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      values.length = middle
      if (fits()) low = middle
      else high = middle - 1
    }
    values.length = low
  }

  trimCollection('matchedRules', 'matchedRules')
  trimCollection('attributes', 'attributes')
  trimCollection('inlineStyle', 'inlineStyle')
  trimCollection('computed', 'computed')

  if (!fits() && result.domPath !== null) {
    result.domPath = null
    result.domPathReason = 'The DOM path was dropped to keep the result within the character limit'
    result.truncated.domPath = true
  }
  if (!fits() && result.box !== null) {
    result.box = null
    result.boxReason = 'The box was dropped to keep the result within the character limit'
  }

  const trimString = (key, flag) => {
    if (typeof result[key] !== 'string' || result[key].length === 0 || fits()) return
    const original = result[key]
    result.truncated[flag] = true
    let low = 0
    let high = original.length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      result[key] = original.slice(0, middle)
      if (fits()) low = middle
      else high = middle - 1
    }
    result[key] = original.slice(0, low)
  }
  trimString('selector', 'selector')
  trimString('tag', 'tag')
  if (!fits()) {
    // The public tool's minimum leaves ample room for the required fields. If
    // a caller supplies an even smaller internal budget, fail closed instead
    // of returning a payload that exceeds it.
    throw new Error('The inspection result cannot fit within maxChars; raise maxChars')
  }
  return result
}

/**
 * Resolve one selector and inspect its element through read-only DOM and CSS
 * commands. tabId is included before fitting so totalChars and maxChars cover
 * the exact worker reply, not a smaller intermediate payload.
 */
export async function inspectElement({ send, selector, computed, includeRules = true, maxChars = DEFAULT_INSPECT_CHARS, tabId }) {
  requireSelector(selector)
  const properties = normalizeInspectComputed(computed)
  const resultLimit = Number.isSafeInteger(maxChars) && maxChars > 0
    ? Math.min(maxChars, MAX_INSPECT_CHARS)
    : DEFAULT_INSPECT_CHARS
  const truncated = initializeTruncated()

  const document = await send('DOM.getDocument', { depth: MAX_INSPECT_PATH_DEPTH, pierce: true })
  const rootNodeId = document?.root?.nodeId
  if (!Number.isSafeInteger(rootNodeId) || rootNodeId <= 0) {
    throw new Error('The page document is unavailable')
  }
  let nodeId
  try {
    const found = await send('DOM.querySelector', { nodeId: rootNodeId, selector })
    nodeId = found?.nodeId
  } catch {
    throw new Error('The CSS selector is invalid')
  }
  if (!Number.isSafeInteger(nodeId) || nodeId <= 0) {
    throw new Error('The CSS selector did not match an element in the main document')
  }

  let node
  try {
    node = await describeNode(send, nodeId)
  } catch {
    throw new Error('The element is no longer attached to the document or the page navigated')
  }
  const rawAttributes = (await send('DOM.getAttributes', { nodeId }))?.attributes
  const attributePairs = Array.isArray(rawAttributes) ? rawAttributes : []
  const attributes = []
  for (let index = 0; index + 1 < attributePairs.length; index += 2) {
    if (attributes.length >= MAX_INSPECT_ATTRIBUTES) {
      truncated.attributes = true
      break
    }
    const name = capName(attributePairs[index])
    const value = maskAndCap(attributePairs[index + 1])
    if (value.truncated) truncated.values = true
    attributes.push({
      ...name,
      ...value,
    })
  }
  if (attributePairs.length / 2 > MAX_INSPECT_ATTRIBUTES) truncated.attributes = true

  let box = null
  let boxReason
  try {
    const model = (await send('DOM.getBoxModel', { nodeId }))?.model
    box = boxFromModel(model)
    if (box === null) boxReason = 'The element returned no layout box'
  } catch {
    box = null
    boxReason = 'The element has no layout box or is no longer attached'
  }

  const path = buildDomPathFromDocument(document.root, node, truncated)
  const tagSource = typeof node.localName === 'string' && node.localName !== ''
    ? node.localName
    : String(node.nodeName ?? 'node').toLowerCase()
  const inspectedTag = maskAndCap(tagSource, MAX_INSPECT_NAME_CHARS)
  const tag = inspectedTag.value
  if (inspectedTag.truncated) truncated.tag = true

  let inlineStyle = []
  let computedStyle = []
  let matchedRules
  let cssEnableAttempted = false
  try {
    cssEnableAttempted = true
    await send('CSS.enable', {})
    const computedResponse = await send('CSS.getComputedStyleForNode', { nodeId })
    const computedMap = new Map()
    for (const entry of Array.isArray(computedResponse?.computedStyle) ? computedResponse.computedStyle : []) {
      if (typeof entry?.name === 'string') computedMap.set(entry.name, entry.value)
    }
    for (const property of properties) {
      if (!computedMap.has(property)) continue
      const value = maskAndCap(computedMap.get(property))
      if (value.truncated) truncated.values = true
      computedStyle.push({ name: property, ...value })
    }

    const inlineResponse = await send('CSS.getInlineStylesForNode', { nodeId })
    inlineStyle = declarationsFromStyle(inlineResponse?.inlineStyle, truncated, MAX_INSPECT_INLINE_DECLARATIONS)

    if (includeRules) {
      const rulesResponse = await send('CSS.getMatchedStylesForNode', { nodeId })
      const rawMatches = Array.isArray(rulesResponse?.matchedCSSRules) ? rulesResponse.matchedCSSRules : []
      if (rawMatches.length > MAX_INSPECT_RULES) truncated.matchedRules = true
      matchedRules = []
      for (const match of rawMatches.slice(0, MAX_INSPECT_RULES)) {
        const entry = matchEntry(match, truncated)
        if (entry !== null) matchedRules.push(entry)
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error('Chrome CSS inspection is unavailable: ' + message.slice(0, 200))
  } finally {
    if (cssEnableAttempted) {
      try { await send('CSS.disable', {}) } catch {}
    }
  }

  const result = {
    ...(tabId === undefined ? {} : { tabId }),
    selector,
    tag,
    ...(inspectedTag.masked ? { tagMasked: true } : {}),
    ...(inspectedTag.elided ? { tagElided: true } : {}),
    domPath: path.path,
    ...(path.reason === null ? {} : { domPathReason: path.reason }),
    ...(path.masked ? { domPathMasked: true } : {}),
    ...(path.elided ? { domPathElided: true } : {}),
    attributes,
    box,
    ...(boxReason === undefined ? {} : { boxReason }),
    inlineStyle,
    computed: computedStyle,
    ...(includeRules ? { matchedRules } : {}),
    truncated,
    totalChars: 0,
  }
  return fitInspectResult(result, resultLimit)
}
