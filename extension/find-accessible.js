/**
 * Accessible-name and role lookup for dsh_browser_find.
 *
 * This is a separate module so the filtering, truncation, mapping, and selector
 * verification can be tested with a fake CDP transport. It uses the browser's
 * accessibility tree, not the page-side note-target name helper.
 */

export const MAX_FIND_AX_NODES = 20_000
export const MAX_FIND_AX_MATCHES = 200
export const MAX_FIND_ROLE_CHARS = 64
export const MAX_FIND_NAME_CHARS = 2_000
export const MAX_FIND_ACCESSIBLE_NAME_CHARS = 300
export const MAX_FIND_SELECTOR_CHARS = 1_000

// AX roles that never represent an element the caller can target. Filtering
// these before DOM mapping keeps text runs and the root document from consuming
// the caller's limit or inflating matchCount.
const NON_ELEMENT_AX_ROLES = new Set([
  'inlinetextbox', 'linebreak', 'none', 'presentation', 'rootwebarea', 'statictext',
])

/** Lowercase and trim a requested or computed accessibility role. */
export function normalizeAccessibleRole(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/** Collapse whitespace and lowercase for accessible-name substring matching. */
export function normalizeAccessibleName(value) {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().toLowerCase() : ''
}

/** True when a live AX node matches the requested role and/or name. */
export function matchAccessibleNode(node, { role, name }) {
  if (node === null || typeof node !== 'object' || node.ignored === true) return false
  if (!Number.isSafeInteger(node.backendDOMNodeId)) return false
  const nodeRole = normalizeAccessibleRole(node.role?.value)
  if (NON_ELEMENT_AX_ROLES.has(nodeRole)) return false
  if (role !== undefined && nodeRole !== role) return false
  if (name !== undefined && !normalizeAccessibleName(node.name?.value).includes(name)) return false
  return true
}

/** Read a boolean AX property by name. Chrome may report true as a boolean or "true". */
export function accessibleProperty(node, property) {
  const entry = Array.isArray(node.properties)
    ? node.properties.find(item => item?.name === property)
    : undefined
  const value = entry?.value?.value
  return value === true || value === 'true'
}

/**
 * Descriptor evaluated inside the page for one resolved AX node. It only
 * returns page-derived display data; role and accessible name come from the AX
 * tree, and the selector is verified through CDP DOM before it is returned.
 */
const DESCRIPTOR_FUNCTION = `function () {
  const rect = this.getBoundingClientRect()
  const style = getComputedStyle(this)
  const visible = style.display !== 'none' && style.visibility !== 'hidden'
    && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
    && this.getClientRects().length > 0
  const inViewport = visible && rect.right > 0 && rect.bottom > 0
    && rect.left < window.innerWidth && rect.top < window.innerHeight
  const x = rect.left + rect.width / 2
  const y = rect.top + rect.height / 2
  const hit = inViewport ? document.elementFromPoint(x, y) : null
  const href = this instanceof HTMLAnchorElement || this instanceof HTMLAreaElement
    ? this.href : this.getAttribute('href')
  const text = (this.innerText || this.textContent || '').replace(/\\s+/g, ' ').trim()
  const escape = CSS.escape
  const unique = selector => document.querySelectorAll(selector).length === 1
  let selector = null
  const id = this.getAttribute('id')
  if (id !== null && id !== '') {
    const candidate = '#' + escape(id)
    if (unique(candidate)) selector = candidate
  }
  if (selector === null) {
    const parts = []
    let node = this
    while (node !== null && node.nodeType === 1 && parts.length < 20) {
      const parent = node.parentElement
      if (parent === null) break
      let part = node.tagName.toLowerCase()
      const sameTag = Array.from(parent.children).filter(child => child.tagName === node.tagName)
      if (sameTag.length > 1) part += ':nth-of-type(' + String(sameTag.indexOf(node) + 1) + ')'
      parts.unshift(part)
      const candidate = parts.join(' > ')
      if (unique(candidate)) { selector = candidate; break }
      node = parent
    }
  }
  if (typeof selector === 'string' && selector.length > ${MAX_FIND_SELECTOR_CHARS}) selector = null
  return {
    tag: this.tagName.toLowerCase(),
    role: this.getAttribute('role')?.slice(0, ${MAX_FIND_ROLE_CHARS}) ?? null,
    ariaLabel: this.getAttribute('aria-label')?.slice(0, ${MAX_FIND_ACCESSIBLE_NAME_CHARS}) ?? null,
    text: text.slice(0, ${MAX_FIND_ACCESSIBLE_NAME_CHARS}),
    href: typeof href === 'string' ? href.slice(0, 2048) : null,
    visible,
    inViewport,
    enabled: this.disabled !== true && !this.matches(':disabled')
      && this.getAttribute('aria-disabled')?.toLowerCase() !== 'true',
    editable: this.isContentEditable === true
      || ((this.tagName === 'INPUT' || this.tagName === 'TEXTAREA')
        && this.disabled !== true && this.readOnly !== true),
    bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    center: { x, y },
    centerHit: hit === this || (hit !== null && this.contains(hit)),
    selector,
  }
}`

function cap(value, maxChars) {
  return typeof value === 'string' ? value.slice(0, maxChars) : null
}

async function verifySelector(send, rootNodeId, selector, backendDOMNodeId) {
  let result
  try {
    result = await send('DOM.querySelectorAll', { nodeId: rootNodeId, selector })
  } catch {
    return false
  }
  if (!Array.isArray(result?.nodeIds) || result.nodeIds.length !== 1) return false
  try {
    const described = await send('DOM.describeNode', { nodeId: result.nodeIds[0] })
    return described?.node?.backendNodeId === backendDOMNodeId
  } catch {
    return false
  }
}

/**
 * Locate visible accessibility-tree nodes by role and/or accessible name.
 * `send` is a CDP transport function: (method, params) => Promise<result>.
 */
export async function findAccessibleLocator({ send, rootNodeId, role, name, keyword, page = 1, limit = 20 }) {
  const pageSize = Number.isInteger(limit) && limit > 0 ? limit : 20
  const pageNumber = Number.isInteger(page) && page > 0 ? page : 1
  const roleFilter = role === undefined ? undefined : normalizeAccessibleRole(role)
  const nameFilter = name === undefined ? undefined : normalizeAccessibleName(name)
  const keywordFilter = keyword === undefined ? undefined : normalizeAccessibleName(keyword)
  if (roleFilter === '') throw new Error('role must be a non-empty accessibility role')
  if (nameFilter === '') throw new Error('name must be non-empty when supplied')
  if (keywordFilter === '') throw new Error('keyword must be non-empty when supplied')

  await send('Accessibility.enable')
  try {
    const tree = await send('Accessibility.getFullAXTree')
    const nodes = Array.isArray(tree?.nodes) ? tree.nodes : []
    const matches = []
    let truncatedBy
    let considered = 0
    for (const node of nodes) {
      considered += 1
      if (considered > MAX_FIND_AX_NODES) {
        truncatedBy = 'ax-nodes'
        break
      }
      if (matchAccessibleNode(node, { role: roleFilter, name: nameFilter })) {
        if (matches.length >= MAX_FIND_AX_MATCHES) {
          truncatedBy = 'ax-matches'
          break
        }
        matches.push(node)
      }
    }

    // Map first, then apply the caller's limit. Text runs, root nodes, and
    // invisible elements must not consume limit slots ahead of a real control.
    const visibleMatches = []
    let mappingFailed = false
    for (const node of matches) {
      let objectId
      try {
        const resolved = await send('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId })
        objectId = resolved?.object?.objectId
      } catch {
        mappingFailed = true
        continue
      }
      if (typeof objectId !== 'string' || objectId === '') {
        mappingFailed = true
        continue
      }
      let descriptor
      try {
        const response = await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: DESCRIPTOR_FUNCTION,
          returnByValue: true,
        })
        descriptor = response?.result?.value
      } catch {
        mappingFailed = true
      } finally {
        await send('Runtime.releaseObject', { objectId }).catch(() => {})
      }
      if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) continue
      if (typeof descriptor.tag !== 'string' || descriptor.visible !== true) continue
      visibleMatches.push({ node, descriptor })
    }

    if (mappingFailed && truncatedBy === undefined) truncatedBy = 'mapping'

    const filtered = keywordFilter === undefined
      ? visibleMatches
      : visibleMatches.filter(({ node, descriptor }) => {
          const haystack = [
            normalizeAccessibleName(descriptor.text),
            normalizeAccessibleName(descriptor.ariaLabel),
            normalizeAccessibleName(node.name?.value),
          ].join(' ')
          return haystack.includes(keywordFilter)
        })
    const offset = (pageNumber - 1) * pageSize
    const pageMatches = filtered.slice(offset, offset + pageSize)
    const knownMore = filtered.length > offset + pageMatches.length
    const capMayHideMore = (truncatedBy === 'ax-matches' || truncatedBy === 'ax-nodes' || truncatedBy === 'mapping')
      && pageMatches.length === pageSize
    const hasMore = knownMore || capMayHideMore
    if (hasMore && truncatedBy === undefined) truncatedBy = 'page'

    const candidates = []
    for (const [pageIndex, { node, descriptor }] of pageMatches.entries()) {
      const index = offset + pageIndex
      let uniqueSelector = null
      let selectorReason = 'unavailable'
      if (typeof descriptor.selector === 'string' && descriptor.selector !== '') {
        if (await verifySelector(send, rootNodeId, descriptor.selector, node.backendDOMNodeId)) {
          uniqueSelector = descriptor.selector
          selectorReason = null
        } else {
          selectorReason = 'not-unique-or-unverified'
        }
      }
      const { selector, ...display } = descriptor
      candidates.push({
        ...display,
        index,
        text: cap(display.text, MAX_FIND_ACCESSIBLE_NAME_CHARS),
        computedRole: typeof node.role?.value === 'string' ? node.role.value : null,
        accessibleName: cap(node.name?.value, MAX_FIND_ACCESSIBLE_NAME_CHARS),
        focusable: accessibleProperty(node, 'focusable'),
        editable: typeof display.editable === 'boolean' ? display.editable : accessibleProperty(node, 'editable'),
        uniqueSelector,
        selectorReason,
      })
    }

    return {
      mode: 'locator',
      page: pageNumber,
      pageSize,
      matchCount: filtered.length,
      hasMore,
      nextPage: hasMore ? pageNumber + 1 : null,
      truncated: truncatedBy !== undefined,
      ...(truncatedBy === undefined ? {} : { truncatedBy }),
      candidates,
    }
  } finally {
    await send('Accessibility.disable').catch(() => {})
  }
}
