/**
 * The extension setting that decides whether the model may use
 * dsh_browser_type_fast. Shared by the service worker and the Settings page so
 * both read and write the stored value the same way.
 *
 * Scope: this setting governs dsh_browser_type_fast and type_fast sequence
 * steps only. The paste tool has its own pre-existing hyper fallback, which
 * runs when clipboard access is disabled, when the clipboard write fails, and
 * when the pasted text does not verify. That fallback intentionally stays fast
 * while this setting is off. dsh_browser_type_human is also outside this
 * setting, including its delayMs: 0 option. Keep that boundary stated in the
 * options copy and docs.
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

/**
 * Load the stored setting into the Settings-page checkbox. When the value
 * could not be read, the checkbox is disabled so a submit cannot silently
 * write a default over an enabled choice that was not visible.
 *
 * @returns {Promise<{ enabled: boolean, available: boolean }>}
 */
export async function loadTypeFastSettingInto(storage, checkbox) {
  const setting = await readTypeFastSetting(storage)
  applyTypeFastSetting(checkbox, setting.enabled)
  checkbox.disabled = !setting.available
  return setting
}

/**
 * Persist the checkbox on submit only when the page loaded the stored value.
 * Returns whether a write happened, so the caller can keep the existing
 * warning for the unreadable case instead of overwriting it. Only `saved` is
 * reported: `loaded` is false both when storage could not be read and when the
 * page declined to load it, so an availability result here would be ambiguous.
 *
 * @returns {Promise<{ saved: boolean }>}
 */
export async function saveTypeFastSettingOnSubmit(storage, checkbox, loaded) {
  if (loaded !== true) return { saved: false }
  await saveTypeFastEnabled(storage, checkbox?.checked === true)
  return { saved: true }
}
