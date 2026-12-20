/**
 * Google Sheets range-read settings, stored under their own key.
 *
 * The Google Sheets tool can read at most a 1020 x 1020 grid (1,040,400
 * cells). The default cell limit is 10,000 cells. Reads over 10,000 cells are
 * disabled by default and must be enabled in extension Settings; while they
 * are disabled, a stored larger limit is capped at 10,000. Enabling large
 * reads allows raising the limit up to 1,040,400 cells. The background handler
 * reads these settings on every read; the Settings page uses the same helpers.
 */
import {
  GOOGLE_SHEETS_DEFAULT_AREA_CELLS,
  GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD,
  GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS,
} from './google-sheets.js'

export const GOOGLE_SHEETS_SETTINGS_KEY = 'dshBrowserGoogleSheetsSettings'
export const DEFAULT_GOOGLE_SHEETS_AREA_CELLS = GOOGLE_SHEETS_DEFAULT_AREA_CELLS
export const LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD = GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD
export const MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS = GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A usable limit is a whole number from 1 to 1,040,400; anything else falls back to the default. */
export function normalizeGoogleSheetsAreaCellLimit(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return DEFAULT_GOOGLE_SHEETS_AREA_CELLS
  if (value < 1 || value > MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS) return DEFAULT_GOOGLE_SHEETS_AREA_CELLS
  return value
}

/** Large reads are opt-in; only a stored true value enables them. */
export function googleSheetsLargeReadsEnabled(stored) {
  return isRecord(stored) && stored.allowLargeReads === true
}

/**
 * Normalize a stored settings object into the effective settings. When large
 * reads are disabled, a previously larger limit is capped at the 10,000-cell
 * threshold rather than silently allowing an unopted large read.
 */
export function normalizeGoogleSheetsSettings(stored) {
  const allowLargeReads = googleSheetsLargeReadsEnabled(stored)
  let areaCellLimit = normalizeGoogleSheetsAreaCellLimit(isRecord(stored) ? stored.areaCellLimit : undefined)
  if (!allowLargeReads && areaCellLimit > LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD) {
    areaCellLimit = LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD
  }
  return { areaCellLimit, allowLargeReads }
}

/**
 * Read the effective settings. A storage failure falls back to the safe
 * default (10,000 cells, large reads disabled); `available` tells the Settings
 * page not to overwrite a value it could not read.
 */
export async function readGoogleSheetsSettings(storage) {
  try {
    const stored = (await storage.local.get(GOOGLE_SHEETS_SETTINGS_KEY))[GOOGLE_SHEETS_SETTINGS_KEY]
    return { ...normalizeGoogleSheetsSettings(stored), available: true }
  } catch {
    return { areaCellLimit: DEFAULT_GOOGLE_SHEETS_AREA_CELLS, allowLargeReads: false, available: false }
  }
}

/**
 * Validate and save the settings from the Settings page. Limits over 10,000
 * are rejected unless large reads are enabled; anything over the 1020 x 1020
 * maximum is always rejected.
 */
export async function saveGoogleSheetsSettings(storage, settings) {
  const allowLargeReads = settings?.allowLargeReads === true
  const value = settings?.areaCellLimit
  if (typeof value !== 'number' || !Number.isSafeInteger(value)
    || value < 1 || value > MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS) {
    throw new Error('Area read cell limit must be a whole number from 1 to ' + String(MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS))
  }
  if (!allowLargeReads && value > LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD) {
    throw new Error('Area read cell limit must be 1 to ' + String(LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD)
      + ' cells unless large reads are enabled')
  }
  const normalized = { areaCellLimit: value, allowLargeReads }
  await storage.local.set({ [GOOGLE_SHEETS_SETTINGS_KEY]: normalized })
  return normalized
}

/** Apply effective settings to the Settings page controls. */
export function applyGoogleSheetsSettings(limitInput, allowLargeInput, settings) {
  const allowLargeReads = settings?.allowLargeReads === true
  const limit = normalizeGoogleSheetsAreaCellLimit(settings?.areaCellLimit)
  const effective = allowLargeReads ? limit : Math.min(limit, LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD)
  if (limitInput !== null && limitInput !== undefined) {
    limitInput.value = String(effective)
    limitInput.max = String(allowLargeReads ? MAX_GOOGLE_SHEETS_AREA_SETTING_CELLS : LARGE_GOOGLE_SHEETS_AREA_CELL_THRESHOLD)
  }
  if (allowLargeInput !== null && allowLargeInput !== undefined) {
    allowLargeInput.checked = allowLargeReads
  }
}

/** Load stored settings into the Settings page controls and report readability. */
export async function loadGoogleSheetsSettingsInto(storage, limitInput, allowLargeInput) {
  const setting = await readGoogleSheetsSettings(storage)
  applyGoogleSheetsSettings(limitInput, allowLargeInput, setting)
  if (limitInput !== null && limitInput !== undefined) limitInput.disabled = !setting.available
  if (allowLargeInput !== null && allowLargeInput !== undefined) allowLargeInput.disabled = !setting.available
  return setting
}
