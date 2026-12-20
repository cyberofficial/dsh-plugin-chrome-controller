/**
 * Shared workbook tool settings and scan estimates.
 *
 * The area scan can read at most a 1020 x 1020 grid (1,040,400 cells). The
 * default cell limit stays at 100 cells. Scans over 100 x 100 cells (10,000
 * cells) are disabled by default and must be enabled explicitly in extension
 * Settings; while disabled, the cell limit cannot exceed 10,000. A user who
 * enables large scans can raise the limit up to 1,040,400 cells.
 *
 * The background handler reads these settings on every call; the Settings page
 * reads and writes them through the same helpers so both sides agree on the
 * defaults and on what a malformed or unreadable value means. The estimate is
 * deliberately rough: sequential Name Box + Tab reads were measured at roughly
 * 0.6 seconds per cell on Excel for the web, with actual time varying widely.
 */
export const WORKBOOK_SETTINGS_KEY = 'dshBrowserWorkbookSettings'
export const DEFAULT_WORKBOOK_AREA_CELLS = 100
export const MAX_WORKBOOK_AREA_ROWS = 1020
export const MAX_WORKBOOK_AREA_COLUMNS = 1020
export const MAX_WORKBOOK_AREA_SETTING_CELLS = MAX_WORKBOOK_AREA_ROWS * MAX_WORKBOOK_AREA_COLUMNS
export const LARGE_WORKBOOK_AREA_CELL_THRESHOLD = 10_000
export const WORKBOOK_AREA_ESTIMATE_MS_PER_CELL = 600
export const WORKBOOK_AREA_ESTIMATE_BASE_MS = 2_000

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A usable limit is a whole number from 1 to 1,040,400; anything else falls back to the default. */
export function normalizeWorkbookAreaCellLimit(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return DEFAULT_WORKBOOK_AREA_CELLS
  if (value < 1 || value > MAX_WORKBOOK_AREA_SETTING_CELLS) return DEFAULT_WORKBOOK_AREA_CELLS
  return value
}

/** Large scans are opt-in; only a stored true value enables them. */
export function workbookLargeScansEnabled(stored) {
  return isRecord(stored) && stored.allowLargeScans === true
}

/**
 * Normalize a stored settings object into the effective settings. When large
 * scans are disabled, a previously larger limit is capped at the 10,000-cell
 * threshold rather than silently allowing an unopted large scan.
 */
export function normalizeWorkbookSettings(stored) {
  const allowLargeScans = workbookLargeScansEnabled(stored)
  let areaCellLimit = normalizeWorkbookAreaCellLimit(isRecord(stored) ? stored.areaCellLimit : undefined)
  if (!allowLargeScans && areaCellLimit > LARGE_WORKBOOK_AREA_CELL_THRESHOLD) {
    areaCellLimit = LARGE_WORKBOOK_AREA_CELL_THRESHOLD
  }
  return { areaCellLimit, allowLargeScans }
}

/**
 * Read the effective settings. A storage failure falls back to the safe
 * default (100 cells, large scans disabled); `available` tells the Settings
 * page not to overwrite a value it could not read.
 */
export async function readWorkbookSettings(storage) {
  try {
    const stored = (await storage.local.get(WORKBOOK_SETTINGS_KEY))[WORKBOOK_SETTINGS_KEY]
    return { ...normalizeWorkbookSettings(stored), available: true }
  } catch {
    return { areaCellLimit: DEFAULT_WORKBOOK_AREA_CELLS, allowLargeScans: false, available: false }
  }
}

/**
 * Validate and save the settings from the Settings page. Limits over 10,000
 * are rejected unless large scans are enabled; anything over the 1020 x 1020
 * maximum is always rejected.
 */
export async function saveWorkbookSettings(storage, settings) {
  const allowLargeScans = settings?.allowLargeScans === true
  const value = settings?.areaCellLimit
  if (typeof value !== 'number' || !Number.isSafeInteger(value)
    || value < 1 || value > MAX_WORKBOOK_AREA_SETTING_CELLS) {
    throw new Error('Area scan cell limit must be a whole number from 1 to ' + String(MAX_WORKBOOK_AREA_SETTING_CELLS))
  }
  if (!allowLargeScans && value > LARGE_WORKBOOK_AREA_CELL_THRESHOLD) {
    throw new Error('Area scan cell limit must be 1 to ' + String(LARGE_WORKBOOK_AREA_CELL_THRESHOLD)
      + ' cells unless large scans are enabled')
  }
  const normalized = { areaCellLimit: value, allowLargeScans }
  await storage.local.set({ [WORKBOOK_SETTINGS_KEY]: normalized })
  return normalized
}

/** Apply effective settings to the Settings page controls. */
export function applyWorkbookSettings(limitInput, allowLargeInput, settings) {
  const allowLargeScans = settings?.allowLargeScans === true
  const limit = normalizeWorkbookAreaCellLimit(settings?.areaCellLimit)
  const effective = allowLargeScans ? limit : Math.min(limit, LARGE_WORKBOOK_AREA_CELL_THRESHOLD)
  if (limitInput !== null && limitInput !== undefined) {
    limitInput.value = String(effective)
    limitInput.max = String(allowLargeScans ? MAX_WORKBOOK_AREA_SETTING_CELLS : LARGE_WORKBOOK_AREA_CELL_THRESHOLD)
  }
  if (allowLargeInput !== null && allowLargeInput !== undefined) {
    allowLargeInput.checked = allowLargeScans
  }
}

/** Load stored settings into the Settings page controls and report readability. */
export async function loadWorkbookSettingsInto(storage, limitInput, allowLargeInput) {
  const setting = await readWorkbookSettings(storage)
  applyWorkbookSettings(limitInput, allowLargeInput, setting)
  if (limitInput !== null && limitInput !== undefined) limitInput.disabled = !setting.available
  if (allowLargeInput !== null && allowLargeInput !== undefined) allowLargeInput.disabled = !setting.available
  return setting
}

/** Rough total scan estimate: a fixed selection cost plus per-cell Tab reads. */
export function estimateWorkbookAreaScanMs(cellCount) {
  if (!Number.isSafeInteger(cellCount) || cellCount < 1) return null
  return WORKBOOK_AREA_ESTIMATE_BASE_MS + cellCount * WORKBOOK_AREA_ESTIMATE_MS_PER_CELL
}

/** Format a duration in ms as a short human-readable phrase. */
export function formatDurationMs(ms) {
  const totalSeconds = Math.max(1, Math.round(Number(ms) / 1000))
  if (totalSeconds < 60) return String(totalSeconds) + ' second' + (totalSeconds === 1 ? '' : 's')
  const totalMinutes = Math.round(totalSeconds / 60)
  if (totalMinutes < 60) return String(totalMinutes) + ' minute' + (totalMinutes === 1 ? '' : 's')
  const totalHours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (totalHours < 24) {
    return String(totalHours) + ' hour' + (totalHours === 1 ? '' : 's')
      + (minutes === 0 ? '' : ' ' + String(minutes) + ' minute' + (minutes === 1 ? '' : 's'))
  }
  const days = Math.floor(totalHours / 24)
  const hours = totalHours % 24
  return String(days) + ' day' + (days === 1 ? '' : 's')
    + (hours === 0 ? '' : ' ' + String(hours) + ' hour' + (hours === 1 ? '' : 's'))
}

/** Human-readable rough estimate for one area size, e.g. "about 1 hour 40 minutes". */
export function formatWorkbookAreaScanEstimate(cellCount) {
  const ms = estimateWorkbookAreaScanMs(cellCount)
  return ms === null ? 'unknown' : 'about ' + formatDurationMs(ms)
}
