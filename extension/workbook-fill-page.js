/**
 * Self-contained MAIN-world page payloads for the spreadsheet fill-handle tool.
 * frameGoogleSheetsFillPayload runs in the top-level Google Sheets frame;
 * frameWorkbookFillPayload runs in the Excel Online editor iframe.
 * All page-derived values are untrusted and must be fenced before display.
 */

export function frameGoogleSheetsFillPayload(action, arg) {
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
  const centerOf = rect => rect === null ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const readDirection = () => {
    try {
      if (String(document.documentElement?.dir || '').toLowerCase() === 'rtl') return 'rtl'
      if (document.body && getComputedStyle(document.body).direction === 'rtl') return 'rtl'
      if (document.documentElement && getComputedStyle(document.documentElement).direction === 'rtl') return 'rtl'
    } catch {}
    return 'ltr'
  }
  const describeHit = (element, cover) => {
    if (element === null || element === undefined) return null
    const className = typeof element.className === 'string' ? element.className : ''
    let cursor = typeof element.style?.cursor === 'string' ? element.style.cursor : ''
    try {
      const computed = getComputedStyle(element).cursor
      if (computed) cursor = computed
    } catch {}
    return {
      tag: typeof element.tagName === 'string' ? element.tagName : null,
      className,
      cursor: cursor || null,
      isHandle: element === cover || className.split(/\s+/u).includes('autofill-cover'),
    }
  }

  if (action === 'handle') {
    const cover = document.querySelector('.autofill-cover')
    const visual = document.querySelector('.autofill-handle')
    const coverRect = readRect(cover)
    const visualRect = readRect(visual)
    const center = centerOf(coverRect)
    let hit = null
    if (center !== null) {
      const element = document.elementFromPoint(center.x, center.y)
      hit = describeHit(element, cover)
    }
    return {
      recognized: true,
      provider: 'google-sheets',
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      direction: readDirection(),
      cover: coverRect,
      visual: visualRect,
      center,
      hit,
    }
  }
  if (action === 'sheet-tab') {
    const wanted = typeof arg?.sheetName === 'string' ? arg.sheetName : ''
    const tabs = Array.from(document.querySelectorAll('.docs-sheet-tab')).map(tab => {
      const label = tab.querySelector('.docs-sheet-tab-name')
      const name = label === null ? null : String(label.textContent ?? '').trim()
      const rect = readRect(tab)
      const center = centerOf(rect)
      let hit = false
      if (center !== null) {
        const element = document.elementFromPoint(center.x, center.y)
        hit = element !== null && element !== undefined
          && (element === tab || (typeof tab.contains === 'function' && tab.contains(element)))
      }
      return { name, rect, center, hit, active: tab.classList?.contains('docs-sheet-active-tab') === true }
    }).filter(tab => tab.name !== null && tab.rect !== null)
    return {
      recognized: true,
      provider: 'google-sheets',
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      tabs,
      match: tabs.find(tab => tab.name === wanted) ?? null,
    }
  }
  return { error: 'Unknown Google Sheets fill inspection action' }
}

export function frameWorkbookFillPayload(action, arg) {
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
  const centerOf = rect => rect === null ? null : { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  const readDirection = () => {
    try {
      if (String(document.documentElement?.dir || '').toLowerCase() === 'rtl') return 'rtl'
      if (document.body && getComputedStyle(document.body).direction === 'rtl') return 'rtl'
      if (document.documentElement && getComputedStyle(document.documentElement).direction === 'rtl') return 'rtl'
    } catch {}
    return 'ltr'
  }
  const readActiveSheetName = () => {
    const selected = document.querySelector('[aria-label^="Worksheet "][aria-selected="true"]')
    if (selected !== null && selected !== undefined) {
      const label = selected.getAttribute('aria-label')
      if (typeof label === 'string' && label.startsWith('Worksheet ')) {
        const name = label.slice('Worksheet '.length).trim()
        if (name !== '') return name
      }
    }
    try {
      const input = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
      const name = JSON.parse(input?.value ?? '{}')?.ActiveSheetName
      if (typeof name === 'string' && name !== '') return name
    } catch {}
    return null
  }
  const describeHit = (element, handle) => {
    if (element === null || element === undefined) return null
    const className = typeof element.className === 'string' ? element.className : ''
    let cursor = typeof element.style?.cursor === 'string' ? element.style.cursor : ''
    try {
      const computed = getComputedStyle(element).cursor
      if (computed) cursor = computed
    } catch {}
    return {
      tag: typeof element.tagName === 'string' ? element.tagName : null,
      className,
      cursor: cursor || null,
      isHandle: element === handle
        || className.split(/\s+/u).includes('ewr-selection-fillhandle-after-fluent'),
    }
  }
  // Fluent UI keeps hidden popup templates in the DOM at the page origin and
  // portals live menus under layers whose own computed visibility is hidden
  // while the menu overrides it to visible. CSS visibility is inherited but a
  // descendant can override it, so the element's own visibility (checked by
  // readRect) is authoritative; only ancestor display:none and opacity:0 hide
  // the whole subtree. React also positions the callout a frame or two after
  // showing it, so popup coordinates must come only from a rendered chain.
  const ancestorRendered = element => {
    if (element === null || element === undefined) return false
    let current = element
    for (let depth = 0; current !== null && current !== undefined && depth < 12; depth++) {
      let style
      try {
        style = getComputedStyle(current)
      } catch {
        return false
      }
      if (!style || style.display === 'none' || Number(style.opacity) === 0) return false
      current = current.parentElement
    }
    return true
  }
  const readPopupRect = element => {
    if (!ancestorRendered(element)) return null
    return readRect(element)
  }
  const popupHitTest = (element, point) => {
    if (element === null || element === undefined || point === null || point === undefined) return false
    const hit = document.elementFromPoint(point.x, point.y)
    return hit === element
      || (hit !== null && hit !== undefined && typeof element.contains === 'function' && element.contains(hit))
  }

  if (action === 'handle') {
    const handle = document.querySelector('.ewr-selection-fillhandle-after-fluent')
    const rect = readRect(handle)
    const center = centerOf(rect)
    let hit = null
    if (center !== null) {
      const element = document.elementFromPoint(center.x, center.y)
      hit = describeHit(element, handle)
    }
    return {
      recognized: true,
      provider: 'excel-online',
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      direction: readDirection(),
      activeSheetName: readActiveSheetName(),
      handle: rect,
      center,
      hit,
    }
  }
  if (action === 'popup') {
    const button = document.querySelector('#DragRecoveryUI-Floatie')
    const buttonRect = readPopupRect(button)
    const buttonCenter = centerOf(buttonRect)
    const menu = document.querySelector('#Floatie-DragRecoveryUI-FloatieDropdown')
    const items = []
    if (menu !== null && menu !== undefined && ancestorRendered(menu)) {
      for (const element of menu.querySelectorAll('[role="menuitem"]')) {
        const rect = readPopupRect(element)
        const label = String(element.textContent ?? '').trim().replace(/\s+/gu, ' ')
        if (rect === null || label === '') continue
        const center = centerOf(rect)
        items.push({ label, rect, center, hit: popupHitTest(element, center) })
      }
    }
    const menuRendered = menu !== null && menu !== undefined && ancestorRendered(menu)
    return {
      recognized: true,
      provider: 'excel-online',
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      button: buttonRect,
      buttonCenter,
      buttonHit: popupHitTest(button, buttonCenter),
      menuOpen: menuRendered && items.length > 0,
      items,
    }
  }
  if (action === 'sheet-tab') {
    const wanted = typeof arg?.sheetName === 'string' ? arg.sheetName : ''
    const anchors = Array.from(document.querySelectorAll('[aria-label^="Worksheet "]')).map(element => {
      const label = element.getAttribute('aria-label') || ''
      const name = label.slice('Worksheet '.length).trim()
      const rect = readRect(element)
      const center = centerOf(rect)
      let hit = false
      if (center !== null) {
        const atPoint = document.elementFromPoint(center.x, center.y)
        hit = atPoint !== null && atPoint !== undefined
          && (atPoint === element || (typeof element.contains === 'function' && element.contains(atPoint)))
      }
      return { name, rect, center, hit, active: element.getAttribute('aria-selected') === 'true' }
    }).filter(tab => tab.name !== '' && tab.rect !== null)
    return {
      recognized: true,
      provider: 'excel-online',
      viewport: { width: Number(window.innerWidth), height: Number(window.innerHeight) },
      tabs: anchors,
      match: anchors.find(tab => tab.name === wanted) ?? null,
    }
  }
  return { error: 'Unknown Excel fill inspection action' }
}
