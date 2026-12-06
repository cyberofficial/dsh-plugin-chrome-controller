import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { SENSITIVE_EXACT_QUERY_KEY, SENSITIVE_QUERY_KEY, redactSensitiveText, sanitizeEvaluationValue } from '../extension/evaluation-sanitize.js'
import {
  DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshHostBlocker, createDshOriginBlocker,
  isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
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
  downloadSearchImpl,
} = {}) {
  const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  const body = source.slice(0, source.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
  const msgStart = source.indexOf('chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {')
  const msgEnd = source.indexOf('chrome.runtime.onMessage.addListener(message => {', msgStart)
  const messageHandlerSnippet = source.slice(msgStart, msgEnd)
  const runtimeListeners = []
  const debuggerEventListeners = []
  const tabMap = new Map(tabs.map(tab => [tab.id, tab]))
  const downloads = []
  const scriptingCalls = []
  const debuggerAttachCalls = []
  const context = createContext({
    SENSITIVE_QUERY_KEY, SENSITIVE_EXACT_QUERY_KEY, redactSensitiveText, sanitizeEvaluationValue,
    DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, compileDomainFilter, createDshHostBlocker, createDshOriginBlocker,
    isAllowedExtensionUrl, isBlankFrameUrl, isBlankTabUrl, isHttpOrBlobHttpUrl, isHttpOrHttpsUrl, isLoopbackHostname, normalizeDshOrigin,
    PAGE_ERROR_PREFIX,
    AbortController, AbortSignal, URL, TextEncoder, TextDecoder, ReadableStream, Headers, Response,
    crypto, performance, setTimeout, clearTimeout,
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
        onUpdated: { addListener() {}, removeListener() {} },
        async query() { return [...tabMap.values()] },
        async get(id) {
          const tab = tabMap.get(id)
          if (!tab) throw new Error('No tab ' + String(id))
          return tab
        },
        async create({ url }) { return { id: 99, url, status: 'complete' } },
        async update(id, props) {
          const tab = tabMap.get(id)
          if (props?.url) tabMap.set(id, { ...tab, url: props.url, status: 'complete' })
          return tabMap.get(id)
        },
        async remove(id) { tabMap.delete(id) },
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
        onEvent: {
          addListener(fn) { debuggerEventListeners.push(fn) },
          removeListener(fn) {
            const idx = debuggerEventListeners.indexOf(fn)
            if (idx !== -1) debuggerEventListeners.splice(idx, 1)
          },
        },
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
        async cancel() {},
        async search({ id }) {
          if (downloadSearchImpl) return downloadSearchImpl(id, downloads)
          return id === 77 ? [{ id: 77, state: 'complete', url: downloads.at(-1)?.url ?? '', filename: 'f.bin', bytesReceived: 1, totalBytes: 1 }] : []
        },
      },
    },
  })
  const setup = trustedHosts ? `activeSession = { origin: ${JSON.stringify(dshOrigin ?? DEFAULT_DSH_ORIGIN)}, sessionToken: "t", trustedHosts: ${JSON.stringify(trustedHosts)} };` : ''
  const api = runInContext(body + '\n' + messageHandlerSnippet + '\n' + setup + '\n;({ executeBrowserOperationNow, withDebugger, listFrames, runInFrame, fetchWorkbookFile, fetchFileWithTabSession, fetchFileApprovedRetry, startDownload, getDomainFilter, captureNetwork, requestPairTokenFromWorker, verifyPollResponse, computePairingHmac })', context)
  return { api, downloads, scriptingCalls, debuggerAttachCalls, runtimeListeners, debuggerEventListeners, tabMap }
}

describe('DSH origin hard-deny & scheme allowlist', () => {
  it('blocks saved DSH origin, loopback aliases on DSH port, and trustedHosts while allowing other loopback ports', () => {
    const blocker = createDshOriginBlocker('http://127.0.0.1:4567', ['dsh.example.ts.net', 'proxy.internal:8443'])
    for (const blocked of [
      'http://127.0.0.1:4567/',
      'http://127.0.0.2:4567/',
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
      const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list'
        ? { tabs: [{ tabId: 1, url: 'https://excel.officeapps.live.com/sheet' }] }
        : { tabId: 1, frameId: 5, kind: 'file', bytes: zip.length, base64: zip.toString('base64') })
      const tool = context.registered.get('dsh_browser_workbook_file')
      const pending = tool.execute({ tabId: 1, frameId: 5 }, { agent: { session: {} }, signal: new AbortController().signal })
      await answer()
      await answer()
      const res = await pending
      assert.equal(res.saved, true)
      assert.equal(res.base64, undefined)
      assert.equal(context.services.approval.asked.length, 1)
      assert.match(context.services.approval.asked[0].reason, /https:\/\/excel\.officeapps\.live\.com/u)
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
    const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list' ? { tabs: [{ tabId: 7, url: 'https://shop.test/' }] } : {})
    const netSensitive = context.registered.get('dsh_browser_network').execute({ tabId: 7, includeSensitiveData: true }, exec)
    await answer()
    await assert.rejects(netSensitive, /declined/u)
    assert.match(context.services.approval.asked[0].reason, /https:\/\/shop\.test/u)

    const netBody = context.registered.get('dsh_browser_network').execute({ tabId: 7, includeResponseBodies: true }, exec)
    await answer()
    await assert.rejects(netBody, /declined/u)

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

describe('Review follow-up fixes (origin binding, cookie stripping, blob filter, New Tab / about:blank, DSH retry, streamed cap, bad serverProof)', () => {
  it('binds cross-origin frameId evaluate and rejects navigate-then-evaluate / TOCTOU origin changes', async () => {
    const context = fakePluginContext({ approvals: ['allowed-once', 'allowed-once'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const answer = await pairAndAnswer(context, cmd => {
        if (cmd.method === 'tabs.list') return { tabs: [{ tabId: 7, url: 'https://parent.test/' }] }
        if (cmd.method === 'page.frames') {
          return { frames: [{ frameId: 0, url: 'https://parent.test/', origin: 'https://parent.test' }, { frameId: 5, url: 'https://embed.test/widget', origin: 'https://embed.test' }] }
        }
        return { value: 'ok' }
      })

      // 1. Cross-origin frameId approves embed.test (not parent.test) and sends expectedOrigin.
      const pendingFrame = context.registered.get('dsh_browser_evaluate').execute({ tabId: 7, frameId: 5, expression: 'location.origin' }, exec)
      const framesCmd = await answer()
      assert.equal(framesCmd.method, 'page.frames')
      const evalCmd = await answer()
      assert.equal(evalCmd.method, 'page.evaluate')
      assert.equal(evalCmd.params.expectedOrigin, 'https://embed.test')
      assert.match(context.services.approval.asked[0].reason, /https:\/\/embed\.test/u)
      assert.equal((await pendingFrame).value, 'ok')

      // 2. Sequence mixing navigate and evaluate stamps expectedOrigin on evaluate step.
      const seqPending = context.registered.get('dsh_browser_sequence').execute({
        tabId: 7,
        steps: [
          { action: 'navigate', url: 'https://other.test/' },
          { action: 'evaluate', expression: 'document.cookie' },
        ],
      }, exec)
      await answer()
      const seqCmd = await answer()
      assert.equal(seqCmd.method, 'page.sequence')
      assert.equal(seqCmd.params.steps[1].params.expectedOrigin, 'https://parent.test')
      await seqPending
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }

    // 3. Extension rejects TOCTOU origin change on page.evaluate (tab & frame) and page.uploadFiles.
    const harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://evil.test/' }],
      frames: new Map([['1:5', { url: 'https://evil.test/frame', parentFrameId: 0 }]]),
    })
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.evaluate', { tabId: 1, expression: '1', expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.evaluate', { tabId: 1, frameId: 5, expression: '1', expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['/tmp/doc.pdf'], expectedOrigin: 'https://approved.test' }),
      /origin changed after approval/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['//evil/share/a.txt'] }),
      /non-UNC/u,
    )
    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.uploadFiles', { tabId: 1, selector: 'input[type=file]', paths: ['/\\evil\\share\\a.txt'] }),
      /non-UNC/u,
    )

    // 4. End-to-end sequence evaluate: succeeds on matching origin, refuses navigate-then-evaluate across origins.
    const seqHarness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'https://approved.test/start' }],
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') {
          if (params.expression === '1+1') return { result: { type: 'number', value: 42 } }
          return { result: { value: { width: 800, height: 600 } } }
        }
        return {}
      },
    })
    const okSeq = await seqHarness.api.executeBrowserOperationNow('page.sequence', {
      tabId: 1,
      steps: [{ action: 'evaluate', method: 'page.evaluate', params: { tabId: 1, expression: '1+1', expectedOrigin: 'https://approved.test' } }],
    })
    assert.equal(okSeq.ok, true)
    assert.equal(okSeq.completedSteps, 1)
    assert.equal(okSeq.results[0].result.value, 42)

    const blockedSeq = await seqHarness.api.executeBrowserOperationNow('page.sequence', {
      tabId: 1,
      steps: [
        { action: 'navigate', method: 'page.navigate', params: { tabId: 1, url: 'https://other.test/' } },
        { action: 'evaluate', method: 'page.evaluate', params: { tabId: 1, expression: '1+1', expectedOrigin: 'https://approved.test' } },
      ],
    })
    assert.equal(blockedSeq.ok, false)
    assert.equal(blockedSeq.failedStep, 2)
    assert.equal(blockedSeq.failedAction, 'evaluate')
    assert.match(blockedSeq.error, /origin changed after approval/u)
  })

  it('rejects // and /\\ UNC paths and DSH save_file retry targets in the plugin', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-retry-dsh-')))
    const context = fakePluginContext({ root, approvals: ['allowed-once'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const upload = context.registered.get('dsh_browser_upload')
      await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['//host/share/a'] }, exec), /non-UNC/u)
      await assert.rejects(upload.execute({ tabId: 7, selector: 'input[type=file]', paths: ['/\\host\\share\\a'] }, exec), /non-UNC/u)

      const answer = await pairAndAnswer(context, () => ({
        tabId: 7, needsApproval: 'redirect', url: 'https://shop.test/dl', status: 302, location: 'http://127.0.0.2:3080/api/secret', retryToken: 'tok',
      }))
      const pending = context.registered.get('dsh_browser_save_file').execute({ tabId: 7, url: 'https://shop.test/dl' }, exec)
      await answer()
      await assert.rejects(pending, /DSH Web origin/u)
      assert.equal(context.services.approval.asked.length, 0)
    } finally {
      for (const dispose of context.disposers) await dispose?.()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('strips DSH/loopback cookies and Cookie/Set-Cookie headers on other loopback ports during network capture', async () => {
    let cookieQueryUrls
    let harness
    harness = await loadBackgroundHarness({
      tabs: [{ id: 1, url: 'http://127.0.0.1:5173/app' }],
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate') return { result: { value: { width: 800, height: 600 } } }
        if (method === 'Network.enable') {
          for (const emit of harness.debuggerEventListeners) {
            emit({ tabId: 1 }, 'Network.requestWillBeSent', {
              requestId: 'r1',
              request: { url: 'http://127.0.0.1:5173/api', method: 'GET', headers: { Cookie: 'dsh_owner=secret' } },
              type: 'Fetch',
            })
            emit({ tabId: 1 }, 'Network.responseReceived', {
              requestId: 'r1',
              response: { url: 'http://127.0.0.1:5173/api', status: 200, headers: { 'Set-Cookie': 'dsh_owner=secret2' } },
            })
            emit({ tabId: 1 }, 'Network.requestWillBeSent', {
              requestId: 'r2',
              request: { url: 'https://api.shop.test/me', method: 'GET', headers: { Cookie: 'shop=ok' } },
              type: 'Fetch',
            })
          }
          return {}
        }
        if (method === 'Network.getCookies') {
          cookieQueryUrls = params.urls
          return {
            cookies: [
              { name: 'dsh_owner', value: 'secret', domain: '127.0.0.1', path: '/' },
              { name: 'shop', value: 'ok', domain: 'api.shop.test', path: '/' },
            ],
          }
        }
        return {}
      },
    })
    const res = await harness.api.executeBrowserOperationNow('page.networkCapture', {
      tabId: 1,
      durationMs: 0,
      includeSensitiveData: true,
    })
    assert.deepEqual([...cookieQueryUrls], ['https://api.shop.test/me'])
    assert.deepEqual([...res.cookies.map(c => c.name)], ['shop'])
    const loopbackReq = res.requests.find(r => r.url.startsWith('http://127.0.0.1:5173'))
    assert.equal(loopbackReq.requestHeaders.Cookie, '[REDACTED]')
    assert.equal(loopbackReq.response.headers['Set-Cookie'], '[REDACTED]')
    const remoteReq = res.requests.find(r => r.url === 'https://api.shop.test/me')
    assert.equal(remoteReq.requestHeaders.Cookie, 'shop=ok')
  })

  it('allows blob: saves under active Site Access whitelist/blacklist and supports New Tab / about:blank / about:srcdoc', async () => {
    const allowedBlob = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      tabs: [{ id: 1, url: 'https://shop.test/' }],
      wopiPayload: { via: 'page', finalUrl: 'blob:https://shop.test/uuid', bytes: 1, base64: 'QQ==' },
    })
    const policy = await allowedBlob.api.getDomainFilter()
    const ok = await allowedBlob.api.fetchFileWithTabSession({ tabId: 1, url: 'blob:https://shop.test/uuid' }, policy)
    assert.equal(ok.via, 'page')
    await assert.rejects(
      allowedBlob.api.fetchFileWithTabSession({ tabId: 1, url: 'blob:https://evil.test/uuid' }, policy),
      /domain filter/u,
    )

    // New Tab (chrome://newtab/) and about:blank tabs can be listed, activated, navigated, and closed, but never debugged.
    const newTabHarness = await loadBackgroundHarness({
      tabs: [
        { id: 10, url: 'chrome://newtab/' },
        { id: 11, url: 'about:blank' },
        { id: 12, url: 'chrome://settings/' },
      ],
      frames: new Map([
        ['15:0', { url: 'https://shop.test/' }],
        ['15:2', { url: 'about:blank', parentFrameId: 0 }],
        ['15:3', { url: 'about:srcdoc', parentFrameId: 0 }],
      ]),
    })
    newTabHarness.tabMap.set(15, { id: 15, url: 'https://shop.test/' })
    const listed = await newTabHarness.api.executeBrowserOperationNow('tabs.list', {})
    assert.deepEqual(listed.tabs.map(t => t.tabId), [10, 11, 15])
    await assert.rejects(newTabHarness.api.withDebugger(10, () => {}), /Only HTTP and HTTPS/u)
    const nav = await newTabHarness.api.executeBrowserOperationNow('page.navigate', { tabId: 10, url: 'https://shop.test/' })
    assert.equal(nav.url, 'https://shop.test/')
    assert.equal((await newTabHarness.api.executeBrowserOperationNow('tabs.activate', { tabId: 11 })).tabId, 11)
    assert.equal((await newTabHarness.api.executeBrowserOperationNow('tabs.close', { tabId: 11 })).closed, true)

    // about:blank / about:srcdoc frames run when their parent tab is allowed.
    await newTabHarness.api.runInFrame(15, 2, () => 1, [])
    await newTabHarness.api.runInFrame(15, 3, () => 1, [])
  })

  it('rejects DSH trustedHost in workbookFile, streamed workbook overflow without content-length, and bad serverProof', async () => {
    const excelUrl = 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1'
    const dshWorkbook = await loadBackgroundHarness({
      trustedHosts: ['contoso.sharepoint.com'],
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
    })
    await assert.rejects(dshWorkbook.api.fetchWorkbookFile(1, 5, await dshWorkbook.api.getDomainFilter()), /DSH Web origin/u)

    const streamOverflow = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: excelUrl }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024))
          controller.enqueue(new Uint8Array(5 * 1024 * 1024))
          controller.close()
        },
      }), { status: 200 }),
    })
    await assert.rejects(streamOverflow.api.fetchWorkbookFile(1, 5, await streamOverflow.api.getDomainFilter()), /byte limit/u)

    const badProofHarness = await loadBackgroundHarness({
      fetchImpl: async url => {
        if (String(url).endsWith('/challenge')) return Response.json({ protocol: 2, challenge: 'ch-1' })
        return Response.json({ protocol: 2, pairToken: 'pt-1', serverProof: 'forged-proof' })
      },
    })
    await assert.rejects(
      badProofHarness.api.requestPairTokenFromWorker('http://127.0.0.1:3080', 'a'.repeat(24)),
      /failed pairing server verification/u,
    )

    const oldProtocolHarness = await loadBackgroundHarness({
      fetchImpl: async () => Response.json({ protocol: 1, challenge: 'ch-1' }),
    })
    await assert.rejects(
      oldProtocolHarness.api.requestPairTokenFromWorker('http://127.0.0.1:3080', 'a'.repeat(24)),
      /protocol mismatch/u,
    )
  })
})

describe('Protocol v2, persistent pin, per-Origin challenge cap, poll MAC, bind-host blocking, downloads & documentId pinning', () => {
  let bridge
  afterEach(async () => { await bridge?.close(); bridge = undefined })

  function makePersistentContext(host = '127.0.0.1') {
    const routes = new Map()
    const fetchRoutes = new Map()
    const records = new Map()
    const handlers = new Map()
    return {
      routes, fetchRoutes, records, handlers,
      webServer: { host, port: 3080, register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path) } },
      connection: { fetch: { register(r) { fetchRoutes.set(r.path, r.fetch); return () => fetchRoutes.delete(r.path) } }, requestRejection: () => 401 },
      credentials: {
        async readRecord(k) { return records.get(k) },
        async modifyRecord(k, fn) { const v = await fn(records.get(k)); if (v !== undefined) records.set(k, v); return records.get(k) },
      },
      on(ev, fn) { handlers.set(ev, [...(handlers.get(ev) ?? []), fn]); return () => {} },
      effect() {},
    }
  }

  async function callBridge(ctx, path, origin, body) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.headers = { host: '127.0.0.1:3080', origin }
    req.socket = { remoteAddress: '127.0.0.1' }
    let status
    let text = ''
    const res = { destroyed: false, writeHead(s) { status = s }, end(c) { if (c) text += String(c) }, once() {}, removeListener() {} }
    await ctx.routes.get('/dsh-browser-extension/' + path)(req, res)
    return { status, json: text ? JSON.parse(text) : undefined }
  }

  it('returns 426 for protocol-1 pairingCode requests, persists extension pin across restarts, and resets pin on code rotation', async () => {
    const ctx = makePersistentContext('172.19.0.4')
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    assert.equal(bridge.isDshOriginUrl('http://172.19.0.4:3080/api'), true)

    const code = (await ctx.credentials.readRecord(PAIRING_KEY)).key
    const extA = EXTENSION_ORIGIN
    const extC = 'chrome-extension://' + 'c'.repeat(32)

    const outdated = await callBridge(ctx, 'authorize', extA, { pairingCode: code })
    assert.equal(outdated.status, 426)
    assert.match(outdated.json.error, /protocol 2 required/u)

    // Per-Origin challenge cap: extC hits 4 pending challenges while extA is unaffected.
    for (let i = 0; i < 4; i++) assert.equal((await callBridge(ctx, 'challenge', extC, {})).status, 200)
    assert.equal((await callBridge(ctx, 'challenge', extC, {})).status, 429)

    const chA = await callBridge(ctx, 'challenge', extA, {})
    assert.equal(chA.status, 200)
    assert.equal(chA.json.protocol, 2)
    const proofA = createHmac('sha256', code).update(chA.json.challenge + ':' + extA).digest('base64url')
    const authA = await callBridge(ctx, 'authorize', extA, { challenge: chA.json.challenge, proof: proofA })
    assert.equal(authA.status, 200)
    assert.equal(authA.json.protocol, 2)
    const connA = await callBridge(ctx, 'connect', extA, { pairToken: authA.json.pairToken })
    assert.equal(connA.status, 200)
    assert.equal(connA.json.protocol, 2)
    assert.ok(connA.json.trustedHosts.includes('172.19.0.4:3080'))

    // Restart bridge on same credentials store -> extC is still pinned out.
    await bridge.close()
    ctx.routes.clear()
    ctx.fetchRoutes.clear()
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    assert.equal((await callBridge(ctx, 'challenge', extC, {})).status, 403)

    // Rotate pairing code -> pin clears and extC can pair.
    const rotateRes = await ctx.fetchRoutes.get('/api/dsh-browser-extension/pairing')(new Request('http://127.0.0.1:3080/api/dsh-browser-extension/pairing', {
      method: 'POST',
      headers: { accept: 'application/json' },
    }))
    const rotatedCode = (await rotateRes.json()).pairingCode
    const chC = await callBridge(ctx, 'challenge', extC, {})
    assert.equal(chC.status, 200)
    const proofC = createHmac('sha256', rotatedCode).update(chC.json.challenge + ':' + extC).digest('base64url')
    assert.equal((await callBridge(ctx, 'authorize', extC, { challenge: chC.json.challenge, proof: proofC })).status, 200)
  })

  it('signs poll responses with HMAC and rejects tampered mac or replayed seq in the extension', async () => {
    const ctx = makePersistentContext()
    bridge = await BrowserExtensionBridge.create(ctx, { operationTimeoutMs: 1000 })
    const code = (await ctx.credentials.readRecord(PAIRING_KEY)).key
    const ch = await callBridge(ctx, 'challenge', EXTENSION_ORIGIN, {})
    const proof = createHmac('sha256', code).update(ch.json.challenge + ':' + EXTENSION_ORIGIN).digest('base64url')
    const auth = await callBridge(ctx, 'authorize', EXTENSION_ORIGIN, { challenge: ch.json.challenge, proof })
    const conn = await callBridge(ctx, 'connect', EXTENSION_ORIGIN, { pairToken: auth.json.pairToken })

    const reqPromise = bridge.request('tabs.list', {})
    const poll = await callBridge(ctx, 'poll', EXTENSION_ORIGIN, { sessionToken: conn.json.sessionToken })
    assert.equal(poll.status, 200)
    assert.equal(poll.json.seq, 1)
    assert.equal(typeof poll.json.mac, 'string')
    await callBridge(ctx, 'respond', EXTENSION_ORIGIN, { sessionToken: conn.json.sessionToken, id: poll.json.commands[0].id, ok: true, result: { tabs: [] } })
    await reqPromise

    const harness = await loadBackgroundHarness()
    const pollMacKey = await harness.api.computePairingHmac(code, 'poll:' + ch.json.challenge + ':' + conn.json.sessionToken)
    const session = { sessionToken: conn.json.sessionToken, pollMacKey }
    await harness.api.verifyPollResponse(session, poll.json)
    // Replay of seq 1 rejected.
    await assert.rejects(harness.api.verifyPollResponse(session, poll.json), /replayed or stale/u)
    // Tampered mac rejected.
    await assert.rejects(harness.api.verifyPollResponse(session, { ...poll.json, seq: 2, mac: 'tampered' }), /authenticity verification/u)
  })

  it('pins documentId in runInFrame, verifies CDP location.origin, blocks finalUrl downloads & unowned downloadIds, and enforces workbookFile body timeout', async () => {
    const harness = await loadBackgroundHarness({
      domainFilter: { mode: 'whitelist', domains: ['shop.test'] },
      tabs: [{ id: 1, url: 'https://shop.test/' }],
      frames: new Map([
        ['1:4', { url: 'https://shop.test/sub', parentFrameId: 0, documentId: 'doc-42' }],
        ['1:5', { url: 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1' }],
      ]),
      debuggerCommandImpl: async (_target, method, params) => {
        if (method === 'Page.enable') return {}
        if (method === 'Runtime.evaluate' && params.expression === 'location.origin') {
          return { result: { value: 'https://other.test' } }
        }
        return { result: { value: { width: 800, height: 600 } } }
      },
      downloadSearchImpl: (id, dls) => id === 77
        ? [{ id: 77, state: 'complete', url: dls.at(-1)?.url, finalUrl: 'https://blocked.test/payload.exe', filename: 'p.exe', bytesReceived: 1, totalBytes: 1 }]
        : [],
    })

    await harness.api.runInFrame(1, 4, () => 1, [])
    assert.deepEqual([...harness.scriptingCalls.at(-1).target.documentIds], ['doc-42'])

    await assert.rejects(
      harness.api.executeBrowserOperationNow('page.evaluate', { tabId: 1, expression: '1', expectedOrigin: 'https://shop.test' }),
      /origin changed after approval/u,
    )

    await assert.rejects(harness.api.startDownload({ url: 'https://shop.test/dl' }), /domain filter/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.status', { downloadId: 999 }), /started by this browser session/u)
    await assert.rejects(harness.api.executeBrowserOperationNow('downloads.cancel', { downloadId: 999 }), /started by this browser session/u)

    // workbookFile body read honors signal abort (timeout path).
    const stallController = new AbortController()
    const stallHarness = await loadBackgroundHarness({
      frames: new Map([['1:5', { url: 'https://excel.officeapps.live.com/x/_layouts/xlviewerinternal.aspx?id=1' }]]),
      wopiPayload: { wopisrc: 'https://contoso.sharepoint.com/wopi/files/1', token: 'tok' },
      fetchImpl: async () => new Response(new ReadableStream({
        start() { setTimeout(() => stallController.abort(new Error('request timed out')), 20) },
      }), { status: 200 }),
    })
    await assert.rejects(
      stallHarness.api.fetchWorkbookFile(1, 5, await stallHarness.api.getDomainFilter(), stallController.signal),
      /request timed out/u,
    )
  })

  it('strips control and bidi characters from approval prompts', async () => {
    const context = fakePluginContext({ approvals: ['rejected', 'rejected'] })
    await apply(context)
    try {
      const exec = { agent: { session: {} }, signal: new AbortController().signal }
      const answer = await pairAndAnswer(context, cmd => cmd.method === 'tabs.list' ? { tabs: [{ tabId: 7, url: 'https://app.test/' }] } : {})
      const upload = context.registered.get('dsh_browser_upload').execute({
        tabId: 7,
        selector: 'input[type=file]',
        paths: ['/tmp/safe\nFAKE PROMPT\u202Egpj.exe'],
      }, exec)
      await answer()
      await assert.rejects(upload, /declined/u)
      assert.ok(!/[\n\u202E]/u.test(context.services.approval.asked[0].reason))
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })
})
