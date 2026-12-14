import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

async function mountFind() {
  const context = await applyPlugin()
  return { context, tool: context.registered.get('dsh_browser_find') }
}

const emptyResult = {
  mode: 'locator', matchCount: 1, truncated: false, candidates: [{ index: 0, tag: 'button' }],
}

describe('dsh_browser_find locator mode', () => {
  it('sends a role/name lookup without query or strategy', async () => {
    const { context, tool } = await mountFind()
    try {
      const answer = await pairAndAnswer(context, () => emptyResult)
      const pending = tool.execute(
        { tabId: 42, role: 'button', name: 'Save', limit: 5 },
        { agent: {}, signal: new AbortController().signal },
      )
      const command = await answer()
      assert.equal(command.method, 'page.find')
      assert.deepEqual(command.params, { tabId: 42, limit: 5, role: 'button', name: 'Save' })
      assert.deepEqual(await pending, emptyResult)
    } finally {
      await dispose(context)
    }
  })

  it('keeps legacy query mode and sends strategy as before', async () => {
    const { context, tool } = await mountFind()
    try {
      const answer = await pairAndAnswer(context, () => ({ strategy: 'css', matchCount: 0, truncated: false, candidates: [] }))
      const pending = tool.execute(
        { tabId: 42, query: 'button.save' },
        { agent: {}, signal: new AbortController().signal },
      )
      const command = await answer()
      assert.equal(command.method, 'page.find')
      assert.deepEqual(command.params, { tabId: 42, query: 'button.save', strategy: 'css', limit: 20 })
      assert.deepEqual(await pending, { strategy: 'css', matchCount: 0, truncated: false, candidates: [] })
    } finally {
      await dispose(context)
    }
  })

  it('sends page and keyword in locator mode', async () => {
    const { context, tool } = await mountFind()
    try {
      const answer = await pairAndAnswer(context, () => ({ ...emptyResult, page: 2, hasMore: false }))
      const pending = tool.execute(
        { tabId: 42, name: 'news', keyword: 'sports', page: 2, limit: 3 },
        { agent: {}, signal: new AbortController().signal },
      )
      const command = await answer()
      assert.equal(command.method, 'page.find')
      assert.deepEqual(command.params, { tabId: 42, limit: 3, name: 'news', keyword: 'sports', page: 2 })
      await pending
    } finally {
      await dispose(context)
    }
  })

  it('sends page and keyword in query mode without changing the query strategy', async () => {
    const { context, tool } = await mountFind()
    try {
      const answer = await pairAndAnswer(context, () => ({ strategy: 'xpath', page: 2, hasMore: true }))
      const pending = tool.execute(
        { tabId: 42, query: '//div', strategy: 'xpath', keyword: 'sports', page: 2, limit: 10 },
        { agent: {}, signal: new AbortController().signal },
      )
      const command = await answer()
      assert.equal(command.method, 'page.find')
      assert.deepEqual(command.params, {
        tabId: 42, query: '//div', strategy: 'xpath', keyword: 'sports', page: 2, limit: 10,
      })
      await pending
    } finally {
      await dispose(context)
    }
  })

  it('rejects an invalid page or keyword', async () => {
    const { context, tool } = await mountFind()
    try {
      const exec = args => tool.execute(args, { agent: {}, signal: new AbortController().signal })
      await assert.rejects(() => exec({ tabId: 42, query: 'div', page: 0 }), /page must be a positive integer/u)
      await assert.rejects(() => exec({ tabId: 42, query: 'div', page: 1.5 }), /page must be a positive integer|Invalid browser argument: page/u)
      await assert.rejects(() => exec({ tabId: 42, query: 'div', keyword: '' }), /keyword must be a non-empty string/u)
      await assert.rejects(() => exec({ tabId: 42, query: 'div', keyword: 'a'.repeat(201) }), /at most 200/u)
    } finally {
      await dispose(context)
    }
  })

  it('rejects mixed, missing, and empty locator input', async () => {
    const { context, tool } = await mountFind()
    try {
      const exec = args => tool.execute(args, { agent: {}, signal: new AbortController().signal })
      await assert.rejects(() => exec({ tabId: 42 }), /requires query, role, or name/u)
      await assert.rejects(() => exec({ tabId: 42, query: 'button', role: 'button' }), /not both/u)
      await assert.rejects(() => exec({ tabId: 42, role: '' }), /role must be a non-empty string/u)
      await assert.rejects(() => exec({ tabId: 42, name: '' }), /name must be a non-empty string/u)
      await assert.rejects(() => exec({ tabId: 42, role: 'button', strategy: 'css' }), /strategy is only valid with query/u)
      await assert.rejects(() => exec({ tabId: 42, query: '' }), /query must be non-empty/u)
      await assert.rejects(() => exec({ tabId: 42, role: 'a'.repeat(65) }), /at most 64/u)
      await assert.rejects(() => exec({ tabId: 42, name: 'a'.repeat(2001) }), /at most 2000/u)
      await assert.rejects(() => exec({ tabId: 42, role: 'button', limit: 0 }), /limit/u)
    } finally {
      await dispose(context)
    }
  })
})
