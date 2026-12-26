import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { apply } from '../lib/index.js'
import { NOT_PAGE_CONTENT, isPageContentTool } from '../lib/trust.js'
import { PAIRING_KEY, applyPlugin, call, dispose, fakePluginContext } from './helpers/plugin-harness.js'

const ROOT = '/tmp'
const TICK = () => new Promise(resolve => setImmediate(resolve))

const exec = (name = 'dsh_browser_operation', overrides = {}) => ({
  name,
  callId: 'call-1',
  agent: { session: { header: { cwd: ROOT } } },
  signal: new AbortController().signal,
  ...overrides,
})

async function withPlugin(run) {
  const context = await applyPlugin()
  try {
    return await run(context)
  } finally {
    await dispose(context)
  }
}

async function pairExtension(context) {
  const pairingCode = (await context.credentials.readRecord(PAIRING_KEY)).key
  const { pairToken } = await call(context, 'authorize', { pairingCode })
  const { sessionToken } = await call(context, 'connect', { pairToken })
  return sessionToken
}

/** Poll once for commands that are already queued, or a command the test just triggered. */
async function nextCommands(context, sessionToken) {
  await TICK()
  const reply = await call(context, 'poll', { sessionToken })
  assert.ok(Array.isArray(reply?.commands) && reply.commands.length > 0, 'expected a queued extension command')
  return reply.commands
}

function respondOk(context, sessionToken, command, result) {
  return call(context, 'respond', { sessionToken, id: command.id, ok: true, result })
}

/**
 * Drive a wait action: answer each status poll and stop when the wait resolves.
 * A poll can still be pending when the wait finishes; dispose() wakes it.
 */
async function driveWait(context, sessionToken, pending, responder) {
  let polls = 0
  const outcome = pending.then(result => ({ result }), error => ({ error }))
  while (true) {
    const raced = await Promise.race([
      call(context, 'poll', { sessionToken }).then(reply => ({ reply })),
      outcome.then(settled => ({ settled })),
    ])
    if (raced.settled !== undefined) {
      if (raced.settled.error !== undefined) throw raced.settled.error
      return { result: raced.settled.result, polls }
    }
    for (const command of raced.reply?.commands ?? []) {
      polls++
      await respondOk(context, sessionToken, command, responder(command, polls))
    }
  }
}

describe('dsh_browser_operation registration', () => {
  it('registers the recovery tool with strict parameters and keeps it fenced', async () => {
    await withPlugin(async context => {
      const tool = context.registered.get('dsh_browser_operation')
      assert.ok(tool, 'dsh_browser_operation is registered')
      assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'list', 'wait', 'reset_tab', 'restart_extension', 'diagnostics'])
      assert.equal(tool.parameters.properties.operationId.type, 'string')
      assert.equal(tool.parameters.properties.tabId.type, 'integer')
      assert.equal(tool.parameters.properties.timeoutMs.type, 'integer')
      assert.equal(tool.parameters.properties.limit.type, 'integer')
      assert.deepEqual(tool.parameters.required, [])
      assert.equal(tool.parameters.additionalProperties, false)
      assert.match(tool.description, /operation id/iu)
      assert.match(tool.description, /dsh_browser_operation|status/iu)
      assert.match(tool.description, /reset_tab/u)
      assert.match(tool.description, /diagnostics/u)
      assert.match(tool.description, /popup Recovery/u)
      assert.match(tool.description, /fenced as untrusted data/u)
      assert.equal(isPageContentTool('dsh_browser_operation'), true)
      assert.equal(NOT_PAGE_CONTENT.has('dsh_browser_operation'), false, 'the recovery tool uses the default page-content fence')
      const rendered = tool.output.render({}, { found: false, operationId: 'chrome-0' })[0].text
      assert.match(rendered, /<UNTRUSTED_PAGE_CONTENT nonce=/u)
    })
  })
})

describe('dsh_browser_operation validation', () => {
  it('rejects missing, invalid, and action-specific arguments before contacting the extension', async () => {
    await withPlugin(async context => {
      const tool = context.registered.get('dsh_browser_operation')
      const rejects = async (args, pattern) => {
        await assert.rejects(tool.execute(args, exec()), pattern)
      }
      await rejects({ action: 'retry' }, /Invalid value for browser argument: action/u)
      await rejects({ action: 'status' }, /operationId is required for operation action status/u)
      await rejects({ action: 'wait' }, /operationId is required for operation action wait/u)
      await rejects({ action: 'status', operationId: '' }, /operationId must be a non-empty string of at most 128 characters/u)
      await rejects({ action: 'status', operationId: '   ' }, /operationId must be a non-empty string of at most 128 characters/u)
      await rejects({ action: 'status', operationId: 'x'.repeat(129) }, /operationId must be a non-empty string of at most 128 characters/u)
      await rejects({ action: 'status', operationId: 'chrome-1', tabId: 7 }, /tabId does not apply to operation action status/u)
      await rejects({ action: 'status', operationId: 'chrome-1', timeoutMs: 2000 }, /timeoutMs does not apply to operation action status/u)
      await rejects({ action: 'status', operationId: 'chrome-1', limit: 5 }, /limit does not apply to operation action status/u)
      await rejects({ action: 'list', operationId: 'chrome-1' }, /operationId does not apply to operation action list/u)
      await rejects({ action: 'list', tabId: 7 }, /tabId does not apply to operation action list/u)
      await rejects({ action: 'list', timeoutMs: 2000 }, /timeoutMs does not apply to operation action list/u)
      await rejects({ action: 'list', limit: 0 }, /limit must be an integer between 1 and 50/u)
      await rejects({ action: 'list', limit: 51 }, /limit must be an integer between 1 and 50/u)
      await rejects({ action: 'list', limit: '5' }, /Invalid browser argument: limit/u)
      await rejects({ action: 'diagnostics', limit: 0 }, /limit must be an integer between 1 and 200/u)
      await rejects({ action: 'diagnostics', limit: 201 }, /limit must be an integer between 1 and 200/u)
      await rejects({ action: 'diagnostics', operationId: 'chrome-1' }, /operationId does not apply to operation action diagnostics/u)
      await rejects({ action: 'diagnostics', timeoutMs: 2000 }, /timeoutMs does not apply to operation action diagnostics/u)
      await rejects({ action: 'reset_tab' }, /tabId is required for operation action reset_tab/u)
      await rejects({ action: 'reset_tab', tabId: -1 }, /tabId must be a non-negative integer/u)
      await rejects({ action: 'reset_tab', tabId: 1.5 }, /Invalid browser argument: tabId/u)
      await rejects({ action: 'reset_tab', tabId: 7, limit: 1 }, /limit does not apply to operation action reset_tab/u)
      await rejects({ action: 'reset_tab', tabId: 7, timeoutMs: 1000 }, /timeoutMs does not apply to operation action reset_tab/u)
      await rejects({ action: 'wait', operationId: 'chrome-1', timeoutMs: 999 }, /timeoutMs must be an integer between 1000 and 30000/u)
      await rejects({ action: 'wait', operationId: 'chrome-1', timeoutMs: 30001 }, /timeoutMs must be an integer between 1000 and 30000/u)
      await rejects({ action: 'wait', operationId: 'chrome-1', limit: 1 }, /limit does not apply to operation action wait/u)
      await rejects({ action: 'wait', operationId: 'x'.repeat(129), timeoutMs: 1000 }, /operationId must be a non-empty string of at most 128 characters/u)
      await rejects({ action: 'list', extra: true }, /Unknown browser argument: extra/u)
    })
  })

  it('accepts boundary values at the documented limits', async () => {
    await withPlugin(async context => {
      const tool = context.registered.get('dsh_browser_operation')
      // A 128-character operation id passes validation and reaches the disconnected check.
      const status = await tool.execute({ action: 'status', operationId: 'x'.repeat(128) }, exec())
      assert.equal(status.found, false)
      assert.equal(status.operationId, 'x'.repeat(128))
      // The wait boundary values pass validation and start polling; abort them
      // promptly so the test does not sit through a disconnected wait deadline.
      for (const timeoutMs of [1000, 30000]) {
        const controller = new AbortController()
        const pending = tool.execute(
          { action: 'wait', operationId: 'chrome-none', timeoutMs },
          { ...exec(), signal: controller.signal },
        )
        await new Promise(resolve => setTimeout(resolve, 20))
        controller.abort(new Error('boundary check done'))
        await assert.rejects(pending, /boundary check done/u)
      }
    })
  })
})

describe('dsh_browser_operation remote mapping', () => {
  it('defaults status to the active operation action and sends browser.operationStatus', async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')
      const pending = tool.execute({ operationId: 'chrome-77' }, exec())
      const [command] = await nextCommands(context, sessionToken)
      assert.equal(command.method, 'browser.operationStatus')
      assert.deepEqual(command.params, { operationId: 'chrome-77' })
      assert.equal(command.timeoutMs, 15000)
      await respondOk(context, sessionToken, command, {
        found: true, operationId: 'chrome-77', method: 'page.click', tabId: 7, state: 'completed',
        createdAt: 5, startedAt: 10, completedAt: 20, updatedAt: 20,
        timestamps: { createdAt: 5, startedAt: 10, completedAt: 20, updatedAt: 20 },
        result: { clicked: true }, delivery: { state: 'delivered', attempts: 1 },
        stages: [{ name: 'received', at: 10 }], resultDropped: false,
      })
      const status = await pending
      assert.equal(status.found, true)
      assert.equal(status.operationId, 'chrome-77')
      assert.equal(status.state, 'completed')
      assert.equal(status.source, 'extension')
      assert.deepEqual(status.result, { clicked: true })
      assert.deepEqual(status.delivery, { state: 'delivered', attempts: 1 })
      assert.deepEqual(status.stages, [{ name: 'received', at: 10 }])
      assert.equal(status.startedAt, 10)
      assert.equal(status.createdAt, 5)
      assert.equal(status.extension.state, 'completed')
      assert.deepEqual(status.extension.timestamps, { createdAt: 5, startedAt: 10, completedAt: 20, updatedAt: 20 })
      assert.equal('host' in status, false)
    })
  })

  it('returns exactly {found:false, operationId} when neither host nor extension knows the operation', async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')
      const pending = tool.execute({ action: 'status', operationId: 'chrome-absent' }, exec())
      const [command] = await nextCommands(context, sessionToken)
      assert.equal(command.method, 'browser.operationStatus')
      await respondOk(context, sessionToken, command, { found: false, operationId: 'chrome-absent' })
      assert.deepEqual(await pending, { found: false, operationId: 'chrome-absent' })
    })
  })

  it('maps list, diagnostics, and reset_tab, and lists extension summaries newest first', async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')

      const listPending = tool.execute({ action: 'list', limit: 3 }, exec())
      const [listCommand] = await nextCommands(context, sessionToken)
      assert.equal(listCommand.method, 'browser.operationList')
      assert.deepEqual(listCommand.params, { limit: 3 })
      assert.equal(listCommand.timeoutMs, 15000)
      await respondOk(context, sessionToken, listCommand, {
        operations: [
          { operationId: 'ext-old', method: 'page.wait', tabId: 7, state: 'running', updatedAt: 100, hasResult: false, delivery: null },
          { operationId: 'ext-new', method: 'page.click', tabId: 7, state: 'failed', createdAt: 50, updatedAt: 300, hasResult: false, error: 'nope', delivery: { state: 'pending' } },
          { operationId: 'ext-mid', method: 'page.snapshot', tabId: 7, state: 'interrupted', updatedAt: 200, hasResult: false },
        ],
      })
      const listed = await listPending
      assert.deepEqual(listed.operations.map(item => item.operationId), ['ext-new', 'ext-mid', 'ext-old'])
      assert.equal(listed.operations[0].state, 'failed')
      assert.deepEqual(listed.operations[0].error, { message: 'nope' })
      assert.equal(listed.operations[0].source, 'extension')
      assert.equal(listed.operations[0].hasResult, false)
      assert.equal('warning' in listed, false)
      for (const item of listed.operations) assert.equal('result' in item, false)

      // Default limit for list is 20; the earlier list operation is a host record.
      const secondPending = tool.execute({ action: 'list' }, exec())
      const [secondCommand] = await nextCommands(context, sessionToken)
      assert.equal(secondCommand.method, 'browser.operationList')
      assert.deepEqual(secondCommand.params, { limit: 20 })
      await respondOk(context, sessionToken, secondCommand, { operations: [] })
      const second = await secondPending
      const hostOnly = second.operations.find(item => item.operationId === listCommand.id)
      assert.ok(hostOnly, 'the host list record is present')
      assert.equal(hostOnly.source, 'host')
      assert.equal(hostOnly.hasResult, true)

      const diagnosticsPending = tool.execute({ action: 'diagnostics', limit: 5 }, exec())
      const [diagnosticsCommand] = await nextCommands(context, sessionToken)
      assert.equal(diagnosticsCommand.method, 'browser.operationDiagnostics')
      assert.deepEqual(diagnosticsCommand.params, { limit: 5 })
      assert.equal(diagnosticsCommand.timeoutMs, 15000)
      const events = [{ event: 'delivered', at: 1, operationId: 'chrome-1' }, { event: 'result-resolved', at: 2, operationId: 'chrome-1' }]
      await respondOk(context, sessionToken, diagnosticsCommand, { events })
      const diagnostics = await diagnosticsPending
      assert.deepEqual(diagnostics.extension, events)
      assert.ok(Array.isArray(diagnostics.host))

      // Default limit for diagnostics is 20.
      const diagnosticsDefaultPending = tool.execute({ action: 'diagnostics' }, exec())
      const [diagnosticsDefaultCommand] = await nextCommands(context, sessionToken)
      assert.deepEqual(diagnosticsDefaultCommand.params, { limit: 20 })
      await respondOk(context, sessionToken, diagnosticsDefaultCommand, { events: [] })
      assert.deepEqual((await diagnosticsDefaultPending).extension, [])

      const resetReply = { tabId: 42, released: 2, aborted: 1, debuggerDetached: true, warnings: ['detach delayed'] }
      const resetPending = tool.execute({ action: 'reset_tab', tabId: 42 }, exec())
      const [resetCommand] = await nextCommands(context, sessionToken)
      assert.equal(resetCommand.method, 'browser.resetTab')
      assert.deepEqual(resetCommand.params, { tabId: 42 })
      assert.equal(resetCommand.timeoutMs, 30000)
      await respondOk(context, sessionToken, resetCommand, resetReply)
      assert.deepEqual(await resetPending, resetReply)

      const restartPending = tool.execute({ action: 'restart_extension' }, exec())
      const [restartCommand] = await nextCommands(context, sessionToken)
      assert.equal(restartCommand.method, 'browser.restartExtension')
      assert.deepEqual(restartCommand.params, {})
      assert.equal(restartCommand.timeoutMs, 15000)
      const restartReply = { ok: true, reloading: true, reloadDelayMs: 750 }
      await respondOk(context, sessionToken, restartCommand, restartReply)
      assert.deepEqual(await restartPending, restartReply)
    })
  })

  it('maps an old extension unsupported reply to an actionable message', async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')
      const failsWith = (id, method) => call(context, 'respond', {
        sessionToken, id, ok: false, error: { message: 'Unsupported Chrome browser operation: ' + method },
      })

      const resetPending = tool.execute({ action: 'reset_tab', tabId: 7 }, exec())
      const [resetCommand] = await nextCommands(context, sessionToken)
      await failsWith(resetCommand.id, 'browser.resetTab')
      await assert.rejects(resetPending, /The Chrome extension is out of date: it does not support resetting a tab\. Reload the unpacked extension and try again\./u)

      const statusPending = tool.execute({ action: 'status', operationId: 'chrome-old' }, exec())
      const [statusCommand] = await nextCommands(context, sessionToken)
      await failsWith(statusCommand.id, 'browser.operationStatus')
      await assert.rejects(statusPending, /The Chrome extension is out of date: it does not support operation status recovery\./u)

      const listPending = tool.execute({ action: 'list', limit: 5 }, exec())
      const [listCommand] = await nextCommands(context, sessionToken)
      await failsWith(listCommand.id, 'browser.operationList')
      const listed = await listPending
      assert.ok(Array.isArray(listed.operations))
      assert.match(listed.warning, /does not support operation history/u)
    })
  })

  it('falls back to host state with a warning when the extension is disconnected', async () => {
    await withPlugin(async context => {
      const tool = context.registered.get('dsh_browser_operation')
      const status = await tool.execute({ action: 'status', operationId: 'chrome-missing' }, exec())
      assert.equal(status.found, false)
      assert.match(status.warning, /Chrome extension is disconnected; only host operation state is available/u)
      const listed = await tool.execute({ action: 'list' }, exec())
      assert.deepEqual(listed.operations, [])
      assert.match(listed.warning, /Chrome extension is disconnected; only host operation history is available/u)
      const diagnostics = await tool.execute({ action: 'diagnostics', limit: 3 }, exec())
      assert.deepEqual(diagnostics.host, [])
      assert.deepEqual(diagnostics.extension, [])
      assert.match(diagnostics.warning, /Chrome extension is disconnected; extension diagnostics are unavailable/u)
      await assert.rejects(tool.execute({ action: 'reset_tab', tabId: 7 }, exec()), /Chrome extension is disconnected\. Check the configured origin and pairing code, then click Connect in the extension popup\./u)
    })
  })
})

describe('dsh_browser_operation status merging', () => {
  it('returns a host terminal result without asking the extension', async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tabs = context.registered.get('dsh_browser_tabs')
      const pendingTabs = tabs.execute({ action: 'list' }, exec('dsh_browser_tabs'))
      const [command] = await nextCommands(context, sessionToken)
      assert.equal(command.method, 'tabs.list')
      const reply = { tabs: [{ tabId: 7, active: true, url: 'https://example.com/' }] }
      await respondOk(context, sessionToken, command, reply)
      assert.deepEqual(await pendingTabs, reply)

      const tool = context.registered.get('dsh_browser_operation')
      const status = await tool.execute({ action: 'status', operationId: command.id }, exec())
      assert.equal(status.found, true)
      assert.equal(status.operationId, command.id)
      assert.equal(status.state, 'completed')
      assert.equal(status.source, 'host')
      assert.deepEqual(status.result, reply)
      assert.equal(status.hasResult, true)
      assert.equal(status.host.state, 'completed')
      assert.equal('extension' in status, false, 'a terminal host result skips the extension lookup')
    })
  })

  it('recovers an extension late result after a host timeout and preserves the timeout hint', { timeout: 5000 }, async () => {
    const context = fakePluginContext()
    await apply(context, { operationTimeoutMs: 120 })
    try {
      const sessionToken = await pairExtension(context)
      const tabs = context.registered.get('dsh_browser_tabs')
      const pending = tabs.execute({ action: 'list' }, exec('dsh_browser_tabs'))
      const outcome = pending.then(value => ({ value }), error => ({ error }))
      const [command] = await nextCommands(context, sessionToken)
      assert.equal(command.method, 'tabs.list')
      const settled = await outcome
      assert.ok(settled.error, 'the host request timed out')
      const error = settled.error
      assert.match(error.message, /^Chrome browser operation timed out after 120 ms; the action may still complete\./u)
      assert.ok(error.message.includes('Operation id: ' + command.id + '.'), 'the hint names the operation id')
      assert.match(error.message, /Call dsh_browser_operation with action "status" and this operationId before retrying\./u)
      assert.equal(error.code, 'operation-timeout')
      assert.equal(error.operationId, command.id)
      assert.equal(error.message.includes('UNTRUSTED_PAGE_CONTENT'), false, 'the plugin timeout error is not a page error')

      const tool = context.registered.get('dsh_browser_operation')
      const statusPending = tool.execute({ action: 'status', operationId: command.id }, exec())
      const [statusCommand] = await nextCommands(context, sessionToken)
      assert.equal(statusCommand.method, 'browser.operationStatus')
      assert.deepEqual(statusCommand.params, { operationId: command.id })
      await respondOk(context, sessionToken, statusCommand, {
        found: true, operationId: command.id, method: 'tabs.list', tabId: 7, state: 'completed',
        startedAt: 1000, completedAt: 1050, updatedAt: 1050, result: { tabs: [{ tabId: 7 }] },
        delivery: { state: 'delivered', attempts: 1 }, stages: [{ name: 'received', at: 1000 }, { name: 'completed', at: 1050 }],
      })
      const status = await statusPending
      assert.equal(status.found, true)
      assert.equal(status.state, 'completed')
      assert.equal(status.source, 'both')
      assert.deepEqual(status.result, { tabs: [{ tabId: 7 }] })
      assert.equal(status.error, undefined, 'a completed operation carries no error')
      assert.equal(status.host.state, 'timed_out')
      assert.equal(status.host.error.code, 'operation-timeout')
      assert.equal(status.extension.state, 'completed')
      assert.deepEqual(status.delivery, { state: 'delivered', attempts: 1 })
      assert.deepEqual(status.stages, [{ name: 'received', at: 1000 }, { name: 'completed', at: 1050 }])
    } finally {
      await dispose(context)
    }
  })
})

describe('dsh_browser_operation queue bypass', () => {
  it('reaches the extension for status and reset_tab while a tab queue is stuck', { timeout: 8000 }, async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const controller = new AbortController()
      const waitTool = context.registered.get('dsh_browser_wait')
      const stuck = waitTool.execute({ tabId: 7, durationMs: 5000 }, { ...exec('dsh_browser_wait'), signal: controller.signal })
      const stuckOutcome = stuck.then(value => ({ value }), error => ({ error }))
      const [stuckCommand] = await nextCommands(context, sessionToken)
      assert.equal(stuckCommand.method, 'page.wait')
      assert.equal(stuckCommand.params.tabId, 7)

      // page.wait still holds tab 7's per-tab queue: nothing has answered it.
      const tool = context.registered.get('dsh_browser_operation')
      const statusPending = tool.execute({ action: 'status', operationId: stuckCommand.id }, exec())
      const [statusCommand] = await nextCommands(context, sessionToken)
      assert.equal(statusCommand.method, 'browser.operationStatus')
      assert.deepEqual(statusCommand.params, { operationId: stuckCommand.id })
      await respondOk(context, sessionToken, statusCommand, {
        found: true, operationId: stuckCommand.id, method: 'page.wait', tabId: 7, state: 'running', startedAt: 1, updatedAt: 1,
      })
      const status = await statusPending
      assert.equal(status.state, 'running')
      assert.equal(status.source, 'both')

      const resetPending = tool.execute({ action: 'reset_tab', tabId: 7 }, exec())
      const [resetCommand] = await nextCommands(context, sessionToken)
      assert.equal(resetCommand.method, 'browser.resetTab')
      assert.deepEqual(resetCommand.params, { tabId: 7 })
      assert.equal(resetCommand.timeoutMs, 30000)
      const resetReply = { tabId: 7, released: 1, aborted: 1, debuggerDetached: true, warnings: [] }
      await respondOk(context, sessionToken, resetCommand, resetReply)
      assert.deepEqual(await resetPending, resetReply)

      controller.abort(new Error('test cleanup'))
      const settled = await stuckOutcome
      assert.ok(settled.error, 'the stuck wait is aborted for cleanup')
      assert.match(settled.error.message, /test cleanup/u)
    })
  })
})

describe('dsh_browser_operation wait', () => {
  it('polls status until terminal and caps each query by the remaining wait time', { timeout: 8000 }, async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')

      // Default wait timeout is 10 s; each status query is capped at 8 s.
      const defaultPending = tool.execute({ action: 'wait', operationId: 'chrome-77' }, exec())
      const [firstCommand] = await nextCommands(context, sessionToken)
      assert.equal(firstCommand.method, 'browser.operationStatus')
      assert.deepEqual(firstCommand.params, { operationId: 'chrome-77' })
      assert.equal(firstCommand.timeoutMs, 8000)
      await respondOk(context, sessionToken, firstCommand, {
        found: true, operationId: 'chrome-77', state: 'completed', result: { done: true }, updatedAt: 1,
      })
      const defaultResult = await defaultPending
      assert.equal(defaultResult.state, 'completed')
      assert.deepEqual(defaultResult.result, { done: true })

      const started = Date.now()
      const pending = tool.execute({ action: 'wait', operationId: 'chrome-78', timeoutMs: 3000 }, exec())
      const { result } = await driveWait(context, sessionToken, pending, (command, count) => {
        assert.equal(command.method, 'browser.operationStatus')
        assert.deepEqual(command.params, { operationId: 'chrome-78' })
        assert.ok(command.timeoutMs <= 3000, 'the status query is capped by the wait deadline')
        return count === 1
          ? { found: true, operationId: 'chrome-78', state: 'running', startedAt: 1, updatedAt: 1 }
          : { found: true, operationId: 'chrome-78', state: 'completed', startedAt: 1, completedAt: 2, updatedAt: 2, result: { finished: true } }
      })
      assert.equal(result.found, true)
      assert.equal(result.state, 'completed')
      assert.equal(result.source, 'extension')
      assert.deepEqual(result.result, { finished: true })
      assert.ok(Date.now() - started >= 200, 'wait sleeps between polls instead of busy-looping')
    })
  })

  it('returns the current running state when the wait deadline expires', { timeout: 8000 }, async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')
      const started = Date.now()
      const pending = tool.execute({ action: 'wait', operationId: 'chrome-79', timeoutMs: 1000 }, exec())
      const { result, polls } = await driveWait(context, sessionToken, pending, () => ({
        found: true, operationId: 'chrome-79', state: 'running', startedAt: 1, updatedAt: 1,
      }))
      const elapsed = Date.now() - started
      assert.equal(result.found, true)
      assert.equal(result.state, 'running')
      assert.equal(result.source, 'extension')
      assert.ok(elapsed >= 900, 'wait ran until the deadline; elapsed=' + String(elapsed))
      assert.ok(polls >= 2 && polls <= 6, 'wait polled at a bounded rate; polls=' + String(polls))
    })
  })

  it('rejects promptly when aborted during the poll delay', { timeout: 5000 }, async () => {
    await withPlugin(async context => {
      const sessionToken = await pairExtension(context)
      const tool = context.registered.get('dsh_browser_operation')
      const controller = new AbortController()
      const pending = tool.execute(
        { action: 'wait', operationId: 'chrome-80', timeoutMs: 30000 },
        { ...exec(), signal: controller.signal },
      )
      const [command] = await nextCommands(context, sessionToken)
      await respondOk(context, sessionToken, command, {
        found: true, operationId: 'chrome-80', state: 'running', startedAt: 1, updatedAt: 1,
      })
      await new Promise(resolve => setTimeout(resolve, 30))
      const abortedAt = Date.now()
      controller.abort(new Error('stop waiting'))
      await assert.rejects(pending, /stop waiting/u)
      assert.ok(Date.now() - abortedAt < 1000, 'abort did not wait for the next poll delay')
    })
  })
})

describe('operation recovery documentation', () => {
  it('documents the tool, recovery flow, transport, and popup controls', async () => {
    const [readme, skill, libSource] = await Promise.all([
      readFile(new URL('../README.md', import.meta.url), 'utf8'),
      readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8'),
      readFile(new URL('../lib/index.js', import.meta.url), 'utf8'),
    ])
    assert.match(readme, /dsh_browser_operation/u)
    assert.match(readme, /WebSocket/u)
    assert.match(readme, /\/dsh-browser-extension\/socket/u)
    assert.match(readme, /Recovery/u)
    assert.match(readme, /Retry pending results/u)
    assert.match(readme, /Reset active tab/u)
    assert.match(readme, /operation ID/iu)
    assert.match(readme, /10 minutes/u)
    assert.match(skill, /dsh_browser_operation/u)
    for (const action of ['status', 'list', 'wait', 'reset_tab', 'diagnostics']) {
      assert.ok(skill.includes('`' + action + '`'), 'SKILL documents the ' + action + ' action')
    }
    assert.match(skill, /Retry pending results/u)
    assert.match(skill, /Reset active tab/u)
    assert.match(skill, /WebSocket/u)
    assert.match(skill, /\/dsh-browser-extension\/socket/u)
    assert.match(skill, /operationId/u)
    assert.match(skill, /do not retry blindly/iu)
    const guidanceStart = libSource.indexOf('const BROWSER_GUIDANCE = ')
    assert.ok(guidanceStart >= 0)
    const guidance = libSource.slice(guidanceStart, libSource.indexOf('\n', guidanceStart))
    assert.match(guidance, /dsh_browser_operation/u)
    assert.match(guidance, /do not retry blindly:/u)
    // Existing docs phrases that other tests and users rely on stay intact.
    assert.match(skill, /visible `sheetName` target/u)
    assert.match(skill, /dsh_browser_workbook_resize/u)
    assert.match(readme, /Workbook tools activate their target tab automatically/u)
    assert.match(readme, /disabled by default/u)
  })
})
