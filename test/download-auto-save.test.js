import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import { DOWNLOAD_SETTINGS_KEY, applyDownloadDialogSetting, readSkipSaveDialogEnabled, saveDownloadDialogSetting, skipSaveDialogEnabled } from '../extension/download-settings.js'

// The service worker registers Chrome listeners at load, so it cannot be
// imported here. startDownload only needs chrome.downloads, chrome.storage, and
// the URL helper, so its source is evaluated with fakes for those.
const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8')

function extract(name) {
  // \r?\n so a checkout with CRLF line endings still extracts the function.
  const found = new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?\\r?\\n\\}\\r?\\n', 'mu').exec(source)
  assert.ok(found, name + ' is present in background.js')
  return found[0]
}

function loadStartDownload({ stored, storageRejects = false } = {}) {
  const calls = { downloads: [], downloaded: [] }
  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (storageRejects) throw new Error('storage unavailable')
          return stored === undefined ? {} : { [key]: stored }
        },
      },
    },
    downloads: {
      async download(options) {
        calls.downloads.push(options)
        return 7
      },
      async search({ id }) {
        return [{
          id,
          state: 'in_progress',
          url: 'https://example.com/file.pdf',
          bytesReceived: 0,
          totalBytes: 10,
          filename: 'C:\\Users\\Joe\\Downloads\\file.pdf',
          paused: false,
          canResume: true,
        }]
      },
    },
  }
  const body = [
    extract('httpUrl'),
    extract('skipDownloadSaveDialog'),
    extract('getDownloadStatus'),
    extract('startDownload'),
    'return { startDownload }',
  ].join('\n')
  const factory = new Function('chrome', 'readSkipSaveDialogEnabled', body)
  return { api: factory(chrome, readSkipSaveDialogEnabled), calls }
}

describe('startDownload Save As behavior', () => {
  it('skips the Save As dialog by default', async () => {
    const { api, calls } = loadStartDownload()
    const result = await api.startDownload({ url: 'https://example.com/file.pdf' })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: false }])
    assert.equal(result.downloadId, 7)
    assert.equal(result.state, 'in_progress')
  })

  it('skips the dialog when the setting is explicitly on', async () => {
    const { api, calls } = loadStartDownload({ stored: { skipSaveDialog: true } })
    await api.startDownload({ url: 'https://example.com/file.pdf', filename: 'report.pdf' })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: false, filename: 'report.pdf' }])
  })

  it('asks with the Save As dialog when the setting is off', async () => {
    const { api, calls } = loadStartDownload({ stored: { skipSaveDialog: false } })
    await api.startDownload({ url: 'https://example.com/file.pdf' })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: true }])
  })

  it('lets an explicit saveAs: true ask even when the setting skips', async () => {
    const { api, calls } = loadStartDownload({ stored: { skipSaveDialog: true } })
    await api.startDownload({ url: 'https://example.com/file.pdf', saveAs: true })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: true }])
  })

  it('lets an explicit saveAs: false skip even when the setting asks', async () => {
    const { api, calls } = loadStartDownload({ stored: { skipSaveDialog: false } })
    await api.startDownload({ url: 'https://example.com/file.pdf', saveAs: false })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: false }])
  })

  it('rejects a non-boolean saveAs before starting anything', async () => {
    const { api, calls } = loadStartDownload()
    await assert.rejects(() => api.startDownload({ url: 'https://example.com/file.pdf', saveAs: 'yes' }), /saveAs must be a boolean/u)
    assert.deepEqual(calls.downloads, [])
  })

  it('rejects a non-HTTP URL before starting anything', async () => {
    const { api, calls } = loadStartDownload()
    await assert.rejects(() => api.startDownload({ url: 'file:///C:/secret.txt' }), /Only HTTP and HTTPS/u)
    assert.deepEqual(calls.downloads, [])
  })

  it('still rejects a filename with a path separator', async () => {
    const { api, calls } = loadStartDownload()
    await assert.rejects(() => api.startDownload({ url: 'https://example.com/file.pdf', filename: 'a/b.pdf' }), /simple file name/u)
    assert.deepEqual(calls.downloads, [])
  })
})

describe('startDownload setting fallbacks', () => {
  it('skips the dialog when the settings read fails', async () => {
    const { api, calls } = loadStartDownload({ storageRejects: true })
    await api.startDownload({ url: 'https://example.com/file.pdf' })
    assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: false }])
  })

  for (const [label, stored] of [
    ['null', null],
    ['a string', 'skipSaveDialog'],
    ['an array', []],
    ['a non-boolean skip flag', { skipSaveDialog: 'yes' }],
    ['an object without the flag', {}],
  ]) {
    it('skips the dialog for malformed stored setting: ' + label, async () => {
      const { api, calls } = loadStartDownload({ stored })
      await api.startDownload({ url: 'https://example.com/file.pdf' })
      assert.deepEqual(calls.downloads, [{ url: 'https://example.com/file.pdf', saveAs: false }])
    })
  }
})
describe('download setting surface', () => {
  const read = name => readFile(new URL('../' + name, import.meta.url), 'utf8')

  it('ships the extension checkbox on by default under a labelled Save As section', async () => {
    const html = await read('extension/options.html')
    assert.match(html, /<h2>Save As dialog<\/h2>/u)
    assert.match(html, /id="skip-save-as-dialog"[^>]*checked/u)
    assert.match(html, /Save downloads without asking where to put them/u)
  })

  it('reads the setting through the shared read helper on both sides', async () => {
    const options = await read('extension/options.js')
    assert.match(options, /import \{ applyDownloadDialogSetting, readSkipSaveDialogEnabled, saveDownloadDialogSetting \} from '\.\/download-settings\.js'/u)
    assert.match(options, /applyDownloadDialogSetting\(skipSaveAsDialogInput, await readSkipSaveDialogEnabled\(chrome\.storage\)\)/u)
    assert.match(source, /import \{ readSkipSaveDialogEnabled \} from '\.\/download-settings\.js'/u)
    assert.match(source, /return readSkipSaveDialogEnabled\(chrome\.storage\)/u)
  })

  it('writes the checkbox state through the shared save helper', async () => {
    const options = await read('extension/options.js')
    assert.ok(options.includes('await saveDownloadDialogSetting(chrome.storage, skipSaveDialog)'))
  })

  it('describes the default correctly to the model', async () => {
    const lib = await read('lib/index.js')
    assert.ok(lib.includes('Start saves into Chrome'))
    assert.ok(lib.includes('without asking where by default'))
    assert.ok(lib.includes('omitting it follows the extension Downloads setting (the dialog is skipped by default)'))
    assert.ok(lib.includes('It saves to the browser computer'))
    assert.ok(lib.includes("Chrome download folder without asking where by default"))
  })
})

describe('shared download setting reader', () => {
  it('skips for an absent or non-object value', () => {
    for (const stored of [undefined, null, 'skipSaveDialog', 7, [], true]) {
      assert.equal(skipSaveDialogEnabled(stored), true, 'stored value: ' + String(stored))
    }
  })

  it('skips for malformed objects and the explicit on value', () => {
    for (const stored of [{}, { skipSaveDialog: true }, { skipSaveDialog: 'yes' }, { skipSaveDialog: 1 }, { other: false }]) {
      assert.equal(skipSaveDialogEnabled(stored), true, 'stored value: ' + JSON.stringify(stored))
    }
  })

  it('asks only for an explicit skipSaveDialog: false', () => {
    assert.equal(skipSaveDialogEnabled({ skipSaveDialog: false }), false)
    assert.equal(skipSaveDialogEnabled({ skipSaveDialog: 0 }), true)
    assert.equal(skipSaveDialogEnabled({ skipSaveDialog: undefined }), true)
  })
})
describe('download setting page behavior', () => {
  function fakeStorage(initial) {
    const map = new Map(initial === undefined ? [] : [[DOWNLOAD_SETTINGS_KEY, initial]])
    return {
      local: {
        async get(key) { return map.has(key) ? { [key]: map.get(key) } : {} },
        async set(values) { for (const [key, value] of Object.entries(values)) map.set(key, value) },
      },
      written: () => map.get(DOWNLOAD_SETTINGS_KEY),
    }
  }

  function fakeCheckbox() {
    return { checked: null }
  }

  it('shows the skip box checked by default and for every malformed value', async () => {
    for (const stored of [undefined, null, 'yes', 7, [], {}, { skipSaveDialog: 'no' }]) {
      const checkbox = fakeCheckbox()
      applyDownloadDialogSetting(checkbox, await readSkipSaveDialogEnabled(fakeStorage(stored)))
      assert.equal(checkbox.checked, true, 'stored value: ' + String(stored))
    }
  })

  it('shows the skip box unchecked only for an explicit ask choice', async () => {
    const checkbox = fakeCheckbox()
    applyDownloadDialogSetting(checkbox, await readSkipSaveDialogEnabled(fakeStorage({ skipSaveDialog: false })))
    assert.equal(checkbox.checked, false)
  })

  it('falls back to skip when the settings read rejects', async () => {
    const storage = { local: { async get() { throw new Error('storage unavailable') } } }
    assert.equal(await readSkipSaveDialogEnabled(storage), true)
  })

  it('writes the value the page shows and reads it back consistently', async () => {
    const storage = fakeStorage(undefined)
    const checkbox = fakeCheckbox()
    applyDownloadDialogSetting(checkbox, await readSkipSaveDialogEnabled(storage))
    assert.equal(checkbox.checked, true)
    await saveDownloadDialogSetting(storage, checkbox.checked)
    assert.deepEqual(storage.written(), { skipSaveDialog: true })
    assert.equal(await readSkipSaveDialogEnabled(storage), true)

    checkbox.checked = false
    await saveDownloadDialogSetting(storage, checkbox.checked)
    assert.deepEqual(storage.written(), { skipSaveDialog: false })
    assert.equal(await readSkipSaveDialogEnabled(storage), false)
  })

  it('never stores a non-boolean skip value', async () => {
    const storage = fakeStorage(undefined)
    await saveDownloadDialogSetting(storage, 'yes')
    assert.deepEqual(storage.written(), { skipSaveDialog: false })
  })
})