/**
 * The extension setting that decides whether dsh_browser_download skips Chrome's
 * Save As dialog. Shared by the service worker and the Settings page so both
 * read and write the stored value the same way.
 */
export const DOWNLOAD_SETTINGS_KEY = 'dshBrowserDownloadSettings'

/**
 * Whether a download should skip Chrome's Save As dialog.
 *
 * On by default: only an explicitly stored `skipSaveDialog: false` asks for the
 * dialog. An absent, malformed, or unreadable value falls back to skipping, so a
 * consent-adjacent setting never turns every download into a prompt by accident.
 */
export function skipSaveDialogEnabled(stored) {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return true
  return stored.skipSaveDialog !== false
}

/**
 * Read the setting through extension storage. A storage failure is treated as
 * "skip", the same as an absent setting; this is the one place that fallback is
 * decided, so the worker and the Settings page cannot drift.
 */
export async function readSkipSaveDialogEnabled(storage) {
  try {
    const stored = (await storage.local.get(DOWNLOAD_SETTINGS_KEY))[DOWNLOAD_SETTINGS_KEY]
    return skipSaveDialogEnabled(stored)
  } catch {
    return true
  }
}

/** Show the stored setting on a Settings-page checkbox. */
export function applyDownloadDialogSetting(checkbox, skipSaveDialog) {
  checkbox.checked = skipSaveDialog === true
}

/** Persist the Settings-page checkbox as the stored setting. */
export async function saveDownloadDialogSetting(storage, skipSaveDialog) {
  await storage.local.set({ [DOWNLOAD_SETTINGS_KEY]: { skipSaveDialog: skipSaveDialog === true } })
}
