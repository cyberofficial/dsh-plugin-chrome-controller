/**
 * The extension setting that gates read-only element inspection.
 *
 * It is off by default. A missing or malformed value means disabled, and a
 * storage read failure also means disabled so the tool never becomes available
 * because its setting could not be read.
 */
export const DEVTOOLS_SETTINGS_KEY = 'dshBrowserDevToolsSettings'

export function devtoolsInspectEnabled(stored) {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return false
  return stored.inspectEnabled === true
}

export async function readDevtoolsInspectSetting(storage) {
  try {
    const stored = (await storage.local.get(DEVTOOLS_SETTINGS_KEY))[DEVTOOLS_SETTINGS_KEY]
    return { enabled: devtoolsInspectEnabled(stored), available: true }
  } catch {
    return { enabled: false, available: false }
  }
}

export async function readDevtoolsInspectEnabled(storage) {
  const setting = await readDevtoolsInspectSetting(storage)
  return setting.enabled
}

export function applyDevtoolsInspectSetting(checkbox, enabled) {
  checkbox.checked = enabled === true
}

export async function saveDevtoolsInspectEnabled(storage, enabled) {
  await storage.local.set({ [DEVTOOLS_SETTINGS_KEY]: { inspectEnabled: enabled === true } })
}

export async function loadDevtoolsInspectSettingInto(storage, checkbox) {
  const setting = await readDevtoolsInspectSetting(storage)
  applyDevtoolsInspectSetting(checkbox, setting.enabled)
  checkbox.disabled = !setting.available
  return setting
}
