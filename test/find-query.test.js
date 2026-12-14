import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildFindQueryExpression } from '../extension/find-query.js'

class FakeElement {
  constructor({ tag = 'div', text = '', ariaLabel = null, role = null, href = null, visible = true } = {}) {
    this.tagName = tag.toUpperCase()
    this.innerText = text
    this.textContent = text
    this.value = ''
    this.disabled = false
    this.ariaLabel = ariaLabel
    this.role = role
    this.href = href
    this.visible = visible
  }

  getAttribute(name) {
    if (name === 'aria-label') return this.ariaLabel
    if (name === 'role') return this.role
    if (name === 'href') return this.href
    if (name === 'aria-disabled') return null
    return null
  }

  getBoundingClientRect() {
    return { left: 10, top: 20, width: 80, height: 30, right: 90, bottom: 50 }
  }

  getClientRects() {
    return this.visible ? [{}] : []
  }

  matches(selector) {
    return selector === ':disabled' && this.disabled === true
  }

  contains() {
    return false
  }
}

class FakeAnchor extends FakeElement {}
class FakeArea extends FakeElement {}

function runQuery(fixture, { query = 'div.news', strategy = 'css', keyword, page = 1, limit = 20 } = {}) {
  const document = {
    querySelectorAll: () => fixture,
    elementFromPoint: () => null,
  }
  const window = { innerWidth: 1200, innerHeight: 800 }
  const getComputedStyle = element => ({
    display: element.visible ? 'block' : 'none',
    visibility: 'visible',
    opacity: '1',
  })
  const factory = new Function(
    'document', 'window', 'getComputedStyle', 'Element', 'HTMLAnchorElement', 'HTMLAreaElement', 'XPathResult',
    'return ' + buildFindQueryExpression({ query, strategy, keyword, page, limit }),
  )
  return factory(document, window, getComputedStyle, FakeElement, FakeAnchor, FakeArea, {})
}

describe('find query pagination', () => {
  const items = Array.from({ length: 5 }, (_, index) => new FakeElement({ text: 'News item ' + String(index) }))

  it('returns the requested page and the +1 hasMore signal', () => {
    const first = runQuery(items, { page: 1, limit: 2 })
    assert.equal(first.page, 1)
    assert.equal(first.pageSize, 2)
    assert.equal(first.matchCount, 5)
    assert.equal(first.hasMore, true)
    assert.equal(first.nextPage, 2)
    assert.deepEqual(first.candidates.map(candidate => candidate.index), [0, 1])

    const second = runQuery(items, { page: 2, limit: 2 })
    assert.equal(second.page, 2)
    assert.equal(second.hasMore, true)
    assert.equal(second.nextPage, 3)
    assert.deepEqual(second.candidates.map(candidate => candidate.index), [2, 3])

    const last = runQuery(items, { page: 3, limit: 2 })
    assert.equal(last.page, 3)
    assert.equal(last.hasMore, false)
    assert.equal(last.nextPage, null)
    assert.deepEqual(last.candidates.map(candidate => candidate.index), [4])
  })

  it('filters by text and aria-label case-insensitively before paging', () => {
    const fixture = [
      new FakeElement({ text: 'Sports news' }),
      new FakeElement({ text: 'Weather', ariaLabel: 'DRAFT sports' }),
      new FakeElement({ text: 'Draft politics' }),
    ]
    const result = runQuery(fixture, { keyword: 'DrAfT', page: 1, limit: 1 })
    assert.equal(result.matchCount, 2)
    assert.equal(result.hasMore, true)
    assert.equal(result.candidates.length, 1)
    assert.equal(result.candidates[0].index, 0)
    assert.equal(result.candidates[0].ariaLabel, 'DRAFT sports')

    const next = runQuery(fixture, { keyword: 'draft', page: 2, limit: 1 })
    assert.equal(next.matchCount, 2)
    assert.equal(next.hasMore, false)
    assert.equal(next.nextPage, null)
    assert.equal(next.candidates[0].ariaLabel, null)
  })

  it('caps returned page fields and reports visibility', () => {
    const fixture = [
      new FakeElement({
        text: 'x'.repeat(400),
        ariaLabel: 'a'.repeat(400),
        role: 'r'.repeat(100),
        visible: false,
      }),
    ]
    const result = runQuery(fixture)
    assert.equal(result.candidates[0].text.length, 300)
    assert.equal(result.candidates[0].ariaLabel.length, 300)
    assert.equal(result.candidates[0].role.length, 64)
    assert.equal(result.candidates[0].visible, false)
  })
})
