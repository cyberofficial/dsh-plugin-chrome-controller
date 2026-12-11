// Frame execution-context resolution helpers.
//
// A Chrome extension frame id (webNavigation/scripting) is not the same as a
// CDP frame id or an execution-context id. To reach one frame over the
// debugger, the resolver stamps the target document with an attribute through a
// CSP-safe content script, then asks every execution context of the tab (and of
// its attached child sessions) whether its document carries that stamp and its
// URL is the requested frame's URL. This module holds the pure parts: stamps,
// probe expressions, context choice, and the resolver errors.

/** Prefix of the document attribute used to identify the target frame. */
export const FRAME_STAMP_PREFIX = 'data-dsh-frame-'

/** A fresh, hard-to-guess stamp value for one resolution attempt. */
export function createFrameStamp() {
  const crypto = globalThis.crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/** The full attribute name for one stamp. */
export function frameStampAttribute(stamp) {
  return FRAME_STAMP_PREFIX + String(stamp).replace(/[^A-Za-z0-9-]/gu, '')
}

/** Injected into the target frame: set the stamp attribute and report success. */
export function frameStampPayload(attribute) {
  if (typeof attribute !== 'string' || attribute === '') return false
  const root = document.documentElement
  if (root === null) return false
  root.setAttribute(attribute, '1')
  return true
}

/** Injected into the target frame: remove the stamp attribute. */
export function frameUnstampPayload(attribute) {
  try { document.documentElement?.removeAttribute(attribute) } catch {}
  return true
}

/**
 * Expression that reports whether this context's document carries the stamp,
 * plus its own URL. The URL is part of the probe because the stamp attribute is
 * ordinary page-visible DOM. In production the probe itself runs from an
 * isolated world, where page script cannot forge the attribute lookup or the
 * location; a page could still copy a stamp into another same-origin document
 * whose URL is identical, which is indistinguishable at the DOM level. The
 * action never leaves the origin checked for the requested frame, so that
 * residual stays within the caller-approved origin. Cross-origin documents
 * cannot copy the attribute.
 */
export function frameProbeExpression(attribute) {
  const encoded = JSON.stringify(attribute)
  return '(() => {'
    + ' const root = document.documentElement;'
    + ' return { stamp: root ? root.getAttribute(' + encoded + ') === "1" : false, href: location.href };'
    + ' })()'
}

/** Expression that counts the selector matches in the frame document. */
export function frameSelectorCountExpression(selector) {
  return 'document.querySelectorAll(' + JSON.stringify(selector) + ').length'
}

/** Expression that resolves one selector in the resolved frame context. */
export function frameSelectorExpression(selector) {
  return 'document.querySelector(' + JSON.stringify(selector) + ')'
}

/** Strip a URL fragment and normalize for probe comparison, or undefined. */
function normalizeFrameUrl(value) {
  if (typeof value !== 'string' || value === '') return undefined
  try {
    const url = new URL(value)
    url.hash = ''
    return url.href
  } catch {
    return value
  }
}

/**
 * Whether one probe result names the requested frame: it must carry the stamp
 * and its own URL must match the frame's current URL. An unknown or empty
 * expected URL cannot bind identity, so it fails closed rather than accepting
 * any stamped document.
 */
export function frameProbeMatches(probe, expectedUrl) {
  if (probe?.stamp !== true) return false
  const expected = normalizeFrameUrl(expectedUrl)
  if (expected === undefined) return false
  return normalizeFrameUrl(probe.href) === expected
}

/**
 * Choose the execution context whose document carries the stamp. Contexts and
 * matches are parallel arrays. ProbeFrameContexts filters to the page main
 * world in production, so matched contexts are main-world there; the isDefault
 * preference keeps this helper deterministic for any supplied matched list.
 * @param {object[]} contexts
 * @param {boolean[]} matched
 * @returns {object | undefined}
 */
export function chooseFrameContext(contexts, matched) {
  const choices = []
  for (let index = 0; index < contexts.length; index++) {
    const context = contexts[index]
    if (matched[index] !== true || typeof context?.uniqueId !== 'string') continue
    choices.push(context)
  }
  if (choices.length === 0) return undefined
  return choices.find(context => context.auxData?.isDefault === true) ?? choices[0]
}

/** The error for a frame whose execution context could not be reached. */
export function frameContextError() {
  return 'The selected frame could not be reached for evaluation. Call dsh_browser_frames again and retry; a frame without a live debugger document or with a mismatched URL fails closed.'
}

/** The error for a frame that navigated while its context was being resolved. */
export function frameNavigatedError() {
  return 'The selected frame navigated during the call, so nothing was sent. Call dsh_browser_frames again, inspect the new document, and retry.'
}

/** The error for more than one document carrying the frame stamp. */
export function frameAmbiguousError() {
  return 'The selected frame could not be identified uniquely because more than one document carried its stamp, so nothing was sent. Reload the page, list frames again, and retry.'
}
