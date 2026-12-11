import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { fakePluginContext, pairAndAnswer } from './helpers/plugin-harness.js'

const exec = () => ({ signal: new AbortController().signal })

async function runTool(name, args, reply) {
  const context = fakePluginContext()
  await apply(context)
  try {
    const tool = context.registered.get(name)
    const answer = await pairAndAnswer(context, () => reply)
    const pending = tool.execute(args, exec())
    const command = await answer()
    return { command, result: await pending, tool }
  } finally {
    for (const dispose of context.disposers) await dispose?.()
  }
}

async function rejectsTool(name, args, pattern) {
  const context = fakePluginContext()
  await apply(context)
  try {
    const tool = context.registered.get(name)
    await assert.rejects(tool.execute(args, exec()), pattern)
  } finally {
    for (const dispose of context.disposers) await dispose?.()
  }
}

describe('dsh_browser_evaluate frame targeting', () => {
  it('forwards frameId when the caller names a frame', async () => {
    const { command, result } = await runTool('dsh_browser_evaluate', {
      tabId: 7,
      expression: 'document.title',
      frameId: 3,
    }, { tabId: 7, frameId: 3, type: 'string', value: 'Embedded' })
    assert.equal(command.method, 'page.frameEvaluate')
    assert.equal(command.params.frameId, 3)
    assert.equal(command.params.expression, 'document.title')
    assert.equal(result.frameId, 3)
  })

  it('rejects a malformed frameId before contacting the extension', async () => {
    await rejectsTool('dsh_browser_evaluate', { tabId: 7, expression: '1', frameId: -1 }, /frameId must be a non-negative integer/u)
    await rejectsTool('dsh_browser_evaluate', { tabId: 7, expression: '1', frameId: 1.5 }, /Invalid browser argument: frameId/u)
  })

  it('omits frameId for a main-world evaluation and keeps the old method', async () => {
    const { command } = await runTool('dsh_browser_evaluate', { tabId: 7, expression: '1' }, { tabId: 7, type: 'number', value: 1 })
    assert.equal(command.method, 'page.evaluate')
    assert.equal('frameId' in command.params, false)
  })
})

describe('dsh_browser_upload frame targeting', () => {
  it('forwards frameId and the absolute paths', async () => {
    const { command, result } = await runTool('dsh_browser_upload', {
      tabId: 7,
      selector: '#file',
      paths: ['C:\\tmp\\invoice.pdf'],
      frameId: 2,
    }, { tabId: 7, frameId: 2, selector: '#file', selectedCount: 1, files: [{ name: 'invoice.pdf', size: 10, type: 'application/pdf' }] })
    assert.equal(command.method, 'page.frameUpload')
    assert.equal(command.params.frameId, 2)
    assert.deepEqual(command.params.paths, ['C:\\tmp\\invoice.pdf'])
    assert.equal(result.selectedCount, 1)
  })

  it('omits frameId for a main-document upload and keeps the old method', async () => {
    const { command } = await runTool('dsh_browser_upload', {
      tabId: 7,
      selector: '#file',
      paths: ['C:\\tmp\\a.pdf'],
    }, { tabId: 7, selector: '#file', selectedCount: 1, files: [] })
    assert.equal(command.method, 'page.uploadFiles')
    assert.equal('frameId' in command.params, false)
  })

  it('rejects a malformed frameId and unsafe paths', async () => {
    await rejectsTool('dsh_browser_upload', { tabId: 7, selector: '#file', paths: ['C:\\tmp\\a.pdf'], frameId: -2 }, /frameId must be a non-negative integer/u)
    await rejectsTool('dsh_browser_upload', { tabId: 7, selector: '#file', paths: ['relative.pdf'], frameId: 2 }, /paths must contain 1 to 10 absolute file paths/u)
  })

  it('declares frameId in both tool schemas', async () => {
    const context = fakePluginContext()
    await apply(context)
    try {
      for (const name of ['dsh_browser_evaluate', 'dsh_browser_upload']) {
        const schema = context.registered.get(name).parameters
        assert.ok(schema.properties.frameId, name + ' declares frameId')
        assert.equal(schema.properties.frameId.type, 'integer')
      }
    } finally {
      for (const dispose of context.disposers) await dispose?.()
    }
  })

  it('uses frame-only methods so an old extension cannot run the main-path implementation', async () => {
    const evaluate = await runTool('dsh_browser_evaluate', { tabId: 7, expression: '1', frameId: 3 }, { tabId: 7, frameId: 3, type: 'number', value: 1 })
    const upload = await runTool('dsh_browser_upload', { tabId: 7, selector: '#file', paths: ['C:\\tmp\\a.pdf'], frameId: 2 }, { tabId: 7, frameId: 2, selectedCount: 1, files: [] })
    assert.equal(evaluate.command.method, 'page.frameEvaluate')
    assert.equal(upload.command.method, 'page.frameUpload')
  })

  it('rejects a frame reply that does not echo the frameId, so an old extension cannot act on the main document', async () => {
    await assert.rejects(
      runTool('dsh_browser_evaluate', { tabId: 7, expression: '1', frameId: 3 }, { tabId: 7, type: 'number', value: 1 }),
      /out of date: it ignored frameId/u,
    )
    await assert.rejects(
      runTool('dsh_browser_upload', { tabId: 7, selector: '#file', paths: ['C:\\tmp\\a.pdf'], frameId: 2 }, { tabId: 7, selectedCount: 1, files: [] }),
      /out of date: it ignored frameId/u,
    )
  })
})
