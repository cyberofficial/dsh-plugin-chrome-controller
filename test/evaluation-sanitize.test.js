import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  TOKEN_MASK_REPLACEMENT, TOKEN_MASK_RULES, elideDataUrl, maskSensitiveQueryKeys,
  sanitizeEvaluationValue,
} from '../extension/evaluation-sanitize.js'

const base64 = length => Buffer.from('invoice '.repeat(Math.ceil(length / 8))).toString('base64').slice(0, length)
const elidedMarker = (n, mime = 'application/pdf') => 'data:' + mime + ';base64,…[' + String(n) + ' chars elided]'

describe('sanitizeEvaluationValue', () => {
  it('elides a data: URL of file size, nested in the result, with its length', () => {
    const dataUrl = 'data:application/pdf;base64,' + base64(5_000)
    const result = sanitizeEvaluationValue({ spy: [{ name: 'invoice.pdf' }, { url: dataUrl }] })
    assert.equal(result.elided, 1)
    assert.equal(result.value.spy[0].name, 'invoice.pdf')
    assert.equal(result.value.spy[1].url, elidedMarker(dataUrl.length))
    assert.ok(result.totalChars < 200)
  })

  it('replaces a long base64 run with a counted marker', () => {
    const result = sanitizeEvaluationValue({ bytes: 'A'.repeat(30_000) })
    assert.equal(result.elided, 1)
    assert.equal(result.value.bytes, '…[base64, 30000 chars elided]')
    assert.ok(result.totalChars < 100)
  })

  it('replaces a long base64url run', () => {
    const run = '-_'.repeat(600)
    const result = sanitizeEvaluationValue({ data: run })
    assert.equal(result.elided, 1)
    assert.equal(result.value.data, '…[base64, ' + String(run.length) + ' chars elided]')
  })

  it('masks sensitive URL query values', () => {
    const url = 'https://api.test/download?id=42&token=abc&expires=1&lang=fr'
    const result = sanitizeEvaluationValue({ url })
    assert.equal(result.redacted, 2)
    assert.equal(result.value.url, 'https://api.test/download?id=42&token=<redacted>&expires=<redacted>&lang=fr')
  })

  it('masks an access_token object field and an embedded JSON access_token', () => {
    const masked = sanitizeEvaluationValue({
      response: { access_token: 'ya29.secret-token-value', tok: 'visible' },
      log: '{"access_token": "abc123"}',
    })
    assert.equal(masked.redacted, 2)
    assert.equal(masked.value.response.access_token, '<redacted>')
    assert.equal(masked.value.response.tok, 'visible')
    assert.equal(masked.value.log, '{"access_token": "<redacted>"}')
  })

  it('masks access_token= and Bearer tokens', () => {
    const result = sanitizeEvaluationValue({
      body: 'access_token=abc123&scope=read',
      header: 'Authorization: Bearer abc.def-123',
      plain: 'Bearer xyz789',
    })
    assert.equal(result.redacted, 3)
    assert.equal(result.value.body, 'access_token=<redacted>&scope=read')
    assert.equal(result.value.header, 'Authorization: Bearer <redacted>')
    assert.equal(result.value.plain, 'Bearer <redacted>')
  })

  it('keeps short base64-looking words and short data: URLs unchanged', () => {
    const value = { word: 'aGVsbG8', short: 'data:text/plain,hello', count: 2 }
    const result = sanitizeEvaluationValue(value)
    assert.deepEqual(result.value, value)
    assert.equal(result.elided, undefined)
    assert.equal(result.redacted, undefined)
  })

  it('leaves a clean small value deep-equal with no extra fields', () => {
    const value = { ok: true, count: 3, items: ['a', 'b'], nested: { empty: null }, url: 'https://example.test/report' }
    const result = sanitizeEvaluationValue(value)
    assert.deepEqual(result.value, value)
    assert.equal(result.totalChars, JSON.stringify(value).length)
    assert.equal(result.truncated, undefined)
    assert.equal(result.elided, undefined)
    assert.equal(result.redacted, undefined)
  })

  it('caps the serialized result at maxChars', () => {
    const value = { text: 'é'.repeat(1_000) }
    const result = sanitizeEvaluationValue(value, { maxChars: 100 })
    assert.equal(result.truncated, true)
    assert.equal(result.valueText.length, 100)
    assert.equal(result.totalChars, JSON.stringify(value).length)
    assert.equal(result.value, undefined)
  })

  it('returns the value when the sanitized JSON fits under maxChars', () => {
    const value = { text: 'short' }
    assert.equal(sanitizeEvaluationValue(value, { maxChars: 100 }).value.text, 'short')
    assert.equal(sanitizeEvaluationValue(value, { maxChars: 16 }).totalChars, 16)
  })

  it('does not mutate or truncate deeply nested values', () => {
    const value = { a: [{ b: { c: [1, 2, 3] } }] }
    const before = JSON.stringify(value)
    const result = sanitizeEvaluationValue(value)
    assert.deepEqual(result.value, value)
    assert.notEqual(result.value, value)
    assert.notEqual(result.value.a, value.a)
    assert.equal(JSON.stringify(value), before)
  })

  it('limits its walk and reports replacement counts compactly', () => {
    let deep = 'leaf'
    for (let index = 0; index < 20; index++) deep = { child: deep }
    const result = sanitizeEvaluationValue(deep)
    assert.match(JSON.stringify(result.value), /depth limit/u)
    assert.equal(result.elided, undefined)
    assert.equal(result.redacted, undefined)
  })
})

describe('shared redaction rules', () => {
  it('masks every shared sensitive query key', () => {
    const url = 'https://api.test/x?passwd=1&cookie=2&csrf=3&email=me@test'
    const result = sanitizeEvaluationValue({ url })
    assert.equal(result.redacted, 4)
    assert.equal(result.value.url, 'https://api.test/x?passwd=<redacted>&cookie=<redacted>&csrf=<redacted>&email=<redacted>')
  })

  it('exports serializable mask rules that reproduce the evaluation masking', () => {
    const text = 'x?token=abc&lang=fr access_token=xyz Bearer top'
    let masked = maskSensitiveQueryKeys(text)
    for (const [source, flags] of TOKEN_MASK_RULES) masked = masked.replace(new RegExp(source, flags), TOKEN_MASK_REPLACEMENT)
    assert.equal(masked, 'x?token=<redacted>&lang=fr access_token=<redacted> Bearer <redacted>')
  })

  it('elides base64 and plain data URLs with one shared placeholder', () => {
    const base64Url = 'data:application/pdf;base64,AAAA'
    const plainUrl = 'data:text/plain,hello'
    assert.equal(elideDataUrl(base64Url), 'data:application/pdf;base64,…[' + String(base64Url.length) + ' chars elided]')
    assert.equal(elideDataUrl(plainUrl), 'data:text/plain,…[' + String(plainUrl.length) + ' chars elided]')
  })

  it('drops overlong or invalid page-controlled MIME metadata instead of retaining it', () => {
    const dataUrl = 'data:' + 'x'.repeat(5_000) + ';base64,AAAA'
    const elided = elideDataUrl(dataUrl)
    assert.equal(elided, 'data:,…[' + String(dataUrl.length) + ' chars elided]')
    assert.ok(elided.length < 200)
  })

  it('keeps a valid MIME type but drops parameters and crafted credential metadata', () => {
    assert.equal(
      elideDataUrl('data:text/plain;charset=utf-8;token=SECRET,hello'),
      'data:text/plain,…[48 chars elided]',
    )
    for (const metadata of [
      'token=SECRET',
      'secret=SECRET',
      'password=SECRET',
      'session=SECRET',
      'api_key=SECRET',
      'authorization=Bearer%20BEARERSECRET',
    ]) {
      const dataUrl = 'data:' + metadata + ';base64,' + 'A'.repeat(2_000)
      const elided = elideDataUrl(dataUrl)
      assert.doesNotMatch(elided, /SECRET|BEARER/u, metadata)
      assert.equal(elided, 'data:;base64,…[' + String(dataUrl.length) + ' chars elided]', metadata)
    }
  })
})

describe('sensitive query keys', () => {
  const mask = key => {
    let text = maskSensitiveQueryKeys('https://shop.test/p?lang=fr&' + key + '=v1&page=2')
    for (const [source, flags] of TOKEN_MASK_RULES) text = text.replace(new RegExp(source, flags), TOKEN_MASK_REPLACEMENT)
    return text
  }

  it('masks credential keys, including camelCase, separated, and run-together names', () => {
    for (const key of [
      'access_token', 'api_key', 'apiKey', 'x-api-key', 'X-API-Key', 'API_KEY', 'apikey', 'APIKEY', 'key', 'keys', 'key[]',
      'appkey', 'consumerkey', 'passkey', 'userkey', 'mykey', 'oauth', 'oauth_verifier',
      'token', 'accessToken', 'oauth_token', 'secret', 'password', 'userPassword', 'passwd', 'pwd', 'pass',
      'auth', 'x_auth', 'AUTH', 'session', 'sessionid', 'PHPSESSID', 'jsessionid', 'cookie', 'csrf', 'csrftoken',
      'signature', 'sig', 'credential', 'expires', 'email', 'X-Amz-Signature', 'X-Amz-Credential', 'X-Amz-Security-Token',
    ]) {
      assert.equal(mask(key), 'https://shop.test/p?lang=fr&' + key + '=<redacted>&page=2', key)
    }
  })

  it('leaves ordinary keys that merely contain a short sensitive word usable', () => {
    for (const key of ['keyword', 'KEYWORD', 'monkey', 'hockey', 'author', 'Author', 'authority', 'keynote', 'passage', 'page', 'q']) {
      assert.equal(mask(key), 'https://shop.test/p?lang=fr&' + key + '=v1&page=2', key)
    }
  })

  it('applies the same key rule to dsh_browser_evaluate results', () => {
    const result = sanitizeEvaluationValue({ url: 'https://shop.test/search?keyword=cats&apiKey=k1&page=2' })
    assert.equal(result.value.url, 'https://shop.test/search?keyword=cats&apiKey=<redacted>&page=2')
    assert.equal(result.redacted, 1)
  })

  it('masks run-together and nested query credentials through evaluate', () => {
    const result = sanitizeEvaluationValue({
      url: 'https://shop.test/cb?next=/a?token=NESTED&appkey=APPKEY&oauth=OAUTH&keyword=cats',
    })
    assert.doesNotMatch(JSON.stringify(result.value), /NESTED|APPKEY|OAUTH/u)
    assert.equal(result.value.url, 'https://shop.test/cb?next=/a?token=<redacted>&appkey=<redacted>&oauth=<redacted>&keyword=cats')
  })

  it('masks crafted query-key text in linear time', () => {
    const text = 'https://shop.test/p?' + '?'.repeat(20_000)
    const startedAt = performance.now()
    const masked = maskSensitiveQueryKeys(text)
    assert.equal(masked, text)
    assert.ok(performance.now() - startedAt < 250, 'masking stays within a linear-work budget')
  })
})
