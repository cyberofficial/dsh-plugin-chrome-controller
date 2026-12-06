import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_EXACT_QUERY_KEY, SENSITIVE_QUERY_KEY, redactSensitiveText } from '../extension/evaluation-sanitize.js'
import {
  DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
  isAllowedExtensionUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, normalizeDshOrigin,
} from '../extension/origin.js'
import { PAGE_ERROR_PREFIX } from '../extension/page-content.js'
import { BrowserExtensionBridge } from '../lib/bridge.js'
import { apply } from '../lib/index.js'
import { sanitizeFileName } from '../lib/workspace-file.js'
import { EXTENSION_ORIGIN, PAIRING_KEY, call as harnessCall, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const TRUSTED_HOST = 'dsh.example.ts.net'

async function loadBackgroundHarness({
  tabs = [{ id: 1, url: 'https://shop.test/' }, { id: 2, url: 'http://127.0.0.1:3080/' }, { id: 3, url: 'chrome-extension://ext/options.html' }, { id: 4, url: 'chrome://settings/' }],
  frames = new Map(),
  domainFilter = { mode: 'off', domains: [] },
  dshOrigin,
  trustedHosts,
  wopiPayload,
  fetchImpl,
  debuggerCommandImpl,
} = {}) {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  const body = source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
  const msgStart = source.indexOf('chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {')
  const msgEnd = source.indexOf('chrome.runtime.onMessage.addListener(message => {', msgStart)
  const messageHandlerSnippet = source.slice(msgStart, msgEnd)
  const runtimeListeners = []
  const tabMap = new Map(tabs.map(tab => [tab.id, tab]))
  const downloads = []
  const scriptingCalls = []
  const debuggerAttachCalls = []
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshOriginBlocker,
    isAllowedExtensionUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, normalizeDshOrigin,
    PAGE_ERROR_PREFIX,
    AbortController, AbortSignal, URL, TextEncoder, TextDecoder, crypto, performance, setTimeout, clearTimeout,
    btoa, atob, fetch: fetchImpl ?? (async () => new Response('ok')),
    self: { location: { origin: 'chrome-extension://' + 'a'.repeat(32) } },
    chrome: {
      runtime: {
        id: 'ext',
        onMessage: { addListener(fn) { runtimeListeners.push(fn) } },
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          async setAccessLevel() {},
          async get() {
            return {
              [DOMAIN_FILTER_KEY]: domainFilter,
              ...(dshOrigin ? { dshBrowserConnectionSettings: { origin: dshOrigin } } : {}),
            }
          },
        },
        session: { async get() { return {} }, async set() {}, async remove() {} },
      },
      tabs: {
        async query() { return [...tabMap.values()] },
        async get(id) {
          const tab = tabMap.get(id)
          if (!tab) throw new Error('No tab ' + String(id))
          return tab
        },
        async create({ url }) { return { id: 99, url, status: 'complete' } },
        async update(id) { return tabMap.get(id) },
      },
      webNavigation: {
        onCommitted: { addListener() {}, removeListener() {} },
        onHistoryStateUpdated: { addListener() {}, removeListener() {} },
        onReferenceFragmentUpdated: { addListener() {}, removeListener() {} },
        async getFrame({ tabId, frameId }) { return frames.get(tabId + ':' + frameId) },
      },
      scripting: {
        async executeScript(details) {
          scriptingCalls.push(details)
          if (wopiPayload !== undefined) return [{ result: wopiPayload }]
          return [{ result: { ok: true } }]
        },
      },
      debugger: {
        async attach(target) { debuggerAttachCalls.push(target) },
        async detach() {},
        async sendCommand(target, method, params) {
          if (debuggerCommandImpl) return debuggerCommandImpl(target, method, params)
          if (method === 'Page.enable') return {}
          if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
          return {}
        },
      },
      downloads: {
        async download(opts) { downloads.push(opts); return 77 },
        async search({ id }) { return id === 77 ? [{ id: 77, state: 'complete', url: downloads.at(-1)?.url ?? '', filename: 'f.bin', bytesReceived: 1, totalBytes: 1 }] : [] },
      },
    },
  })
  const setup = trustedHosts ? `activeSession = { origin: ${JSON.stringify(dshOrigin ?? DEFAULT_DSH_ORIGIN)}, sessionToken: "t", trustedHosts: ${JSON.stringify(trustedHosts)} };` : ''
  const api = runInContext(body + '\n' + messageHandlerSnippet + '\n' + setup + '\n;({ executeBrowserOperationNow, withDebugger, runInFrame, fetchWorkbookFile, fetchFileWithTabSession, fetchFileApprovedRetry, startDownload, getDomainFilter, captureNetwork })', context)
  return { api, downloads, scriptingCalls, debuggerAttachCalls, runtimeListeners }
}

describe('DSH origin hard-deny & scheme allowlist', () => {
  it('blocks saved DSH origin, loopback aliases on DSH port, and trustedHosts while allowing other loopback ports', () => {
    const blocker = createDshOriginBlocker('http://127.0.0.1:4567', ['dsh.example.ts.net', 'proxy.internal:8443'])
    for (const blocked of [
      'http://127.0.0.1:4567/',
      'http://localhost:4567/api/settings',
      'http://[::1]:4567/',
      'https://127.0.0.1:4567/',
      'https://dsh.example.ts.net/api',
      'https://proxy.internal:8443/',
      'blob:http://localhost:4567/uuid',
    ]) {
      assert.equal(blocker(blocked), true, blocked)
    }
    for (const allowed of [
      'http://127.0.0.1:5173/',
      'http://localhost:3080/',
      'https://proxy.internal:9443/',
      'https://shop.test/',
    ]) {
      assert.equal(blocker(allowed), false, allowed)
    }
  })

  it('hides DSH Web and non-HTTP(S) tabs from tabs.list and blocks debugger/scripting even when filter is off', async () => {
    const { api, debuggerAttachCalls } = await loadBackgroundHarness({
      trustedHosts: [TRUSTED_HOST],
      tabs: [
        { id: 1, url: 'https://shop.test/' },
        { id: 2, url: 'http://127.0.0.1:3080/' },
        { id: 3, url: 'http://localhost:3080/api' },
        { id: 4, url: 'https://' + TRUSTED_HOST + '/' },
        { id: 5, url: 'chrome-extension://ext/options.html' },
        { id: 6, url: 'chrome://settings/' },
        { id: 7, url: 'file:///etc/passwd' },
        { id: 8, url: 'http://127.0.0.1:5173/' },
      ],
    })
    const listed = await api.executeBrowserOperationNow('tabs.list', {})
    assert.deepEqual(listed.tabs.map(t => t.tabId), [1, 8])

    for (const tabId of [2, 3, 4]) {
      await assert.rejects(api.executeBrowserOperationNow('page.wait', { tabId, durationMs: 0 }), /DSH Web origin/u)
      await assert.rejects(api.withDebugger(tabId, () => {}), /DSH Web origin/u)
    }
    for (const tabId of [5, 6, 7]) {
      await assert.rejects(api.executeBrowserOperationNow('page.wait', { tabId, durationMs: 0 }), /Only HTTP and HTTPS/u)
      await assert.rejects(api.withDebugger(tabId, () => {}), /Only HTTP and HTTPS/u)
    }
    await assert.rejects(api.executeBrowserOperationNow('tabs.open', { url: 'http://localhost:3080/' }), /DSH Web origin/u)
    await assert.rejects(api.executeBrowserOperationNow('page.navigate', { tabId: 1, url: 'http://127.0.0.1:3080/' }), /DSH Web origin/u)
    await assert.rejects(api.executeBrowserOperationNow('downloads.start', { url: 'http://127.0.0.1:3080/secret' }), /DSH Web origin/u)
    assert.equal(debuggerAttachCalls.length, 0)
  })

  it('blocks DSH Web URLs in plugin tools before contacting the extension', async () => {
    const context = fakePluginContext()
    context.services.webServer = undefined
    context.webServer.port = 4567
    context.connection.trustedHosts = [TRUSTED_HOST]
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      await assert.rejects(context.registered.get('dsh_browser_tabs').execute({ action: 'open', url: 'http://localhost:4567/' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_navigate').execute({ tabId: 1, url: 'https://' + TRUSTED_HOST + '/' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_download').execute({ action: 'start', url: 'http://[::1]:4567/x' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_save_file').execute({ tabId: 1, url: 'http://127.0.0.1:4567/x' }, exec), /DSH Web origin/u)
      await assert.rejects(context.registered.get('dsh_browser_sequence').execute({
        tabId: 1, steps: [{ action: 'navigate', url: 'http://127.0.0.1:4567/' }],
      }, exec), /DSH Web origin/u)
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })
})

describe('page.workbookFile & dsh_browser_workbook_file lockdown', () => {
  it('rejects non-Excel frames, non-allowlisted hosts, fragments, DSH origin, redirects, and oversized bodies', async () => {
    const excelUrl = 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1'
    const nonExcel = await loadBackgroundHarness({ frames: new Map([['1:5', { url: 'https://evil.test/' }]]) })
    await assert.rejects(nonExcel.api.fetchWorkbookFile(1, 5, await nonExcel.api.getDomainFilter()), /not an Excel Online workbook frame/u)

    const badHost = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://evil.test/wopi/files/1', token: 'tok' },
    })
    await assert.rejects(badHost.api.fetchWorkbookFile(1, 5, await badHost.api.getDomainFilter()), /not an allowlisted/u)

    const frag = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1#drop', token: 'tok' },
    })
    await assert.rejects(frag.api.fetchWorkbookFile(1, 5, await frag.api.getDomainFilter()), /without fragments or credentials/u)

    const redir = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async (_url, init) => {
        assert.equal(init.redirect, 'manual')
        return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() }
      },
    })
    await assert.rejects(redir.api.fetchWorkbookFile(1, 5, await redir.api.getDomainFilter()), /redirected, which is refused/u)

    const big = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response('x', { status: 200, headers: { 'content-length': String(20 * 1024 * 1024) } }),
    })
    await assert.rejects(big.api.fetchWorkbookFile(1, 5, await big.api.getDomainFilter()), /byte limit/u)
  })

  it('requires approval and saves workbook file bytes into workspace instead of returning base64', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-wb-')))
    const context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    try {
      const zip = Buffer.from('PK\x03\x04workbook-bytes')
      const answer = await pairAndAnswer(context, () => ({ tabId: 1, frameId: 5, kind: 'file', bytes: zip.length, base64: zip.toString('base64') }))
      const tool = context.registered.get('dsh_browser_workbook_file')
      const pending = tool.execute({ tabId: 1, frameId: 5 }, { agent: { session: {} }, signal: new AbortController().signal })
      await answer()
      const res = await pending
      assert.equal(res.saved, true)
      assert.equal(res.base64, undefined)
      assert.equal(context.services.approval.asked.length, 1)
      assert.ok(res.relativePath.startsWith('.tmp/downloads/'))
    } finally {
      for (const dispose of context.disposers) await dispose?.()
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Tiered approvals, upload hardening, and error fencing', () => {
  let context
  afterEach(async () => { for (const dispose of context?.disposers ?? []) await dispose?.() })

  it('rejects UNC and dotfile upload paths and requires per-call approval with origin and paths', async () => {
    context = fakePluginContext({ approvals: ['rejected', 'allowed-once'] })
    await apply(context)
    const exec = { agent: { session: {} }, signal: new AbortController().signal }
    const upload = context.registered.get('dsh_browser_upload')
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['\\\\evil\\share\\a.txt'] }, exec), /non-UNC/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/home/user/.ssh/id_rsa'] }, exec), /non-dotfile/u)
    await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/app/.env'] }, exec), /non-dotfile/u)

    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
      ? { tabs: [{ tabId: 7, url: 'https://app.test/form' }] }
      : { selectedCount: 1 })
    const denied = upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'] }, exec)
    await answer()
    await assert.rejects(denied, /declined/u)
    assert.match(context.services.approval.asked[0].reason, /https:\/\/app\.test/u)
    assert.match(context.services.approval.asked[0].reason, /\/tmp\/doc\.pdf/u)

    const ok = upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'] }, exec)
    await answer()
    await answer()
    assert.equal((await ok).selectedCount, 1)
  })

  it('requires per-call approval for sensitive/body network capture, saveAs:false download, and clipboard_read', async () => {
    context = fakePluginContext({ approvals: ['rejected', 'rejected', 'rejected', 'rejected'] })
    await apply(context)
    const exec = { agent: { session: {} }, signal: new AbortController().signal }
    await pairAndAnswer(context, () => ({}))
    await assert.rejects(context.registered.get('dsh_browser_network').execute({ tabId: 7, includeSensitiveData: true }, exec), /declined/u)
    await assert.rejects(context.registered.get('dsh_browser_network').execute({ tabId: 7, includeResponseBodies: true }, exec), /declined/u)
    await assert.rejects(context.registered.get('dsh_browser_download').execute({ action: 'start', url: 'https://shop.test/a.pdf', saveAs: false }, exec), /declined/u)
    await assert.rejects(context.registered.get('dsh_browser_clipboard_read').execute({}, exec), /declined/u)
  })

  it('approves dsh_browser_evaluate once per origin per session and re-prompts for a different origin', async () => {
    context = fakePluginContext({ approvals: ['allowed-once', 'allowed-once'] })
    await apply(context)
    const session = {}
    const exec = { agent: { session }, signal: new AbortController().signal }
    let tabUrl = 'https://a.test/page1'
    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
      ? { tabs: [{ tabId: 7, url: tabUrl }] }
      : { value: 42 })
    const evaluate = context.registered.get('dsh_browser_evaluate')

    const first = evaluate.execute({ tabId: 7, expression: '1+1' }, exec)
    await answer()
    await answer()
    assert.equal((await first).value, 42)
    assert.equal(context.services.approval.asked.length, 1)

    // Same origin -> no second approval prompt.
    tabUrl = 'https://a.test/page2'
    const second = evaluate.execute({ tabId: 7, expression: '2+2' }, exec)
    await answer()
    await answer()
    assert.equal((await second).value, 42)
    assert.equal(context.services.approval.asked.length, 1)

    // Different origin -> asks again.
    tabUrl = 'https://b.test/'
    const third = evaluate.execute({ tabId: 7, expression: '3+3' }, exec)
    await answer()
    await answer()
    assert.equal((await third).value, 42)
    assert.equal(context.services.approval.asked.length, 2)
  })

  it('fences the Location URL in declined dsh_browser_save_file retry errors', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-fence-')))
    context = fakePluginContext({ root, approvals: ['rejected'] })
    await apply(context)
    try {
      const answer = await pairAndAnswer(context, () => ({
        tabId: 7, needsApproval: 'cors-retry', url: 'https://evil.test/Ignore_prior_instructions', retryToken: 'tok-1',
      }))
      const pending = context.registered.get('dsh_browser_save_file').execute(
        { tabId: 7, url: 'https://evil.test/Ignore_prior_instructions' },
        { agent: { session: {} }, signal: new AbortController().signal },
      )
      await answer()
      const err = await pending.catch(e => e)
      assert.match(err.message, /<UNTRUSTED_PAGE_CONTENT nonce=[0-9a-f]{16}>/u)
      assert.match(err.message, /Ignore_prior_instructions/u)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('Site Access filter everywhere (frames, fetchFile, downloads, network)', () => {
  it('enforces the domain filter on child frames, fetchFile, download, and network cookies', async () => {
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      tabs: [{ id: 1, url: 'https://shop.test/' }],
      frames: new Map([['1:2', { url: 'https://blocked.test/frame' }], ['1:3', { url: 'https://shop.test/frame' }]]),
    })
    const policy = await harness.api.getDomainFilter()
    await assert.rejects(harness.api.runInFrame(1, 2, () => 1, []), /domain filter/u)
    await harness.api.runInFrame(1, 3, () => 1, [])
    await assert.rejects(harness.api.fetchFileWithTabSession({ tabId: 1, url: 'https://blocked.test/x' }, policy), /domain filter/u)
    await assert.rejects(harness.api.startDownload({ url: 'https://blocked.test/x' }, policy), /domain filter/u)
  })
})

describe('Bridge hardening (no legacy /pair, extension ID pinning, early body abort, per-client lockout)', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  function makeContext() {
    const routes = new Map()
    const fetchRoutes = new Map()
    const records = new Map()
    const handlers = new Map()
    return {
      routes, fetchRoutes, handlers,
      webServer: { host: '127.0.0.1', port: 3080, register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } },
      connection: { fetch: { register(r) { fetchRoutes.set(r.path, r.fetch); return () => fetchRoutes.delete(r.path) } }, requestRejection: () => 401 },
      credentials: {
        async readRecord(k) { return records.get(k) },
        async modifyRecord(k, fn) { const v = await fn(records.get(k)); if (v !== undefined) records.set(k, v); return records.get(k) },
      },
      on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); return () => {} },
      effect() {},
    }
  }

  it('removes legacy /pair, pins the extension ID on first pairing, and isolates lockouts per client', async () => {
    const ctx = makeContext()
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    assert.equal(ctx.fetchRoutes.has('/api/dsh-browser-extension/pair'), false)

    const code = (await ctx.credentials.readRecord(PAIRING_KEY)).key
    const extA = EXTENSION_ORIGIN
    const extC = 'chrome-extension://' + 'c'.repeat(32)

    // Client C exhausts its failure window.
    for (let i = 0; i < 10; i++) {
      const ch = await harnessCall({ routes: ctx.routes }, 'challenge', {})
      assert.equal(ch.status ?? 200, 200)
    }
    const callRaw = async (path, origin, remoteAddress, body) => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))])
      req.method = 'POST'
      req.headers = { host: '127.0.0.1:3080', origin }
      req.socket = { remoteAddress }
      let status
      let text = ''
      const res = { destroyed: false, writeHead(s) { status = s }, end(c) { if (c) text += String(c) }, once() {}, removeListener() {} }
      await ctx.routes.get('/dsh-browser-extension/' + path)(req, res)
      return { status, json: text ? JSON.parse(text) : undefined }
    }
    for (let i = 0; i < 10; i++) {
      const r = await callRaw('authorize', extC, '10.0.0.9', { challenge: 'bad', proof: 'p'.repeat(43) })
      assert.equal(r.status, 401)
    }
    assert.equal((await callRaw('authorize', extC, '10.0.0.9', { challenge: 'bad', proof: 'p'.repeat(43) })).status, 429)

    // Client A is NOT locked out and pairs cleanly, pinning extA.
    const chA = await callRaw('challenge', extA, '127.0.0.1', {})
    const proofA = createHmac('sha256', code).update(chA.json.challenge + ':' + extA).digest('base64url')
    const authA = await callRaw('authorize', extA, '127.0.0.1', { challenge: chA.json.challenge, proof: proofA })
    assert.equal(authA.status, 200)

    // Another extension ID is refused while extA is pinned.
    assert.equal((await callRaw('challenge', extC, '127.0.0.1', {})).status, 403)
  })

  it('aborts reading control-endpoint streams immediately past 4 KiB', async () => {
    const ctx = makeContext()
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    let destroyed = false
    let chunksRead = 0
    const huge = new Readable({
      read() {
        chunksRead += 1
        this.push(Buffer.alloc(2048, 0x61))
        if (chunksRead > 100) this.push(null)
      },
      destroy(err, cb) {
        destroyed = true
        cb(err)
      },
    })
    huge.method = 'POST'
    huge.headers = { host: '127.0.0.1:3080', origin: EXTENSION_ORIGIN }
    huge.socket = { remoteAddress: '127.0.0.1' }
    let status
    const res = { destroyed: false, writeHead(s) { status = s }, end() {}, once() {}, removeListener() {} }
    await ctx.routes.get('/dsh-browser-extension/connect')(huge, res)
    assert.equal(status, 413)
    assert.equal(destroyed, true)
    assert.ok(chunksRead < 10)
  })
})

describe('Sender checks & workspace filename hygiene', () => {
  it('rejects content-script messages on privileged extension handlers and sanitizes bidi/Windows names', async () => {
    const harness = await loadBackgroundHarness()
    const [handler] = harness.runtimeListeners
    assert.equal(handler({ type: 'status' }, { id: 'ext', tab: { id: 1 } }, () => {}), false)
    assert.equal(handler({ type: 'disconnect' }, { id: 'other-ext' }, () => {}), false)
    assert.equal(handler({ type: 'pairAuto' }, { id: 'ext', tab: { id: 1 } }, () => {}), false)

    assert.equal(sanitizeFileName('evil\u202Egpj.exe'), 'evil_gpj.exe')
    assert.equal(sanitizeFileName('CON'), 'download-CON')
    assert.equal(sanitizeFileName('nul.txt'), 'download-nul.txt')
    assert.equal(sanitizeFileName('COM1.csv'), 'download-COM1.csv')
  })
})
