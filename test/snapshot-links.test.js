import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import {
  MASK_QUERY_KEYS_SOURCE, MAX_LINK_URL_CHARS, SENSITIVE_QUERY_KEY, TOKEN_MASK_REPLACEMENT, TOKEN_MASK_RULES, boundLinkUrl,
  boundSnapshotLinks, elideDataUrl,
} from '../extension/evaluation-sanitize.js'
import { DOMAIN_FILTER_KEY, compileDomainFilter } from '../extension/origin.js'
import { apply } from '../lib/index.js'
import { call, fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. frameSnapshotPayload is injected into frames as a
// self-contained function, so its source can be evaluated with a fake DOM.
// The pattern accepts CRLF so a Windows checkout (core.autocrlf) still loads it.
const extractFrameSnapshotPayload = text => /function frameSnapshotPayload\([\s\S]*?\r?\n\}\r?\n/u.exec(text)
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
const match = extractFrameSnapshotPayload(source)
assert.ok(match, 'frameSnapshotPayload is present in background.js')

function fakeFrame({ anchors = [], href = 'https://shop.test/account', title = 'Billing', text = 'visible text' } = {}) {
  const document = {
    title,
    body: { innerText: text },
    querySelectorAll(selector) { return selector === 'a[href]' ? anchors : [] },
    querySelector() { return null },
  }
  return { document, location: { href }, window: {} }
}

function loadFrameSnapshotPayload(frame = fakeFrame()) {
  return new Function('document', 'location', 'window',
    match[0] + '\nreturn frameSnapshotPayload')(frame.document, frame.location, frame.window)
}

function link(text, url) {
  return { innerText: text, href: url, getAttribute: () => null }
}

const LONG_TEXT = 'x'.repeat(200)

describe('frameSnapshotPayload behavior', () => {
  it('is extracted from a CRLF checkout of background.js', () => {
    const crlf = source.replace(/\r?\n/gu, '\r\n')
    const extracted = extractFrameSnapshotPayload(crlf)
    assert.ok(extracted, 'frameSnapshotPayload is found in a CRLF copy')
    assert.equal(extracted[0].replace(/\r\n/gu, '\n'), match[0].replace(/\r\n/gu, '\n'))
  })

  const run = (anchors, maxChars, maxLinks, includeLinks) => {
    return loadFrameSnapshotPayload(fakeFrame({ anchors }))(
    maxChars, maxLinks, includeLinks, TOKEN_MASK_RULES, TOKEN_MASK_REPLACEMENT,
  )
  }

  it('caps links at maxLinks, trims text, and reports totalLinks and linksTruncated', () => {
    const anchors = Array.from({ length: 5 }, (_, index) => link(LONG_TEXT, 'https://shop.test/a/' + String(index)))
    const payload = run(anchors, 1_000, 2, true)
    assert.equal(payload.links.length, 2)
    assert.equal(payload.links[0].text.length, 120)
    assert.equal(payload.totalLinks, 5)
    assert.equal(payload.linksTruncated, true)
  })

  it('masks access tokens and Bearer values in link URLs and text', () => {
    const anchors = [
      link('Authorization: Bearer tok_123', 'https://shop.test/inv?access_token=secret&x=1'),
    ]
    const payload = run(anchors, 1_000, 100, true)
    assert.equal(payload.links[0].url, 'https://shop.test/inv?access_token=<redacted>&x=1')
    assert.equal(payload.links[0].urlMasked, true)
    assert.equal(payload.links[0].text, 'Authorization: Bearer <redacted>')
    assert.equal(payload.url, 'https://shop.test/account')
    assert.equal(payload.pageUrlMasked, undefined)
  })

  it('leaves an ordinary query key usable and unflagged', () => {
    const payload = run([link('cats', 'https://shop.test/search?keyword=cats&page=2')], 1_000, 100, true)
    assert.deepEqual(payload.links[0], { text: 'cats', url: 'https://shop.test/search?keyword=cats&page=2' })
  })

  it('masks the same sensitive query keys as dsh_browser_evaluate', () => {
    const anchors = [
      link('statement', 'https://shop.test/file?token=abc&key=k1&secret=s1&password=p1&session=sid&signature=sig&expires=1&page=2'),
    ]
    const payload = run(anchors, 1_000, 100, true)
    assert.equal(
      payload.links[0].url,
      'https://shop.test/file?token=<redacted>&key=<redacted>&secret=<redacted>&password=<redacted>&session=<redacted>&signature=<redacted>&expires=<redacted>&page=2',
    )
  })

  it('masks with the shared token rules instead of restating them', () => {
    assert.match(source, /JSON\.stringify\(TOKEN_MASK_RULES\)/u)
    assert.doesNotMatch(source, /\(\?:token\|key\|secret/u)
  })

  it('returns an empty links array with the total still reported when includeLinks is false', () => {
    const anchors = [link('one', 'https://shop.test/1'), link('two', 'https://shop.test/2')]
    const payload = run(anchors, 1_000, 100, false)
    assert.deepEqual(payload.links, [])
    assert.equal(payload.totalLinks, 2)
    assert.equal(payload.linksTruncated, false)
    assert.equal(payload.text, 'visible text')
  })

  it('defaults to 100 links without truncation for a small page', () => {
    const anchors = Array.from({ length: 3 }, (_, index) => link('link ' + String(index), 'https://shop.test/' + String(index)))
    const payload = run(anchors, 1_000, undefined, undefined)
    assert.equal(payload.links.length, 3)
    assert.equal(payload.totalLinks, 3)
    assert.equal(payload.linksTruncated, false)
  })

  it('pins the default cap at 100 links on a larger page', () => {
    const anchors = Array.from({ length: 150 }, (_, index) => link('link ' + String(index), 'https://shop.test/' + String(index)))
    const payload = run(anchors, 1_000, undefined, undefined)
    assert.equal(payload.links.length, 100)
    assert.equal(payload.totalLinks, 150)
    assert.equal(payload.linksTruncated, true)
  })

  it('masks lowercase run-together credential keys in frame URLs', () => {
    const payload = run([
      link('app', 'https://shop.test/app?appkey=APPSECRET&oauth=OAUTHSECRET&keyword=cats'),
    ], 1_000, 100, true)
    assert.equal(payload.links[0].url, 'https://shop.test/app?appkey=<redacted>&oauth=<redacted>&keyword=cats')
    assert.equal(payload.links[0].urlMasked, true)
  })

  it('masks a sensitive query nested inside another URL value', () => {
    const payload = run([
      link('next', 'https://shop.test/cb?next=/a?token=NESTED&appkey=APPKEY&keyword=cats'),
    ], 1_000, 100, true)
    assert.equal(payload.links[0].url, 'https://shop.test/cb?next=/a?token=<redacted>&appkey=<redacted>&keyword=cats')
    assert.equal(payload.links[0].urlMasked, true)
  })
})


const SNAPSHOT_REPLY = { title: 'Billing', url: 'https://shop.test/', text: 'hi', links: [], totalLinks: 0, linksTruncated: false }

describe('dsh_browser_snapshot link bounds', () => {
  let context
  const exec = () => ({ name: 'dsh_browser_snapshot', callId: 'call-1', agent: { session: { header: { cwd: '/tmp' } } }, signal: new AbortController().signal })

  beforeEach(async () => {
    context = fakePluginContext()
    await apply(context)
  })

  afterEach(async () => {
    for (const dispose of context?.disposers ?? []) await dispose?.()
  })

  it('passes the default maxLinks and includeLinks to the extension', async () => {
    const answer = await pairAndAnswer(context, () => SNAPSHOT_REPLY)
    const pending = context.registered.get('dsh_browser_snapshot').execute({ tabId: 7 }, exec())
    const command = await answer()
    assert.equal(command.method, 'page.snapshot')
    assert.deepEqual(command.params, { tabId: 7, maxLinks: 100, includeLinks: true })
    assert.deepEqual(await pending, SNAPSHOT_REPLY)
  })

  it('passes explicit maxLinks and includeLinks through', async () => {
    const answer = await pairAndAnswer(context, () => SNAPSHOT_REPLY)
    const pending = context.registered.get('dsh_browser_snapshot').execute({ tabId: 7, maxLinks: 5, includeLinks: false }, exec())
    const command = await answer()
    assert.deepEqual(command.params, { tabId: 7, maxLinks: 5, includeLinks: false })
    await pending
  })

  it('rejects out-of-range maxLinks before contacting the extension', async () => {
    const tool = context.registered.get('dsh_browser_snapshot')
    await assert.rejects(tool.execute({ tabId: 7, maxLinks: 0 }, exec()), /maxLinks must be an integer between 1 and 100/u)
    await assert.rejects(tool.execute({ tabId: 7, maxLinks: 101 }, exec()), /maxLinks must be an integer between 1 and 100/u)
  })

  it('rejects a non-boolean includeLinks', async () => {
    const tool = context.registered.get('dsh_browser_snapshot')
    await assert.rejects(tool.execute({ tabId: 7, includeLinks: 'yes' }, exec()), /Invalid browser argument: includeLinks/u)
  })
})


const NORMAL_URL = 'https://shop.test/invoices/42?page=2'
const LONG_URL = 'https://shop.test/report?q=' + 'a'.repeat(5_000)
const DATA_URL = 'data:application/pdf;base64,' + 'A'.repeat(40_000)
const LONG_MIME_DATA_URL = 'data:' + 'x'.repeat(5_000) + ';base64,AAAA'

describe('boundLinkUrl', () => {
  it('keeps a normal URL and a short data: URL unchanged', () => {
    assert.deepEqual(boundLinkUrl(NORMAL_URL), { url: NORMAL_URL })
    assert.deepEqual(boundLinkUrl('data:text/plain,hi'), { url: 'data:text/plain,hi' })
  })

  it('cuts a long URL and reports its original length', () => {
    const bounded = boundLinkUrl(LONG_URL)
    assert.equal(bounded.url, LONG_URL.slice(0, MAX_LINK_URL_CHARS))
    assert.equal(bounded.urlTruncated, true)
    assert.equal(bounded.urlChars, LONG_URL.length)
  })

  it('elides a data: URL with the shared evaluation rule', () => {
    assert.deepEqual(boundLinkUrl(DATA_URL), { url: elideDataUrl(DATA_URL), urlElided: true, urlChars: DATA_URL.length })
  })

  it('keeps an elided data: URL with page-controlled metadata within the cap', () => {
    for (const url of [LONG_MIME_DATA_URL, 'data:' + 'x'.repeat(MAX_LINK_URL_CHARS * 3) + ',AAAA']) {
      const bounded = boundLinkUrl(url)
      assert.equal(bounded.urlElided, true)
      assert.equal(bounded.urlChars, url.length)
      assert.ok(bounded.url.length <= MAX_LINK_URL_CHARS, String(bounded.url.length))
      assert.ok(bounded.url.length < url.length)
    }
  })

  it('bounds the page URL itself and flags it', () => {
    const bounded = boundSnapshotLinks({ url: DATA_URL, links: [] })
    assert.equal(bounded.url, elideDataUrl(DATA_URL))
    assert.equal(bounded.pageUrlElided, true)
    assert.equal(bounded.pageUrlChars, DATA_URL.length)
    const long = boundSnapshotLinks({ url: LONG_URL, links: [] })
    assert.equal(long.url.length, MAX_LINK_URL_CHARS)
    assert.equal(long.pageUrlTruncated, true)
    assert.deepEqual(boundSnapshotLinks({ url: NORMAL_URL, links: [] }), { url: NORMAL_URL, links: [] })
  })

  it('leaves the link counts and a missing link list untouched', () => {
    const payload = { links: [], totalLinks: 9, linksTruncated: true }
    assert.deepEqual(boundSnapshotLinks(payload), payload)
    assert.equal(boundSnapshotLinks(undefined), undefined)
  })
})

async function browserWorkerSource() {
  const worker = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')
  return worker.slice(0, worker.indexOf('chrome.runtime.onInstalled.addListener'))
    .replace(/^import\s[\s\S]*?from\s+'[^']+'\r?\n/gmu, '')
}

// Runs page.snapshot through the service worker with a fake page. The main
// document path evaluates the worker's expression in the page context; the
// frame path injects frameSnapshotPayload the way chrome.scripting does.
async function snapshotWorker(anchors, frameOptions = {}, injections = []) {
  const pageFrame = fakeFrame({ anchors, ...frameOptions })
  const page = createContext({ document: pageFrame.document, location: pageFrame.location })
  const context = createContext({
    SENSITIVE_QUERY_KEY, MASK_QUERY_KEYS_SOURCE, TOKEN_MASK_RULES, TOKEN_MASK_REPLACEMENT, boundSnapshotLinks, elideDataUrl,
    AbortController, AbortSignal, URL, performance, setTimeout, clearTimeout, DOMAIN_FILTER_KEY, compileDomainFilter,
    chrome: {
      storage: { onChanged: { addListener() {} }, local: { async setAccessLevel() {}, async get() { return {} } } },
      tabs: { async get() { return { id: 42, url: 'https://shop.test/account' } } },
      scripting: {
        async executeScript({ func, args }) {
          injections.push(args)
          const frame = fakeFrame({ anchors, ...frameOptions })
          const injected = new Function('document', 'location', 'window', 'return (' + func.toString() + ')')(
            frame.document, frame.location, frame.window)
          return [{ result: injected(...args) }]
        },
      },
      debugger: {
        async sendCommand(_target, method, params) {
          if (method === 'Runtime.evaluate') return { result: { value: runInContext(params.expression, page) } }
          throw new Error('Unexpected debugger command ' + method)
        },
      },
    },
  })
  const run = runInContext(await browserWorkerSource()
    + '\nactiveDebuggerTargets.set(42, { tabId: 42 })\n;executeBrowserOperation', context)
  return async params => JSON.parse(JSON.stringify(await run('page.snapshot', { tabId: 42, ...params })))
}

for (const [path, extra] of [['main document', {}], ['frame', { frameId: 3 }]]) {
  describe('page.snapshot link URL bounds (' + path + ')', () => {
    const anchors = [link('normal', NORMAL_URL), link('long', LONG_URL), link('file', DATA_URL)]

    it('keeps a normal link usable and bounds long and data: URLs', async () => {
      const snapshot = await (await snapshotWorker(anchors))(extra)
      const [normal, long, file] = snapshot.links
      assert.deepEqual(normal, { text: 'normal', url: NORMAL_URL })
      assert.equal(long.url.length, MAX_LINK_URL_CHARS)
      assert.equal(long.urlTruncated, true)
      assert.equal(long.urlChars, LONG_URL.length)
      assert.equal(file.url, 'data:application/pdf;base64,…[' + String(DATA_URL.length) + ' chars elided]')
      assert.equal(file.urlElided, true)
      assert.ok(JSON.stringify(snapshot).length < 10_000)
      assert.equal(snapshot.totalLinks, 3)
      assert.equal(snapshot.linksTruncated, false)
    })

    it('pins the default maxLinks at 100 with 150 anchors', async () => {
      const many = Array.from({ length: 150 }, (_, index) => link('link ' + String(index), 'https://shop.test/' + String(index)))
      const snapshot = await (await snapshotWorker(many))(extra)
      assert.equal(snapshot.links.length, 100)
      assert.equal(snapshot.totalLinks, 150)
      assert.equal(snapshot.linksTruncated, true)
    })

    it('bounds a data: link even when maxLinks is 1', async () => {
      const snapshot = await (await snapshotWorker([link('file', DATA_URL)]))({ ...extra, maxLinks: 1 })
      assert.equal(snapshot.links[0].urlElided, true)
      assert.ok(JSON.stringify(snapshot).length < 1_000)
    })

    it('still reports the total with includeLinks false', async () => {
      const snapshot = await (await snapshotWorker(anchors))({ ...extra, includeLinks: false })
      assert.deepEqual(snapshot.links, [])
      assert.equal(snapshot.totalLinks, 3)
      assert.equal(snapshot.linksTruncated, false)
    })

    it('reports a capped list as truncated', async () => {
      const five = Array.from({ length: 5 }, (_, index) => link('item ' + String(index), 'https://shop.test/i/' + String(index)))
      const snapshot = await (await snapshotWorker(five))({ ...extra, maxLinks: 2 })
      assert.deepEqual(snapshot.links.map(item => item.url), ['https://shop.test/i/0', 'https://shop.test/i/1'])
      assert.equal(snapshot.totalLinks, 5)
      assert.equal(snapshot.linksTruncated, true)
    })

    it('masks tokens in the title, text, page URL, and links, and flags masked URLs', async () => {
      const page = {
        href: 'https://shop.test/account?session=PAGESECRET&tab=billing',
        title: 'Billing Bearer TITLESECRET',
        text: 'Use access_token=BODYSECRET to call the API',
      }
      const tokenLinks = [
        link('Authorization: Bearer TEXTSECRET', 'https://shop.test/inv?access_token=LINKSECRET&x=1'),
        link('API', 'https://shop.test/api?apiKey=KEYSECRET&lang=fr'),
        link('app', 'https://shop.test/app?appkey=APPSECRET&oauth=OAUTHSECRET&keyword=cats'),
        link('next', 'https://shop.test/cb?next=/a?token=NESTEDSECRET&keyword=cats'),
        link('cats', 'https://shop.test/search?keyword=cats&page=2'),
      ]
      const snapshot = await (await snapshotWorker(tokenLinks, page))(extra)
      assert.doesNotMatch(JSON.stringify(snapshot), /SECRET/u)
      assert.equal(snapshot.title, 'Billing Bearer <redacted>')
      assert.equal(snapshot.text, 'Use access_token=<redacted> to call the API')
      assert.equal(snapshot.url, 'https://shop.test/account?session=<redacted>&tab=billing')
      assert.equal(snapshot.pageUrlMasked, true)
      assert.deepEqual(snapshot.links, [
        { text: 'Authorization: Bearer <redacted>', url: 'https://shop.test/inv?access_token=<redacted>&x=1', urlMasked: true },
        { text: 'API', url: 'https://shop.test/api?apiKey=<redacted>&lang=fr', urlMasked: true },
        { text: 'app', url: 'https://shop.test/app?appkey=<redacted>&oauth=<redacted>&keyword=cats', urlMasked: true },
        { text: 'next', url: 'https://shop.test/cb?next=/a?token=<redacted>&keyword=cats', urlMasked: true },
        { text: 'cats', url: 'https://shop.test/search?keyword=cats&page=2' },
      ])
    })

    it('masks a token before cutting a long URL', async () => {
      // The token straddles the 2,048-character cut: masking first leaves none of it.
      const straddling = 'https://shop.test/r?q=' + 'a'.repeat(2_000) + '&token=' + 'S'.repeat(200) + '&x=' + 'b'.repeat(1_000)
      const snapshot = await (await snapshotWorker([link('report', straddling)]))(extra)
      const [bounded] = snapshot.links
      assert.doesNotMatch(bounded.url, /SS/u)
      assert.equal(bounded.urlMasked, true)
      assert.equal(bounded.urlTruncated, true)
      assert.equal(bounded.url.length, MAX_LINK_URL_CHARS)
      assert.equal(bounded.urlChars, straddling.length - 200 + '<redacted>'.length)
    })

    it('bounds a data: link and page URL whose metadata the page controls', async () => {
      const snapshot = await (await snapshotWorker([link('file', LONG_MIME_DATA_URL)], { href: LONG_MIME_DATA_URL }))(extra)
      assert.equal(snapshot.links[0].urlElided, true)
      assert.ok(snapshot.links[0].url.length <= MAX_LINK_URL_CHARS)
      assert.equal(snapshot.pageUrlElided, true)
      assert.ok(snapshot.url.length <= MAX_LINK_URL_CHARS)
      assert.ok(JSON.stringify(snapshot).length < 1_000)
    })
  })
}

describe('page.snapshot frame injection', () => {
  it('passes the shared mask rules and replacement to the frame', async () => {
    const injections = []
    await (await snapshotWorker([link('one', NORMAL_URL)], {}, injections))({ frameId: 3, maxLinks: 7, includeLinks: false })
    assert.equal(injections.length, 1)
    const [maxChars, maxLinks, includeLinks, rules, replacement] = injections[0]
    assert.equal(maxChars, 20_000)
    assert.equal(maxLinks, 7)
    assert.equal(includeLinks, false)
    assert.deepEqual(rules, TOKEN_MASK_RULES)
    assert.equal(replacement, TOKEN_MASK_REPLACEMENT)
  })
})
