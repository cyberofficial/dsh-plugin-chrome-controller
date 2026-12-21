/**
 * Shared constants and pure validation/geometry helpers for the spreadsheet
 * boundary-resize tool (page.workbookResize). The same rules are used by the
 * DSH plugin before the bridge and by the extension handler before any input.
 */

export const WORKBOOK_RESIZE_PROVIDERS = ['google-sheets', 'excel-online']
export const WORKBOOK_RESIZE_AXES = ['column', 'row']
export const WORKBOOK_RESIZE_ACTIONS = ['resize', 'autofit']
export const WORKBOOK_RESIZE_MAX_COLUMN_INDEX = 16_384
export const WORKBOOK_RESIZE_MAX_ROW_INDEX = 1_048_576
export const WORKBOOK_RESIZE_MAX_ABS_DELTA_PX = 2_000
// Leave a small margin inside the header band when scanning for a boundary.
export const WORKBOOK_RESIZE_SCAN_MARGIN_PX = 6
// Google's boundary hover threshold is about 5 CSS px on each side; a 6 px
// scan step is guaranteed to land inside the hover zone for a normal header.
export const GOOGLE_RESIZE_SCAN_STEP_PX = 6
// Excel's column cursor zone is about 11 px and its row zone about 7 px at
// 100% zoom; a 3 px step detects both and gives a stable zone midpoint.
export const EXCEL_RESIZE_SCAN_STEP_PX = 3
export const WORKBOOK_RESIZE_VERIFY_TOLERANCE_PX = 4
export const WORKBOOK_RESIZE_MIN_CHANGE_PX = 0.5

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isResizeRect(rect) {
  return rect !== null && typeof rect === 'object'
    && isFiniteNumber(rect.x) && isFiniteNumber(rect.y)
    && isFiniteNumber(rect.width) && isFiniteNumber(rect.height)
    && rect.width > 0 && rect.height > 0
}

/**
 * Validate resize arguments before they cross the plugin bridge or reach page
 * input. Returns a human-readable problem string, or null when valid.
 */
export function workbookResizeParamProblem(args) {
  if (args === null || typeof args !== 'object') return 'Resize arguments are required'
  if (typeof args.provider !== 'string' || !WORKBOOK_RESIZE_PROVIDERS.includes(args.provider)) {
    return 'provider must be google-sheets or excel-online'
  }
  const action = args.action === undefined ? 'resize' : args.action
  if (typeof action !== 'string' || !WORKBOOK_RESIZE_ACTIONS.includes(action)) {
    return 'action must be resize or autofit'
  }
  if (typeof args.axis !== 'string' || !WORKBOOK_RESIZE_AXES.includes(args.axis)) {
    return 'axis must be column or row'
  }
  if (args.axis === 'column') {
    if (!Number.isSafeInteger(args.index) || args.index < 1 || args.index > WORKBOOK_RESIZE_MAX_COLUMN_INDEX) {
      return 'index must be a column number between 1 and ' + String(WORKBOOK_RESIZE_MAX_COLUMN_INDEX)
    }
  } else if (!Number.isSafeInteger(args.index) || args.index < 1 || args.index > WORKBOOK_RESIZE_MAX_ROW_INDEX) {
    return 'index must be a row number between 1 and ' + String(WORKBOOK_RESIZE_MAX_ROW_INDEX)
  }
  if (action === 'resize') {
    if (!Number.isSafeInteger(args.deltaPx) || args.deltaPx === 0
      || Math.abs(args.deltaPx) > WORKBOOK_RESIZE_MAX_ABS_DELTA_PX) {
      return 'deltaPx must be a non-zero integer between -' + String(WORKBOOK_RESIZE_MAX_ABS_DELTA_PX)
        + ' and ' + String(WORKBOOK_RESIZE_MAX_ABS_DELTA_PX) + ' for action resize'
    }
  } else if (args.deltaPx !== undefined) {
    return 'deltaPx applies only to action resize'
  }
  if (!Number.isSafeInteger(args.tabId) || args.tabId < 1) return 'tabId must be a positive integer'
  if (args.frameId !== undefined && (!Number.isSafeInteger(args.frameId) || args.frameId < 0)) {
    return 'frameId must be a non-negative integer'
  }
  if (args.sheetName !== undefined) {
    const google = args.provider === 'google-sheets'
    const limit = google ? 100 : 31
    if (typeof args.sheetName !== 'string' || args.sheetName.length < 1 || args.sheetName.length > limit) {
      return 'sheetName must be a non-empty ' + (google ? 'Google Sheets' : 'Excel') + ' sheet name of at most '
        + String(limit) + ' characters'
    }
  }
  return null
}

/**
 * Build the header-band scan plan for a provider. The scan walks from the first
 * visible column/row boundary toward the right or bottom, counting contiguous
 * hover/cursor zones. Only the visible top-left area is measurable this way.
 */
export function workbookResizeScanPlan(provider, axis, context) {
  if (!WORKBOOK_RESIZE_PROVIDERS.includes(provider) || !WORKBOOK_RESIZE_AXES.includes(axis)) return null
  if (!isFiniteNumber(context?.viewport?.width) || !isFiniteNumber(context?.viewport?.height)) return null
  const viewport = context.viewport
  const margin = WORKBOOK_RESIZE_SCAN_MARGIN_PX
  if (provider === 'google-sheets') {
    if (!isResizeRect(context.columnHeader) || !isResizeRect(context.rowHeader)) return null
    if (axis === 'column') {
      const from = context.rowHeader.x + context.rowHeader.width + margin
      const to = Math.min(context.columnHeader.x + context.columnHeader.width - 1, viewport.width - 1)
      if (from > to) return null
      return { stepAxis: 'x', from, to, fixed: context.columnHeader.y + context.columnHeader.height / 2, step: GOOGLE_RESIZE_SCAN_STEP_PX }
    }
    const from = context.columnHeader.y + context.columnHeader.height + margin
    const to = Math.min(context.rowHeader.y + context.rowHeader.height - 1, viewport.height - 1)
    if (from > to) return null
    return { stepAxis: 'y', from, to, fixed: context.rowHeader.x + context.rowHeader.width / 2, step: GOOGLE_RESIZE_SCAN_STEP_PX }
  }
  if (!isResizeRect(context.columnHeaders) || !isResizeRect(context.rowHeaders)) return null
  if (axis === 'column') {
    const from = context.columnHeaders.x + margin
    const to = Math.min(context.columnHeaders.x + context.columnHeaders.width - 1, viewport.width - 1)
    if (from > to) return null
    return { stepAxis: 'x', from, to, fixed: context.columnHeaders.y + context.columnHeaders.height / 2, step: EXCEL_RESIZE_SCAN_STEP_PX }
  }
  const rowTop = isResizeRect(context.sheetContent)
    ? Math.max(context.rowHeaders.y, context.sheetContent.y)
    : context.rowHeaders.y
  const from = rowTop + margin
  const to = Math.min(context.rowHeaders.y + context.rowHeaders.height - 1, viewport.height - 1)
  if (from > to) return null
  return { stepAxis: 'y', from, to, fixed: context.rowHeaders.x + context.rowHeaders.width / 2, step: EXCEL_RESIZE_SCAN_STEP_PX }
}

export function workbookResizeScanPoint(plan, position) {
  return plan.stepAxis === 'x'
    ? { x: position, y: plan.fixed }
    : { x: plan.fixed, y: position }
}

export function workbookResizeEndPoint(startPoint, axis, deltaPx) {
  return axis === 'column'
    ? { x: startPoint.x + deltaPx, y: startPoint.y }
    : { x: startPoint.x, y: startPoint.y + deltaPx }
}

export function workbookResizePointInViewport(point, viewport) {
  return isFiniteNumber(point?.x) && isFiniteNumber(point?.y)
    && isFiniteNumber(viewport?.width) && isFiniteNumber(viewport?.height)
    && point.x >= 0 && point.y >= 0
    && point.x <= viewport.width - 1 && point.y <= viewport.height - 1
}

export function workbookResizeDragSteps(deltaPx) {
  return Math.max(4, Math.min(20, Math.round(Math.abs(deltaPx) / 5)))
}

export function excelResizeCursorName(axis) {
  return axis === 'column' ? 'ew-resize' : 'ns-resize'
}

/**
 * Match the active Google Sheets hover overlay at the scanned point. Checking
 * containment avoids accepting a stale overlay left from the previous step.
 */
export function googleResizeOverlayMatch(overlay, axis, point) {
  if (overlay?.recognized !== true || !isResizeRect(overlay.rect)) return null
  const expected = axis === 'column' ? 'vertical' : 'horizontal'
  if (overlay.orientation !== expected) return null
  const rect = overlay.rect
  const tolerance = 0.5
  if (!isFiniteNumber(point?.x) || !isFiniteNumber(point?.y)) return null
  if (point.x < rect.x - tolerance || point.x > rect.x + rect.width + tolerance
    || point.y < rect.y - tolerance || point.y > rect.y + rect.height + tolerance) return null
  const centerX = rect.x + rect.width / 2
  const centerY = rect.y + rect.height / 2
  return { positionPx: axis === 'column' ? centerX : centerY, startPoint: { x: centerX, y: centerY } }
}

/**
 * Compare the measured boundary before and after a resize gesture. For a drag,
 * "verified" means the boundary moved in the requested direction; deltaMatched
 * records whether the requested pixel delta was achieved within tolerance
 * (multi-selections and size limits can change more or less than requested).
 * Auto-fit has no target delta, so it verifies only an observed boundary change.
 */
export function verifyResizeBoundary({
  action, beforePx, afterPx, deltaPx, selectionCount = 1, tolerance = WORKBOOK_RESIZE_VERIFY_TOLERANCE_PX,
} = {}) {
  if (action !== 'resize' && action !== 'autofit') throw new Error('action must be resize or autofit')
  const count = Number.isSafeInteger(selectionCount) && selectionCount > 0 ? selectionCount : 1
  const before = isFiniteNumber(beforePx) ? beforePx : null
  const after = isFiniteNumber(afterPx) ? afterPx : null
  const result = {
    beforePx: before,
    afterPx: after,
    movedPx: null,
    verified: false,
    verification: 'boundary-not-found-after-drag',
  }
  if (action === 'resize') result.expectedAfterPx = before !== null && isFiniteNumber(deltaPx) ? before + deltaPx * count : null
  if (before === null || after === null) return result
  const movedPx = after - before
  result.movedPx = movedPx
  if (action === 'autofit') {
    const moved = Math.abs(movedPx) > WORKBOOK_RESIZE_MIN_CHANGE_PX
    result.verified = moved
    result.verification = moved ? 'boundary-moved' : 'boundary-did-not-move'
    return result
  }
  if (!isFiniteNumber(deltaPx) || deltaPx === 0) throw new Error('deltaPx must be a non-zero finite number for action resize')
  // With whole columns/rows highlighted, every selected column/row receives
  // the requested delta, so the trailing boundary moves count * deltaPx.
  const expectedDeltaPx = deltaPx * count
  const deltaMatched = Math.abs(movedPx - expectedDeltaPx) <= tolerance
  const directionOk = deltaPx > 0
    ? movedPx > WORKBOOK_RESIZE_MIN_CHANGE_PX
    : movedPx < -WORKBOOK_RESIZE_MIN_CHANGE_PX
  result.deltaMatched = deltaMatched
  result.verified = directionOk
  if (!directionOk) {
    result.verification = Math.abs(movedPx) <= WORKBOOK_RESIZE_MIN_CHANGE_PX
      ? 'boundary-did-not-move'
      : 'boundary-moved-wrong-direction'
  } else if (deltaMatched) {
    result.verification = 'matched-requested-delta'
  } else {
    result.verification = Math.abs(movedPx) < Math.abs(expectedDeltaPx)
      ? 'moved-less-than-requested'
      : 'moved-more-than-requested'
  }
  return result
}

function resizeColumnIndex(letters) {
  let index = 0
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64)
  return index
}

/**
 * Classify the current Name Box selection. Google Sheets shows whole columns as
 * A:C and whole rows as 1:3. Excel Online shows whole columns as
 * "1048576R x 3C" and whole rows as "3R x 16384C", so for Excel the count is
 * known but the start index is supplied by the caller's trailing index.
 */
export function resizeSelectionInfo(address) {
  const none = { type: 'none', startIndex: null, endIndex: null, count: 0, issue: null }
  if (typeof address !== 'string') return none
  const raw = address.trim()
  if (raw === '') return none
  if (raw.includes(',')) {
    return {
      type: 'invalid', startIndex: null, endIndex: null, count: 0,
      issue: 'Multiple ranges are selected, which can resize several columns or rows at once.',
    }
  }
  const value = raw.replace(/\$/gu, '').toUpperCase()
  const columnsMatch = /^([A-Z]{1,3}):([A-Z]{1,3})$/u.exec(value)
  if (columnsMatch !== null) {
    const startIndex = resizeColumnIndex(columnsMatch[1])
    const endIndex = resizeColumnIndex(columnsMatch[2])
    if (startIndex < 1 || endIndex > WORKBOOK_RESIZE_MAX_COLUMN_INDEX || startIndex > endIndex) {
      return { type: 'invalid', startIndex: null, endIndex: null, count: 0, issue: 'The highlighted whole-column range is invalid.' }
    }
    return { type: 'columns', startIndex, endIndex, count: endIndex - startIndex + 1, issue: null }
  }
  const rowsMatch = /^([1-9]\d*):([1-9]\d*)$/u.exec(value)
  if (rowsMatch !== null) {
    const startIndex = Number(rowsMatch[1])
    const endIndex = Number(rowsMatch[2])
    if (startIndex < 1 || endIndex > WORKBOOK_RESIZE_MAX_ROW_INDEX || startIndex > endIndex) {
      return { type: 'invalid', startIndex: null, endIndex: null, count: 0, issue: 'The highlighted whole-row range is invalid.' }
    }
    return { type: 'rows', startIndex, endIndex, count: endIndex - startIndex + 1, issue: null }
  }
  const dimensionsMatch = /^(\d+)R\s*X\s*(\d+)C$/u.exec(value)
  if (dimensionsMatch !== null) {
    const rows = Number(dimensionsMatch[1])
    const columns = Number(dimensionsMatch[2])
    if (rows === WORKBOOK_RESIZE_MAX_ROW_INDEX && columns === WORKBOOK_RESIZE_MAX_COLUMN_INDEX) {
      return {
        type: 'invalid', startIndex: null, endIndex: null, count: 0,
        issue: 'The whole sheet is selected, so resizing would affect every column and row at once.',
      }
    }
    if (rows === WORKBOOK_RESIZE_MAX_ROW_INDEX && columns >= 1 && columns <= WORKBOOK_RESIZE_MAX_COLUMN_INDEX) {
      return { type: 'columns', startIndex: null, endIndex: null, count: columns, issue: null }
    }
    if (columns === WORKBOOK_RESIZE_MAX_COLUMN_INDEX && rows >= 1 && rows <= WORKBOOK_RESIZE_MAX_ROW_INDEX) {
      return { type: 'rows', startIndex: null, endIndex: null, count: rows, issue: null }
    }
    return { type: 'cells', startIndex: null, endIndex: null, count: 1, issue: null }
  }
  if (/^[A-Z]{1,3}1:[A-Z]{1,3}1048576$/u.test(value)
    || /^A[1-9]\d*:XFD[1-9]\d*$/u.test(value)) {
    return {
      type: 'invalid', startIndex: null, endIndex: null, count: 0,
      issue: 'Whole columns or rows are selected, so the resize could change more than one column or row.',
    }
  }
  return { type: 'cells', startIndex: null, endIndex: null, count: 1, issue: null }
}

export function resizeSelectionIssue(address) {
  return resizeSelectionInfo(address).issue
}
