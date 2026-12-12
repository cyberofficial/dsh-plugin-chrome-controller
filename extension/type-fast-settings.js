/**
 * The extension setting that decides whether the model may use
 * dsh_browser_type_fast. Shared by the service worker and the Settings page so
 * both read and write the stored value the same way.
 *
 * Scope: this setting governs dsh_browser_type_fast and type_fast sequence
 * steps only. The paste tool has its own pre-existing hyper fallback for the
 * no-clipboard case, and that fallback intentionally stays fast while this
 * setting is off. Keep that boundary stated in the options copy and docs.
 */
export const TYPE_FAST_SETTINGS_KEY = 'dshBrowserTypeFastSettings'

/** Fast typing is opt-in: an absent or malformed value means disabled. */
export function typeFastEnabled(stored) {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return false
  return stored.enabled === true
}

/**
 * Read the setting through extension storage. A storage failure is treated as
 * disabled, the same as an absent setting, so fast typing never becomes
 * available because storage could not be read.
 *
 * `available` distinguishes "stored off" from "could not read" so the Settings
 * page can avoid writing a default over a value it could not load.
 */
export async function readTypeFastSetting(storage) {
  try {
    const stored = (await storage.local.get(TYPE_FAST_SETTINGS_KEY))[TYPE_FAST_SETTINGS_KEY]
    return { enabled: typeFastEnabled(stored), available: true }
  } catch {
    return { enabled: false, available: false }
  }
}

/** Read only the effective setting; an unreadable value is disabled. */
export async function readTypeFastEnabled(storage) {
  const setting = await readTypeFastSetting(storage)
  return setting.enabled
}

/** Show the stored setting on a Settings-page checkbox. */
export function applyTypeFastSetting(checkbox, enabled) {
  checkbox.checked = enabled === true
}

/** Persist the Settings-page checkbox as the stored setting. */
export async function saveTypeFastEnabled(storage, enabled) {
  await storage.local.set({ [TYPE_FAST_SETTINGS_KEY]: { enabled: enabled === true } })
}
