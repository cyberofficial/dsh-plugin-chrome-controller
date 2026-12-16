/**
 * The extension settings that gate read-only element inspection
 * (dsh_browser_inspect) and element editing (dsh_browser_style and
 * dsh_browser_set_attribute).
 *
 * Both are off by default. A missing or malformed value means disabled, and a
 * storage read failure also means disabled so a tool never becomes available
 * because its setting could not be read.
 */
export const DEVTOOLS_SETTINGS_KEY = 'dshBrowserDevToolsSettings'

function devtoolsStoredObject(stored) {
  return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : null
}

export function devtoolsInspectEnabled(stored) {
  const value = devtoolsStoredObject(stored)
  return value !== null && value.inspectEnabled === true
}

export function devtoolsEditEnabled(stored) {
  const value = devtoolsStoredObject(stored)
  return value !== null && value.editEnabled === true
}

async function readDevtoolsStored(storage) {
  try {
    const stored = (await storage.local.get(DEVTOOLS_SETTINGS_KEY))[DEVTOOLS_SETTINGS_KEY]
    return { stored: devtoolsStoredObject(stored), available: true }
  } catch {
    return { stored: null, available: false }
  }
}

export async function readDevtoolsInspectSetting(storage) {
  const setting = await readDevtoolsStored(storage)
  return { enabled: devtoolsInspectEnabled(setting.stored), available: setting.available }
}

export async function readDevtoolsInspectEnabled(storage) {
  const setting = await readDevtoolsInspectSetting(storage)
  return setting.enabled
}

export async function readDevtoolsEditSetting(storage) {
  const setting = await readDevtoolsStored(storage)
  return { enabled: devtoolsEditEnabled(setting.stored), available: setting.available }
}

export async function readDevtoolsEditEnabled(storage) {
  const setting = await readDevtoolsEditSetting(storage)
  return setting.enabled
}

export function applyDevtoolsInspectSetting(checkbox, enabled) {
  checkbox.checked = enabled === true
}

export function applyDevtoolsEditSetting(checkbox, enabled) {
  checkbox.checked = enabled === true
}

/**
 * Save both developer tools flags, preserving the one not named in patch.
 * A storage read failure refuses the save rather than overwriting an unknown
 * stored value with disabled defaults.
 */
export async function saveDevtoolsSettings(storage, patch = {}) {
  const current = await readDevtoolsStored(storage)
  if (!current.available) {
    throw new Error('Could not read the developer tools settings; reload this page before changing them')
  }
  const currentInspect = devtoolsInspectEnabled(current.stored)
  const currentEdit = devtoolsEditEnabled(current.stored)
  const next = {
    ...(current.stored ?? {}),
    inspectEnabled: typeof patch.inspectEnabled === 'boolean' ? patch.inspectEnabled : currentInspect,
    editEnabled: typeof patch.editEnabled === 'boolean' ? patch.editEnabled : currentEdit,
  }
  await storage.local.set({ [DEVTOOLS_SETTINGS_KEY]: next })
  return next
}

export async function saveDevtoolsInspectEnabled(storage, enabled) {
  await saveDevtoolsSettings(storage, { inspectEnabled: enabled === true })
}

export async function saveDevtoolsEditEnabled(storage, enabled) {
  await saveDevtoolsSettings(storage, { editEnabled: enabled === true })
}

export async function loadDevtoolsInspectSettingInto(storage, checkbox) {
  const setting = await readDevtoolsInspectSetting(storage)
  applyDevtoolsInspectSetting(checkbox, setting.enabled)
  checkbox.disabled = !setting.available
  return setting
}

export async function loadDevtoolsSettingsInto(storage, inspectCheckbox, editCheckbox) {
  const setting = await readDevtoolsStored(storage)
  const enabled = {
    inspectEnabled: devtoolsInspectEnabled(setting.stored),
    editEnabled: devtoolsEditEnabled(setting.stored),
  }
  applyDevtoolsInspectSetting(inspectCheckbox, enabled.inspectEnabled)
  applyDevtoolsEditSetting(editCheckbox, enabled.editEnabled)
  inspectCheckbox.disabled = !setting.available
  editCheckbox.disabled = !setting.available
  return { available: setting.available, ...enabled }
}
