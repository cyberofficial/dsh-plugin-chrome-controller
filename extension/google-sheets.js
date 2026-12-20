/**
 * Pure helpers for the experimental Google Sheets tool.
 *
 * Kept separate from extension/background.js and from the Excel workbook
 * helpers so the Google Sheets feature can evolve without changing the
 * existing Excel tools. The clipboard TSV reader copies displayed values from
 * the selected range; formulas are not read here.
 */
export const GOOGLE_SHEETS_MAX_AREA_ROWS = 1020
export const GOOGLE_SHEETS_MAX_AREA_COLUMNS = 1020
export const GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS = GOOGLE_SHEETS_MAX_AREA_ROWS * GOOGLE_SHEETS_MAX_AREA_COLUMNS
export const GOOGLE_SHEETS_DEFAULT_AREA_CELLS = 10_000
export const GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD = 10_000
export const GOOGLE_SHEETS_MAX_AREA_CELL_CHARS = 500
export const GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS = 32_767
export const GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS = 200_000
export const GOOGLE_SHEETS_MAX_ROWS = 9_999_999
export const GOOGLE_SHEETS_MAX_COLUMNS = 18_278

/** Convert a 1-based column number into Google Sheets column letters (1 -> A, 18278 -> ZZZ). */
export function googleSheetsColumnName(columnNumber) {
  let value = columnNumber
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

/** Convert Google Sheets column letters to a 1-based column number. */
export function googleSheetsColumnIndex(letters) {
  return Array.from(String(letters).toUpperCase()).reduce(
    (total, character) => total * 26 + character.charCodeAt(0) - 64, 0)
}

/**
 * Parse one A1 cell or bounded rectangle. Supports columns A..ZZZ (up to
 * 18,278 columns) and rows 1..9,999,999, which covers the area caps while
 * allowing ordinary far-cell navigation and editing.
 */
export function parseGoogleSheetsAddress(value) {
  if (typeof value !== 'string' || value.length > 32) {
    throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  }
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6}))?$/u.exec(value)
  if (match === null) throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  const startColumn = googleSheetsColumnIndex(match[1])
  const startRow = Number(match[2])
  const endColumn = match[3] === undefined ? startColumn : googleSheetsColumnIndex(match[3])
  const endRow = match[4] === undefined ? startRow : Number(match[4])
  if (startColumn > GOOGLE_SHEETS_MAX_COLUMNS || endColumn > GOOGLE_SHEETS_MAX_COLUMNS
    || startRow > GOOGLE_SHEETS_MAX_ROWS || endRow > GOOGLE_SHEETS_MAX_ROWS
    || startColumn > endColumn || startRow > endRow) {
    throw new Error('address is outside Google Sheets limits or has its range bounds reversed')
  }
  const normalized = value.replace(/\$/gu, '').toUpperCase()
  const rowCount = endRow - startRow + 1
  const columnCount = endColumn - startColumn + 1
  return {
    address: value,
    normalized,
    anchor: normalized.includes(':') ? normalized.split(':')[0] : normalized,
    startRow,
    endRow,
    startColumn,
    endColumn,
    rowCount,
    columnCount,
    cellCount: rowCount * columnCount,
    isRange: normalized.includes(':'),
  }
}

function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/gu, ',')
}

/**
 * Validate a read/search area and build its labels and row-major cell
 * addresses. The configured cell limit defaults to 10,000 cells; values over
 * 10,000 are capped at 10,000 unless large reads are enabled. The 1020 x 1020
 * shape maximum always applies.
 */
export function requireGoogleSheetsArea(value, maxCells = GOOGLE_SHEETS_DEFAULT_AREA_CELLS, allowLargeReads = false) {
  const parsed = parseGoogleSheetsAddress(value)
  const { startRow, endRow, startColumn, endColumn, rowCount, columnCount, cellCount } = parsed
  if (rowCount > GOOGLE_SHEETS_MAX_AREA_ROWS || columnCount > GOOGLE_SHEETS_MAX_AREA_COLUMNS) {
    throw new Error('The requested area is ' + String(rowCount) + ' rows x ' + String(columnCount)
      + ' columns; the Google Sheets area maximum is ' + String(GOOGLE_SHEETS_MAX_AREA_ROWS) + ' rows x '
      + String(GOOGLE_SHEETS_MAX_AREA_COLUMNS) + ' columns. Split it into smaller ranges.')
  }
  const configuredLimit = typeof maxCells === 'number' && Number.isSafeInteger(maxCells)
    && maxCells >= 1 && maxCells <= GOOGLE_SHEETS_MAX_AREA_SETTING_CELLS
    ? maxCells
    : GOOGLE_SHEETS_DEFAULT_AREA_CELLS
  const limit = allowLargeReads === true
    ? configuredLimit
    : Math.min(configuredLimit, GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD)
  if (cellCount > limit) {
    if (allowLargeReads !== true && cellCount > GOOGLE_SHEETS_LARGE_AREA_CELL_THRESHOLD) {
      const raiseLimit = cellCount > limit
        ? ' and raise the area read cell limit to at least ' + formatCount(cellCount) + ' cells'
        : ''
      throw new Error('The requested area has ' + formatCount(cellCount) + ' cells; the Google Sheets read limit is '
        + formatCount(limit) + ' cells. Enable "Allow large reads" in Chrome Controller settings '
        + '(Spreadsheet Settings tab, Google Sheets section)' + raiseLimit + '.')
    }
    throw new Error('The requested area has ' + formatCount(cellCount) + ' cells; the Google Sheets read limit is '
      + formatCount(limit) + ' cells. Split it into smaller ranges.')
  }
  const columnLabels = []
  for (let column = startColumn; column <= endColumn; column++) columnLabels.push(googleSheetsColumnName(column))
  const cells = []
  for (let row = startRow; row <= endRow; row++) {
    for (const label of columnLabels) cells.push(label + String(row))
  }
  return {
    address: parsed.address,
    normalized: parsed.normalized,
    anchor: parsed.anchor,
    startRow,
    endRow,
    startColumn,
    endColumn,
    rowCount,
    columnCount,
    cellCount,
    columnLabels,
    cells,
  }
}

/** Normalize a cell value read from the Google Sheets formula bar. */
export function normalizeGoogleSheetsFormulaText(text) {
  if (text === null || text === undefined) return null
  return String(text).replace(/^\uFEFF+/u, '')
}

/** Compare a requested cell value with the formula-bar readback. */
export function googleSheetsEditReadbackMatches(requested, actual) {
  if (actual === null || actual === undefined) return false
  const left = String(requested).trim()
  const right = String(actual).trim()
  if (left === right) return true
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u
  return numeric.test(left) && numeric.test(right) && Number(left) === Number(right)
}

/**
 * Parse tab-separated clipboard text from Google Sheets, including quoted
 * fields that contain tabs, newlines, or doubled quotes.
 */
export function parseTsv(text) {
  const rows = []
  let row = []
  let field = ''
  let quoted = false
  const source = typeof text === 'string' ? text : ''
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') { field += '"'; i++ } else quoted = false
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field === '') { quoted = true; continue }
    if (ch === '\t') { row.push(field); field = ''; continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && source[i + 1] === '\n') i++
      row.push(field); field = ''
      rows.push(row); row = []
      continue
    }
    field += ch
  }
  if (quoted) throw new Error('The copied Google Sheets data has an unterminated quoted cell')
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows
}

/**
 * Map copied TSV rows onto the requested rectangle using the selection range
 * Google Sheets actually selected (the Name Box can expand a range to include
 * a whole merged cell). Cells outside the copied rows are treated as empty.
 */
export function extractAreaCellsFromTsv(tsvText, area, selectionAddress) {
  const actual = selectionAddress === null || selectionAddress === undefined || selectionAddress === ''
    ? parseGoogleSheetsAddress(area.normalized)
    : parseGoogleSheetsAddress(selectionAddress)
  if (actual.startRow > area.startRow || actual.endRow < area.endRow
    || actual.startColumn > area.startColumn || actual.endColumn < area.endColumn) {
    throw new Error('Google Sheets selected a different range than requested; re-select the area and retry')
  }
  const rows = tsvText === '' ? [] : parseTsv(tsvText)
  const rowOffset = area.startRow - actual.startRow
  const columnOffset = area.startColumn - actual.startColumn
  const cells = []
  for (let r = 0; r < area.rowCount; r++) {
    for (let c = 0; c < area.columnCount; c++) {
      const value = rows[rowOffset + r]?.[columnOffset + c]
      cells.push(typeof value === 'string' ? value : '')
    }
  }
  return { cells, selection: actual }
}

/** Escape one cell for a Markdown table (pipe, backslash, newlines, tabs). */
export function escapeMarkdownCell(text) {
  return String(text)
    .replace(/\\/gu, '\\\\')
    .replace(/\|/gu, '\\|')
    .replace(/\r\n|\r|\n/gu, '<br>')
    .replace(/\t/gu, ' ')
}

/** Turn a Sheets area read into a Markdown table and a values matrix capped at 500 code points per cell. */
export function renderGoogleSheetsAreaTable(area, cells) {
  const cap = GOOGLE_SHEETS_MAX_AREA_CELL_CHARS
  const values = []
  const displayCells = []
  const truncatedCells = []
  for (let index = 0; index < area.cellCount; index++) {
    const value = Array.isArray(cells) ? cells[index] : null
    if (value === null || value === undefined) {
      values.push(null)
      displayCells.push('[unread]')
      continue
    }
    const text = String(value)
    const codePoints = Array.from(text)
    const truncated = codePoints.length > cap
    const kept = truncated ? codePoints.slice(0, cap).join('') : text
    if (truncated) truncatedCells.push(area.cells[index] ?? null)
    values.push(kept)
    displayCells.push(escapeMarkdownCell(kept) + (truncated ? '...' : ''))
  }
  const rows = []
  for (let row = 0; row < area.rowCount; row++) {
    rows.push(values.slice(row * area.columnCount, (row + 1) * area.columnCount))
  }
  const lines = [
    '| × | ' + area.columnLabels.join(' | ') + ' |',
    '| --- | ' + area.columnLabels.map(() => '---').join(' | ') + ' |',
  ]
  for (let row = 0; row < area.rowCount; row++) {
    const start = row * area.columnCount
    lines.push('| ' + String(area.startRow + row) + ' | '
      + displayCells.slice(start, start + area.columnCount).join(' | ') + ' |')
  }
  return { table: lines.join('\n'), values: rows, truncatedCells }
}

/** Truncate a CSV export to the configured response cap. */
export function truncateGoogleSheetsFileText(text) {
  const source = typeof text === 'string' ? text : ''
  const codePoints = Array.from(source)
  if (codePoints.length <= GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS) return { text: source, truncated: false }
  return { text: codePoints.slice(0, GOOGLE_SHEETS_MAX_FILE_TEXT_CHARS).join(''), truncated: true }
}
