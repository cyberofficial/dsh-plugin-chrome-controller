const statusNode = document.querySelector('#status')
const notesFeedback = document.querySelector('#notes-feedback')
const connectButton = document.querySelector('#connect')
const disconnectButton = document.querySelector('#disconnect')
const settingsButton = document.querySelector('#settings')
const noteModeButton = document.querySelector('#note-mode')
const pageNotesButton = document.querySelector('#page-notes')
const allNotesButton = document.querySelector('#all-notes')
const poiFeedback = document.querySelector('#poi-feedback')
const poiModeButton = document.querySelector('#poi-mode')
const pagePoisButton = document.querySelector('#page-pois')
const allPoisButton = document.querySelector('#all-pois')
const recoveryTransport = document.querySelector('#recovery-transport')
const recoveryActiveCount = document.querySelector('#recovery-active')
const recoveryPendingCount = document.querySelector('#recovery-pending')
const recoveryTotalCount = document.querySelector('#recovery-total')
const recoveryRetryButton = document.querySelector('#recovery-retry')
const recoveryResetButton = document.querySelector('#recovery-reset')
const recoveryRestartButton = document.querySelector('#recovery-restart')
const recoveryFeedback = document.querySelector('#recovery-feedback')
const recoveryLastRestartAt = document.querySelector('#recovery-last-restart-at')
const recoveryNextRestart = document.querySelector('#recovery-next-restart')
const LAST_RESTART_KEY = 'dshBrowserLastRestart'

recoveryRestartButton.addEventListener('click', () => {
  try {
    setRecoveryFeedback('Restarting extension...', 'info')
    try { chrome.storage?.local?.set?.({ [LAST_RESTART_KEY]: { at: Date.now(), reason: 'manual' } })?.catch?.(() => {}) } catch {}
    chrome.runtime.reload()
  } catch (error) {
    setRecoveryFeedback('Restart failed: ' + errorMessage(error) + '. Open chrome://extensions and click Reload.', 'error')
  }
})

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      const error = chrome.runtime.lastError
      if (error !== undefined) reject(new Error(error.message))
      else resolve(response)
    })
  })
}

function showStatus(text, connectedState = false, state = connectedState ? 'connected' : 'idle') {
  statusNode.textContent = text
  statusNode.dataset.state = state
  connectButton.hidden = connectedState
  disconnectButton.hidden = !connectedState
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function connectionText(connected, transport) {
  if (connected !== true) return 'Not connected'
  if (transport === 'websocket') return 'Connected via WebSocket'
  if (transport === 'poll') return 'Connected via polling'
  return 'Connected to DSH Web'
}

function transportText(connected, transport) {
  if (connected !== true) return 'Transport: none'
  if (transport === 'websocket') return 'Transport: WebSocket'
  if (transport === 'poll') return 'Transport: polling'
  return 'Transport: unknown'
}

let activeTabId
let recoveryBusy = false
let recoveryAvailable = false
let currentConnection = { connected: false, transport: undefined }
let watchdogState = null

function countValue(value) {
  if (Number.isInteger(value)) return value
  if (Array.isArray(value)) return value.length
  return undefined
}

function setRecoveryFeedback(text, state = 'info') {
  if (typeof text !== 'string' || text === '') {
    recoveryFeedback.textContent = ''
    recoveryFeedback.hidden = true
    delete recoveryFeedback.dataset.state
    return
  }
  recoveryFeedback.textContent = text
  recoveryFeedback.dataset.state = state
  recoveryFeedback.hidden = false
}

function clearRecoveryCounts() {
  recoveryActiveCount.textContent = '—'
  recoveryPendingCount.textContent = '—'
  recoveryTotalCount.textContent = '—'
}

function formatIdleCountdown(remainingMs) {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes + ':' + String(seconds).padStart(2, '0')
}

function renderNextRestart() {
  if (!recoveryNextRestart) return
  const w = watchdogState
  if (!w || w.enabled === false) {
    recoveryNextRestart.textContent = 'Off'
    return
  }
  if (w.armed !== true) {
    recoveryNextRestart.textContent = 'Paused'
    return
  }
  if (w.busy === true) {
    recoveryNextRestart.textContent = 'Waiting for ' + (Number(w.activeOperations) || 0) + ' active operation(s)'
    return
  }
  if (w.connected !== true) {
    recoveryNextRestart.textContent = 'Reconnecting...'
    return
  }
  const deadline = (Number(w.lastCommandAt) || Date.now()) + (Number(w.minutes) || 2) * 60000
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    recoveryNextRestart.textContent = 'Restarting...'
    return
  }
  recoveryNextRestart.textContent = formatIdleCountdown(remaining)
}

if (typeof setInterval === 'function') {
  let idleTickCount = 0; try { setInterval(() => { try { renderNextRestart(); idleTickCount += 1; if (idleTickCount % 3 === 0 && !recoveryBusy) { void refreshStatus(); void refreshRecovery() } } catch {} }, 1000) } catch {}
}

function renderRecoveryState(state) {
  const connected = state?.connected === true
  const active = Array.isArray(state?.active) ? state.active : []
  const pending = Array.isArray(state?.pendingDelivery) ? state.pendingDelivery : []
  const total = countValue(state?.totalStored)
  recoveryTransport.textContent = transportText(connected, state?.transport)
  recoveryTransport.dataset.connected = connected ? 'true' : 'false'
  recoveryActiveCount.textContent = String(active.length)
  recoveryPendingCount.textContent = String(pending.length)
  recoveryTotalCount.textContent = String(total ?? active.length + pending.length)
  watchdogState = state?.idleWatchdog ?? null
  renderNextRestart()
}

function updateRecoveryButtons() {
  recoveryRetryButton.disabled = recoveryBusy || !recoveryAvailable
  recoveryResetButton.disabled = recoveryBusy || !recoveryAvailable || activeTabId === undefined
  recoveryResetButton.title = activeTabId === undefined
    ? 'No active tab to reset'
    : 'Abort stuck operations on the active tab and detach its debugger'
}

async function getActiveTabId() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const tab = Array.isArray(tabs) ? tabs[0] : undefined
    return Number.isSafeInteger(tab?.id) && tab.id >= 0 ? tab.id : undefined
  } catch {
    return undefined
  }
}

async function refreshRecovery() {
  try {
    const result = await sendMessage({ type: 'DSH_RECOVERY_STATE' })
    if (result?.ok === true) {
      recoveryAvailable = true
      renderRecoveryState(result)
      setRecoveryFeedback('')
      return result
    }
    if (result?.ok === false) {
      recoveryAvailable = true
      clearRecoveryCounts()
      recoveryTransport.textContent = transportText(currentConnection.connected, currentConnection.transport)
      recoveryTransport.dataset.connected = currentConnection.connected ? 'true' : 'false'
      setRecoveryFeedback('Recovery state unavailable: ' + String(result.error ?? 'unknown error'), 'error')
      return result
    }
    throw new Error('Recovery state is unavailable')
  } catch (error) {
    recoveryAvailable = false
    clearRecoveryCounts()
    recoveryTransport.textContent = 'Transport: unavailable'
    delete recoveryTransport.dataset.connected
    setRecoveryFeedback('Recovery is unavailable: ' + errorMessage(error) + '. Reload the extension and reopen this popup.', 'error')
    return undefined
  } finally {
    updateRecoveryButtons()
  }
}

async function refreshActiveTab() {
  activeTabId = await getActiveTabId()
  updateRecoveryButtons()
  return activeTabId
}

async function refreshStatus() {
  try {
    const result = await sendMessage({ type: 'status' })
    const connected = result?.connected === true
    currentConnection = { connected, transport: result?.transport }
    showStatus(connectionText(connected, result?.transport), connected)
    if (typeof result?.origin === 'string') statusNode.title = result.origin
  } catch (error) {
    showStatus(errorMessage(error), false, 'error')
  }
}

function formatLastRestart(value) {
  const at = value && typeof value === 'object' ? value.at : value
  if (typeof at !== 'number' || !Number.isFinite(at)) return 'No recorded restart'
  const when = new Date(at)
  if (Number.isNaN(when.getTime())) return 'No recorded restart'
  const reason = value && typeof value === 'object' ? value.reason : undefined
  const reasonLabel = reason === 'idle-watchdog' ? 'automatic idle restart'
    : reason === 'manual' ? 'manual restart'
    : reason === 'host' ? 'requested from DSH' : undefined
  return when.toLocaleString() + (reasonLabel ? ' (' + reasonLabel + ')' : '')
}

async function refreshLastRestart() {
  if (!recoveryLastRestartAt) return
  try {
    const stored = await chrome.storage?.local?.get?.(LAST_RESTART_KEY)
    recoveryLastRestartAt.textContent = formatLastRestart(stored?.[LAST_RESTART_KEY])
  } catch {
    recoveryLastRestartAt.textContent = 'No recorded restart'
  }
}

async function refreshAll() {
  await refreshStatus()
  await refreshRecovery()
  await refreshActiveTab()
  void refreshLastRestart()
}

async function initializeRecovery() {
  activeTabId = undefined
  recoveryAvailable = false
  updateRecoveryButtons()
  await refreshAll()
}

function formatResetFeedback(result) {
  const released = countValue(result?.released) ?? 0
  const aborted = countValue(result?.aborted) ?? 0
  const warnings = Array.isArray(result?.warnings) ? result.warnings : []
  const parts = ['Released ' + released + ' operation(s)']
  if (aborted > 0) parts.push('aborted ' + aborted)
  if (result?.debuggerDetached === true) parts.push('debugger detached')
  if (warnings.length > 0) {
    const warningText = warnings.map(value => {
      if (typeof value === 'string') return value
      if (value !== null && typeof value?.message === 'string') return value.message
      return String(value)
    }).join('; ').slice(0, 200)
    parts.push(warnings.length + ' warning(s): ' + warningText)
  }
  return parts.join('; ')
}

recoveryRetryButton.addEventListener('click', async () => {
  if (recoveryBusy) return
  recoveryBusy = true
  updateRecoveryButtons()
  try {
    const result = await sendMessage({ type: 'DSH_RECOVERY_RETRY' })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not retry pending results')
    const pending = countValue(result.pending)
    await refreshAll()
    setRecoveryFeedback(
      pending === undefined
        ? 'Retry requested.'
        : pending === 0
          ? 'No pending results to retry.'
          : 'Retry requested for ' + pending + ' pending result(s).',
      'ok',
    )
  } catch (error) {
    setRecoveryFeedback('Retry failed: ' + errorMessage(error), 'error')
  } finally {
    recoveryBusy = false
    updateRecoveryButtons()
  }
})

recoveryResetButton.addEventListener('click', async () => {
  if (recoveryBusy) return
  recoveryBusy = true
  updateRecoveryButtons()
  try {
    const tabId = await getActiveTabId()
    activeTabId = tabId
    if (tabId === undefined) throw new Error('No active tab to reset')
    const result = await sendMessage({ type: 'DSH_RECOVERY_RESET_TAB', tabId })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not reset the active tab')
    await refreshAll()
    setRecoveryFeedback(formatResetFeedback(result), 'ok')
  } catch (error) {
    setRecoveryFeedback('Reset failed: ' + errorMessage(error), 'error')
  } finally {
    recoveryBusy = false
    updateRecoveryButtons()
  }
})

connectButton.addEventListener('click', async () => {
  connectButton.disabled = true
  showStatus('Connecting to DSH Web...', false, 'working')
  try {
    const result = await sendMessage({ type: 'pairAuto' })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Connection failed (is DSH Web running at the address in Settings?)')
    showStatus('Connected to DSH Web', true)
    statusNode.title = result.origin ?? ''
    await refreshAll()
  } catch (error) {
    showStatus(errorMessage(error), false, 'error')
  } finally {
    connectButton.disabled = false
  }
})

disconnectButton.addEventListener('click', async () => {
  disconnectButton.disabled = true
  try {
    const result = await sendMessage({ type: 'disconnect' })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Disconnect failed')
    await refreshAll()
    showStatus('Disconnected')
  } catch (error) {
    showStatus(errorMessage(error), true, 'error')
  } finally {
    disconnectButton.disabled = false
  }
})

settingsButton.addEventListener('click', () => {
  chrome.runtime.openOptionsPage()
})

function openNoteView(button, type) {
  button.addEventListener('click', async () => {
    noteModeButton.disabled = true
    pageNotesButton.disabled = true
    allNotesButton.disabled = true
    notesFeedback.hidden = true
    try {
      const result = await sendMessage({ type, action: 'open' })
      if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open the notes on this page')
      window.close()
    } catch (error) {
      notesFeedback.textContent = error instanceof Error ? error.message : String(error)
      notesFeedback.hidden = false
      noteModeButton.disabled = false
      pageNotesButton.disabled = false
      allNotesButton.disabled = false
    }
  })
}

openNoteView(noteModeButton, 'DSH_NOTE_MODE')
openNoteView(pageNotesButton, 'DSH_NOTE_LIST')
openNoteView(allNotesButton, 'DSH_NOTE_ALL')

function openPoiView(button, type) {
  button.addEventListener('click', async () => {
    poiModeButton.disabled = true
    pagePoisButton.disabled = true
    allPoisButton.disabled = true
    poiFeedback.hidden = true
    try {
      const result = await sendMessage({ type, action: 'open' })
      if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open points of interest on this page')
      window.close()
    } catch (error) {
      poiFeedback.textContent = error instanceof Error ? error.message : String(error)
      poiFeedback.hidden = false
      poiModeButton.disabled = false
      pagePoisButton.disabled = false
      allPoisButton.disabled = false
    }
  })
}

openPoiView(poiModeButton, 'DSH_POI_MODE')
openPoiView(pagePoisButton, 'DSH_POI_LIST')
openPoiView(allPoisButton, 'DSH_POI_ALL')

async function initializeNoteEditor(params) {
  document.querySelector('#connection-panel').hidden = true
  document.querySelector('#note-editor').hidden = false
  document.title = 'Element note'
  const form = document.querySelector('#note-form')
  const field = document.querySelector('#note-text')
  const status = document.querySelector('#note-status')
  const save = document.querySelector('#note-save')
  const remove = document.querySelector('#note-remove')
  const cancel = document.querySelector('#note-cancel')
  const coords = document.querySelector('#note-coords')
  const tabId = Number(params.get('noteTab'))
  const token = params.get('noteToken')

  async function request(action, note) {
    const result = await sendMessage({ type: 'DSH_NOTE_EDITOR', tabId, token, action, note })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not access the note')
    return result
  }

  function showError(error) {
    status.textContent = error instanceof Error ? error.message : String(error)
  }

  async function finish(action, note) {
    save.disabled = true
    remove.disabled = true
    cancel.disabled = true
    try {
      await request(action, note)
      window.close()
    } catch (error) {
      showError(error)
      save.disabled = false
      remove.disabled = false
      cancel.disabled = false
    }
  }

  cancel.addEventListener('click', async () => {
    cancel.disabled = true
    await request('cancel').catch(() => {})
    window.close()
  })
  try {
    const result = await request('read')
    document.querySelector('#note-xpath').textContent = result.xpath
    field.value = result.note ?? ''
    if (coords !== null && typeof result.x === 'number' && typeof result.y === 'number') {
      coords.textContent = Math.round(result.x) + ', ' + Math.round(result.y)
      coords.hidden = false
    } else {
      coords.hidden = true
    }
    remove.hidden = result.note === undefined
    save.disabled = false
    field.focus()
  } catch (error) {
    showError(error)
    field.disabled = true
    return
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    const note = field.value.trim()
    if (note === '') {
      status.textContent = 'Enter a note before saving.'
      return
    }
    void finish('save', note)
  })
  remove.addEventListener('click', () => { void finish('remove') })
}

async function initializeAllNotes() {
  document.querySelector('#connection-panel').hidden = true
  document.querySelector('#all-notes-panel').hidden = false
  document.title = 'All Notes'
  const filter = document.querySelector('#all-notes-filter')
  const list = document.querySelector('#all-notes-list')
  const status = document.querySelector('#all-notes-status')
  let groups = []
  let pending = false
  const drafts = new Map()

  async function request(action, entry, note) {
    const result = await sendMessage({
      type: 'DSH_NOTE_ALL', action, pageKey: entry?.pageKey, xpath: entry?.xpath, id: entry?.id, note,
    })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not load notes')
    return result.notes
  }

  function applyFilter() {
    const query = filter.value.trim().toLowerCase()
    let count = 0
    for (const group of groups) {
      let visible = false
      for (const entry of group.rows) {
        const matched = entry.searchText.includes(query)
        entry.row.hidden = !matched
        if (matched) {
          visible = true
          count++
        }
      }
      group.section.hidden = !visible
    }
    status.textContent = count === 0
      ? (query === '' ? 'No saved notes.' : 'No matching notes.')
      : String(count) + (count === 1 ? ' note' : ' notes')
  }

  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    return button
  }

  function makeRow(entry) {
    const draftKey = entry.pageKey + ':' + (entry.id ?? entry.xpath)
    const row = document.createElement('article')
    const url = entry.originalUrl ?? entry.pageUrl
    const source = document.createElement('p')
    source.className = 'note-source'
    if (entry.canOpen && url !== null) {
      const link = document.createElement('a')
      link.href = url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = url
      source.append(link)
    } else if (url !== null) {
      source.textContent = entry.originalUrl === null ? url + ' (original address unavailable)' : url
    } else {
      source.textContent = 'Unknown page'
    }
    const content = document.createElement('p')
    content.className = 'note-content'
    content.textContent = entry.note
    const path = document.createElement('code')
    path.className = 'note-path'
    path.textContent = entry.xpath
    const coords = document.createElement('code')
    coords.className = 'note-coords'
    if (typeof entry.x === 'number' && typeof entry.y === 'number') {
      coords.textContent = Math.round(entry.x) + ', ' + Math.round(entry.y)
    } else {
      coords.textContent = '(no coordinates saved)'
      coords.style.color = '#8a97a8'
    }
    const actions = document.createElement('div')
    actions.className = 'note-actions'
    const edit = makeButton('Edit')
    const remove = makeButton('Delete')
    remove.title = 'Double-click within 200 ms to delete'
    const save = makeButton('Save')
    const cancel = makeButton('Cancel')
    const field = document.createElement('textarea')
    field.rows = 4
    field.maxLength = 2000
    field.setAttribute('aria-label', 'Note')
    actions.append(edit, remove, save, cancel)
    row.append(source, content, path, coords, field, actions)

    function setEditing(editing, focus = false) {
      field.hidden = !editing
      save.hidden = !editing
      cancel.hidden = !editing
      edit.hidden = editing
      remove.hidden = editing
      content.hidden = editing
      if (editing) {
        field.value = drafts.get(draftKey) ?? entry.note
        if (focus) field.focus()
      }
    }

    async function update(action) {
      if (pending) return
      pending = true
      try {
        const notes = await request(action, entry, action === 'save' ? field.value : undefined)
        drafts.delete(draftKey)
        render(notes)
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
      } finally {
        pending = false
      }
    }

    let lastClick
    remove.addEventListener('click', event => {
      if (!event.isTrusted || event.button !== 0 || event.detail === 0 || pending) return
      const elapsed = event.timeStamp - lastClick
      if (lastClick === undefined || elapsed < 0 || elapsed > 200) {
        lastClick = event.timeStamp
        status.textContent = 'Click Delete again within 2 seconds to remove this note'
        setTimeout(() => {
          if (lastClick !== undefined) {
            lastClick = undefined
            status.textContent = ''
          }
        }, 2000)
        return
      }
      lastClick = undefined
      status.textContent = ''
      void update('remove')
    })
    edit.addEventListener('click', () => setEditing(true, true))
    cancel.addEventListener('click', () => {
      drafts.delete(draftKey)
      setEditing(false)
    })
    save.addEventListener('click', () => { void update('save') })
    field.addEventListener('input', () => drafts.set(draftKey, field.value))
    setEditing(drafts.has(draftKey))
    return { row, searchText: ((url ?? 'unknown page') + ' ' + entry.note + ' ' + entry.xpath).toLowerCase() }
  }

  function render(notes) {
    const bySite = new Map()
    for (const entry of notes) {
      let group = bySite.get(entry.site)
      if (group === undefined) {
        const section = document.createElement('section')
        const heading = document.createElement('h2')
        heading.textContent = entry.site ?? 'Unknown site'
        section.append(heading)
        group = { section, rows: [] }
        bySite.set(entry.site, group)
      }
      const row = makeRow(entry)
      group.rows.push(row)
      group.section.append(row.row)
    }
    groups = [...bySite.values()]
    list.replaceChildren(...groups.map(group => group.section))
    applyFilter()
  }

  filter.addEventListener('input', applyFilter)
  try {
    render(await request('list'))
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error)
  }
}

async function initializePoiEditor(params) {
  document.querySelector('#connection-panel').hidden = true
  document.querySelector('#poi-editor').hidden = false
  document.title = 'Point of Interest'
  const form = document.querySelector('#poi-form')
  const field = document.querySelector('#poi-text')
  const status = document.querySelector('#poi-status')
  const save = document.querySelector('#poi-save')
  const remove = document.querySelector('#poi-remove')
  const cancel = document.querySelector('#poi-cancel')
  const shape = document.querySelector('#poi-shape')
  const tabId = Number(params.get('poiTab'))
  const token = params.get('poiToken')
  function readArea() {
    return {
      shape: shape.value,
      radius: Number(document.querySelector('#poi-radius').value),
      width: Number(document.querySelector('#poi-width').value),
      height: Number(document.querySelector('#poi-height').value),
    }
  }
  function showArea(value) {
    document.querySelector('#poi-circle-fields').hidden = value !== 'circle'
    document.querySelector('#poi-rectangle-fields').hidden = value !== 'rectangle'
  }
  function previewArea() {
    showArea(shape.value)
    void request('preview').catch(showError)
  }
  shape.addEventListener('change', previewArea)
  for (const id of ['#poi-radius', '#poi-width', '#poi-height']) {
    document.querySelector(id).addEventListener('input', previewArea)
  }
  for (const button of document.querySelectorAll('[data-preset]')) {
    button.addEventListener('click', () => {
      field.value = button.dataset.preset
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
    })
  }
  async function request(action) {
    const result = await sendMessage({
      type: 'DSH_POI_EDITOR', tabId, token, action,
      text: action === 'save' ? field.value : undefined,
      area: action === 'save' || action === 'preview' ? readArea() : undefined,
    })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not access the point')
    return result
  }
  function showError(error) {
    status.textContent = error instanceof Error ? error.message : String(error)
  }
  async function finish(action) {
    save.disabled = true
    remove.disabled = true
    cancel.disabled = true
    try {
      await request(action)
      window.close()
    } catch (error) {
      showError(error)
      save.disabled = false
      remove.disabled = false
      cancel.disabled = false
    }
  }
  cancel.addEventListener('click', async () => {
    cancel.disabled = true
    await request('cancel').catch(() => {})
    window.close()
  })
  try {
    const result = await request('read')
    document.querySelector('#poi-coords').textContent = Math.round(result.x) + ', ' + Math.round(result.y)
    field.value = result.text ?? ''
    shape.value = result.area.shape
    document.querySelector('#poi-radius').value = result.area.radius
    document.querySelector('#poi-width').value = result.area.width
    document.querySelector('#poi-height').value = result.area.height
    showArea(shape.value)
    remove.hidden = result.id === undefined
    save.disabled = false
    field.focus()
    void request('preview').catch(showError)
  } catch (error) {
    showError(error)
    field.disabled = true
    return
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (field.value.trim() === '') {
      status.textContent = 'Enter an instruction before saving.'
      return
    }
    void finish('save')
  })
  remove.addEventListener('click', () => { void finish('remove') })
}

async function initializeAllPois() {
  document.querySelector('#connection-panel').hidden = true
  document.querySelector('#all-pois-panel').hidden = false
  document.title = 'All Points'
  const filter = document.querySelector('#all-pois-filter')
  const list = document.querySelector('#all-pois-list')
  const status = document.querySelector('#all-pois-status')
  let groups = []
  let pending = false
  const drafts = new Map()
  async function request(action, entry, text, area) {
    const result = await sendMessage({ type: 'DSH_POI_ALL', action, pageKey: entry?.pageKey, id: entry?.id, text, area })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not load points')
    return result.points
  }
  function applyFilter() {
    const query = filter.value.trim().toLowerCase()
    let count = 0
    for (const group of groups) {
      let visible = false
      for (const entry of group.rows) {
        const matched = entry.searchText.includes(query)
        entry.row.hidden = !matched
        if (matched) {
          visible = true
          count++
        }
      }
      group.section.hidden = !visible
    }
    status.textContent = count === 0
      ? (query === '' ? 'No saved points.' : 'No matching points.')
      : String(count) + (count === 1 ? ' point' : ' points')
  }
  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    return button
  }
  function areaEditor(entry) {
    const node = document.createElement('div')
    node.className = 'poi-edit-area'
    const shapeLabel = document.createElement('label')
    shapeLabel.textContent = 'Shape'
    const shape = document.createElement('select')
    shape.innerHTML = '<option value="circle">Circle</option><option value="rectangle">Rectangle</option>'
    shape.value = entry.area?.shape ?? 'circle'
    shapeLabel.append(shape)
    const fields = {}
    for (const [key, max] of [['radius', 250], ['width', 500], ['height', 500]]) {
      const label = document.createElement('label')
      label.textContent = key[0].toUpperCase() + key.slice(1)
      const input = document.createElement('input')
      input.type = 'number'
      input.min = '0'
      input.max = String(max)
      input.step = '1'
      input.value = String(entry.area?.[key] ?? 0)
      label.append(input)
      fields[key] = input
    }
    node.append(shapeLabel, fields.radius, fields.width, fields.height)
    return {
      node,
      read: () => ({
        shape: shape.value,
        radius: Number(fields.radius.value),
        width: Number(fields.width.value),
        height: Number(fields.height.value),
      }),
    }
  }
  function makeRow(entry) {
    const draftKey = entry.pageKey + ':' + entry.id
    const row = document.createElement('article')
    const source = document.createElement('p')
    source.className = 'note-source'
    const url = entry.originalUrl ?? entry.pageUrl
    if (entry.canOpen && url !== null) {
      const link = document.createElement('a')
      link.href = url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.textContent = url
      source.append(link)
    } else source.textContent = url ?? 'Unknown page'
    const content = document.createElement('p')
    content.className = 'note-content'
    content.textContent = entry.text
    const coords = document.createElement('code')
    coords.className = 'note-coords'
    coords.textContent = Math.round(entry.x) + ', ' + Math.round(entry.y)
    const field = document.createElement('textarea')
    field.rows = 3
    field.maxLength = 2000
    field.setAttribute('aria-label', 'Instruction')
    const area = areaEditor(entry)
    const actions = document.createElement('div')
    actions.className = 'note-actions'
    const edit = makeButton('Edit')
    const remove = makeButton('Delete')
    remove.title = 'Double-click within 200 ms to delete'
    const save = makeButton('Save')
    const cancel = makeButton('Cancel')
    actions.append(edit, remove, save, cancel)
    row.append(source, content, coords, field, area.node, actions)
    function setEditing(editing, focus = false) {
      field.hidden = !editing
      area.node.hidden = !editing
      save.hidden = !editing
      cancel.hidden = !editing
      edit.hidden = editing
      remove.hidden = editing
      content.hidden = editing
      coords.hidden = editing
      if (editing) {
        field.value = drafts.get(draftKey) ?? entry.text
        if (focus) field.focus()
      }
    }
    async function update(action) {
      if (pending) return
      pending = true
      try {
        const points = await request(action, entry, action === 'save' ? field.value : undefined,
          action === 'save' ? area.read() : undefined)
        drafts.delete(draftKey)
        render(points)
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
      } finally {
        pending = false
      }
    }
    let lastClick
    remove.addEventListener('click', event => {
      if (!event.isTrusted || event.button !== 0 || event.detail === 0 || pending) return
      const elapsed = event.timeStamp - lastClick
      if (lastClick === undefined || elapsed < 0 || elapsed > 200) {
        lastClick = event.timeStamp
        status.textContent = 'Click Delete again within 2 seconds to remove this point'
        setTimeout(() => {
          if (lastClick !== undefined) {
            lastClick = undefined
            status.textContent = ''
          }
        }, 2000)
        return
      }
      lastClick = undefined
      status.textContent = ''
      void update('remove')
    })
    edit.addEventListener('click', () => setEditing(true, true))
    cancel.addEventListener('click', () => {
      drafts.delete(draftKey)
      setEditing(false)
    })
    save.addEventListener('click', () => { void update('save') })
    field.addEventListener('input', () => drafts.set(draftKey, field.value))
    setEditing(drafts.has(draftKey))
    return { row, searchText: ((url ?? 'unknown page') + ' ' + entry.text + ' ' + entry.x + ' ' + entry.y).toLowerCase() }
  }
  function render(points) {
    const bySite = new Map()
    for (const entry of points) {
      let group = bySite.get(entry.site)
      if (group === undefined) {
        const section = document.createElement('section')
        const heading = document.createElement('h2')
        heading.textContent = entry.site ?? 'Unknown site'
        section.append(heading)
        group = { section, rows: [] }
        bySite.set(entry.site, group)
      }
      const row = makeRow(entry)
      group.rows.push(row)
      group.section.append(row.row)
    }
    groups = [...bySite.values()]
    list.replaceChildren(...groups.map(group => group.section))
    applyFilter()
  }
  filter.addEventListener('input', applyFilter)
  try {
    render(await request('list'))
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : String(error)
  }
}

const popupParams = new URLSearchParams(location.search)
if (popupParams.has('noteToken')) void initializeNoteEditor(popupParams)
else if (popupParams.get('allNotes') === '1') void initializeAllNotes()
else if (popupParams.has('poiToken')) void initializePoiEditor(popupParams)
else if (popupParams.get('allPois') === '1') void initializeAllPois()
else void initializeRecovery()
