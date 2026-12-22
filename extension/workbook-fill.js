/**
 * Pure validation, planning, and read-back diff helpers for the spreadsheet
 * fill-handle tool (page.workbookFill). The DSH plugin uses the same validation
 * before the bridge; the extension uses the plan to select ranges, aim the drag,
 * and verify the filled cells.
 */

export const WORKBOOK_FILL_PROVIDERS = ['google-sheets', 'excel-online']
export const WORKBOOK_FILL_ACTIONS = ['drag', 'fill_down']
export const WORKBOOK_FILL_SERIES_MODES = ['default', 'copy', 'series']
export const WORKBOOK_FILL_MAX_COLUMN_INDEX = 16_384
export const WORKBOOK_FILL_MAX_ROW_INDEX = 1_048_576
export const WORKBOOK_FILL_MAX_CELLS = 20_000
export const WORKBOOK_FILL_MAX_SHAPE_ROWS = 1020
export const WORKBOOK_FILL_MAX_SHAPE_COLUMNS = 1020
// Double-click fill-down has no known destination, so verification reads a
// bounded window below the source. 200 rows covers typical fills cheaply.
export const WORKBOOK_FILL_DOWN_WINDOW_ROWS = 200
// Excel includes an extra row/column when the drag target lies exactly on the
// next cell boundary; aim a few pixels inside the final destination cell.
export const EXCEL_FILL_TARGET_INSET_PX = 5

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function fillColumnName(columnNumber) {
  let value = columnNumber
  let result = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    result = String.fromCharCode(65 + remainder) + result
    value = Math.floor((value - 1) / 26)
  }
  return result
}

export function fillAddressForRect(rect) {
  const start = fillColumnName(rect.startColumn) + String(rect.startRow)
  const end = fillColumnName(rect.endColumn) + String(rect.endRow)
  return start === end ? start : start + ':' + end
}

/** Parse one bounded A1 cell or rectangle; columns A-XFD, rows 1-1,048,576. */
export function parseWorkbookFillAddress(value) {
  if (typeof value !== 'string' || value.trim().length > 32) return null
  const normalized = value.trim().toUpperCase().replace(/\$/gu, '')
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})(?::([A-Z]{1,3})([1-9]\d{0,6}))?$/u.exec(normalized)
  if (match === null) return null
  const columnIndex = letters => {
    let result = 0
    for (const letter of letters) result = result * 26 + letter.charCodeAt(0) - 64
    return result
  }
  const startColumn = columnIndex(match[1])
  const startRow = Number(match[2])
  const endColumn = match[3] === undefined ? startColumn : columnIndex(match[3])
  const endRow = match[4] === undefined ? startRow : Number(match[4])
  if (startColumn > WORKBOOK_FILL_MAX_COLUMN_INDEX || endColumn > WORKBOOK_FILL_MAX_COLUMN_INDEX
    || startRow > WORKBOOK_FILL_MAX_ROW_INDEX || endRow > WORKBOOK_FILL_MAX_ROW_INDEX
    || endColumn < startColumn || endRow < startRow) return null
  const rect = { startRow, startColumn, endRow, endColumn }
  const isRange = endRow !== startRow || endColumn !== startColumn
  return {
    ...rect,
    rowCount: endRow - startRow + 1,
    columnCount: endColumn - startColumn + 1,
    isRange,
    normalized: fillAddressForRect(rect),
    anchor: fillColumnName(startColumn) + String(startRow),
  }
}

function isRectInside(rect, bounds) {
  return rect.startRow >= 1 && rect.startColumn >= 1
    && rect.endRow <= bounds.endRow && rect.endColumn <= bounds.endColumn
    && rect.endRow >= rect.startRow && rect.endColumn >= rect.startColumn
}

function rowCount(rect) { return rect.endRow - rect.startRow + 1 }
function columnCount(rect) { return rect.endColumn - rect.startColumn + 1 }
function cellCount(rect) { return rowCount(rect) * columnCount(rect) }

/**
 * Validate fill arguments before the bridge and again in the extension.
 * Returns a human-readable problem string, or null when valid.
 */
export function workbookFillParamProblem(args) {
  if (args === null || typeof args !== 'object') return 'Fill arguments are required'
  if (typeof args.provider !== 'string' || !WORKBOOK_FILL_PROVIDERS.includes(args.provider)) {
    return 'provider must be google-sheets or excel-online'
  }
  const action = args.action === undefined ? 'drag' : args.action
  if (typeof action !== 'string' || !WORKBOOK_FILL_ACTIONS.includes(action)) {
    return 'action must be drag or fill_down'
  }
  if (!Number.isSafeInteger(args.tabId) || args.tabId < 1) return 'tabId must be a positive integer'
  if (args.frameId !== undefined && (!Number.isSafeInteger(args.frameId) || args.frameId < 0)) {
    return 'frameId must be a non-negative integer'
  }
  const source = parseWorkbookFillAddress(args.source)
  if (source === null) return 'source must be an A1 cell or bounded range such as A1 or A1:B5'
  if (source.rowCount > WORKBOOK_FILL_MAX_SHAPE_ROWS || source.columnCount > WORKBOOK_FILL_MAX_SHAPE_COLUMNS) {
    return 'source range must be at most ' + String(WORKBOOK_FILL_MAX_SHAPE_ROWS) + ' rows by '
      + String(WORKBOOK_FILL_MAX_SHAPE_COLUMNS) + ' columns for fill'
  }
  if (args.sheetName !== undefined) {
    const google = args.provider === 'google-sheets'
    const limit = google ? 100 : 31
    if (typeof args.sheetName !== 'string' || args.sheetName.length < 1 || args.sheetName.length > limit) {
      return 'sheetName must be a non-empty ' + (google ? 'Google Sheets' : 'Excel') + ' sheet name of at most '
        + String(limit) + ' characters'
    }
  }
  const seriesMode = args.seriesMode === undefined ? 'default' : args.seriesMode
  if (typeof seriesMode !== 'string' || !WORKBOOK_FILL_SERIES_MODES.includes(seriesMode)) {
    return 'seriesMode must be default, copy, or series'
  }
  if (seriesMode !== 'default') {
    if (args.provider !== 'excel-online') {
      return 'seriesMode copy and series are available only for Excel Online drag fills; Google Sheets has no post-fill options menu in this build'
    }
    if (action !== 'drag') return 'seriesMode copy and series apply only to action drag; fill_down has no Auto Fill Options'
  }
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') {
    return 'overwrite must be a boolean'
  }
  if (action === 'fill_down') {
    if (args.destination !== undefined) return 'destination applies only to action drag; fill_down lets the spreadsheet choose the extent'
    if (source.endRow >= WORKBOOK_FILL_MAX_ROW_INDEX) return 'source is on the last sheet row; fill_down cannot extend below it'
    if (cellCount(source) > WORKBOOK_FILL_MAX_CELLS) return 'source range exceeds the fill cell limit of ' + String(WORKBOOK_FILL_MAX_CELLS)
    return null
  }
  const destination = parseWorkbookFillAddress(args.destination)
  if (destination === null || destination.isRange) {
    return 'destination must be a single A1 cell such as A6 that extends source down or right'
  }
  const down = destination.endColumn === source.endColumn && destination.endRow > source.endRow
  const right = destination.endRow === source.endRow && destination.endColumn > source.endColumn
  if (!down && !right) {
    return 'destination must extend source down (same ending column, lower row) or right (same ending row, later column); upward, leftward, and misaligned fills are not supported'
  }
  const resultRect = down
    ? { startRow: source.startRow, startColumn: source.startColumn, endRow: destination.endRow, endColumn: source.endColumn }
    : { startRow: source.startRow, startColumn: source.startColumn, endRow: source.endRow, endColumn: destination.endColumn }
  if (cellCount(resultRect) > WORKBOOK_FILL_MAX_CELLS) {
    return 'resulting fill range exceeds the fill cell limit of ' + String(WORKBOOK_FILL_MAX_CELLS)
  }
  if (resultRect.endRow - resultRect.startRow + 1 > WORKBOOK_FILL_MAX_SHAPE_ROWS
    || resultRect.endColumn - resultRect.startColumn + 1 > WORKBOOK_FILL_MAX_SHAPE_COLUMNS) {
    return 'resulting fill range must be at most ' + String(WORKBOOK_FILL_MAX_SHAPE_ROWS) + ' rows by '
      + String(WORKBOOK_FILL_MAX_SHAPE_COLUMNS) + ' columns for fill'
  }
  return null
}

/**
 * Normalize a valid fill request into concrete source, destination, result,
 * temporary measurement, and verification rectangles.
 */
export function workbookFillPlan(args) {
  const problem = workbookFillParamProblem(args)
  if (problem !== null) throw new Error(problem)
  const provider = args.provider
  const action = args.action === undefined ? 'drag' : args.action
  const source = parseWorkbookFillAddress(args.source)
  const seriesMode = args.seriesMode === undefined ? 'default' : args.seriesMode
  const overwrite = args.overwrite === true
  const base = {
    provider,
    action,
    source,
    sourceRange: source.normalized,
    seriesMode,
    overwrite,
  }
  if (action === 'fill_down') {
    const available = WORKBOOK_FILL_MAX_ROW_INDEX - source.endRow
    const byCells = Math.min(WORKBOOK_FILL_MAX_SHAPE_ROWS,
      Math.max(1, Math.floor(WORKBOOK_FILL_MAX_CELLS / source.columnCount)))
    const extraRows = Math.min(WORKBOOK_FILL_DOWN_WINDOW_ROWS, available, Math.max(0, byCells - source.rowCount))
    if (extraRows < 1) throw new Error('source is too large to extend fill_down within the fill cell limit')
    const windowRect = {
      startRow: source.startRow,
      startColumn: source.startColumn,
      endRow: source.endRow + extraRows,
      endColumn: source.endColumn,
    }
    return {
      ...base,
      windowRect,
      windowRange: fillAddressForRect(windowRect),
    }
  }
  const destination = parseWorkbookFillAddress(args.destination)
  const down = destination.endColumn === source.endColumn && destination.endRow > source.endRow
  const direction = down ? 'down' : 'right'
  const resultRect = down
    ? { startRow: source.startRow, startColumn: source.startColumn, endRow: destination.endRow, endColumn: source.endColumn }
    : { startRow: source.startRow, startColumn: source.startColumn, endRow: source.endRow, endColumn: destination.endColumn }
  const tempRect = down
    ? {
        startRow: destination.endRow - source.rowCount + 1,
        startColumn: source.startColumn,
        endRow: destination.endRow,
        endColumn: source.endColumn,
      }
    : {
        startRow: source.startRow,
        startColumn: destination.endColumn - source.columnCount + 1,
        endRow: source.endRow,
        endColumn: destination.endColumn,
      }
  const destinationRect = down
    ? { startRow: source.endRow + 1, startColumn: source.startColumn, endRow: destination.endRow, endColumn: source.endColumn }
    : { startRow: source.startRow, startColumn: source.endColumn + 1, endRow: source.endRow, endColumn: destination.endColumn }
  return {
    ...base,
    direction,
    destination,
    destinationRange: destination.normalized,
    resultRect,
    resultRange: fillAddressForRect(resultRect),
    destinationRect,
    tempRect,
    tempRange: fillAddressForRect(tempRect),
  }
}

/** Excel's target point sits a few pixels inside the final destination cell. */
export function excelFillTargetPoint(point, direction) {
  return direction === 'down'
    ? { x: point.x, y: point.y - EXCEL_FILL_TARGET_INSET_PX }
    : { x: point.x - EXCEL_FILL_TARGET_INSET_PX, y: point.y }
}

/** Slice a rectangle out of a matrix anchored at matrixRect. */
export function extractFillMatrix(matrix, matrixRect, targetRect) {
  if (!Array.isArray(matrix)) return null
  const rows = []
  for (let row = targetRect.startRow; row <= targetRect.endRow; row++) {
    if (!isRectInside(targetRect, matrixRect)) return null
    const matrixRow = matrix[row - matrixRect.startRow]
    const out = []
    for (let column = targetRect.startColumn; column <= targetRect.endColumn; column++) {
      const value = Array.isArray(matrixRow) ? matrixRow[column - matrixRect.startColumn] : undefined
      out.push(typeof value === 'string' ? value : '')
    }
    rows.push(out)
  }
  return rows
}

export function fillMatricesEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  for (let row = 0; row < left.length; row++) {
    if (!Array.isArray(left[row]) || !Array.isArray(right[row]) || left[row].length !== right[row].length) return false
    for (let column = 0; column < left[row].length; column++) {
      if (left[row][column] !== right[row][column]) return false
    }
  }
  return true
}

export function fillMatrixHasData(matrix) {
  return Array.isArray(matrix) && matrix.some(row => Array.isArray(row) && row.some(value => value !== ''))
}

/**
 * Find cells that changed outside the source rectangle in a pre/post window.
 * Used for double-click fill_down, where the application chooses the extent.
 */
export function changedFillCells(preMatrix, postMatrix, windowRect, sourceRect) {
  if (!Array.isArray(preMatrix) || !Array.isArray(postMatrix)) return []
  const changes = []
  for (let row = windowRect.startRow; row <= windowRect.endRow; row++) {
    for (let column = windowRect.startColumn; column <= windowRect.endColumn; column++) {
      if (row >= sourceRect.startRow && row <= sourceRect.endRow
        && column >= sourceRect.startColumn && column <= sourceRect.endColumn) continue
      const pre = preMatrix[row - windowRect.startRow]?.[column - windowRect.startColumn] ?? ''
      const post = postMatrix[row - windowRect.startRow]?.[column - windowRect.startColumn] ?? ''
      if (pre !== post) changes.push({ row, column })
    }
  }
  return changes
}

/** Union the source rectangle with the changed cells into the observed fill range. */
export function fillRangeForChanges(sourceRect, changes) {
  if (!Array.isArray(changes) || changes.length === 0) return null
  let startRow = sourceRect.startRow
  let endRow = sourceRect.endRow
  let startColumn = sourceRect.startColumn
  let endColumn = sourceRect.endColumn
  for (const cell of changes) {
    startRow = Math.min(startRow, cell.row)
    endRow = Math.max(endRow, cell.row)
    startColumn = Math.min(startColumn, cell.column)
    endColumn = Math.max(endColumn, cell.column)
  }
  return { startRow, startColumn, endRow, endColumn }
}

/** Normalize copied TSV rows to the expected rectangle, padding missing cells. */
export function normalizeFillMatrix(rows, rect) {
  const height = rowCount(rect)
  const width = columnCount(rect)
  const matrix = []
  for (let row = 0; row < height; row++) {
    const out = []
    for (let column = 0; column < width; column++) {
      const value = Array.isArray(rows?.[row]) ? rows[row][column] : undefined
      out.push(typeof value === 'string' ? value : '')
    }
    matrix.push(out)
  }
  return matrix
}

export function fillRectFromPoint(point, source) {
  return { startRow: source.startRow, startColumn: source.startColumn, endRow: point.row, endColumn: point.column }
}
