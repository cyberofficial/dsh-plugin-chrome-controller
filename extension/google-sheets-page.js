/**
 * Self-contained page payload for the Google Sheets tool. Injected into the
 * MAIN world by chrome.scripting.executeScript, so it must not reference any
 * module-scope values. All page-derived text returned here is untrusted and
 * must be fenced before reaching the model.
 */
export async function frameGoogleSheetsPayload(action, arg) {
  const googleSheets = window === window.top && location.origin === 'https://docs.google.com'
    && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(location.pathname)
  const nameBox = document.getElementById('t-name-box')
  const formulaEditor = document.querySelector('#t-formula-bar-input .cell-input')
  const formulaBar = document.getElementById('t-formula-bar-input')
  const isVisible = element => {
    if (element === null || !element.isConnected || element.getClientRects().length === 0) return false
    const style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
  }
  const readState = () => {
    const active = document.activeElement
    const activeTabs = document.querySelectorAll('.docs-sheet-active-tab .docs-sheet-tab-name')
    const activeSheetName = activeTabs.length === 1
      ? (activeTabs[0].textContent || '').trim() || null
      : null
    const dialog = [...document.querySelectorAll('[role="alertdialog"], .modal-dialog, .appsElementsKeyboardShortcutsDialogRoot')].find(isVisible)
    const dialogText = dialog ? (dialog.textContent || '').trim().slice(0, 300) : null
    const nameBoxValue = nameBox instanceof HTMLInputElement ? nameBox.value : null
    const nameBoxReady = nameBox instanceof HTMLInputElement && nameBox.isConnected
      && isVisible(nameBox) && nameBox.disabled !== true && nameBox.readOnly !== true
      && nameBox.getAttribute('aria-disabled') !== 'true'
    const nameBoxFocused = nameBox !== null && active === nameBox
    const formulaFocused = formulaEditor !== null && active !== null
      && (active === formulaEditor || formulaEditor.contains(active))
    const formulaText = formulaEditor === null
      ? null
      : String(formulaEditor.textContent ?? '').replace(/^\uFEFF+/u, '')
    const idleSheetsGrid = active !== null && active.id === 'waffle-rich-text-editor'
      && active.offsetWidth === 0 && active.textContent.trim() === ''
    const activeEditable = active !== null && active !== nameBox && (
      active.isContentEditable === true
      || active instanceof HTMLTextAreaElement
      || active.getAttribute?.('role') === 'textbox'
    )
    const editing = formulaFocused || (activeEditable && !idleSheetsGrid)
      || (active !== null && active.id === 'waffle-rich-text-editor' && !idleSheetsGrid)
    const activeElementId = active !== null && typeof active.id === 'string'
      && /^[A-Za-z_][A-Za-z0-9_:.-]{0,95}$/u.test(active.id) ? active.id : null
    const activeElementTag = active !== null && typeof active.localName === 'string' ? active.localName : null
    return {
      provider: 'google-sheets',
      recognized: googleSheets && nameBox instanceof HTMLInputElement && activeSheetName !== null,
      url: location.href,
      title: document.title,
      activeSheetName,
      activeSheetTabCount: activeTabs.length,
      nameBox: nameBoxValue,
      nameBoxReady,
      nameBoxFocused,
      formulaPresent: formulaEditor !== null,
      formulaFocused,
      formulaText,
      editing,
      editGuard: editing ? (formulaFocused ? 'formula-bar-focus' : 'editable-control-focus') : null,
      documentFocused: document.hasFocus(),
      activeElementId,
      activeElementTag,
      dialogVisible: dialogText !== null,
      dialogText,
    }
  }

  let state = readState()
  if (!['state', 'locate-name-box', 'blur', 'arm-copy', 'read-copy', 'clear-copy',
    'arm-clipboard', 'read-clipboard-probe', 'clear-clipboard-probe', 'fetch-csv', 'probe'].includes(action)) {
    return state
  }
  if (action === 'blur') {
    if (nameBox instanceof HTMLInputElement) nameBox.blur()
    return readState()
  }
  if (action === 'locate-name-box') {
    if (!state.recognized) return { ...state, error: 'No Google Sheets spreadsheet was found in this frame' }
    if (!(nameBox instanceof HTMLInputElement) || !state.nameBoxReady) {
      return { ...state, error: 'The Google Sheets name box is unavailable' }
    }
    const bounds = nameBox.getBoundingClientRect()
    const x = bounds.left + bounds.width / 2
    const y = bounds.top + bounds.height / 2
    const obscured = document.elementFromPoint(x, y) !== nameBox
    return { ...state, nameBoxPoint: { x, y }, nameBoxObscured: obscured }
  }
  if (action === 'arm-copy') {
    if (window.__dshGoogleSheetsCopyHandler) {
      window.removeEventListener('copy', window.__dshGoogleSheetsCopyHandler, false)
      window.__dshGoogleSheetsCopyHandler = null
    }
    window.__dshGoogleSheetsCopyProbe = { captured: false, text: null, types: [] }
    window.__dshGoogleSheetsCopyHandler = event => {
      const clipboardData = event.clipboardData
      if (!clipboardData) return
      let text = ''
      try { text = clipboardData.getData('text/plain') } catch {}
      window.__dshGoogleSheetsCopyProbe = {
        captured: true,
        text: typeof text === 'string' ? text : '',
        types: Array.from(clipboardData.types || []).slice(0, 12),
      }
    }
    window.addEventListener('copy', window.__dshGoogleSheetsCopyHandler, false)
    return { armed: true }
  }
  if (action === 'read-copy') {
    const probe = window.__dshGoogleSheetsCopyProbe
    return {
      armed: typeof window.__dshGoogleSheetsCopyHandler === 'function',
      captured: probe?.captured === true,
      text: typeof probe?.text === 'string' ? probe.text : null,
      types: Array.isArray(probe?.types) ? probe.types : [],
    }
  }
  if (action === 'clear-copy') {
    if (window.__dshGoogleSheetsCopyHandler) {
      window.removeEventListener('copy', window.__dshGoogleSheetsCopyHandler, false)
      window.__dshGoogleSheetsCopyHandler = null
    }
    window.__dshGoogleSheetsCopyProbe = null
    return { cleared: true }
  }
  if (action === 'arm-clipboard') {
    if (window.__dshGoogleSheetsClipboardHandler) {
      for (const type of ['copy', 'cut', 'paste']) {
        window.removeEventListener(type, window.__dshGoogleSheetsClipboardHandler, false)
      }
      window.__dshGoogleSheetsClipboardHandler = null
    }
    if (window.__dshGoogleSheetsClipboardGuard) {
      window.removeEventListener('paste', window.__dshGoogleSheetsClipboardGuard, true)
      window.__dshGoogleSheetsClipboardGuard = null
    }
    window.__dshGoogleSheetsClipboardProbe = { events: [] }
    window.__dshGoogleSheetsClipboardHandler = event => {
      const clipboardData = event.clipboardData
      let text = ''
      try { text = clipboardData ? clipboardData.getData('text/plain') : '' } catch {}
      let types = []
      try {
        types = Array.from(new Set([
          ...(clipboardData?.types ? Array.from(clipboardData.types) : []),
          ...(clipboardData?.items ? Array.from(clipboardData.items).map(item => item.type) : []),
        ])).filter(type => typeof type === 'string' && type !== '').slice(0, 40)
      } catch {}
      const events = window.__dshGoogleSheetsClipboardProbe.events
      events.push({
        type: String(event.type || ''),
        types,
        textLength: typeof text === 'string' ? text.length : 0,
        fileCount: clipboardData?.files?.length ?? 0,
        defaultPrevented: event.defaultPrevented === true,
      })
      if (events.length > 12) events.shift()
    }
    for (const type of ['copy', 'cut', 'paste']) {
      window.addEventListener(type, window.__dshGoogleSheetsClipboardHandler, false)
    }
    if (arg === true) {
      // Block an entirely empty paste in the capture phase, before Google's
      // editor handler runs. Google falls back to its hidden textarea, which is
      // pre-filled with a single space, and would otherwise insert that space.
      // Only types + items + files + text all empty counts as empty, so blank
      // Google copies carrying internal formats and image/file pastes still work.
      window.__dshGoogleSheetsClipboardGuard = event => {
        if (event.type !== 'paste') return
        const clipboardData = event.clipboardData
        let text = ''
        let types = []
        try {
          text = clipboardData ? clipboardData.getData('text/plain') : ''
          types = Array.from(new Set([
            ...(clipboardData?.types ? Array.from(clipboardData.types) : []),
            ...(clipboardData?.items ? Array.from(clipboardData.items).map(item => item.type) : []),
          ])).filter(type => typeof type === 'string' && type !== '')
        } catch {}
        if (typeof text !== 'string') text = ''
        const files = clipboardData?.files?.length ?? 0
        if (types.length !== 0 || files !== 0 || text.length !== 0) return
        event.preventDefault()
        event.stopImmediatePropagation()
        const events = window.__dshGoogleSheetsClipboardProbe?.events
        if (Array.isArray(events)) {
          events.push({
            type: 'paste',
            types: [],
            textLength: 0,
            fileCount: 0,
            defaultPrevented: event.defaultPrevented === true,
          })
          if (events.length > 12) events.shift()
        }
      }
      window.addEventListener('paste', window.__dshGoogleSheetsClipboardGuard, true)
    }
    return { armed: true }
  }
  if (action === 'read-clipboard-probe') {
    const probe = window.__dshGoogleSheetsClipboardProbe
    return {
      armed: typeof window.__dshGoogleSheetsClipboardHandler === 'function',
      events: Array.isArray(probe?.events)
        ? probe.events.map(event => ({
          type: typeof event.type === 'string' ? event.type : '',
          types: Array.isArray(event.types) ? event.types.filter(type => typeof type === 'string').slice(0, 40) : [],
          textLength: Number.isFinite(event.textLength) ? Math.max(0, Math.trunc(event.textLength)) : 0,
          fileCount: Number.isFinite(event.fileCount) ? Math.max(0, Math.trunc(event.fileCount)) : 0,
          defaultPrevented: event.defaultPrevented === true,
        }))
        : [],
    }
  }
  if (action === 'clear-clipboard-probe') {
    if (window.__dshGoogleSheetsClipboardGuard) {
      window.removeEventListener('paste', window.__dshGoogleSheetsClipboardGuard, true)
      window.__dshGoogleSheetsClipboardGuard = null
    }
    if (window.__dshGoogleSheetsClipboardHandler) {
      for (const type of ['copy', 'cut', 'paste']) {
        window.removeEventListener(type, window.__dshGoogleSheetsClipboardHandler, false)
      }
      window.__dshGoogleSheetsClipboardHandler = null
    }
    window.__dshGoogleSheetsClipboardProbe = null
    return { cleared: true }
  }
  if (action === 'fetch-csv') {
    const idMatch = /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)\/edit\/?$/u.exec(location.pathname)
    if (!idMatch) return { error: 'The Google Sheets spreadsheet ID is unavailable' }
    if (!state.recognized || typeof state.activeSheetName !== 'string' || state.activeSheetName === '') {
      return { error: 'The active Google Sheets sheet name is unavailable' }
    }
    try {
      const url = '/spreadsheets/d/' + idMatch[1] + '/gviz/tq?tqx=out:csv&headers=0&sheet='
        + encodeURIComponent(state.activeSheetName)
      const response = await fetch(url, { credentials: 'include', cache: 'no-store' })
      if (!response.ok) return { error: 'Google Sheets CSV export returned HTTP ' + String(response.status) }
      const contentType = response.headers.get('content-type') || ''
      if (/text\/html/iu.test(contentType)) return { error: 'Google Sheets CSV export returned an HTML page instead of data' }
      const text = await response.text()
      return { sheetName: state.activeSheetName, status: response.status, contentType, text }
    } catch {
      return { error: 'Google Sheets CSV export could not be fetched' }
    }
  }
  if (action === 'probe') {
    return {
      ...state,
      selectors: {
        nameBox: nameBox instanceof HTMLInputElement,
        nameBoxReady: state.nameBoxReady,
        formulaBar: formulaBar !== null,
        formulaEditor: formulaEditor !== null,
        formulaEditorEditable: formulaEditor !== null && formulaEditor.isContentEditable === true,
        gridCanvas: document.querySelector('#waffle-grid-container canvas, canvas') !== null,
        sheetTabs: document.querySelectorAll('.docs-sheet-tab').length,
        activeSheetTab: state.activeSheetTabCount === 1,
      },
      copyEventSupported: typeof ClipboardEvent === 'function',
      spreadsheetId: /^\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]+)\/edit\/?$/u.exec(location.pathname)?.[1] ?? null,
    }
  }
  return state
}
