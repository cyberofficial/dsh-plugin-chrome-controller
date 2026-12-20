import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { applyPlugin, dispose, pairAndAnswer } from './helpers/plugin-harness.js'

const backgroundSource = (await readFile(new URL('../extension/background.js', import.meta.url), 'utf8'))
  .replace(/\r\n?/gu, '\n')
const libSource = await readFile(new URL('../lib/index.js', import.meta.url), 'utf8')
const skillSource = await readFile(new URL('../skills/chrome-browser/SKILL.md', import.meta.url), 'utf8')
const readmeSource = await readFile(new URL('../README.md', import.meta.url), 'utf8')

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

function makeClipboardItem(types, textByType = {}) {
  return {
    types,
    async getType(type) {
      if (!(type in textByType)) throw new Error('unexpected type ' + type)
      return { async text() { return textByType[type] } }
    },
  }
}

function makePayload({ items = [], readError = null, dialogs = [] } = {}) {
  const source = extractFunction('frameWorkbookClipboardPayload')
  const navigator = {
    clipboard: {
      async read() {
        if (readError !== null) throw readError
        return items
      },
    },
  }
  const document = {
    querySelectorAll(selector) {
      return dialogs.filter(dialog => dialog.matches.includes(selector))
    },
  }
  const getComputedStyle = element => element.style
  return new Function('navigator', 'document', 'getComputedStyle', source + '; return frameWorkbookClipboardPayload')(
    navigator, document, getComputedStyle)
}

function makeDialog(text, { matches = ['[role="alertdialog"]'], visible = true } = {}) {
  return {
    isConnected: true,
    matches,
    textContent: text,
    getClientRects: () => (visible ? [{ width: 200, height: 60 }] : []),
    style: visible
      ? { display: 'block', visibility: 'visible', opacity: '1' }
      : { display: 'none', visibility: 'visible', opacity: '1' },
  }
}

describe('Excel workbook clipboard page payload', () => {
  it('reports clipboard formats and text length without returning clipboard content', async () => {
    const payload = makePayload({
      items: [
        makeClipboardItem(
          ['text/plain', 'text/html', 'web data/shadow-workbook', 'web metadata/copy-context'],
          { 'text/plain': 'alpha\tbeta\r\ngamma\tdelta' },
        ),
        makeClipboardItem(['text/plain'], { 'text/plain': 'second' }),
      ],
    })
    const summary = await payload('clipboard-summary')
    assert.deepEqual(summary, {
      available: true,
      formats: ['text/html', 'text/plain', 'web data/shadow-workbook', 'web metadata/copy-context'],
      textLength: 'alpha\tbeta\r\ngamma\tdelta'.length + 'second'.length,
      hasText: true,
      hasExcelFormats: true,
    })
    assert.ok(!JSON.stringify(summary).includes('alpha'), 'clipboard content is not returned')
    assert.ok(!JSON.stringify(summary).includes('second'), 'second item content is not returned')
  })

  it('distinguishes external text formats from Excel formats and handles read failures', async () => {
    const textOnly = await makePayload({
      items: [makeClipboardItem(['text/plain', 'text/html'], { 'text/plain': 'hello' })],
    })('clipboard-summary')
    assert.equal(textOnly.available, true)
    assert.equal(textOnly.hasExcelFormats, false)
    assert.equal(textOnly.formats.includes('text/html'), true)

    const failed = await makePayload({ readError: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) })('clipboard-summary')
    assert.equal(failed.available, false)
    assert.equal(typeof failed.error, 'string')
    assert.ok(!('formats' in failed))
  })

  it('returns only visible, deduplicated dialog text', async () => {
    const alert = makeDialog('  Paste failed \n try again  ', {
      matches: ['[role="alertdialog"]', '.modal-dialog'],
    })
    const hidden = makeDialog('hidden alert', { visible: false })
    const other = makeDialog('Another dialog', { matches: ['.ms-Dialog'] })
    const payload = makePayload({ dialogs: [alert, hidden, other] })
    const result = await payload('dialogs')
    assert.deepEqual(result, { dialogs: ['Paste failed try again', 'Another dialog'] })
  })
})

describe('dsh_browser_workbook_clipboard plugin tool', () => {
  const exec = () => ({ agent: {}, signal: new AbortController().signal })
  async function mount() {
    const context = await applyPlugin()
    return { context, tool: context.registered.get('dsh_browser_workbook_clipboard') }
  }

  it('registers as its own tool and forwards all four actions to page.workbookClipboard', async () => {
    const { context, tool } = await mount()
    try {
      assert.ok(tool, 'dsh_browser_workbook_clipboard is registered')
      assert.ok(context.registered.has('dsh_browser_workbook_status'), 'existing workbook tools remain registered')
      assert.ok(context.registered.has('dsh_browser_workbook_edit'), 'existing workbook edit remains registered')
      const cases = [
        { action: 'copy', tabId: 7, address: 'F10:G11' },
        { action: 'cut', tabId: 7, frameId: 22, sheetName: 'Sheet1' },
        { action: 'paste', tabId: 7, address: 'F14' },
        { action: 'cancel', tabId: 7 },
      ]
      for (const args of cases) {
        const answer = await pairAndAnswer(context, () => ({ ok: true }))
        const pending = tool.execute(args, exec())
        const command = await answer()
        assert.equal(command.method, 'page.workbookClipboard', args.action + ' method')
        assert.deepEqual(command.params, args, args.action + ' params')
        await pending
      }
    } finally {
      await dispose(context)
    }
  })

  it('rejects invalid actions, ids, addresses, and sheet names before the bridge', async () => {
    const { context, tool } = await mount()
    try {
      await assert.rejects(tool.execute({ action: 'read', tabId: 7 }, exec()), /action/u)
      await assert.rejects(tool.execute({ action: 'copy', tabId: '7' }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'copy', tabId: 0 }, exec()), /tabId/u)
      await assert.rejects(tool.execute({ action: 'copy', tabId: 7, frameId: -1 }, exec()), /frameId/u)
      await assert.rejects(tool.execute({ action: 'copy', tabId: 7, frameId: '22' }, exec()), /frameId/u)
      for (const address of ['', 'AAAA1', 'Sheet1!A1', 'A1:B2,C3:D4', 'A0', 'A1:']) {
        await assert.rejects(
          tool.execute({ action: 'copy', tabId: 7, address }, exec()),
          /address must be an A1 cell/u,
          address + ' is rejected',
        )
      }
      await assert.rejects(
        tool.execute({ action: 'copy', tabId: 7, sheetName: '' }, exec()),
        /sheetName/u,
      )
      await assert.rejects(
        tool.execute({ action: 'copy', tabId: 7, sheetName: 'x'.repeat(32) }, exec()),
        /sheetName/u,
      )
    } finally {
      await dispose(context)
    }
  })
})

describe('Excel workbook clipboard wiring and documentation', () => {
  it('routes page.workbookClipboard through trusted keyboard shortcuts and grid focus', () => {
    assert.match(backgroundSource, /case 'page\.workbookClipboard':/u)
    assert.match(backgroundSource, /async function dispatchWorkbookClipboard\(/u)
    assert.match(backgroundSource, /async function frameWorkbookClipboardPayload\(/u)
    assert.match(backgroundSource, /copy: \{ key: 'c', code: 'KeyC', virtualKey: 67, modifiers: 2 \}/u)
    assert.match(backgroundSource, /cut: \{ key: 'x', code: 'KeyX', virtualKey: 88, modifiers: 2 \}/u)
    assert.match(backgroundSource, /paste: \{ key: 'v', code: 'KeyV', virtualKey: 86, modifiers: 2 \}/u)
    assert.match(backgroundSource, /await pressKey\(target, key\)/u)
    assert.match(backgroundSource, /\['focus-grid'\]/u)
    assert.match(backgroundSource, /clipboardAccessAllowed\(\)/u)
    assert.match(backgroundSource, /PAGE_ERROR_PREFIX \+ 'Excel is showing a dialog: '/u)
    assert.match(backgroundSource, /The clipboard is empty\. Copy an Excel range or write text to the clipboard before pasting\./u)
  })

  it('documents the tool, its actions, clipboard dependency, and cancel semantics', () => {
    const start = libSource.indexOf("name: 'dsh_browser_workbook_clipboard',")
    assert.ok(start >= 0, 'workbook clipboard tool is defined')
    const definition = libSource.slice(start, libSource.indexOf("name: 'dsh_browser_workbook_values',", start))
    assert.match(definition, /page\.workbookClipboard/u)
    assert.match(definition, /action: \{ type: 'string', required: true, enum: WORKBOOK_CLIPBOARD_ACTIONS/u)
    assert.match(definition, /Clipboard access must be enabled/u)
    assert.match(definition, /copy.*cut.*paste.*cancel/su)
    assert.match(definition, /current selection/u)

    const skillRow = skillSource.split(/\r?\n/u).find(line => line.startsWith('| `dsh_browser_workbook_clipboard` |'))
    assert.ok(skillRow, 'dsh_browser_workbook_clipboard is documented in SKILL.md')
    assert.match(skillRow, /copy.*cut.*paste.*cancel/su)
    assert.match(skillRow, /Clipboard access must be enabled/u)
    assert.match(skillRow, /pending: true/u)
    assert.match(skillSource, /dsh_browser_workbook_clipboard`:/u)
    assert.match(readmeSource, /dsh_browser_workbook_clipboard/u)
    assert.match(readmeSource, /copy, cut, paste, and pending-copy cancellation/u)
  })
})
