/**
 * Self-contained MAIN-world page payloads for the spreadsheet boundary-resize
 * tool. frameGoogleSheetsResizePayload runs in the top-level Google Sheets
 * frame; frameWorkbookResizePayload runs in the Excel Online editor iframe.
 * All page-derived values are untrusted and must be fenced before display.
 */

export function frameGoogleSheetsResizePayload(action, arg) {
  const googleSheets = window === window.top && location.origin === 'https://docs.google.com'
    && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(location.pathname)
  if (!googleSheets) {
    return { recognized: false, error: 'The Google Sheets editor is unavailable in the top-level frame' }
  }
  const readRect = element => {
    if (element === null || element === undefined || element.isConnected !== true
      || typeof element.getBoundingClientRect !== 'function') return null
    let bounds
    try {
      bounds = element.getBoundingClientRect()
    } catch {
      return null
    }
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
      || bounds.width <= 0 || bounds.height <= 0) return null
    try {
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null
    } catch {}
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }
  const elementVisible = element => {
    if (element === null || element === undefined || element.isConnected !== true) return false
    try {
      const style = getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
    } catch {
      return true
    }
  }
  const readDirection = () => {
    try {
      if (String(document.documentElement?.dir || '').toLowerCase() === 'rtl') return 'rtl'
      if (document.body && getComputedStyle(document.body).direction === 'rtl') return 'rtl'
      if (document.documentElement && getComputedStyle(document.documentElement).direction === 'rtl') return 'rtl'
    } catch {}
    return 'ltr'
  }
  const anyActive = () => Array.from(document.querySelectorAll('.resizer.resizer-active')).some(elementVisible)
  // Google Sheets prefixes header backgrounds with the active sheet's numeric
  // ID (Sheet1 is 0-; other sheets use IDs such as 398155162-). Find the
  // visible active-sheet bands by suffix instead of assuming the first sheet.
  const findHeaderBand = suffix => {
    let candidates = []
    try {
      candidates = Array.from(document.querySelectorAll('[id$="' + suffix + '"]'))
    } catch {
      candidates = []
    }
    for (const element of candidates) {
      try {
        if (typeof element?.id === 'string' && element.id.includes('-selected-')) continue
      } catch {}
      const rect = readRect(element)
      if (rect !== null) return rect
    }
    return null
  }

  if (action === 'context') {
    return {
      recognized: true,
      provider: 'google-sheets',
      columnHeader: findHeaderBand('-column-headers-background'),
      rowHeader: findHeaderBand('-row-headers-background'),
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      direction: readDirection(),
    }
  }
  if (action === 'overlay') {
    const wanted = arg === 'vertical' || arg === 'horizontal' ? arg : null
    const active = anyActive()
    let wrappers = []
    try {
      wrappers = Array.from(document.querySelectorAll('.resizer.resizer-hover'))
    } catch {}
    const orientations = wanted === null
      ? [['vertical', '.resizer-vertical-container'], ['horizontal', '.resizer-horizontal-container']]
      : [[wanted, wanted === 'vertical' ? '.resizer-vertical-container' : '.resizer-horizontal-container']]
    for (const wrapper of wrappers) {
      for (const [orientation, selector] of orientations) {
        const container = wrapper.querySelector(selector)
        const rect = readRect(container)
        if (rect === null) continue
        return {
          recognized: true,
          orientation,
          rect,
          centerX: rect.x + rect.width / 2,
          centerY: rect.y + rect.height / 2,
          active,
        }
      }
    }
    return { recognized: true, orientation: null, rect: null, centerX: null, centerY: null, active }
  }
  if (action === 'activity') {
    return { recognized: true, active: anyActive() }
  }
  return { error: 'Unknown Google Sheets resize inspection action' }
}

export function frameWorkbookResizePayload(action, arg) {
  const readRect = element => {
    if (element === null || element === undefined || element.isConnected !== true
      || typeof element.getBoundingClientRect !== 'function') return null
    let bounds
    try {
      bounds = element.getBoundingClientRect()
    } catch {
      return null
    }
    if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)
      || bounds.width <= 0 || bounds.height <= 0) return null
    try {
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null
    } catch {}
    return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
  }
  const readDirection = () => {
    try {
      if (String(document.documentElement?.dir || '').toLowerCase() === 'rtl') return 'rtl'
      if (document.body && getComputedStyle(document.body).direction === 'rtl') return 'rtl'
      if (document.documentElement && getComputedStyle(document.documentElement).direction === 'rtl') return 'rtl'
    } catch {}
    return 'ltr'
  }
  if (action === 'context') {
    const columnHeaders = document.getElementById('m_excelWebRenderer_ewaCtl_columnHeadersDiv')
    const rowHeaders = document.getElementById('m_excelWebRenderer_ewaCtl_rowHeadersDiv')
    const sheetContent = document.getElementById('m_excelWebRenderer_ewaCtl_sheetContentDiv')
    return {
      recognized: columnHeaders !== null && columnHeaders !== undefined
        && rowHeaders !== null && rowHeaders !== undefined,
      provider: 'excel-online',
      columnHeaders: readRect(columnHeaders),
      rowHeaders: readRect(rowHeaders),
      sheetContent: readRect(sheetContent),
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      direction: readDirection(),
    }
  }
  if (action === 'cursor') {
    const x = typeof arg?.x === 'number' ? arg.x : Number.NaN
    const y = typeof arg?.y === 'number' ? arg.y : Number.NaN
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { error: 'Resize cursor probe requires numeric coordinates' }
    }
    const element = document.elementFromPoint(x, y)
    if (element === null || element === undefined) {
      return { recognized: true, cursor: null, styleCursor: null, computedCursor: null, tag: null, className: null }
    }
    const styleCursor = typeof element.style?.cursor === 'string' ? element.style.cursor : ''
    let computedCursor = ''
    try {
      computedCursor = getComputedStyle(element).cursor || ''
    } catch {}
    const cursor = styleCursor !== '' && styleCursor !== 'auto' && styleCursor !== 'unset'
      ? styleCursor
      : computedCursor
    return {
      recognized: true,
      cursor: typeof cursor === 'string' && cursor !== '' ? cursor : null,
      styleCursor: styleCursor !== '' ? styleCursor : null,
      computedCursor: computedCursor !== '' ? computedCursor : null,
      tag: typeof element.tagName === 'string' ? element.tagName : null,
      className: typeof element.className === 'string' ? element.className : null,
    }
  }
  if (action === 'activity') {
    const overlay = document.getElementById('ewa-rszrbg')
      ?? (typeof document.querySelector === 'function' ? document.querySelector('.ewa-resizerbackground') : null)
    let active = false
    if (overlay !== null && overlay !== undefined) {
      try {
        const style = getComputedStyle(overlay)
        active = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
          && overlay.getClientRects().length > 0
      } catch {
        active = true
      }
    }
    return { recognized: true, active }
  }
  return { error: 'Unknown Excel resize inspection action' }
}
