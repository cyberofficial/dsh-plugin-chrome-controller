/**
 * Page-side query and pagination for dsh_browser_find.
 *
 * The page function is exported as source so tests can execute it against a
 * fake DOM without a browser. The background worker builds the expression with
 * JSON-embedded values; it never interpolates caller strings raw.
 */

const MAX_TEXT = 300
const MAX_HREF = 2_048
const MAX_ROLE = 64

export const FIND_QUERY_PAGE_FUNCTION = `function (query, strategy, keyword, offset, limit) {
  let matches
  if (strategy === 'xpath') {
    const result = document.evaluate(query, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    matches = []
    for (let i = 0; i < result.snapshotLength; i++) {
      const node = result.snapshotItem(i)
      if (node instanceof Element) matches.push(node)
    }
  } else {
    matches = Array.from(document.querySelectorAll(query))
  }
  const filtered = keyword === null ? matches : matches.filter(element => {
    const text = (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim()
    const label = element.getAttribute('aria-label') || ''
    return (text + ' ' + label).toLowerCase().includes(keyword)
  })
  const pageMatches = filtered.slice(offset, offset + limit)
  const candidates = pageMatches.map((element, pageIndex) => {
    const index = offset + pageIndex
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    const visible = style.display !== 'none' && style.visibility !== 'hidden'
      && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
      && element.getClientRects().length > 0
    const inViewport = visible && rect.right > 0 && rect.bottom > 0
      && rect.left < window.innerWidth && rect.top < window.innerHeight
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const hit = inViewport ? document.elementFromPoint(x, y) : null
    const href = element instanceof HTMLAnchorElement || element instanceof HTMLAreaElement
      ? element.href : element.getAttribute('href')
    const text = (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim()
    return {
      index,
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role')?.slice(0, ${MAX_ROLE}) ?? null,
      text: text.slice(0, ${MAX_TEXT}),
      href: typeof href === 'string' ? href.slice(0, ${MAX_HREF}) : null,
      ariaLabel: element.getAttribute('aria-label')?.slice(0, ${MAX_TEXT}) ?? null,
      visible,
      inViewport,
      enabled: element.disabled !== true && !element.matches(':disabled')
        && element.getAttribute('aria-disabled')?.toLowerCase() !== 'true',
      bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      center: { x, y },
      centerHit: hit === element || (hit !== null && element.contains(hit)),
    }
  })
  const hasMore = filtered.length > offset + candidates.length
  return {
    strategy,
    page: Math.floor(offset / limit) + 1,
    pageSize: limit,
    matchCount: filtered.length,
    hasMore,
    nextPage: hasMore ? Math.floor(offset / limit) + 2 : null,
    truncated: hasMore,
    candidates,
  }
}`

/** Build the page expression used by page.find query mode. */
export function buildFindQueryExpression({ query, strategy, keyword, page, limit }) {
  const offset = (page - 1) * limit
  const keywordLiteral = JSON.stringify(keyword === undefined ? null : keyword.trim().toLowerCase())
  return '(' + FIND_QUERY_PAGE_FUNCTION + ')('
    + JSON.stringify(query) + ','
    + JSON.stringify(strategy) + ','
    + keywordLiteral + ','
    + String(offset) + ','
    + String(limit) + ')'
}
