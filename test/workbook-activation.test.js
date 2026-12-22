import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'

// The checkout may be LF or CRLF; normalize so the function-extraction markers
// below match on either.
const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')

const WORKBOOK_METHODS = [
  'page.workbookStatus',
  'page.workbookNavigate',
  'page.workbookEdit',
  'page.workbookClipboard',
  'page.workbookResize',
  'page.workbookFill',
  'page.workbookShortcut',
  'page.workbookSearchArea',
  'page.workbookValues',
  'page.workbookProbe',
  'page.workbookFile',
  'page.googleSheets',
]

function extractFunction(name) {
  const markers = ['async function ' + name + '(', 'function ' + name + '(']
  let start = -1
  for (const marker of markers) {
    const index = backgroundSource.indexOf(marker)
    if (index !== -1 && (start === -1 || index < start)) start = index
  }
  assert.ok(start >= 0, 'missing function ' + name)
  const end = backgroundSource.indexOf('\n}\n', start)
  assert.ok(end >= 0, 'unterminated function ' + name)
  return backgroundSource.slice(start, end + 3)
}

function makeChrome(options = {}) {
  const calls = { tabsGet: [], tabsUpdate: [], windowsUpdate: [], delays: [] }
  const tab = { id: 7, windowId: 12, url: 'https://example.test/book', active: options.active !== false, ...(options.tab || {}) }
  const chrome = {
    tabs: {
      async get(tabId) {
        calls.tabsGet.push(tabId)
        if (options.getError !== undefined) throw options.getError
        return options.tabResult ?? tab
      },
      async update(tabId, props) {
        calls.tabsUpdate.push({ tabId, props })
        if (options.updateError !== undefined) throw options.updateError
        if (options.updateResult !== undefined) return options.updateResult
        return { id: tabId, windowId: 12, url: 'https://example.test/book', active: props?.active === true }
      },
    },
    windows: {
      async update(windowId, props) {
        calls.windowsUpdate.push({ windowId, props })
        if (options.windowError !== undefined) throw options.windowError
        return { id: windowId, focused: props?.focused === true }
      },
    },
  }
  if (options.noWindowsApi) delete chrome.windows
  return { chrome, calls }
}

function loadDispatch(fake, extras = {}) {
  const body = [
    extractFunction('activateTab'),
    extractFunction('requireTabId'),
    extractFunction('dispatchBrowserOperation'),
    'return dispatchBrowserOperation',
  ].join('\n')
  const listFrames = extras.listFrames ?? (async tabId => ({ tabId, frames: [] }))
  const resolveWorkbookFrame = extras.resolveWorkbookFrame ?? (async () => {
    throw new Error('unexpected resolveWorkbookFrame call')
  })
  const delay = async ms => { fake.calls.delays.push(ms) }
  const dispatchWorkbookShortcuts = extras.dispatchWorkbookShortcuts ?? (async params => ({ provider: 'excel-online', params }))
  return new Function('chrome', 'listFrames', 'resolveWorkbookFrame', 'delay', 'WORKBOOK_TAB_ACTIVATION_SETTLE_MS', 'dispatchWorkbookShortcuts', body)(
    fake.chrome, listFrames, resolveWorkbookFrame, delay, 1_500, dispatchWorkbookShortcuts)
}

const statusWorkbook = {
  frameId: 13,
  state: {
    recognized: true,
    provider: 'excel-online',
    activeSheetName: 'Sheet1',
    nameBoxReady: true,
    address: 'A1',
  },
}

describe('workbook tool auto-activation', () => {
  it('activates the target tab for every workbook command before handler work', async () => {
    const stop = new Error('stop after activation')
    for (const method of WORKBOOK_METHODS) {
      const fake = makeChrome({ active: false, updateError: stop })
      const dispatch = loadDispatch(fake)
      await assert.rejects(dispatch(method, { tabId: 7 }, undefined, {}), error => error === stop, method + ' activates first')
      assert.deepEqual(fake.calls.tabsGet, [7], method + ' reads the prior active state')
      assert.deepEqual(fake.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }], method + ' activates the target tab')
      assert.equal(fake.calls.windowsUpdate.length, 0, method + ' stops when tab activation fails')
      assert.deepEqual(fake.calls.delays, [], method + ' does not wait when activation fails')
    }
  })

  it('bypasses tab activation for read-only workbook shortcut discovery', async () => {
    const fake = makeChrome({ active: false })
    const dispatch = loadDispatch(fake)
    const result = await dispatch('page.workbookShortcuts', { query: 'fill' }, undefined, {})
    assert.equal(result.provider, 'excel-online')
    assert.deepEqual(result.params, { query: 'fill' })
    assert.equal(fake.calls.tabsGet.length, 0)
    assert.equal(fake.calls.tabsUpdate.length, 0)
    assert.equal(fake.calls.windowsUpdate.length, 0)
    assert.equal(fake.calls.delays.length, 0)
  })

  it('waits 1.5 seconds after activating an inactive tab before continuing', async () => {
    const fake = makeChrome({ active: false })
    const dispatch = loadDispatch(fake, { resolveWorkbookFrame: async () => statusWorkbook })
    const result = await dispatch('page.workbookStatus', { tabId: 7 }, undefined, {})
    assert.equal(result.tabId, 7)
    assert.equal(result.frameId, 13)
    assert.equal(result.provider, 'excel-online')
    assert.deepEqual(fake.calls.tabsGet, [7])
    assert.deepEqual(fake.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(fake.calls.windowsUpdate, [{ windowId: 12, props: { focused: true } }])
    assert.deepEqual(fake.calls.delays, [1_500])
  })

  it('does not add the settle delay when the target tab is already active', async () => {
    const fake = makeChrome({ active: true })
    const dispatch = loadDispatch(fake, { resolveWorkbookFrame: async () => statusWorkbook })
    const result = await dispatch('page.workbookStatus', { tabId: 7 }, undefined, {})
    assert.equal(result.provider, 'excel-online')
    assert.deepEqual(fake.calls.tabsGet, [7])
    assert.deepEqual(fake.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(fake.calls.windowsUpdate, [{ windowId: 12, props: { focused: true } }])
    assert.deepEqual(fake.calls.delays, [])
  })

  it('rejects an invalid tabId before trying to activate anything', async () => {
    const fake = makeChrome()
    const dispatch = loadDispatch(fake)
    await assert.rejects(
      dispatch('page.workbookStatus', { tabId: '7' }, undefined, {}),
      /A valid Chrome tabId is required/u,
    )
    assert.equal(fake.calls.tabsGet.length, 0)
    assert.equal(fake.calls.tabsUpdate.length, 0)
    assert.equal(fake.calls.windowsUpdate.length, 0)
    assert.equal(fake.calls.delays.length, 0)
  })

  it('does not activate or wait when the request is already aborted', async () => {
    const fake = makeChrome({ active: false })
    const dispatch = loadDispatch(fake)
    const signal = AbortSignal.abort(new Error('cancelled before start'))
    await assert.rejects(
      dispatch('page.workbookStatus', { tabId: 7 }, signal, {}),
      /cancelled before start/u,
    )
    assert.equal(fake.calls.tabsGet.length, 0)
    assert.equal(fake.calls.tabsUpdate.length, 0)
    assert.equal(fake.calls.windowsUpdate.length, 0)
    assert.equal(fake.calls.delays.length, 0)
  })

  it('does not activate tabs for non-workbook commands', async () => {
    const fake = makeChrome({ active: false })
    let listCalls = 0
    const dispatch = loadDispatch(fake, {
      listFrames: async tabId => {
        listCalls += 1
        return { tabId, frames: [] }
      },
    })
    const result = await dispatch('page.frames', { tabId: 7 }, undefined, {})
    assert.deepEqual(result, { tabId: 7, frames: [] })
    assert.equal(listCalls, 1)
    assert.equal(fake.calls.tabsGet.length, 0)
    assert.equal(fake.calls.tabsUpdate.length, 0)
    assert.equal(fake.calls.windowsUpdate.length, 0)
    assert.equal(fake.calls.delays.length, 0)
  })

  it('keeps tabs.activate on the shared helper without the workbook settle delay', async () => {
    const fake = makeChrome({ active: false })
    const dispatch = loadDispatch(fake)
    const result = await dispatch('tabs.activate', { tabId: 7 }, undefined, {})
    assert.deepEqual(result, { tabId: 7, active: true, url: 'https://example.test/book' })
    assert.equal(fake.calls.tabsGet.length, 0)
    assert.deepEqual(fake.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(fake.calls.windowsUpdate, [{ windowId: 12, props: { focused: true } }])
    assert.equal(fake.calls.delays.length, 0)
  })

  it('still activates the tab when window focus is unavailable or fails', async () => {
    const noWindows = makeChrome({ noWindowsApi: true })
    const dispatchNoWindows = loadDispatch(noWindows)
    assert.equal((await dispatchNoWindows('tabs.activate', { tabId: 7 }, undefined, {})).active, true)
    assert.deepEqual(noWindows.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }])
    assert.equal(noWindows.calls.windowsUpdate.length, 0)

    const windowFails = makeChrome({ windowError: new Error('cannot focus window') })
    const dispatchWindowFails = loadDispatch(windowFails)
    assert.equal((await dispatchWindowFails('tabs.activate', { tabId: 7 }, undefined, {})).active, true)
    assert.deepEqual(windowFails.calls.tabsUpdate, [{ tabId: 7, props: { active: true } }])
    assert.deepEqual(windowFails.calls.windowsUpdate, [{ windowId: 12, props: { focused: true } }])
  })

  it('surfaces a tab activation failure and skips window focus', async () => {
    const fake = makeChrome({ updateError: new Error('tab no longer exists') })
    const dispatch = loadDispatch(fake)
    await assert.rejects(
      dispatch('tabs.activate', { tabId: 7 }, undefined, {}),
      /tab no longer exists/u,
    )
    assert.equal(fake.calls.windowsUpdate.length, 0)
  })

  it('surfaces a prior tab lookup failure before activation', async () => {
    const fake = makeChrome({ active: false, getError: new Error('no tab with id 7') })
    const dispatch = loadDispatch(fake)
    await assert.rejects(
      dispatch('page.workbookStatus', { tabId: 7 }, undefined, {}),
      /no tab with id 7/u,
    )
    assert.equal(fake.calls.tabsUpdate.length, 0)
    assert.equal(fake.calls.delays.length, 0)
  })
})

describe('workbook auto-activation documentation and old guard removal', () => {
  it('removes the old active-tab rejection messages from the worker', () => {
    assert.doesNotMatch(backgroundSource, /Activate the target workbook tab before/u)
    assert.match(backgroundSource, /method\.startsWith\('page\.workbook'\)/u)
    assert.match(backgroundSource, /const WORKBOOK_TAB_ACTIVATION_SETTLE_MS = 1_500/u)
    assert.match(backgroundSource, /if \(previousTab\?\.active !== true\)/u)
    assert.match(backgroundSource, /await delay\(WORKBOOK_TAB_ACTIVATION_SETTLE_MS/u)
  })

  it('advertises automatic activation on all eleven workbook tools', () => {
    for (const tool of ['status', 'navigate', 'edit', 'clipboard', 'resize', 'fill', 'shortcuts', 'values', 'search_area', 'probe', 'file']) {
      const marker = "name: 'dsh_browser_workbook_" + tool + "'"
      const start = libSource.indexOf(marker)
      assert.ok(start >= 0, marker + ' exists')
      const next = libSource.indexOf("name: 'dsh_browser_", start + marker.length)
      const block = libSource.slice(start, next === -1 ? undefined : next)
      assert.match(block, /(Activates the target tab automatically|activated automatically)/u, tool + ' documents auto-activation')
    }
    assert.doesNotMatch(libSource, /The tab must be active/u)
  })

  it('tells the skill user not to activate the tab separately first', () => {
    assert.match(skillSource, /Workbook tools activate their target tab and window automatically/u)
    assert.ok(skillSource.includes('separately before a workbook call'))
    assert.match(skillSource, /waits about 1\.5 seconds for focus to settle/u)
    assert.equal(skillSource.includes('Activate the workbook tab with'), false)
    assert.match(skillSource, /Activates the target tab automatically/u)
  })

  it('mentions automatic activation in the README workbook row', () => {
    assert.match(readmeSource, /Workbook tools activate their target tab automatically/u)
  })
})
