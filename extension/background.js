import { CAPTURE_MIME_POLICY, matchesAccept, requireAcceptList, selectDownloadCandidate } from './download-capture.js'
import {
  ConsoleCaptureBuffer,
  MAX_CAPTURE_CONSOLE_ENTRIES,
  MAX_CAPTURE_REQUESTS,
  NetworkCaptureBuffer,
  applyNetworkEvent,
  boundNetworkRecord,
  buildConsoleEntry,
  createNetworkRecord,
  isConsoleCaptureEvent,
  isNetworkCaptureEvent,
} from './capture-buffer.js'
import { DEFAULT_DSH_ORIGIN, DOMAIN_FILTER_KEY, NOTE_CONTEXT_MATCHING_KEY, compileDomainFilter, normalizeDshOrigin } from './origin.js'
import { clampPoiPoint, normalizePoiArea, normalizePoiText, selectPoiPoint } from './poi.js'
import { normalizeText, selectElementTarget, validateTargetDeclaration } from './element-target.js'
import {
  MASK_QUERY_KEYS_SOURCE, SENSITIVE_QUERY_KEY, TOKEN_MASK_REPLACEMENT, TOKEN_MASK_RULES, boundSnapshotLinks,
  elideDataUrl, sanitizeEvaluationValue,
} from './evaluation-sanitize.js'
import { PAGE_ERROR_PREFIX } from './page-content.js'
import { frameGoogleSheetsPayload } from './google-sheets-page.js'
import {
  googleSheetsShortcutAfterWarnings,
  googleSheetsShortcutStateError,
  listGoogleSheetsShortcuts,
  resolveGoogleSheetsShortcut,
} from './google-sheets-shortcuts.js'
import {
  excelShortcutAfterWarnings,
  excelShortcutStateError,
  listExcelShortcuts,
  resolveExcelShortcut,
} from './excel-shortcuts.js'
import { frameGoogleSheetsResizePayload, frameWorkbookResizePayload } from './workbook-resize-page.js'
import { frameGoogleSheetsFillPayload, frameWorkbookFillPayload } from './workbook-fill-page.js'
import {
  WORKBOOK_FILL_MAX_CELLS,
  WORKBOOK_FILL_MAX_ROW_INDEX,
  changedFillCells,
  excelFillTargetPoint,
  extractFillMatrix,
  fillAddressForRect,
  fillMatricesEqual,
  fillColumnName,
  fillMatrixHasData,
  fillRangeForChanges,
  normalizeFillMatrix,
  parseWorkbookFillAddress,
  workbookFillParamProblem,
  workbookFillPlan,
} from './workbook-fill.js'
import {
  excelResizeCursorName,
  googleResizeOverlayMatch,
  resizeSelectionInfo,
  verifyResizeBoundary,
  workbookResizeDragSteps,
  workbookResizeEndPoint,
  workbookResizeParamProblem,
  workbookResizePointInViewport,
  workbookResizeScanPlan,
  workbookResizeScanPoint,
} from './workbook-resize.js'
import {
  GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS,
  extractAreaCellsFromTsv,
  googleSheetsEditReadbackMatches,
  normalizeGoogleSheetsFormulaText,
  parseGoogleSheetsAddress,
  parseTsv,
  renderGoogleSheetsAreaTable,
  requireGoogleSheetsArea,
  truncateGoogleSheetsFileText,
} from './google-sheets.js'
import { readGoogleSheetsSettings } from './google-sheets-settings.js'
import { readSkipSaveDialogEnabled } from './download-settings.js'
import { readDevtoolsEditEnabled, readDevtoolsInspectEnabled } from './devtools-settings.js'
import {
  DEFAULT_INSPECT_CHARS, MAX_INSPECT_CHARS, MAX_INSPECT_COMPUTED, MAX_INSPECT_SELECTOR_CHARS, inspectElement,
  normalizeInspectComputed,
} from './element-inspect.js'
import {
  MAX_EDIT_ATTRIBUTE_VALUE_CHARS, MAX_EDIT_SELECTOR_CHARS, clearEditDocumentPayload, editAttributeNameProblem,
  editAttributeValueProblem, markEditDocumentPayload, normalizeEditDeclarations, normalizeEditTarget,
  pageApplyAttribute, pageApplyStyles, shapeAttributeReply, shapeStyleReply,
} from './element-edit.js'
import {
  MAX_FIND_NAME_CHARS,
  MAX_FIND_ROLE_CHARS,
  findAccessibleLocator,
} from './find-accessible.js'
import { buildFindQueryExpression } from './find-query.js'
import { readTypeFastEnabled } from './type-fast-settings.js'
import {
  DEFAULT_WORKBOOK_AREA_CELLS, LARGE_WORKBOOK_AREA_CELL_THRESHOLD, MAX_WORKBOOK_AREA_COLUMNS,
  MAX_WORKBOOK_AREA_ROWS, MAX_WORKBOOK_AREA_SETTING_CELLS, formatWorkbookAreaScanEstimate,
  readWorkbookSettings,
} from './workbook-settings.js'
import {
  chooseFrameContext,
  createFrameStamp,
  frameAmbiguousError,
  frameContextError,
  frameNavigatedError,
  frameProbeExpression,
  frameProbeMatches,
  frameSelectorCountExpression,
  frameSelectorExpression,
  frameStampAttribute,
  frameStampPayload,
  frameUnstampPayload,
} from './frame-context.js'
import { NAVIGATION_TIMEOUT_MS, TABS_OPEN_TIMEOUT_MS, isCommittedPage, isFailedPage, replyReportsFailedLoad } from './tab-load.js'
import {
  createIndexedDbLedgerStorage,
  createMemoryLedgerStorage,
  openOperationLedger,
} from './operation-ledger.js'
import { connectExtensionSocket } from './extension-socket-client.js'

const AUTHORIZE_PATH = '/dsh-browser-extension/authorize'
const CONNECT_PATH = '/dsh-browser-extension/connect'
const POLL_PATH = '/dsh-browser-extension/poll'
const RESPONSE_PATH = '/dsh-browser-extension/respond'
const DISCONNECT_PATH = '/dsh-browser-extension/disconnect'
const SESSION_KEY = 'dshBrowserSession'
const ELEMENT_NOTES_KEY = 'dshElementNotes'
const POI_STORAGE_KEY = 'dshPointsOfInterest'
const POI_PAGE_LIMIT = 30
const POI_TOTAL_LIMIT = 300
const ELEMENT_NOTE_DRAFT_MS = 10 * 60_000
const ELEMENT_NOTE_MENU_ID = 'dsh-element-note-mode'
const BEHAVIOR_SETTINGS_KEY = 'dshBrowserBehaviorSettings'
const CONNECTION_SETTINGS_KEY = 'dshBrowserConnectionSettings'
const CLIPBOARD_SETTINGS_KEY = 'dshBrowserClipboardSettings'
const UNSAFE_DOWNLOADS_SETTINGS_KEY = 'dshBrowserUnsafeDownloadsSettings'
const MAX_CLIPBOARD_TEXT_CHARS = 1_000_000
const PAIRING_CODE_PATTERN = /^[A-Za-z0-9_-]{24}$/u
const RECONNECT_ALARM = 'dsh-browser-reconnect'
const RECONNECT_ALARM_PERIOD_MINUTES = 0.5
const RECONNECT_WANTED_KEY = 'dshBrowserReconnectWanted'
const POLL_TIMEOUT_MS = 20_000
// Long-poll workers. Chrome allows only ~6 concurrent connections per host
// (HTTP/1.1), so keep the hanging-poll count well under that; each poll is
// answered by the host with a batch of queued commands.
const MAX_POLL_WORKERS = 2
// Cap on concurrently executing commands: workers receive batches, and this
// semaphore bounds execution at workers * batch. Commands for the same tab are
// serialized host-side, so useful parallelism is bounded by the number of
// distinct tabs; 32 covers realistic fan-out without attaching the debugger to
// hundreds of tabs at once (that degrades the user's Chrome).
const MAX_IN_FLIGHT_COMMANDS = 32
const KEEPALIVE_ALARM = 'dsh-browser-keepalive'
// Chrome 120+ allows 30 s alarm periods for packed extensions; unpacked loads accept it earlier.
const KEEPALIVE_ALARM_PERIOD_MINUTES = 0.5
// MV3 terminates an idle service worker after ~30 s. Calling an extension API on a
// shorter interval resets that idle timer, keeping the poll loop resident.
const KEEPALIVE_INTERVAL_MS = 25_000
const MAX_SNAPSHOT_CHARS = 30_000
const MAX_HTML_CHARS = 100_000
const MAX_SOURCE_CHARS = 100_000
const MAX_EVALUATION_CHARS = 50_000
// Evaluation results are sanitized and capped by default; callers may raise or
// lower the cap up to MAX_EVALUATION_RESULT_CHARS.
const DEFAULT_EVALUATION_RESULT_CHARS = 20_000
const MAX_EVALUATION_RESULT_CHARS = 100_000
const MAX_WORKBOOK_CELLS = 10_000
const MAX_WORKBOOK_RESULT_CHARS = 1_000_000
const MAX_WORKBOOK_EDIT_VALUE_CHARS = 32_767
const EXCEL_NAVIGATION_POLL_MS = 100
const EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS = 1_500
// A retained-focus commit must be seen on consecutive samples so a merely
// typed, unsubmitted address is never accepted as a committed selection.
const EXCEL_FOCUS_RETAINED_COMMIT_SAMPLES = 2
// Pause after the edit-layer retry blurs a leftover focused Name Box before
// re-dispatching the full selection flow.
const EXCEL_BLUR_RECOVERY_DELAY_MS = 150
// Settle pause after bringing a background workbook tab and its window forward;
// Excel can drop early input while the newly active tab is becoming visible.
const WORKBOOK_TAB_ACTIVATION_SETTLE_MS = 1_500
// Excel Online clipboard commands. Trusted Ctrl+C/Ctrl+X/Ctrl+V keyboard events
// run the same CopyPasteCommandHandler commands as the grid context menu.
// Copy/cut write TSV, HTML, and Excel's custom clipboard formats; paste applies
// whatever is on the clipboard. Cancellation presses Escape.
const WORKBOOK_CLIPBOARD_ACTIONS = ['copy', 'cut', 'paste', 'cancel']
const WORKBOOK_CLIPBOARD_SHORTCUTS = {
  copy: { key: 'c', code: 'KeyC', virtualKey: 67, modifiers: 2 },
  cut: { key: 'x', code: 'KeyX', virtualKey: 88, modifiers: 2 },
  paste: { key: 'v', code: 'KeyV', virtualKey: 86, modifiers: 2 },
}
// Copy/cut can write synchronously and then replace the clipboard with the rich
// Excel formats when the server copy finishes. Poll for a clipboard item, then
// allow a short grace period for the async write. Paste waits for the server
// apply and checks again for error dialogs before returning.
const WORKBOOK_CLIPBOARD_COPY_CONFIRM_TIMEOUT_MS = 2_500
const WORKBOOK_CLIPBOARD_COPY_FALLBACK_WAIT_MS = 800
const WORKBOOK_CLIPBOARD_COPY_ASYNC_GRACE_MS = 250
const WORKBOOK_CLIPBOARD_PASTE_SETTLE_MS = 1_800
const WORKBOOK_CLIPBOARD_PASTE_EXTRA_WAIT_MS = 3_000
const WORKBOOK_CLIPBOARD_POLL_MS = 120
// A previous operation can briefly leave Excel's edit controls active; wait
// this long for the transient guard to clear before failing the command.
const WORKBOOK_CLIPBOARD_EDIT_GRACE_MS = 1_200
// Google Sheets tool timing. Its UI is slower than the native Excel frame for
// some transitions, and range reads wait for the copy event and clipboard store.
const GOOGLE_SHEETS_SELECT_POLL_MS = 80
const GOOGLE_SHEETS_SELECT_TIMEOUT_MS = 4_000
const GOOGLE_SHEETS_COPY_TIMEOUT_MS = 2_500
// Protected-range and similar prompts can render just after Tab commits or an
// edit ends. Wait this long after editing stops so a delayed dialog is caught.
const GOOGLE_SHEETS_EDIT_DIALOG_GRACE_MS = 400
// Google Sheets clipboard commands. Trusted Ctrl+C/Ctrl+X/Ctrl+V reach the
// docs-copy/docs-cut/docs-paste controller used by the grid context menu. A
// page probe captures the native clipboard event's formats and text length
// (never its text) for verification; paste rejects an event with no payload.
const GOOGLE_SHEETS_CLIPBOARD_ACTIONS = ['copy', 'cut', 'paste', 'cancel']
const GOOGLE_SHEETS_CLIPBOARD_SHORTCUTS = {
  copy: { key: 'c', code: 'KeyC', virtualKey: 67, modifiers: 2 },
  cut: { key: 'x', code: 'KeyX', virtualKey: 88, modifiers: 2 },
  paste: { key: 'v', code: 'KeyV', virtualKey: 86, modifiers: 2 },
}
const GOOGLE_SHEETS_CLIPBOARD_EVENT_TIMEOUT_MS = 2_500
const GOOGLE_SHEETS_CLIPBOARD_POLL_MS = 60
const GOOGLE_SHEETS_CLIPBOARD_WRITE_SETTLE_MS = 300
const GOOGLE_SHEETS_CLIPBOARD_PASTE_SETTLE_MS = 1_400
// Keyboard shortcut sequences (for example Ctrl+Alt+A, Ctrl+Alt+C) need the
// app to see each chord before the next arrives; single chords return at once.
const GOOGLE_SHEETS_SHORTCUT_CHORD_DELAY_MS = 200
const GOOGLE_SHEETS_SHORTCUT_SETTLE_MS = 180
// Excel keytip sequences (for example Alt, W) need a pause between steps;
// held chords inside a step are sent together.
const EXCEL_SHORTCUT_STEP_DELAY_MS = 260
const EXCEL_SHORTCUT_SETTLE_MS = 220
// Spreadsheet boundary resizing. Hover/cursor discovery uses trusted CDP mouse
// moves and reads the page after each move; the drag always releases the button
// in a finally block so a failed verification never leaves a drag active.
const WORKBOOK_RESIZE_HOVER_DELAY_MS = 25
const WORKBOOK_RESIZE_PRESS_DELAY_MS = 30
const WORKBOOK_RESIZE_STEP_DELAY_MS = 22
const WORKBOOK_RESIZE_RELEASE_SETTLE_MS = 180
const WORKBOOK_RESIZE_ACTIVITY_TIMEOUT_MS = 2_000
const WORKBOOK_RESIZE_ACTIVITY_POLL_MS = 60
const WORKBOOK_RESIZE_VERIFY_RETRY_DELAY_MS = 400
// Spreadsheet fill-handle timing. Hover priming prevents Google from turning
// an unprimed drag into a selection move; drags use eight interpolated moves
// over about 350 ms, then verification waits for the fill and popup to settle.
const WORKBOOK_FILL_HOVER_SETTLE_MS = 200
const WORKBOOK_FILL_PRESS_DELAY_MS = 80
const WORKBOOK_FILL_STEP_COUNT = 8
const WORKBOOK_FILL_STEP_DELAY_MS = 40
const WORKBOOK_FILL_SETTLE_MS = 600
const WORKBOOK_FILL_VERIFY_RETRY_DELAY_MS = 500
const WORKBOOK_FILL_POPUP_TIMEOUT_MS = 2_000
const WORKBOOK_FILL_POPUP_MENU_TIMEOUT_MS = 1_500
const WORKBOOK_FILL_POPUP_POLL_MS = 100
// Excel's Fluent UI Auto Fill Options button becomes visible immediately but
// only accepts clicks after its entrance settles; clicking too early dismisses
// the popup without opening the menu. The menu has the same ready delay.
const WORKBOOK_FILL_POPUP_CLICK_SETTLE_MS = 2_000
const WORKBOOK_FILL_POPUP_MENU_SETTLE_MS = 600
const WORKBOOK_FILL_CLIPBOARD_TIMEOUT_MS = 5_000
const WORKBOOK_FILL_CLIPBOARD_POLL_MS = 150
const WORKBOOK_FILL_SHEET_SWITCH_TIMEOUT_MS = 4_000
const WORKBOOK_FILL_SHEET_SWITCH_POLL_MS = 150
const WORKBOOK_FILL_MAX_RESULT_VALUES = 1_000
// Idle keyboard sink inside the Excel Online grid; the area scan uses it to
// confirm Tab keys land on the grid instead of a retained Name Box.
const EXCEL_GRID_KEYBOARD_ID = 'gridKeyboardContentEditable_textElement'
// Workbook area scan (navigation-based range read). The per-call cell limit is
// a user setting (default 100, maximum 1020); the character cap keeps each
// returned cell bounded.
const MAX_WORKBOOK_AREA_CELL_CHARS = 500
const WORKBOOK_AREA_POLL_MS = 60
const WORKBOOK_AREA_CELL_TIMEOUT_MS = 1_000
const MAX_WORKBOOK_AREA_SCAN_MS = 45_000
// Response upload timeout for a completed area scan; the operation itself can
// legitimately run longer than the default 10 s response window, and a large
// scan result can add up to about a megabyte of table and values.
const WORKBOOK_AREA_RESPONSE_TIMEOUT_MS = 30_000
const WORKBOOK_AREA_RESPONSE_PER_MB_MS = 15_000
const MAX_FIND_QUERY_CHARS = 2_000
const MAX_FIND_RESULTS = 50
const MAX_FIND_TEXT_CHARS = 300
const MAX_FIND_HREF_CHARS = 2_048
const MAX_FIND_KEYWORD_CHARS = 200
const DEFAULT_EVALUATION_TIMEOUT_MS = 10_000
const MAX_EVALUATION_TIMEOUT_MS = 30_000
const DEFAULT_ELEMENT_WAIT_TIMEOUT_MS = 10_000
const DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS = 200
const MAX_ELEMENT_WAIT_TIMEOUT_MS = 25_000
const MIN_ELEMENT_WAIT_POLL_INTERVAL_MS = 50
const MAX_ELEMENT_WAIT_POLL_INTERVAL_MS = 2_000
const MAX_EXPLICIT_WAIT_MS = 25_000
const DROPDOWN_OPTION_WAIT_MS = 3_000
const DROPDOWN_VERIFY_WAIT_MS = 1_500
const MAX_HUMAN_TEXT_CHARS = 2_000
// Timing values are interaction defaults, not a validated human-typing model
// and not a way to bypass site automation checks.
const MAX_TYPE_DELAY_MS = 1_000
const DEFAULT_BEHAVIOR_SETTINGS = Object.freeze({
  baseFlightDelayMs: 110,
  flightJitterMinFactor: 0.55,
  flightJitterMaxFactor: 1.45,
  keyHoldMinMs: 50,
  keyHoldVariationMs: 60,
  thinkingPauseChancePercent: 3,
  thinkingPauseMinMs: 400,
  thinkingPauseMaxMs: 900,
  spacePauseMinFactor: 2.2,
  spacePauseMaxFactor: 3.8,
  commonBigramFactor: 0.8,
  repeatedKeyFactor: 1.25,
  cursorSpeedPxPerMs: 1.4,
  cursorMinDurationMs: 120,
  cursorMaxDurationMs: 700,
  cursorArcRatio: 0.22,
  cursorMaxArcPx: 120,
  dragDurationMs: 350,
  sequenceDelayMs: 120,
})
const BEHAVIOR_SETTING_RANGES = Object.freeze({
  baseFlightDelayMs: [0, MAX_TYPE_DELAY_MS],
  flightJitterMinFactor: [0.1, 2],
  flightJitterMaxFactor: [0.1, 3],
  keyHoldMinMs: [0, 500],
  keyHoldVariationMs: [0, 500],
  thinkingPauseChancePercent: [0, 25],
  thinkingPauseMinMs: [100, 5_000],
  thinkingPauseMaxMs: [100, 5_000],
  spacePauseMinFactor: [1, 8],
  spacePauseMaxFactor: [1, 10],
  commonBigramFactor: [0.1, 2],
  repeatedKeyFactor: [1, 4],
  cursorSpeedPxPerMs: [0.1, 5],
  cursorMinDurationMs: [50, 2_000],
  cursorMaxDurationMs: [50, 5_000],
  cursorArcRatio: [0, 0.6],
  cursorMaxArcPx: [0, 500],
  dragDurationMs: [100, 2_000],
  sequenceDelayMs: [0, 1_000],
})
const INTEGER_BEHAVIOR_SETTINGS = new Set([
  'baseFlightDelayMs', 'keyHoldMinMs', 'keyHoldVariationMs', 'thinkingPauseChancePercent',
  'thinkingPauseMinMs', 'thinkingPauseMaxMs', 'cursorMinDurationMs', 'cursorMaxDurationMs',
  'cursorMaxArcPx', 'dragDurationMs', 'sequenceDelayMs',
])
const CURSOR_ARRIVAL_TIMEOUT_MS = 1_500
const DEBUGGER_VIEWPORT_POLL_MS = 100
const DEBUGGER_VIEWPORT_STABLE_SAMPLES = 2
const DEBUGGER_VIEWPORT_MAX_SAMPLES = 10
const MIN_DRAG_DURATION_MS = 100
const MAX_DRAG_DURATION_MS = 2_000
const MAX_NETWORK_CAPTURE_MS = 10_000
const MAX_NETWORK_REQUESTS = 200
const MAX_NETWORK_RESPONSE_BODIES = 10
const MAX_NETWORK_BODY_CHARS = 20_000
const MAX_NETWORK_RESPONSE_BODY_BYTES = 256 * 1024
const MAX_NETWORK_COOKIES = 500
const MAX_CONSOLE_ENTRIES = 200
const MAX_EXTRACT_ITEMS = 100
const MAX_EXTRACT_CHARS = 50_000
const PAGINATION_PAGE_WAIT_MS = 5_000
const PAGINATION_LIMITS = Object.freeze({ maxRows: 1_000, maxColumns: 30, maxPageChars: 100_000, maxResultChars: 50_000 })

// Capturing a download: the click opens four possible sources for timeoutMs,
// and each source can report at most a few files to keep the result small.
const DEFAULT_CAPTURE_DOWNLOAD_TIMEOUT_MS = 10_000
const MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS = 30_000
const CAPTURE_DOWNLOAD_POLL_MS = 100
// After the first acceptable file is found, keep listening a little longer: a
// page that fetches the bytes and then saves them through its own link starts
// the download after the response has been read, and a download that is not
// claimed while the sources are armed is never removed from Downloads.
const CAPTURE_DOWNLOAD_TAIL_MS = 1_500
const CAPTURE_DOWNLOAD_SPY_READ_MS = 200
const MAX_CAPTURE_DOWNLOAD_CANDIDATES = 50
const MAX_CAPTURE_DOWNLOAD_RESPONSE_BODIES = 10
const MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES = 20 * 1024 * 1024
const MAX_CAPTURE_DOWNLOAD_ALSO = 10
// How long owned downloads stay paused waiting for the plugin's save report.
// Longer than the plugin's 180 s bound on one save. That bound applies to each
// request, though, and a credentialed download can need one approval per
// redirect (up to five), so a human-paced approval chain can outlast this
// window: the capture is then settled as unsaved, the download is resumed, and
// the plugin reports leftInDownloads: 'unknown'. The result is a duplicate in
// Downloads, never a lost file, which is the failure direction this tool keeps.
const CAPTURE_DOWNLOAD_CLEANUP_WAIT_MS = 210_000
// Base64 inflates by 4/3, so 10 MB stays below the DSH bridge's 20 MB body limit.
const MAX_FETCH_FILE_BYTES = 10 * 1024 * 1024
// A credentialed service-worker retry must be approved by the user in DSH
// within this window, and each token is good for one fetch of one URL.
const FETCH_RETRY_TOKEN_TTL_MS = 5 * 60_000
const MAX_FETCH_RETRY_TOKENS = 20
// One canonical key list (evaluation-sanitize.js) drives query and header
// redaction here too, so a new sensitive key cannot drift between tools.
const SENSITIVE_QUERY_KEY_PATTERN = new RegExp('(?:' + SENSITIVE_QUERY_KEY + ')', 'iu')
const SENSITIVE_HEADER_PATTERN = new RegExp('(?:' + SENSITIVE_QUERY_KEY + '|proxy-auth)', 'iu')
const fetchRetryTokens = new Map()

let activeSession
let pollController
let pollTask
let restoreTask
let keepaliveInterval
let reconnectWanted = false
let reconnectTask
let startupConnectionTask
let trustedStorageTask
let behaviorSettingsCache = { ...DEFAULT_BEHAVIOR_SETTINGS }
let behaviorSettingsLoaded = false
let behaviorSettingsLoadTask
const commandControllers = new Map()
const cancelledCommandIds = new Set()
const completedCommandIds = new Set()
const tabOperationTails = new Map()
const activeDebuggerTargets = new Map()
const browserDialogs = new Map()
const activeTabOperations = new Map()
// Per-tab persistent capture buffers, created by dsh_browser_network or
// dsh_browser_console action start. A buffer lives while the tab's debugger
// session does: a detach, a tab close, a disconnect, or a service worker
// restart discards it, and the read results report the retained index range so
// a caller can tell a continued buffer from a fresh or reset one.
const captureSessions = new Map()
/** Event options for the buffer path: bodies are never stored, so redaction is always on. */
const CAPTURE_BUFFER_EVENT_OPTIONS = {
  includeSensitiveData: false,
  redactUrl: redactNetworkUrl,
  redactHeaders: redactNetworkHeaders,
  // The window capture keeps the redactors' own limits; the buffer is long
  // lived, so it stores smaller header maps and redirect chains.
  maxHeaderEntries: 40,
  maxHeaderChars: 200,
  maxRedirects: 20,
}
const JAVASCRIPT_DIALOG_TYPES = new Set(['alert', 'confirm', 'prompt', 'beforeunload'])
const MAX_DIALOG_MESSAGE_CHARS = 1_000
const MAX_DIALOG_PROMPT_CHARS = 1_000
const debuggerTargetsNeedingFreshCoordinates = new WeakSet()
const dragTraceByTab = new Map()
// Frame execution contexts resolved over the debugger. Flat child debugger
// sessions (addressed by putting a sessionId on the debugger target) are used
// for out-of-process frames; the minimum Chrome version supports them.
const frameChildSessions = new Map() // tabId -> Map<sessionId, { contexts: Map<uniqueId, context>, enabled: boolean }>
const frameChildSessionSupport = new Map() // tabId -> boolean
const frameTabContexts = new Map() // tabId -> Map<uniqueId, context>
const frameProbeWorlds = new Map() // tabId -> Map<session:frameId, isolatedWorldContextId>
const FRAME_CONTEXT_SETTLE_MS = 150
const FRAME_COMMAND_TIMEOUT_MS = 10_000
const FRAME_OBJECT_GROUP = 'dsh-frame'
// Bound one resolution's work when a page creates a large number of frames.
const MAX_FRAME_PROBE_CONTEXTS = 500

// ---------------------------------------------------------------------------
// Reliability: durable operation ledger, result outbox, command WebSocket
// transport, execution watchdog, tab recovery, and diagnostics.
// ---------------------------------------------------------------------------
const OUTBOX_ALARM = 'dsh-browser-outbox'
const OUTBOX_ALARM_PERIOD_MINUTES = 0.5
const DELIVERY_TIMEOUT_MS = 15_000
const DELIVERY_MAX_TIMEOUT_MS = 25_000
const DELIVERY_LARGE_PAYLOAD_CHARS = 1_000_000
const WS_RESULT_ACK_TIMEOUT_MS = 10_000
const WS_RECONNECT_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000]
const OUTBOX_RETRY_BACKOFF_MS = [500, 2_000, 5_000, 15_000, 30_000, 30_000]
const DEBUGGER_ATTACH_TIMEOUT_MS = 15_000
const DEBUGGER_COMMAND_TIMEOUT_MS = 45_000
const TAB_RESET_DETACH_TIMEOUT_MS = 5_000
const WATCHDOG_MIN_MS = 5_000
const WATCHDOG_MAX_MS = 300_000
const WATCHDOG_MARGIN_MS = 10_000
const WATCHDOG_FALLBACK_MS = 60_000
const WATCHDOG_WORKBOOK_MS = 300_000
const WATCHDOG_WORKBOOK_METHOD_PREFIXES = [
  'page.workbookSearchArea',
  'page.workbookFill',
  'page.workbookClipboard',
  'page.workbookResize',
]
const MAX_PENDING_ACKS = 512
const EXTENSION_TRACE_LIMIT = 300
const RECOVERY_COMMAND_METHODS = new Set([
  'browser.operationStatus',
  'browser.operationList',
  'browser.operationDiagnostics',
  'browser.resetTab',
  'browser.restartExtension',
])
const EXTENSION_RESTART_WANTED_KEY = 'dshBrowserExtensionRestartWanted'
const EXTENSION_RELOAD_DELAY_MS = 750
let extensionReloadScheduled = false
const LAST_RESTART_KEY = 'dshBrowserLastRestart'
const IDLE_WATCHDOG_ALARM = 'dsh-browser-idle-watchdog'
const IDLE_WATCHDOG_ALARM_PERIOD_MINUTES = 0.5
const DEFAULT_IDLE_RESTART_MINUTES = 2
const MIN_IDLE_RESTART_MINUTES = 2
const MAX_IDLE_RESTART_MINUTES = 10
const STARTUP_INTERRUPTED_MESSAGE = 'The Chrome extension service worker restarted before this operation finished; the action may still have completed. Call dsh_browser_operation with action "status" and this operationId before retrying.'
const RESET_INTERRUPTED_MESSAGE = 'The Chrome browser operation was interrupted because the tab was reset; the action may still have completed. Call dsh_browser_operation with action "status" before retrying.'
const TAB_CLOSED_INTERRUPTED_MESSAGE = 'The Chrome browser operation was interrupted because the tab was closed.'
const DEBUGGER_DETACHED_INTERRUPTED_MESSAGE = 'The Chrome browser operation was interrupted because the debugger detached.'
const SESSION_ENDED_INTERRUPTED_MESSAGE = 'The Chrome browser operation was interrupted because the browser session ended; the action may still have completed.'
const CANCELLED_BY_DSH_MESSAGE = 'Browser operation was cancelled by DSH'

let operationLedger
let ledgerInitTask
let startupRecoveryTask
let reliabilityInitTask
let activeSessionAbortController
let activeSessionAbortToken
let transportMode = 'none'
let wsPeer
let wsReady = false
let wsConnecting = false
let wsReconnectTimer
let wsReconnectAttempt = 0
let wsGeneration = 0
let wsClosedGeneration = 0
let wsSessionToken
let tabOperationEntrySeq = 0
const pendingAcks = new Set()
const commandRegistry = new Map()
const outboxInFlight = new Map()
const outboxRetryTimers = new Map()
const wsResultWaiters = new Map()
const extensionTrace = []
const tabOperationStates = new Map()
const tablessOperationEntries = new Set()

function isReliabilityTimerAvailable() {
  return typeof setTimeout === 'function' && typeof clearTimeout === 'function'
}

function startReliabilityTimer(callback, ms) {
  if (!isReliabilityTimerAvailable()) return undefined
  const timer = setTimeout(callback, Math.max(0, ms))
  // Node test harnesses supply real timers; unref them so a pending long
  // watchdog or retry timer never keeps a finished test process alive.
  if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
  return timer
}

function stopReliabilityTimer(timer) {
  if (timer === undefined || typeof clearTimeout !== 'function') return
  clearTimeout(timer)
}

function safeErrorText(error, maxChars = 300) {
  let text = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  if (typeof text !== 'string') text = 'Unknown error'
  text = text.replace(/[\r\n\t]+/gu, ' ').trim()
  return text.length > maxChars ? text.slice(0, maxChars) : text
}

function isRecordLike(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function recordDiagnostic(event, fields = {}) {
  const entry = { event, at: Date.now() }
  if (typeof fields.operationId === 'string' && fields.operationId !== '') entry.operationId = fields.operationId
  if (typeof fields.method === 'string' && fields.method !== '') entry.method = fields.method
  if (fields.detail !== undefined) entry.detail = safeErrorText(fields.detail, 400)
  extensionTrace.push(entry)
  if (extensionTrace.length > EXTENSION_TRACE_LIMIT) extensionTrace.splice(0, extensionTrace.length - EXTENSION_TRACE_LIMIT)
}

function operationErrorWithCode(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

function operationTimeoutError(operationId, timeoutMs) {
  const idPart = typeof operationId === 'string' && operationId !== '' ? operationId : 'unknown'
  const error = operationErrorWithCode(
    'Chrome browser operation timed out after ' + String(timeoutMs) + ' ms; the action may still complete. Operation id: '
      + idPart + '. Call dsh_browser_operation with action "status" and this operationId before retrying.',
    'operation-timeout',
  )
  error.operationId = idPart
  return error
}

function debuggerCommandTimeoutError(method, timeoutMs) {
  return operationErrorWithCode(
    'Chrome debugger command timed out after ' + String(timeoutMs) + ' ms: ' + String(method) + '. The operation may still complete.',
    'debugger-command-timeout',
  )
}

function operationInterruptedError(message = SESSION_ENDED_INTERRUPTED_MESSAGE) {
  return operationErrorWithCode(message, 'operation-interrupted')
}

function operationCancelledError() {
  return operationErrorWithCode(CANCELLED_BY_DSH_MESSAGE, 'operation-cancelled')
}

function isRecoveryCommand(method) {
  return typeof method === 'string' && RECOVERY_COMMAND_METHODS.has(method)
}

function isQueueBypassCommand(method) {
  return isBrowserDialogCommand(method) || isRecoveryCommand(method)
}

function commandWatchdogMs(method, timeoutMs) {
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.min(WATCHDOG_MAX_MS, Math.max(WATCHDOG_MIN_MS, Math.round(timeoutMs) + WATCHDOG_MARGIN_MS))
  }
  if (typeof method === 'string' && WATCHDOG_WORKBOOK_METHOD_PREFIXES.some(prefix => method.startsWith(prefix))) {
    return WATCHDOG_WORKBOOK_MS
  }
  return WATCHDOG_FALLBACK_MS
}

function outboxRetryDelayMs(previousAttempts) {
  const index = Number.isFinite(previousAttempts) && previousAttempts > 0 ? Math.floor(previousAttempts) : 0
  return OUTBOX_RETRY_BACKOFF_MS[Math.min(index, OUTBOX_RETRY_BACKOFF_MS.length - 1)]
}

function deliveryTimeoutMs(record) {
  let payloadChars = Number.isFinite(record?.resultChars) ? record.resultChars : 0
  if (payloadChars === 0 && record?.result !== undefined) {
    try { payloadChars = JSON.stringify(record.result)?.length ?? 0 } catch { payloadChars = 0 }
  }
  if (payloadChars > DELIVERY_LARGE_PAYLOAD_CHARS) {
    const extra = Math.ceil((payloadChars - DELIVERY_LARGE_PAYLOAD_CHARS) / (1024 * 1024)) * 5_000
    return Math.min(DELIVERY_MAX_TIMEOUT_MS, DELIVERY_TIMEOUT_MS + extra)
  }
  return DELIVERY_TIMEOUT_MS
}

function transportName() {
  return transportMode
}

function setTransportMode(nextMode) {
  if (transportMode === nextMode) return
  const previous = transportMode
  transportMode = nextMode
  recordDiagnostic('transport-switch', { detail: previous + ' -> ' + nextMode })
}

function sessionSignalFor(session) {
  const token = session?.sessionToken
  if (activeSession !== undefined && activeSession.sessionToken === token) {
    if (activeSessionAbortController === undefined || activeSessionAbortToken !== token) {
      activeSessionAbortController = new AbortController()
      activeSessionAbortToken = token
    }
    return activeSessionAbortController.signal
  }
  // The session already ended: hand back an aborted signal so queued work
  // cannot execute against a dead pairing.
  const controller = new AbortController()
  controller.abort(operationInterruptedError(SESSION_ENDED_INTERRUPTED_MESSAGE))
  return controller.signal
}

function abortSessionOperations(reason) {
  const controller = activeSessionAbortController
  activeSessionAbortController = undefined
  activeSessionAbortToken = undefined
  controller?.abort(reason)
}

function clearInMemoryCommandState() {
  commandRegistry.clear()
  completedCommandIds.clear()
  cancelledCommandIds.clear()
  pendingAcks.clear()
}

function normalizeBehaviorSettings(value) {
  const settings = { ...DEFAULT_BEHAVIOR_SETTINGS }
  if (isRecord(value)) {
    for (const [key, [min, max]] of Object.entries(BEHAVIOR_SETTING_RANGES)) {
      const candidate = value[key]
      const validNumber = INTEGER_BEHAVIOR_SETTINGS.has(key)
        ? Number.isSafeInteger(candidate)
        : typeof candidate === 'number' && Number.isFinite(candidate)
      if (validNumber
        && candidate >= min && candidate <= max) settings[key] = candidate
    }
  }
  if (settings.flightJitterMaxFactor < settings.flightJitterMinFactor) {
    settings.flightJitterMinFactor = DEFAULT_BEHAVIOR_SETTINGS.flightJitterMinFactor
    settings.flightJitterMaxFactor = DEFAULT_BEHAVIOR_SETTINGS.flightJitterMaxFactor
  }
  if (settings.thinkingPauseMaxMs < settings.thinkingPauseMinMs) {
    settings.thinkingPauseMinMs = DEFAULT_BEHAVIOR_SETTINGS.thinkingPauseMinMs
    settings.thinkingPauseMaxMs = DEFAULT_BEHAVIOR_SETTINGS.thinkingPauseMaxMs
  }
  if (settings.spacePauseMaxFactor < settings.spacePauseMinFactor) {
    settings.spacePauseMinFactor = DEFAULT_BEHAVIOR_SETTINGS.spacePauseMinFactor
    settings.spacePauseMaxFactor = DEFAULT_BEHAVIOR_SETTINGS.spacePauseMaxFactor
  }
  if (settings.cursorMaxDurationMs < settings.cursorMinDurationMs) {
    settings.cursorMinDurationMs = DEFAULT_BEHAVIOR_SETTINGS.cursorMinDurationMs
    settings.cursorMaxDurationMs = DEFAULT_BEHAVIOR_SETTINGS.cursorMaxDurationMs
  }
  return settings
}

function getBehaviorSettings() {
  if (behaviorSettingsLoaded) return Promise.resolve(behaviorSettingsCache)
  if (behaviorSettingsLoadTask !== undefined) return behaviorSettingsLoadTask
  behaviorSettingsLoadTask = chrome.storage.local.get(BEHAVIOR_SETTINGS_KEY).then(value => {
    behaviorSettingsCache = normalizeBehaviorSettings(value[BEHAVIOR_SETTINGS_KEY])
    behaviorSettingsLoaded = true
    return behaviorSettingsCache
  }).catch(() => {
    behaviorSettingsCache = { ...DEFAULT_BEHAVIOR_SETTINGS }
    behaviorSettingsLoaded = true
    return behaviorSettingsCache
  }).finally(() => {
    behaviorSettingsLoadTask = undefined
  })
  return behaviorSettingsLoadTask
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return
  if (changes[NOTE_CONTEXT_MATCHING_KEY] !== undefined) void refreshOpenNoteLists().catch(() => {})
  if (changes[BEHAVIOR_SETTINGS_KEY] === undefined) return
  behaviorSettingsCache = normalizeBehaviorSettings(changes[BEHAVIOR_SETTINGS_KEY].newValue)
  behaviorSettingsLoaded = true
  behaviorSettingsLoadTask = undefined
})

const KEYS = {
  // Rich text editors such as Google Sheets need Enter's generated character
  // on the translated keyDown path to recognize the commit key.
  Enter: { key: 'Enter', code: 'Enter', virtualKey: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', virtualKey: 9 },
  Escape: { key: 'Escape', code: 'Escape', virtualKey: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', virtualKey: 8 },
  Delete: { key: 'Delete', code: 'Delete', virtualKey: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', virtualKey: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', virtualKey: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', virtualKey: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', virtualKey: 39 },
  Home: { key: 'Home', code: 'Home', virtualKey: 36 },
  End: { key: 'End', code: 'End', virtualKey: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', virtualKey: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', virtualKey: 34 },
  Space: { key: ' ', code: 'Space', virtualKey: 32, text: ' ' },
  Insert: { key: 'Insert', code: 'Insert', virtualKey: 45 },
  F1: { key: 'F1', code: 'F1', virtualKey: 112 },
  F2: { key: 'F2', code: 'F2', virtualKey: 113 },
  F3: { key: 'F3', code: 'F3', virtualKey: 114 },
  F4: { key: 'F4', code: 'F4', virtualKey: 115 },
  F5: { key: 'F5', code: 'F5', virtualKey: 116 },
  F6: { key: 'F6', code: 'F6', virtualKey: 117 },
  F7: { key: 'F7', code: 'F7', virtualKey: 118 },
  F8: { key: 'F8', code: 'F8', virtualKey: 119 },
  F9: { key: 'F9', code: 'F9', virtualKey: 120 },
  F10: { key: 'F10', code: 'F10', virtualKey: 121 },
  F11: { key: 'F11', code: 'F11', virtualKey: 122 },
  F12: { key: 'F12', code: 'F12', virtualKey: 123 },
  '→': { key: 'ArrowRight', code: 'ArrowRight', virtualKey: 39 },
  '←': { key: 'ArrowLeft', code: 'ArrowLeft', virtualKey: 37 },
  '↑': { key: 'ArrowUp', code: 'ArrowUp', virtualKey: 38 },
  '↓': { key: 'ArrowDown', code: 'ArrowDown', virtualKey: 40 },
  NumpadAdd: { key: '+', code: 'NumpadAdd', virtualKey: 107 },
  NumpadSubtract: { key: '-', code: 'NumpadSubtract', virtualKey: 109 },
}

/** US-layout key descriptors for printable ASCII 32..126. */
function buildCharKeys() {
  const punctuation = {
    ' ': ['Space', 32], '-': ['Minus', 189], '=': ['Equal', 187],
    '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
    ';': ['Semicolon', 186], "'": ['Quote', 222], '`': ['Backquote', 192],
    ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191],
  }
  const map = {}
  for (let code = 32; code <= 126; code++) {
    const char = String.fromCharCode(code)
    const punct = punctuation[char]
    if (punct !== undefined) {
      map[char] = { key: char, code: punct[0], vk: punct[1] }
    } else if (char >= 'a' && char <= 'z') {
      map[char] = { key: char, code: 'Key' + char.toUpperCase(), vk: char.toUpperCase().charCodeAt(0) }
    } else if (char >= 'A' && char <= 'Z') {
      map[char] = { key: char, code: 'Key' + char, vk: char.charCodeAt(0) }
    } else if (char >= '0' && char <= '9') {
      map[char] = { key: char, code: 'Digit' + char, vk: char.charCodeAt(0) }
    }
  }
  const shiftedCharacters = {
    '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
    '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '~': '`', '<': ',', '>': '.', '?': '/',
  }
  for (const [shifted, unshifted] of Object.entries(shiftedCharacters)) {
    const base = map[unshifted]
    map[shifted] = { ...base, key: shifted, shift: true, unshifted }
  }
  for (const char of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const unshifted = char.toLowerCase()
    map[char] = { ...map[unshifted], key: char, shift: true, unshifted }
  }
  return map
}
const CHAR_KEYS = buildCharKeys()

// Frequent English bigrams are typed faster; used to shorten flight time.
const COMMON_BIGRAMS = new Set(['th','he','in','er','an','re','on','at','en','nd','ti','es','or','te','of','ed','is','it','al','ar','st','to','nt','ng','se','as','ou','le','ve','co','me','de','hi','ri','ro','ic','ne','ea','ra','ce','li','ch','ll','be','ma','si','om','ur'])

function randomBetween(min, max, random) {
  return min + random() * (max - min)
}

/** Flight time (down-down) before pressing `char`, given the previous char. */
function flightDelayMs(char, prevChar, baseDelayMs, settings, random = Math.random) {
  if (random() < settings.thinkingPauseChancePercent / 100) {
    return randomBetween(settings.thinkingPauseMinMs, settings.thinkingPauseMaxMs, random)
  }
  let delay = baseDelayMs * randomBetween(settings.flightJitterMinFactor, settings.flightJitterMaxFactor, random)
  if (char === ' ' || '.,!?;:'.includes(char)) {
    delay *= randomBetween(settings.spacePauseMinFactor, settings.spacePauseMaxFactor, random)
  } else if (prevChar !== '' && COMMON_BIGRAMS.has((prevChar + char).toLowerCase())) {
    delay *= settings.commonBigramFactor
  } else if (prevChar === char) {
    delay *= settings.repeatedKeyFactor
  }
  return Math.round(delay)
}

function keyHoldMs(settings, random = Math.random) {
  return Math.round(randomBetween(settings.keyHoldMinMs, settings.keyHoldMinMs + settings.keyHoldVariationMs, random))
}

const TYPING_PREVIEW_SENTENCE = 'The quick brown fox jumps over the lazy dog.'
const TYPING_PREVIEW_TEXT = Array(3).fill(TYPING_PREVIEW_SENTENCE).join('\n')

function typingPreviewSteps(values, sample = TYPING_PREVIEW_TEXT, randomForCharacter = () => Math.random) {
  const settings = normalizeBehaviorSettings(values)
  let previous = ''
  return Array.from(sample, (character, index) => {
    const random = randomForCharacter(index)
    const waitMs = flightDelayMs(character, previous, settings.baseFlightDelayMs, settings, random)
    const holdMs = CHAR_KEYS[character] === undefined ? 0 : keyHoldMs(settings, random)
    previous = character
    return { character, waitMs, holdMs }
  })
}

const TYPING_EXAMPLE_SETTINGS = {
  baseFlightDelayMs: 220,
  flightJitterMinFactor: 1,
  flightJitterMaxFactor: 1,
  keyHoldMinMs: 70,
  keyHoldVariationMs: 0,
  thinkingPauseChancePercent: 0,
  spacePauseMinFactor: 1,
  spacePauseMaxFactor: 1,
  commonBigramFactor: 1,
  repeatedKeyFactor: 1,
}

const TYPING_EXAMPLES = {
  baseDelay: {
    sample: 'abcd',
    presets: [
      ['80 ms before each key', { baseFlightDelayMs: 80 }],
      ['360 ms before each key', { baseFlightDelayMs: 360 }],
    ],
  },
  delayVariation: {
    sample: 'abcd',
    presets: [
      ['Fixed at 1x', {}],
      ['Varies from 0.3x to 2.4x', { flightJitterMinFactor: 0.3, flightJitterMaxFactor: 2.4 }],
    ],
  },
  keyHold: {
    sample: 'abcd',
    presets: [
      ['70 ms hold', {}],
      ['340 ms hold', { keyHoldMinMs: 340 }],
      ['70 to 410 ms hold', { keyHoldVariationMs: 340 }],
    ],
  },
  letterPairs: {
    sample: 'that',
    presets: [
      ['1x for common pairs', {}],
      ['0.2x for common pairs', { commonBigramFactor: 0.2 }],
    ],
  },
  repeatedCharacters: {
    sample: 'coffee',
    presets: [
      ['1x before repeats', {}],
      ['3x before repeats', { repeatedKeyFactor: 3 }],
    ],
  },
  wordPauses: {
    sample: 'Go, now!',
    presets: [
      ['1x for spaces and punctuation', {}],
      ['3x to 4x for spaces and punctuation', { spacePauseMinFactor: 3, spacePauseMaxFactor: 4 }],
    ],
  },
  longPauses: {
    sample: 'abcdef',
    presets: [
      ['0% chance', {}],
      ['25% chance, 800 to 1400 ms', { thinkingPauseChancePercent: 25, thinkingPauseMinMs: 800, thinkingPauseMaxMs: 1400 }],
    ],
  },
}

function typingExamplePlans(name, values) {
  if (typeof name !== 'string' || !Object.hasOwn(TYPING_EXAMPLES, name)) return undefined
  const { sample, presets } = TYPING_EXAMPLES[name]
  // Use the same sample draws for every preset so differences come from the settings.
  const draws = [0.62, 0.12, 0.84, 0.55, 0.19, 0.76, 0.44, 0.32]
  const randomForCharacter = index => {
    let draw = index
    return () => draws[draw++ % draws.length]
  }
  const plans = presets.map(([label, overrides]) => ({
    label,
    steps: typingPreviewSteps({ ...TYPING_EXAMPLE_SETTINGS, ...overrides }, sample, randomForCharacter),
  }))
  if (values !== undefined) plans.unshift({
    label: 'Your settings',
    steps: typingPreviewSteps(values, sample, randomForCharacter),
  })
  return plans
}

const KEY_MODIFIER_BITS = { alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, super: 4, shift: 8 }

/**
 * Parse a key name or chord like "Enter", "A", "Ctrl+l", "Control+Shift+ArrowRight".
 * Returns a key descriptor with a CDP `modifiers` bitmask, or undefined if unsupported.
 * Dangerous browser chords are refused: Alt+F4 (closes the window), Ctrl/Cmd+W and
 * Ctrl+Shift+W (close tab/window), Ctrl+Shift+Q (quit).
 */
function parseKeyChord(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parts = value.split('+').map(part => part.trim()).filter(part => part !== '')
  if (parts.length === 0) return undefined
  let modifiers = 0
  for (const part of parts.slice(0, -1)) {
    const bit = KEY_MODIFIER_BITS[part.toLowerCase()]
    if (bit === undefined) return undefined
    modifiers |= bit
  }
  const keyName = parts[parts.length - 1]
  const base = KEYS[keyName]
    ?? CHAR_KEYS[keyName]
    ?? CHAR_KEYS[keyName.toLowerCase()]
    ?? CHAR_KEYS[keyName.toUpperCase()]
  if (base === undefined) return undefined
  if (base.shift === true || (modifiers & 8) !== 0) modifiers |= 8
  const keyLower = String(base.key).toLowerCase()
  const isF4 = keyLower === 'f4'
  const isW = keyLower === 'w'
  if ((modifiers & 1) !== 0 && isF4) return undefined
  if (((modifiers & 2) !== 0 || (modifiers & 4) !== 0) && isW) return undefined
  if ((modifiers & 2) !== 0 && (modifiers & 8) !== 0 && keyLower === 'q') return undefined
  // Shift+Space is a Google Sheets/Excel row-selection shortcut. Sending the
  // space as text turns it into a cell edit that inserts a literal space, so
  // omit text for the shifted Space chord while keeping plain Space typable.
  const shiftedSpace = base.code === 'Space' && (modifiers & 8) !== 0
  const text = (modifiers & ~8) === 0 && !shiftedSpace ? base.text : undefined
  return {
    key: base.key,
    code: base.code,
    virtualKey: base.virtualKey ?? base.vk,
    text,
    modifiers,
  }
}

/**
 * Non-enforcing reminder for a chord written with an uppercase letter.
 * parseKeyChord treats an uppercase letter as a shifted key, so "Ctrl+C" is
 * dispatched as Ctrl+Shift+C and is not copy. The requested chord still runs
 * unchanged; the hint only points at the lowercase form. It stays quiet when
 * Shift was named explicitly, when the key is not one uppercase ASCII letter,
 * or when no other modifier is present (a plain capital letter is normal text).
 */
function keyChordCaseHint(value) {
  if (typeof value !== 'string') return undefined
  const parts = value.split('+').map(part => part.trim()).filter(part => part !== '')
  if (parts.length < 2) return undefined
  const modifierNames = parts.slice(0, -1).map(part => part.toLowerCase())
  if (modifierNames.includes('shift')) return undefined
  const hasOtherModifier = modifierNames.some(name => ['ctrl', 'control', 'alt', 'meta', 'cmd', 'command', 'super'].includes(name))
  if (!hasOtherModifier) return undefined
  const keyName = parts[parts.length - 1]
  if (!/^[A-Z]$/u.test(keyName)) return undefined
  const prefix = parts.slice(0, -1).join('+')
  return 'The uppercase letter ' + keyName + ' adds Shift to this chord, so "' + value + '" is sent as '
    + prefix + '+Shift+' + keyName + '. Use "' + prefix + '+' + keyName.toLowerCase() + '" unless Shift is intended.'
}

/** Modifier keys, dispatched around a chord so Chromium's input tracker stays balanced. */
const MODIFIER_KEYS = [
  // Browser key events expose keyCode 18/17/16 for Alt/Control/Shift, not the
  // left-specific 164/162/160 codes. Google Sheets tracks Shift by that keyCode
  // when deciding between Shift+Space row selection and a literal space edit.
  { bit: 1, key: 'Alt', code: 'AltLeft', vk: 18 },
  { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  { bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 16 },
]

async function dispatchKey(target, type, key, modifiers) {
  await debuggerCommand(target, 'Input.dispatchKeyEvent', {
    type, key: key.key, code: key.code, modifiers,
    windowsVirtualKeyCode: key.vk, nativeVirtualKeyCode: key.vk,
    ...(type === 'keyDown' && key.text !== undefined ? { text: key.text } : {}),
  })
}

/**
 * Press one key, dispatching the modifier keys themselves around it. A synthetic
 * chord that only sets the `modifiers` bitmask leaves Chromium's input tracker
 * believing a modifier is still held, which corrupts later real key events
 * (wrong `code`, so Home arrives as F3 and browser shortcuts misfire) until the
 * browser restarts; balanced modifier keyDown/keyUp pairs prevent that. Every
 * keyDown is released in `finally`, so an aborted press cannot leave a key stuck.
 */
async function pressKey(target, key, options = {}) {
  const modifiers = key.modifiers ?? 0
  const modifierKeys = MODIFIER_KEYS.filter(m => (modifiers & m.bit) !== 0)
  const pressed = []
  let held = 0
  // Shortcut chords and Shift+Space must not take the text-producing keyDown
  // path: on a Sheets grid it turns Space into a cell edit with a literal space.
  // rawKeyDown sends the real key event without generating text.
  const useRawKeyDown = options.rawKeyDown === true || (key.code === 'Space' && (modifiers & 8) !== 0)
  const keyDownType = useRawKeyDown ? 'rawKeyDown' : 'keyDown'
  try {
    for (const m of modifierKeys) {
      held |= m.bit
      await dispatchKey(target, keyDownType, { key: m.key, code: m.code, vk: m.vk }, held)
      pressed.push({ key: m.key, code: m.code, vk: m.vk, bit: m.bit })
    }
    await dispatchKey(target, keyDownType, { key: key.key, code: key.code, vk: key.virtualKey, text: key.text }, modifiers)
    pressed.push({ key: key.key, code: key.code, vk: key.virtualKey, bit: 0 })
    await dispatchKey(target, 'keyUp', { key: key.key, code: key.code, vk: key.virtualKey }, modifiers)
    pressed.pop()
  } finally {
    while (pressed.length > 0) {
      const k = pressed.pop()
      held &= ~k.bit
      await dispatchKey(target, 'keyUp', k, held).catch(() => {})
    }
  }
}

/** Type one character with human-like hold and flight timing. */
async function typeCharacter(target, char, prevChar, baseDelayMs, settings, signal) {
  signal?.throwIfAborted()
  await delay(flightDelayMs(char, prevChar, baseDelayMs, settings), signal ?? new AbortController().signal)
  signal?.throwIfAborted()
  if (char === '\n') return pressKey(target, KEYS.Enter)
  if (char === '\t') return pressKey(target, KEYS.Tab)
  const mapping = CHAR_KEYS[char]
  if (mapping === undefined) {
    // Unicode and IME text use CDP insertion when a US-layout key is unavailable.
    await debuggerCommand(target, 'Input.insertText', { text: char })
    return
  }
  const shifted = mapping.shift === true
  const modifiers = shifted ? 8 : 0
  // Dispatch Shift itself for shifted characters; a bare modifiers bitmask
  // leaves the browser's input tracker with Shift held, corrupting later real
  // key events (wrong `code`) until restart. Released in the outer finally.
  if (shifted) {
    await debuggerCommand(target, 'Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Shift', code: 'ShiftLeft', modifiers,
      windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16,
    }).catch(() => {})
  }
  try {
    await debuggerCommand(target, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown', key: mapping.key, code: mapping.code, modifiers,
      windowsVirtualKeyCode: mapping.vk, nativeVirtualKeyCode: mapping.vk,
    })
    try {
      await delay(keyHoldMs(settings), signal ?? new AbortController().signal)
      signal?.throwIfAborted()
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'char', key: mapping.key, code: mapping.code, modifiers,
        text: char, unmodifiedText: mapping.unshifted ?? char,
      })
    } finally {
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: mapping.key, code: mapping.code, modifiers,
        windowsVirtualKeyCode: mapping.vk, nativeVirtualKeyCode: mapping.vk,
      }).catch(() => {})
    }
  } finally {
    if (shifted) {
      await debuggerCommand(target, 'Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Shift', code: 'ShiftLeft', modifiers: 0,
        windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16,
      }).catch(() => {})
    }
  }
}

// Zeroed timing profile for hyper mode: every character is still a real
// rawKeyDown/char/keyUp sequence (never bulk insertion), just back-to-back.
const FAST_TYPE_SETTINGS = Object.freeze({
  ...DEFAULT_BEHAVIOR_SETTINGS,
  baseFlightDelayMs: 0,
  keyHoldMinMs: 0,
  keyHoldVariationMs: 0,
  thinkingPauseChancePercent: 0,
})

/** Type `text` as fast as possible (per-keystroke, ~1ms/char) into the target. */
async function typeFastIntoTarget(target, text, signal) {
  let prevChar = ''
  for (const char of text) {
    signal?.throwIfAborted()
    await typeCharacter(target, char, prevChar, 0, FAST_TYPE_SETTINGS, signal)
    prevChar = char
  }
}

/**
 * Type text at human keystroke pace into the focused field or a selector.
 * Shared by page.typeHuman and the disabled type_fast fallback so the two
 * paths cannot drift apart. Callers enforce the MAX_HUMAN_TEXT_CHARS limit
 * before calling; this helper types whatever text it is given.
 */
async function typeHumanIntoField(tabId, text, selector, requestedDelayMs, signal) {
  const settings = await getBehaviorSettings()
  const delayMs = Number.isInteger(requestedDelayMs)
    ? Math.max(0, Math.min(MAX_TYPE_DELAY_MS, requestedDelayMs))
    : settings.baseFlightDelayMs
  return withDebugger(tabId, async target => {
    if (selector !== undefined) {
      requireCssSelector(selector)
      const nodeId = await querySelectorNode(target, selector)
      await debuggerCommand(target, 'DOM.focus', { nodeId })
    }
    let prevChar = ''
    for (const char of text) {
      signal?.throwIfAborted()
      await typeCharacter(target, char, prevChar, delayMs, settings, signal)
      prevChar = char
    }
    return { tabId, typedCharacters: text.length, human: true, delayMs }
  })
}

/**
 * Run a type_fast request. Fast typing is opt-in; when the setting is off,
 * fall back to the same per-character human timing as page.typeHuman.
 *
 * Maintenance note: the disabled branch shares typeHumanIntoField, so it cannot
 * drift from page.typeHuman. The enabled branch stays the unchanged hyper path.
 */
async function typeFastOrHumanIntoField(tabId, params, signal) {
  const text = params.text
  const selector = params.selector
  if (!(await readTypeFastEnabled(chrome.storage))) {
    if (text.length > MAX_HUMAN_TEXT_CHARS) {
      throw new Error('Text must be a non-empty string of at most ' + String(MAX_HUMAN_TEXT_CHARS)
        + ' characters when fast typing is disabled. Enable Allow dsh_browser_type_fast in the extension Settings'
        + ' to type more than ' + String(MAX_HUMAN_TEXT_CHARS) + ' characters, or split the text.')
    }
    const result = await typeHumanIntoField(tabId, text, selector, undefined, signal)
    return selector !== undefined ? { ...result, selector } : result
  }
  return withDebugger(tabId, async target => {
    if (selector !== undefined) {
      const nodeId = await querySelectorNode(target, selector)
      await debuggerCommand(target, 'DOM.focus', { nodeId })
    }
    await typeFastIntoTarget(target, text, signal)
    return { tabId, typedCharacters: text.length, hyper: true, ...(selector !== undefined ? { selector } : {}) }
  })
}

/**
 * Read the current text of the target field: the selector's element when given,
 * else the focused element. Returns `{ tag, value, text }` via CDP.
 */
async function readFieldText(target, selector) {
  if (selector !== undefined) {
    const nodeId = await querySelectorNode(target, selector)
    return callNodeFunction(target, nodeId, 'function () { return { tag: this.tagName, value: typeof this.value === "string" ? this.value : null, text: this.textContent ?? null } }')
  }
  const response = await debuggerCommand(target, 'Runtime.evaluate', {
    expression: `(() => {
      // Descend into the focused iframe chain (same-origin) so editors like
      // TinyMCE inside an <iframe> are read correctly.
      let el = document.activeElement
      while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument) {
        el = el.contentDocument.activeElement ?? el.contentDocument.body
      }
      return { tag: el ? el.tagName : null, value: el && typeof el.value === 'string' ? el.value : null, text: el ? el.textContent : null }
    })()`,
    returnByValue: true,
  })
  return response.result?.value
}

/** Best-effort text of a field read result. */
function fieldTextOf(field) {
  if (!isRecord(field)) return ''
  return typeof field.value === 'string' ? field.value : typeof field.text === 'string' ? field.text : ''
}

/** Clear a field (input/textarea value + input event; contenteditable textContent). */
async function clearField(target, selector) {
  const clearFn = 'function () { if (typeof this.value === "string") { this.value = ""; this.dispatchEvent(new Event("input", { bubbles: true })) } else if (this.isContentEditable) { this.textContent = ""; this.dispatchEvent(new Event("input", { bubbles: true })) } return true }'
  if (selector !== undefined) {
    const nodeId = await querySelectorNode(target, selector)
    await callNodeFunction(target, nodeId, clearFn)
    return
  }
  await debuggerCommand(target, 'Runtime.evaluate', {
    expression: `(() => {
      let el = document.activeElement
      while (el && (el.tagName === 'IFRAME' || el.tagName === 'FRAME') && el.contentDocument) {
        el = el.contentDocument.activeElement ?? el.contentDocument.body
      }
      if (!el) return false
      if (typeof el.value === 'string') { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })) }
      else if (el.isContentEditable) { el.textContent = ''; el.dispatchEvent(new Event('input', { bubbles: true })) }
      return true
    })()`,
    returnByValue: true,
  })
}

/** Virtual cursor overlay state (cosmetic; real input always goes via CDP). */
const overlayTabs = new Set()
let cursorMoveSequence = 0
const cursorArrivals = new Map()

async function ensureCursorOverlay(tabId) {
  if (overlayTabs.has(tabId)) return
  await chrome.scripting.executeScript({ target: { tabId }, files: ['overlay.js'], injectImmediately: true })
  overlayTabs.add(tabId)
}

async function sendOverlayControl(tabId, type) {
  try {
    await chrome.tabs.sendMessage(tabId, { type })
  } catch {
    // No overlay in this tab; cosmetic only.
  }
}

/** Animate the virtual cursor overlay to (x, y); optionally wait for arrival. */
async function visualCursorMove(tabId, x, y, waitForArrival, durationMs) {
  try {
    await ensureCursorOverlay(tabId)
    const settings = await getBehaviorSettings()
    const moveSequence = ++cursorMoveSequence
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_CURSOR_MOVE', x, y, moveSequence, animate: true,
      ...(Number.isFinite(durationMs) ? { durationMs } : {}),
      cursorSettings: {
        speedPxPerMs: settings.cursorSpeedPxPerMs,
        minDurationMs: settings.cursorMinDurationMs,
        maxDurationMs: settings.cursorMaxDurationMs,
        arcRatio: settings.cursorArcRatio,
        maxArcPx: settings.cursorMaxArcPx,
      },
    })
    if (!waitForArrival) return
    await new Promise(resolve => {
      const finish = () => {
        cursorArrivals.delete(moveSequence)
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, CURSOR_ARRIVAL_TIMEOUT_MS)
      cursorArrivals.set(moveSequence, finish)
    })
  } catch {
    // Overlay is best-effort; real CDP input proceeds regardless.
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function decodeBase64Utf8(value) {
  const bytes = Uint8Array.from(atob(value), char => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

function requireCssSelector(value, description = 'The CSS selector') {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 1000) {
    throw new Error(description + ' is invalid')
  }
  return value
}

/**
 * Validate an element target declared by exactly one of selector, xpath, or
 * visible text, with an optional index for the text and xpath modes.
 * Returns the mode, or undefined when no element target is declared.
 */
/** The shared target rule from element-target.js, applied in the worker too. */
function requireTargetDeclaration(params) {
  return validateTargetDeclaration(params)
}

async function findPageAccessible(tabId, params, limit) {
  return withDebugger(tabId, async target => {
    const rootNode = await rootNodeId(target)
    const result = await findAccessibleLocator({
      send: (method, commandParams) => debuggerCommand(target, method, commandParams),
      rootNodeId: rootNode,
      role: params.role,
      name: params.name,
      keyword: params.keyword,
      page: params.page ?? 1,
      limit,
    })
    if (result.candidates.length > 0) debuggerTargetsNeedingFreshCoordinates.delete(target)
    return { tabId, ...result }
  })
}

/** Return the main document's root nodeId. */
async function rootNodeId(target) {
  const document = await debuggerCommand(target, 'DOM.getDocument', { depth: 0, pierce: true })
  const nodeId = document.root?.nodeId
  if (!Number.isInteger(nodeId)) throw new Error('The page document is unavailable')
  return nodeId
}

async function viewportSize(target) {
  const response = await debuggerCommand(target, 'Runtime.evaluate', {
    expression: '({ width: window.innerWidth, height: window.innerHeight })',
    returnByValue: true,
  })
  const value = response.result?.value
  if (!isRecord(value) || !Number.isFinite(value.width) || !Number.isFinite(value.height)) {
    throw new Error('The page viewport could not be read')
  }
  return value
}

async function waitForStableViewport(target) {
  let previous
  let stableSamples = 0
  for (let sample = 0; sample < DEBUGGER_VIEWPORT_MAX_SAMPLES; sample++) {
    const current = await viewportSize(target)
    if (previous !== undefined
      && current.width === previous.width && current.height === previous.height) {
      stableSamples++
      if (stableSamples >= DEBUGGER_VIEWPORT_STABLE_SAMPLES) return current
    } else {
      stableSamples = 0
    }
    previous = current
    await delay(DEBUGGER_VIEWPORT_POLL_MS, new AbortController().signal)
  }
  return previous
}

async function resolveElementPoint(target, params) {
  const nodeId = await querySelectorNode(target, params.selector)
  let info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION)
  if (!isRecord(info) || !isRecord(info.rect)) throw new Error('The selected element could not be inspected')
  let x = (info.rect.left + info.rect.right) / 2
  let y = (info.rect.top + info.rect.bottom) / 2
  const inViewport = () => x >= 0 && y >= 0 && x < info.viewportWidth && y < info.viewportHeight
  if (!inViewport()) {
    const scrollInfo = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION)
    if (!isRecord(scrollInfo) || scrollInfo.visible !== true) {
      throw new Error('The selected element could not be brought into the viewport')
    }
    info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION)
    if (!isRecord(info) || !isRecord(info.rect)) throw new Error('The selected element could not be inspected after scrolling')
    x = (info.rect.left + info.rect.right) / 2
    y = (info.rect.top + info.rect.bottom) / 2
  }
  if (info.pointerEvents === 'none' || !inViewport()) {
    throw new Error('The selected element is not reachable at its center point')
  }
  const hitTarget = await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y])
  if (hitTarget !== true) throw new Error('The selected element is covered at its center point')
  return { x, y }
}

/**
 * Resolve an XPath or visible-text declaration to the DOM node it selects. The
 * page-side collection keeps a reference to every matched element, and the
 * chosen one becomes a CDP nodeId, so later steps act on that exact node rather
 * than looking it up again: a row redrawn into the same place is a different
 * node and is never clicked in its place. Callers scroll and measure the node
 * with the same helpers a CSS selector target uses, and check it again
 * immediately before the pointer acts (requireTargetStillAtPoint).
 */
let targetObjectGroupSequence = 0

async function resolveElementTarget(declaration, debuggee) {
  const mode = requireTargetDeclaration(declaration)
  if (mode !== 'xpath' && mode !== 'text') throw new Error('Provide an xpath or text target')
  const text = mode === 'text' ? normalizeText(declaration.text) : undefined
  const query = text === undefined ? { xpath: declaration.xpath } : { text }
  const objectGroup = 'dsh-target-' + String(++targetObjectGroupSequence)
  try {
    const contextId = await targetIsolatedWorld(debuggee)
    let evaluated
    try {
      evaluated = await debuggerCommand(debuggee, 'Runtime.evaluate', {
        expression: '(' + collectTargetCandidates.toString() + ')(' + JSON.stringify(query) + ')',
        contextId,
        objectGroup,
        returnByValue: false,
        // The scan has its own wall-clock budget; this bounds a page that
        // blocks the renderer before the scan can even check it.
        timeout: TARGET_SCAN_TIMEOUT_MS,
      })
    } catch (error) {
      throw targetGoneError(error) ?? error
    }
    const collectionId = evaluated?.result?.objectId
    if (evaluated?.exceptionDetails !== undefined || typeof collectionId !== 'string') {
      throw new Error('The page could not be searched for the target')
    }
    const collected = (await targetCommand(() => callRemoteFunction(debuggee, collectionId,
      READ_TARGET_COLLECTION_FUNCTION, [], { objectGroup })))?.value
    if (isRecord(collected) && typeof collected.error === 'string') throw new Error(collected.error)
    if (!isRecord(collected) || !Array.isArray(collected.candidates)) {
      throw new Error('Chrome returned no element candidates')
    }
    // The ambiguity, no-match and truncation errors list page-supplied labels,
    // so they are page-authored text too: mark them for the plugin's fence.
    const { selected, index } = (() => {
      try {
        return selectElementTarget(collected.candidates, {
          text,
          index: declaration.index,
          matchCount: collected.matchCount,
          scanned: collected.scanned,
          truncated: collected.truncated === true,
          truncatedBy: collected.truncatedBy,
          limit: collected.limit,
        })
      } catch (error) {
        if (error instanceof Error) throw new Error(PAGE_ERROR_PREFIX + error.message)
        throw error
      }
    })()
    const element = await targetCommand(() => callRemoteFunction(debuggee, collectionId, READ_TARGET_ELEMENT_FUNCTION,
      [{ value: selected.index }], { objectGroup, returnByValue: false }))
    if (typeof element?.objectId !== 'string') throw staleTargetError('it is no longer in the document')
    // DOM.requestNode needs the document pushed to the DOM agent. Note that
    // DOM.getDocument invalidates nodeIds handed out earlier: no other
    // getDocument (querySelectorNode, rootNodeId) may run between this point
    // and the press, or the held nodeId reads as a stale target.
    const { nodeId } = await targetCommand(async () => {
      await debuggerCommand(debuggee, 'DOM.getDocument', { depth: 0 })
      return debuggerCommand(debuggee, 'DOM.requestNode', { objectId: element.objectId })
    })
    if (!Number.isInteger(nodeId) || nodeId === 0) throw staleTargetError('it is no longer in the document')
    return {
      mode,
      nodeId,
      contextId,
      result: { xpath: selected.xpath, ...(text === undefined ? {} : { text }), index },
    }
  } finally {
    await debuggerCommand(debuggee, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

// How long Chrome lets the injected scan run before it stops it, on top of
// the scan's own budget. The scan normally stops itself well before this.
const TARGET_SCAN_TIMEOUT_MS = 5_000

/**
 * An isolated world on the tab's main frame, where XPath/text targets are
 * collected and checked. Page scripts cannot patch the DOM methods it calls
 * (document.evaluate, innerText, getComputedStyle, elementFromPoint), so they
 * cannot shape the candidate list or make the pre-press hit test pass for an
 * element that is not there. A world belongs to one document, so a fresh one
 * is created per resolution.
 */
async function targetIsolatedWorld(debuggee) {
  const tree = await targetCommand(() => debuggerCommand(debuggee, 'Page.getFrameTree'))
  const frameId = tree?.frameTree?.frame?.id
  if (typeof frameId !== 'string') throw new Error('The page document is unavailable')
  const world = await targetCommand(() => debuggerCommand(debuggee, 'Page.createIsolatedWorld', {
    frameId,
    worldName: 'dsh-browser-targets',
  }))
  if (!Number.isInteger(world?.executionContextId)) throw new Error('The page document is unavailable')
  return world.executionContextId
}

/**
 * Chrome's error text when the document a target was resolved in has gone:
 * the page navigated, the context was destroyed, or the node was released.
 */
const TARGET_GONE_PATTERN = /Cannot find context with specified id|Execution context was destroyed|No node with given id found|Could not find node with given id|Could not find object with given id|Cannot find default execution context|Node with given id does not belong to the document|Inspected target navigated or closed/iu

/** Map a "document or node is gone" CDP error to the stale-target error. */
function targetGoneError(error) {
  const message = String(error instanceof Error ? error.message : error ?? '')
  return TARGET_GONE_PATTERN.test(message) ? staleTargetError('the page changed while the target was being resolved') : undefined
}

/** Run one CDP step of target resolution, reporting a vanished document as a stale target. */
async function targetCommand(step) {
  try {
    return await step()
  } catch (error) {
    throw targetGoneError(error) ?? error
  }
}

const READ_TARGET_COLLECTION_FUNCTION = `function () {
  return {
    error: this.error, candidates: this.candidates, matchCount: this.matchCount,
    truncated: this.truncated, truncatedBy: this.truncatedBy, scanned: this.scanned, limit: this.limit,
  }
}`

const READ_TARGET_ELEMENT_FUNCTION = `function (position) {
  return this.elements?.[position] ?? null
}`

/**
 * Resolve where a pointer action reaches an element target: the CSS selector or
 * the XPath/text node, scrolled into view and hit-tested. Returns the nodeId so
 * the action can check the same node again just before it acts.
 */
async function resolveTargetPoint(target, params, mode, options = {}) {
  if (mode === 'selector') {
    const nodeId = await querySelectorNode(target, params.selector)
    return { nodeId, ...await resolveNodeClickPoint(target, nodeId, options), result: { selector: params.selector } }
  }
  const resolved = await resolveElementTarget(params, target)
  return {
    nodeId: resolved.nodeId,
    contextId: resolved.contextId,
    ...await resolveSelectedNodePoint(target, resolved.nodeId, { ...options, contextId: resolved.contextId }),
    result: resolved.result,
  }
}

/**
 * resolveNodeClickPoint for a node chosen by XPath or text: when the node left
 * the document while it was scrolled or measured, report a stale target rather
 * than a covered one, since what now sits at that point is a different element.
 */
async function resolveSelectedNodePoint(target, nodeId, options = {}) {
  try {
    return await resolveNodeClickPoint(target, nodeId, options)
  } catch (error) {
    const gone = targetGoneError(error)
    if (gone !== undefined) throw gone
    const connected = await callNodeFunction(target, nodeId,
      'function () { return this.isConnected && this.ownerDocument === document }', [], options.contextId)
      .catch(() => false)
    if (connected !== true) throw staleTargetError('it is no longer in the document')
    throw error
  }
}

function staleTargetError(reason) {
  return new Error('Stale target: the selected element changed before the pointer acted (' + reason
    + '). Nothing was pressed. Resolve the target again and retry.')
}

/**
 * Check, immediately before a press or hover lands, that the node chosen
 * earlier is still connected in the same document and is what the pointer
 * would hit at (x, y). Throws a stale-target error otherwise, so a replacement
 * element drawn into the same place never receives the action.
 */
async function requireTargetStillAtPoint(target, nodeId, x, y, contextId) {
  let state
  try {
    state = await callNodeFunction(target, nodeId, TARGET_STILL_AT_POINT_FUNCTION, [x, y], contextId)
  } catch {
    throw staleTargetError('it is no longer in the document')
  }
  if (state === 'detached') throw staleTargetError('it is no longer in the document')
  if (state !== 'hit') throw staleTargetError('another element is now at its click point')
}


/**
 * Validate a click declaration and return its mode: "selector", "xpath",
 * "text", or undefined for viewport coordinates. Shared by dsh_browser_click
 * and dsh_browser_capture_download, which click their target the same way.
 */
function requireClickTarget(params) {
  const mode = requireTargetDeclaration(params)
  const hasElement = mode !== undefined
  const hasCoordinates = Number.isFinite(params.x) && Number.isFinite(params.y)
  if (mode === 'selector') requireCssSelector(params.selector)
  if (hasElement && (params.x !== undefined || params.y !== undefined)) {
    throw new Error('Provide a selector, xpath, or text, or x and y click coordinates, not both')
  }
  if (!hasElement && !hasCoordinates) throw new Error('Provide a CSS selector or x and y click coordinates')
  if (hasCoordinates && (params.x < 0 || params.y < 0 || params.x > 10000 || params.y > 10000)) {
    throw new Error('Click coordinates must be between 0 and 10000')
  }
  return mode
}

/**
 * Resolve the viewport point a real pointer click would hit: an element target
 * is scrolled into view and checked (visible, enabled, in the viewport, not
 * covered), and coordinates are checked against the current viewport. Returns
 * the element's nodeId so the caller can pass beforePress to dispatchClickAt,
 * which checks that same node again just before the press. Shared by
 * dsh_browser_click and dsh_browser_capture_download.
 */
async function resolveClickPoint(params, mode, target) {
  if (mode !== undefined) {
    const point = await resolveTargetPoint(target, params, mode)
    return {
      x: point.x,
      y: point.y,
      elementResult: point.result,
      beforePress: () => requireTargetStillAtPoint(target, point.nodeId, point.x, point.y, point.contextId),
    }
  }
  if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
    throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
  }
  const viewport = await viewportSize(target)
  if (params.x < 0 || params.y < 0 || params.x >= viewport.width || params.y >= viewport.height) {
    throw new Error('Click coordinates are outside the viewport. Scroll the target into view and use current viewport coordinates.')
  }
  return { x: params.x, y: params.y, elementResult: {} }
}

/** Resolve a CSS selector against the main document and require exactly one match. */
async function querySelectorNode(target, selector) {
  const document = await debuggerCommand(target, 'DOM.getDocument', { depth: 1, pierce: true })
  const rootId = document.root?.nodeId
  if (!Number.isInteger(rootId)) throw new Error('The page document is unavailable')
  const result = await debuggerCommand(target, 'DOM.querySelectorAll', { nodeId: rootId, selector })
  const nodeIds = Array.isArray(result.nodeIds) ? result.nodeIds : []
  if (nodeIds.length === 0) throw new Error('The CSS selector did not match an element')
  if (nodeIds.length !== 1) throw new Error('The CSS selector matched more than one element')
  if (!Number.isInteger(nodeIds[0]) || nodeIds[0] === 0) throw new Error('The selected element is unavailable')
  return nodeIds[0]
}

/** Resolve a CSS selector to a remote object id for Runtime.callFunctionOn. */
async function querySelectorObjectId(target, selector) {
  const nodeId = await querySelectorNode(target, selector)
  const resolved = await debuggerCommand(target, 'DOM.resolveNode', { nodeId })
  const objectId = resolved.object?.objectId
  if (typeof objectId !== 'string') throw new Error('The selected element cannot be controlled')
  return objectId
}

let nodeObjectGroupSequence = 0

/**
 * Call a function on one DOM node. The wrapper Chrome creates for the node is
 * released afterwards, so repeated scroll, measure, and hit-test calls do not
 * pile up for the life of the debugger session. contextId, when given, runs the
 * function in that world (the isolated world XPath/text targets use).
 */
async function callNodeFunction(target, nodeId, functionDeclaration, args = [], contextId) {
  const objectGroup = 'dsh-node-' + String(++nodeObjectGroupSequence)
  try {
    const resolved = await debuggerCommand(target, 'DOM.resolveNode', {
      nodeId,
      objectGroup,
      ...(contextId === undefined ? {} : { executionContextId: contextId }),
    })
    const objectId = resolved.object?.objectId
    if (typeof objectId !== 'string') throw new Error('The selected element cannot be controlled')
    const result = await callRemoteFunction(target, objectId, functionDeclaration, args.map(value => ({ value })))
    return result?.value
  } finally {
    await debuggerCommand(target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

async function callRemoteFunction(target, objectId, functionDeclaration, args, options = {}) {
  const response = await debuggerCommand(target, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration,
    arguments: args,
    returnByValue: true,
    ...options,
  })
  if (response.exceptionDetails !== undefined) {
    const detail = response.exceptionDetails.exception?.description
      ?? response.exceptionDetails.text
      ?? 'The selected element could not be inspected'
    throw new Error(PAGE_ERROR_PREFIX + String(detail))
  }
  return response.result
}

const CLICK_INFO_FUNCTION = `function () {
  const el = this
  const style = getComputedStyle(el)
  const rect = el.getBoundingClientRect()
  return {
    disabled: el.disabled === true || el.matches(':disabled')
      || el.getAttribute('aria-disabled')?.toLowerCase() === 'true'
      || el.closest('[inert]') !== null,
    pointerEvents: style.pointerEvents,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
  }
}`

const CLICK_HIT_TEST_FUNCTION = `function (x, y) {
  let root = this.getRootNode()
  let hit = document.elementFromPoint(x, y)
  while (root instanceof ShadowRoot) {
    const shadowHit = root.elementFromPoint?.(x, y)
    if (shadowHit !== null && shadowHit !== undefined) hit = shadowHit
    if (hit === this || (hit !== null && this.contains(hit))) return true
    if (hit === root.host) return true
    root = root.host.getRootNode()
  }
  return hit === this || (hit !== null && this.contains(hit))
}`

const SCROLL_TO_VIEW_FUNCTION = `function () {
  this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const rect = this.getBoundingClientRect()
  const width = window.innerWidth
  const height = window.innerHeight
  return {
    left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom,
    width, height,
    visible: rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0
      && rect.left < width && rect.top < height,
  }
}`

const TARGET_STILL_AT_POINT_FUNCTION = `function (x, y) {
  if (!this.isConnected || this.ownerDocument !== document) return 'detached'
  const hitTest = ${CLICK_HIT_TEST_FUNCTION}
  return hitTest.call(this, x, y) === true ? 'hit' : 'covered'
}`

/**
 * Evaluated in the main frame: describe the elements matching an XPath query
 * or a visible-text query. Text matching uses the rendered text (whitespace
 * collapsed, case-insensitive) and page.find's visibility rules. Visible
 * candidates come first so the pure ranking module and `index` share one stable
 * list; hidden matches follow so the tool can report that they were skipped.
 * `elements[i]` is the live element behind `candidates[i]`, kept so the caller
 * acts on the exact node it selected. `truncated` is true when a scan or
 * candidate limit stopped before every match was examined.
 */
function collectTargetCandidates(query) {
  const MAX_SCANNED = 50_000
  const MAX_MATCHES = 10_000
  const MAX_CANDIDATES = 200
  // The scan runs on the page's main thread, so it is bounded in wall clock as
  // well as in work: a large or hostile page must not freeze the tab.
  const SCAN_BUDGET_MS = 750
  const INTERACTIVE_SELECTOR = 'a, button, input[type="submit"], [role="button"]'
  const collapse = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const renderedText = element => {
    const inner = element.innerText
    if (typeof inner === 'string' && inner !== '') return inner
    // A button-like input has no inner text: its label is its value.
    if (element.tagName === 'INPUT') {
      const type = String(element.type ?? '').toLowerCase()
      if (type === 'submit' || type === 'reset' || type === 'button') return element.value ?? ''
    }
    return element.textContent ?? ''
  }
  const isVisible = element => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return {
      rect,
      visible: style.display !== 'none' && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
        && element.getClientRects().length > 0,
    }
  }
  // Why the list is partial, if it is: 'matches' (match limit), 'scan' (element
  // scan limit), 'candidates' (enough visible matches) or 'budget' (wall clock).
  let truncatedBy
  const startedAt = Date.now()
  const outOfBudget = () => Date.now() - startedAt > SCAN_BUDGET_MS
  const visibleEntries = []
  const hiddenEntries = []
  let matchCount = 0
  let scanned = 0
  // Nodes are read one at a time, never all up front, so a stop also bounds
  // the work done before it.
  let total
  let nodeAt
  try {
    if (typeof query.xpath === 'string') {
      const result = document.evaluate(query.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      total = result.snapshotLength
      nodeAt = index => result.snapshotItem(index)
    } else {
      // A static list: collecting it does no layout work, and each element is
      // only measured when the loop below reaches it.
      const all = document.querySelectorAll('*')
      total = all.length
      nodeAt = index => all[index]
    }
  } catch {
    return { error: typeof query.xpath === 'string' ? 'The XPath expression is invalid' : 'The page could not be searched' }
  }
  const needle = typeof query.text === 'string' ? collapse(query.text).toLowerCase() : undefined
  // A needle without whitespace can only match within one run of characters,
  // and innerText merely adds separators, so textContent is a safe fast filter.
  const fastFilter = needle !== undefined && !/\s/u.test(needle)
  for (let position = 0; position < total; position++) {
    const node = nodeAt(position)
    // A text or attribute node from the XPath is skipped before any limit is
    // checked, so it can never make a complete list look truncated.
    if (!(node instanceof Element)) continue
    if (scanned >= MAX_SCANNED) { truncatedBy = 'scan'; break }
    if (outOfBudget()) { truncatedBy = 'budget'; break }
    scanned++
    if (needle !== undefined) {
      if (fastFilter && !collapse(node.textContent ?? '').toLowerCase().includes(needle)) continue
      // A hidden wrapper's textContent still contains the text, so the rendered
      // text decides the match.
      if (!collapse(renderedText(node)).toLowerCase().includes(needle)) continue
    }
    if (matchCount >= MAX_MATCHES) { truncatedBy = 'matches'; break }
    matchCount++
    const measured = isVisible(node)
    if (measured.visible) {
      if (visibleEntries.length >= MAX_CANDIDATES) { truncatedBy = 'candidates'; break }
      visibleEntries.push({ element: node, rect: measured.rect, visible: true })
    } else if (hiddenEntries.length < MAX_CANDIDATES) {
      hiddenEntries.push({ element: node, rect: measured.rect, visible: false })
    }
  }
  const absoluteXpath = element => {
    const parts = []
    for (let node = element; node !== null && node.nodeType === Node.ELEMENT_NODE; node = node.parentNode) {
      if (node === document.documentElement) {
        parts.unshift('html')
        break
      }
      let position = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (sibling.tagName === node.tagName) position++
      }
      parts.unshift(node.tagName.toLowerCase() + '[' + position + ']')
    }
    return '/' + parts.join('/')
  }
  const depthOf = element => {
    let depth = 0
    for (let node = element.parentElement; node !== null; node = node.parentElement) depth++
    return depth
  }
  const visibleElements = visibleEntries.map(entry => entry.element)
  const describe = (entry, index) => {
    const rect = entry.rect
    return {
      index,
      tagName: entry.element.tagName.toLowerCase(),
      role: entry.element.getAttribute('role'),
      text: collapse(renderedText(entry.element)).slice(0, 300),
      // Whether this element is itself a control, not merely inside or around
      // one: the ranking prefers the control, so a span inside a button loses.
      interactive: entry.element.matches(INTERACTIVE_SELECTOR),
      visible: entry.visible,
      bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      center: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 },
      xpath: absoluteXpath(entry.element),
      hasMatchingDescendant: entry.visible
        && visibleElements.some(other => other !== entry.element && entry.element.contains(other)),
      depth: depthOf(entry.element),
    }
  }
  const entries = visibleEntries.concat(hiddenEntries)
  return {
    candidates: entries.map(describe),
    elements: entries.map(entry => entry.element),
    matchCount,
    scanned,
    truncated: truncatedBy !== undefined,
    ...(truncatedBy === undefined ? {} : { truncatedBy, limit: { scan: MAX_SCANNED, matches: MAX_MATCHES, candidates: MAX_CANDIDATES, budget: SCAN_BUDGET_MS }[truncatedBy] }),
  }
}

/** Resolve the current visible click point of a particular DOM node. */
async function resolveNodeClickPoint(target, nodeId, { allowDisabled = false, contextId } = {}) {
  const scrollInfo = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION, [], contextId)
  if (!isRecord(scrollInfo) || scrollInfo.visible !== true) {
    throw new Error('The selected element could not be brought into the viewport')
  }
  const info = await callNodeFunction(target, nodeId, CLICK_INFO_FUNCTION, [], contextId)
  if (!isRecord(info)) throw new Error('The selected element could not be inspected')
  if (info.disabled === true && !allowDisabled) throw new Error('The selected element is disabled')
  if (info.pointerEvents === 'none') throw new Error('The selected element does not receive pointer events')
  const box = await debuggerCommand(target, 'DOM.getBoxModel', { nodeId })
  const quad = box?.model?.content ?? box?.model?.border
  if (!Array.isArray(quad) || quad.length !== 8 || !quad.every(Number.isFinite)) {
    throw new Error('The selected element has no clickable area')
  }
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4
  const viewportWidth = Number.isFinite(info.viewportWidth) ? info.viewportWidth : scrollInfo.width
  const viewportHeight = Number.isFinite(info.viewportHeight) ? info.viewportHeight : scrollInfo.height
  if (x < 0 || y < 0 || x >= viewportWidth || y >= viewportHeight) {
    throw new Error('The selected element is outside the viewport after scrolling')
  }
  const hitTarget = await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y], contextId)
  if (hitTarget !== true) throw new Error('The selected element is covered at its click point')
  debuggerTargetsNeedingFreshCoordinates.delete(target)
  return { x, y }
}

/** Runs on the original control and follows its ARIA references to the popup. */
function inspectCustomDropdown(label, part, expectedElement) {
  if (!this.isConnected) throw new Error('The dropdown control was replaced')
  const listbox = this.getAttribute('role') === 'listbox'
  if (!listbox && this.getAttribute('role') !== 'combobox' && this.getAttribute('aria-haspopup') !== 'listbox') {
    throw new Error('Select requires a native select, an ARIA combobox with a listbox, or a listbox control')
  }

  const disabled = element => element.matches(':disabled')
    || element.closest('[aria-disabled="true"], [inert]') !== null
  if (disabled(this) || this.getAttribute('aria-readonly') === 'true') {
    throw new Error('The dropdown control is disabled or read-only')
  }

  const visible = element => element.closest('[hidden], [aria-hidden="true"], [inert]') === null
    && element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const refs = (element, attr) => normalize(element.getAttribute(attr)).split(' ')
    .map(id => id && element.getRootNode().getElementById(id)).filter(Boolean)
  const editable = element => element instanceof HTMLInputElement
    && ['text', 'search'].includes(element.type) && !element.readOnly
    && element.getAttribute('aria-readonly') !== 'true' && !disabled(element)

  const popups = [...new Set([...refs(this, 'aria-controls'), ...refs(this, 'aria-owns')])]
  const boxes = listbox ? [this] : [...new Set(popups.flatMap(popup =>
    popup.matches('[role="listbox"]') ? [popup] : [...popup.querySelectorAll('[role="listbox"]')]))]
  const visibleBoxes = boxes.filter(visible)
  if (visibleBoxes.length > 1) throw new Error('The dropdown is linked to more than one visible listbox')
  const box = visibleBoxes[0] ?? (boxes.length === 1 ? boxes[0] : undefined)
  if (box?.getAttribute('aria-multiselectable') === 'true') {
    throw new Error('Custom dropdown selection requires a single-choice listbox')
  }

  if (part === 'search' || part === 'checkSearch') {
    let input = this
    if (!editable(this) || !visible(this)) {
      const inputs = [...new Set(popups.flatMap(popup => [...popup.querySelectorAll('input[role="combobox"]')]))]
        .filter(candidate => editable(candidate) && visible(candidate))
      if (inputs.length > 1) throw new Error('The popup has more than one editable combobox')
      input = inputs[0] ?? null
    }
    if (part === 'search') return input
    return input !== null && input === expectedElement && input.getRootNode().activeElement === input
  }

  const optionLabel = option => normalize(refs(option, 'aria-labelledby').map(node => node.textContent).join(' '))
    || normalize(option.getAttribute('aria-label')) || normalize(option.innerText || option.textContent)
  const boxOptions = selector => box ? [...box.querySelectorAll(selector)]
    .filter(option => option.closest('[role="listbox"]') === box) : []
  if (part === 'state' || part === 'verify') {
    const valueText = this.getAttribute('aria-valuetext')
    const input = this instanceof HTMLInputElement
    const selected = part === 'verify' ? boxOptions('[role="option"][aria-selected="true"]') : []
    return {
      listbox,
      visible: visible(this),
      open: this.getAttribute('aria-expanded') === 'true' || visibleBoxes.length === 1,
      displayedLabel: normalize(valueText ?? (input ? this.value : this.innerText || this.textContent)),
      editableValue: valueText === null && editable(this),
      selectedLabel: selected.length === 1 ? optionLabel(selected[0]) : null,
    }
  }

  const matches = visibleBoxes.length === 1 && !box.closest('[aria-busy="true"]')
    && this.getAttribute('aria-busy') !== 'true'
    ? boxOptions('[role="option"]').filter(option => visible(option) && optionLabel(option) === label) : []
  if (matches.length > 1) throw new Error('More than one visible option matches the exact label')
  const option = matches[0] ?? null
  if (option !== null && disabled(option)) throw new Error('The matching option is disabled')
  return part === 'checkOption' ? option === expectedElement : option
}

async function waitForDropdown(read, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs
  const waitSignal = signal ?? new AbortController().signal
  while (true) {
    waitSignal.throwIfAborted()
    const result = await read()
    waitSignal.throwIfAborted()
    if (result !== null) return result
    const remaining = deadline - Date.now()
    if (remaining <= 0) return null
    await delay(Math.min(remaining, DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS), waitSignal)
  }
}

async function selectCustomDropdown(target, controlNodeId, { tabId, selector, label, search }, signal) {
  const exactLabel = typeof label === 'string' ? label.replace(/\s+/gu, ' ').trim() : ''
  if (exactLabel === '') throw new Error('Custom dropdowns require an exact option label')
  const objectGroup = 'dsh-dropdown-' + crypto.randomUUID()
  const functionDeclaration = inspectCustomDropdown.toString()
  try {
    const { object } = await debuggerCommand(target, 'DOM.resolveNode', { nodeId: controlNodeId, objectGroup })
    if (typeof object?.objectId !== 'string') throw new Error('The dropdown control is unavailable')

    const inspect = async (part, { reference = false, elementId } = {}) => {
      const args = [{ value: exactLabel }, { value: part }]
      if (elementId !== undefined) args.push({ objectId: elementId })
      const result = await callRemoteFunction(target, object.objectId, functionDeclaration, args, {
        objectGroup, returnByValue: !reference,
      })
      return reference ? result?.objectId ?? null : result?.value
    }
    const click = async (nodeId, ready) => {
      signal?.throwIfAborted()
      const { x, y } = await resolveNodeClickPoint(target, nodeId)
      await dispatchClickAt(target, tabId, x, y, async () => {
        if (await ready() === false) return false
        if (await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y]) !== true) {
          throw new Error('The dropdown target moved or became covered before the click')
        }
        signal?.throwIfAborted()
        return true
      })
    }

    const initial = await inspect('state')
    if (!initial.visible) throw new Error('The dropdown control is hidden')
    if (!initial.open) await click(controlNodeId, async () => !(await inspect('state')).open)
    if (search !== undefined) {
      const searchId = await waitForDropdown(() => inspect('search', { reference: true }), DROPDOWN_OPTION_WAIT_MS, signal)
      if (searchId === null) throw new Error('The dropdown has no visible editable combobox for search')
      const { nodeId } = await debuggerCommand(target, 'DOM.requestNode', { objectId: searchId })
      signal?.throwIfAborted()
      await callNodeFunction(target, nodeId, FILL_PREPARE_FUNCTION)
      for (const character of search) {
        signal?.throwIfAborted()
        if (await inspect('checkSearch', { elementId: searchId }) !== true) {
          throw new Error('Dropdown search lost focus or its field changed. Inspect it before retrying.')
        }
        await typeCharacter(target, character, '', 0, FAST_TYPE_SETTINGS, signal)
      }
    }

    const optionId = await waitForDropdown(() => inspect('option', { reference: true }), DROPDOWN_OPTION_WAIT_MS, signal)
    if (optionId === null) throw new Error('No visible option matches the exact label in the dropdown listbox')
    const { nodeId } = await debuggerCommand(target, 'DOM.requestNode', { objectId: optionId })
    let before
    await click(nodeId, async () => {
      before = await inspect('state')
      if (await inspect('checkOption', { elementId: optionId }) !== true) {
        throw new Error('The matching dropdown option changed before the click')
      }
      return true
    })

    const verification = await waitForDropdown(async () => {
      const state = await inspect('verify')
      // Editable text can be the search query itself. Require a value change
      // after the click or a committed ARIA selection.
      if ((state.listbox || !state.open) && state.selectedLabel !== null) {
        return state.selectedLabel === exactLabel ? 'aria-selected' : null
      }
      if (!state.listbox && !state.open && state.displayedLabel === exactLabel
        && (!state.editableValue || before.displayedLabel !== exactLabel)) return 'displayed-label'
      return null
    }, DROPDOWN_VERIFY_WAIT_MS, signal).catch(() => {
      signal?.throwIfAborted()
      return null
    })
    if (verification === null) {
      throw new Error('The dropdown option was clicked, but its selection could not be verified. Inspect the page before retrying.')
    }
    return { tabId, selector, selected: [{ label: exactLabel }], verified: true, verification }
  } finally {
    await debuggerCommand(target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  }
}

/** Runs with `this` bound to the selected field; validates it and selects its text. */
const FILL_PREPARE_FUNCTION = `function () {
  const el = this
  const inputTypes = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])
  const isTextarea = el instanceof HTMLTextAreaElement
  const isTextInput = el instanceof HTMLInputElement && inputTypes.has(el.type)
  const isEditable = el.isContentEditable
  if (!isTextarea && !isTextInput && !isEditable) {
    throw new Error('The selected element is not a text field')
  }
  if (el.disabled === true || el.matches(':disabled')
    || el.getAttribute('aria-disabled')?.toLowerCase() === 'true') {
    throw new Error('The selected field is disabled')
  }
  if (el.readOnly === true || el.getAttribute('aria-readonly')?.toLowerCase() === 'true') {
    throw new Error('The selected field is read-only')
  }
  el.focus()
  if (isTextarea || isTextInput) {
    if (el instanceof HTMLInputElement && el.type === 'number') return { selectAllByKey: true }
    el.select()
  } else {
    const range = document.createRange()
    range.selectNodeContents(el)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return { selectAllByKey: false }
}`

const FILL_CHANGE_FUNCTION = `function () {
  this.dispatchEvent(new Event('change', { bubbles: true }))
}`

/** Runs with `this` bound to a form or one of its controls; attempts requestSubmit. */
const SUBMIT_FUNCTION = `function (submitter) {
  const el = this
  const form = el instanceof HTMLFormElement ? el
    : (el.form instanceof HTMLFormElement ? el.form : el.closest('form'))
  if (!(form instanceof HTMLFormElement)) throw new Error('The selected element is not in a form')
  if (submitter !== undefined) {
    if (!(submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement)
      || (submitter instanceof HTMLButtonElement && submitter.type !== 'submit')
      || (submitter instanceof HTMLInputElement && submitter.type !== 'submit' && submitter.type !== 'image')
      || submitter.form !== form) {
      throw new Error('The submitter must be a submit control associated with the selected form')
    }
    if (submitter.disabled || submitter.matches(':disabled')) throw new Error('The submitter is disabled')
  }
  if (typeof form.requestSubmit !== 'function') throw new Error('This page does not support requestSubmit')
  const validationSkipped = form.noValidate === true || submitter?.formNoValidate === true
  const valid = Array.from(form.elements).every(control => !control.willValidate || control.validity.valid)
  form.requestSubmit(submitter)
  return { valid, validationSkipped }
}`

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Polling stopped'))
      return
    }
    const timer = setTimeout(finish, ms)
    function finish() {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }
    function onAbort() {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('Polling stopped'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Response upload timeout. Operations whose results carry file bytes large enough to need more
 * get it: 10 s plus 10 s per MB of base64. A completed workbook area scan gets a longer fixed
 * window because its table can be large and its operation may already have run for tens of seconds.
 * Every other operation keeps the default 10 s.
 */
function responseTimeoutMs(method, result) {
  // Fills can take tens of seconds and post a values matrix. The default 10 s
  // window for the local DSH result POST is too tight when the operation ran
  // long or the local bridge is busy; keep the result timeout generous.
  if (method === 'page.workbookFill') return 60_000
  if (method === 'page.workbookSearchArea') {
    let payloadChars = 0
    if (typeof result?.table === 'string') payloadChars += result.table.length
    if (Array.isArray(result?.values)) {
      try { payloadChars += JSON.stringify(result.values).length } catch {}
    }
    return WORKBOOK_AREA_RESPONSE_TIMEOUT_MS
      + Math.floor(payloadChars / (1024 * 1024)) * WORKBOOK_AREA_RESPONSE_PER_MB_MS
  }
  const carriesFileBytes = method === 'page.fetchFile' || method === 'page.fetchFileRetry'
    || method === 'page.captureDownload'
  if (!carriesFileBytes || typeof result?.base64 !== 'string') return 10_000
  return 10_000 + Math.ceil(result.base64.length / (1024 * 1024)) * 10_000
}


const OPERATION_LIST_QUERY_LIMIT = 200

async function ensureLedger() {
  if (operationLedger !== undefined) return operationLedger
  if (ledgerInitTask !== undefined) return ledgerInitTask
  ledgerInitTask = (async () => {
    let instance
    if (typeof indexedDB !== 'undefined') {
      try {
        instance = await openOperationLedger({ storage: createIndexedDbLedgerStorage() })
      } catch (error) {
        recordDiagnostic('ledger-fallback', { detail: 'IndexedDB unavailable: ' + safeErrorText(error) })
        instance = undefined
      }
    }
    if (instance === undefined) {
      instance = await openOperationLedger({ storage: createMemoryLedgerStorage() })
    }
    operationLedger = instance
    return instance
  })().catch(error => {
    recordDiagnostic('ledger-error', { detail: 'Could not open operation ledger: ' + safeErrorText(error) })
    throw error
  }).finally(() => {
    ledgerInitTask = undefined
  })
  return ledgerInitTask
}

async function ensureStartupRecovery() {
  if (startupRecoveryTask !== undefined) return startupRecoveryTask
  startupRecoveryTask = (async () => {
    let ledger
    try {
      ledger = await ensureLedger()
    } catch {
      return undefined
    }
    const now = Date.now()
    try {
      const interrupted = await ledger.markStaleInterrupted({ now, reason: STARTUP_INTERRUPTED_MESSAGE })
      for (const record of Array.isArray(interrupted) ? interrupted : []) {
        recordDiagnostic('startup-interrupted', {
          operationId: record?.id,
          method: record?.method,
          detail: 'queued/running marked interrupted after restart',
        })
      }
    } catch (error) {
      recordDiagnostic('startup-recovery-error', { detail: 'markStaleInterrupted: ' + safeErrorText(error) })
    }
    try {
      await ledger.cleanup({ now })
    } catch (error) {
      recordDiagnostic('startup-recovery-error', { detail: 'cleanup: ' + safeErrorText(error) })
    }
    return ledger
  })().catch(error => {
    startupRecoveryTask = undefined
    recordDiagnostic('startup-recovery-error', { detail: 'startup recovery failed: ' + safeErrorText(error) })
    return undefined
  })
  return startupRecoveryTask
}

function operationStageRecord(record, name, changes = {}, at = Date.now()) {
  const stages = Array.isArray(record?.stages) ? record.stages.slice() : []
  const stage = { name, at }
  if (Number.isFinite(record?.startedAt)) stage.elapsedMs = Math.max(0, at - record.startedAt)
  stages.push(stage)
  return { ...record, ...changes, stages: stages.slice(-40) }
}

async function updateOperationRecord(ledger, id, updater) {
  try {
    return await ledger.update(id, updater)
  } catch (error) {
    recordDiagnostic('ledger-error', { operationId: id, detail: 'update: ' + safeErrorText(error) })
    return undefined
  }
}

function operationStatusShape(record) {
  const timestamps = {
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    updatedAt: record.updatedAt,
  }
  const shape = {
    found: true,
    operationId: record.id,
    method: record.method ?? null,
    tabId: Number.isInteger(record.tabId) ? record.tabId : null,
    state: record.state,
    ...timestamps,
    timestamps,
    delivery: record.delivery ?? { state: 'pending', attempts: 0 },
    stages: Array.isArray(record.stages) ? record.stages : [],
    resultDropped: record.resultDropped === true,
  }
  if (record.error !== undefined) {
    shape.error = { message: record.error?.message ?? String(record.error) }
  }
  if (record.result !== undefined) shape.result = record.result
  if (record.resultChars !== undefined) shape.resultChars = record.resultChars
  return shape
}

function operationSummaryShape(record) {
  const timestamps = {
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    updatedAt: record.updatedAt,
  }
  const summary = {
    operationId: record.id,
    method: record.method ?? null,
    tabId: Number.isInteger(record.tabId) ? record.tabId : null,
    state: record.state,
    ...timestamps,
    timestamps,
    delivery: record.delivery ?? { state: 'pending', attempts: 0 },
    hasResult: record.result !== undefined && record.resultDropped !== true,
    resultDropped: record.resultDropped === true,
  }
  if (record.error !== undefined) summary.error = record.error?.message ?? String(record.error)
  return summary
}

function isTrackedOperationRecord(record) {
  return isRecord(record) && typeof record.id === 'string' && !isRecoveryCommand(record.method)
}

async function restartExtensionRuntime(reason = 'host') {
  if (extensionReloadScheduled) {
    return { ok: true, reloading: true, duplicate: true, reloadDelayMs: EXTENSION_RELOAD_DELAY_MS }
  }
  extensionReloadScheduled = true
  const restartReason = typeof reason === 'string' && reason !== '' ? reason : 'host'
  recordDiagnostic('runtime-reload-requested', { detail: restartReason })
  try {
    await chrome.storage?.local?.set?.({
        [EXTENSION_RESTART_WANTED_KEY]: true,
        [LAST_RESTART_KEY]: { at: Date.now(), reason: restartReason },
        [RECONNECT_WANTED_KEY]: true,
      })
  } catch {}
  startReliabilityTimer(() => {
    try {
      chrome.runtime.reload()
    } catch (error) {
      recordDiagnostic('runtime-reload-failed', { detail: safeErrorText(error) })
    }
  }, EXTENSION_RELOAD_DELAY_MS)
  return {
    ok: true,
    reloading: true,
    reloadDelayMs: EXTENSION_RELOAD_DELAY_MS,
    preserved: ['settings', 'pairing', 'ledger', 'outbox'],
  }
}

async function consumeExtensionRestartWanted() {
  try {
    const stored = await chrome.storage?.local?.get?.(EXTENSION_RESTART_WANTED_KEY)
    if (stored?.[EXTENSION_RESTART_WANTED_KEY] !== true) return
    try {
      await chrome.storage?.local?.remove?.(EXTENSION_RESTART_WANTED_KEY)
    } catch {}
    recordDiagnostic('startup-recovery', { detail: 'extension-restart' })
    if (activeSession === undefined && reconnectWanted !== true) startConfiguredConnection()
  } catch (error) {
    recordDiagnostic('startup-error', { detail: 'restart-wanted: ' + safeErrorText(error) })
  }
}

let lastCommandAt = Date.now()
let idleWatchdogChecking = false

function normalizeIdleRestartMinutes(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_IDLE_RESTART_MINUTES
  return Math.min(MAX_IDLE_RESTART_MINUTES, Math.max(MIN_IDLE_RESTART_MINUTES, Math.round(n)))
}

async function idleWatchdogSnapshot(activeCount = 0) {
  const settings = await readConnectionSettings().catch(() => undefined)
  if (settings === undefined) {
    return { enabled: false, armed: false, busy: activeCount > 0, activeOperations: activeCount, minutes: DEFAULT_IDLE_RESTART_MINUTES, lastCommandAt }
  }
  const enabled = settings.idleRestartEnabled === true
  const paired = PAIRING_CODE_PATTERN.test(settings.pairingCode)
  const armed = enabled && settings.autoConnect === true && paired &&
    (activeSession !== undefined || reconnectWanted === true)
  return {
    enabled,
    armed,
    busy: activeCount > 0,
    activeOperations: activeCount,
    minutes: settings.idleRestartMinutes,
    lastCommandAt,
    connected: activeSession !== undefined,
  }
}

function noteCommandActivity() {
  lastCommandAt = Date.now()
}

async function ensureIdleWatchdogAlarm() {
  try {
    if (await chrome.alarms.get(IDLE_WATCHDOG_ALARM) === undefined) {
      await chrome.alarms.create(IDLE_WATCHDOG_ALARM, { periodInMinutes: IDLE_WATCHDOG_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // Best effort: the reconnect/keepalive/outbox alarms still cover recovery.
  }
}

async function checkIdleWatchdog() {
  if (idleWatchdogChecking) return
  idleWatchdogChecking = true
  try {
    const settings = await readConnectionSettings().catch(() => undefined)
    if (settings === undefined) return
    if (settings.idleRestartEnabled !== true) return
    if (settings.autoConnect !== true) return
    if (!PAIRING_CODE_PATTERN.test(settings.pairingCode)) return
    // No live session/token: a full reload cannot repair a refused/restarted host and would
    // reset reconnect backoff; the reconnect alarm + re-pair path owns recovery. Explicit Disconnect also lands here.
    if (activeSession === undefined) { recordDiagnostic('idle-watchdog-hold', { detail: 'disconnected; reconnect owns recovery' }); return }

    // Do not reload while a command is actively queued or running. Pending results
    // are durable in the outbox and survive the reload; an unreadable ledger fails
    // closed rather than risking an interrupted operation.
    let activeOperations = 0
    try {
      const summary = await operationStatusSummary()
      activeOperations = Number(summary?.operations?.active) || 0
    } catch {
      activeOperations = 1
    }
    if (activeOperations > 0) {
      lastCommandAt = Date.now()
      return
    }

    const thresholdMs = settings.idleRestartMinutes * 60_000
    const idleMs = Date.now() - lastCommandAt
    if (idleMs < thresholdMs) return

    recordDiagnostic('idle-watchdog-restart', {
      detail: 'no command for ' + Math.round(idleMs / 1000) + 's (threshold ' + settings.idleRestartMinutes + 'm)',
    })
    await restartExtensionRuntime('idle-watchdog')
  } catch (error) {
    recordDiagnostic('idle-watchdog-error', { detail: safeErrorText(error) })
  } finally {
    idleWatchdogChecking = false
  }
}

async function runRecoveryCommand(method, params, signal) {
  signal?.throwIfAborted?.()
  if (method === 'browser.restartExtension') return restartExtensionRuntime()
  if (method === 'browser.operationDiagnostics') {
    let limit = 100
    if (params?.limit !== undefined) {
      if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 200) {
        throw new Error('limit must be an integer between 1 and 200')
      }
      limit = params.limit
    }
    return { events: extensionTrace.slice(-limit).map(entry => ({ ...entry })) }
  }
  if (method === 'browser.resetTab') {
    return resetTab(params?.tabId)
  }
  const ledger = await ensureStartupRecovery()
  if (ledger === undefined) throw new Error('The Chrome browser operation ledger is unavailable')
  if (method === 'browser.operationStatus') {
    if (typeof params?.operationId !== 'string' || params.operationId.length < 1 || params.operationId.length > 128) {
      throw new Error('A valid operationId is required')
    }
    const record = await ledger.get(params.operationId)
    if (record === undefined) return { found: false, operationId: params.operationId }
    return operationStatusShape(record)
  }
  if (method === 'browser.operationList') {
    let limit = 20
    if (params?.limit !== undefined) {
      if (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 50) {
        throw new Error('limit must be an integer between 1 and 50')
      }
      limit = params.limit
    }
    const records = await ledger.list({ limit: OPERATION_LIST_QUERY_LIMIT })
    const visible = (Array.isArray(records) ? records : []).filter(isTrackedOperationRecord)
    return { operations: visible.slice(0, limit).map(operationSummaryShape) }
  }
  throw new Error('Unsupported Chrome browser operation: ' + String(method))
}

async function readOperationSnapshot() {
  const ledger = await ensureStartupRecovery().catch(() => undefined)
  if (ledger === undefined) {
    return { ledger: undefined, records: [], pending: [] }
  }
  let records = []
  let pending = []
  try {
    const listed = await ledger.list({ limit: OPERATION_LIST_QUERY_LIMIT })
    records = (Array.isArray(listed) ? listed : []).filter(isTrackedOperationRecord)
  } catch (error) {
    recordDiagnostic('ledger-error', { detail: 'list: ' + safeErrorText(error) })
  }
  try {
    const waiting = await ledger.pendingDeliveries()
    pending = (Array.isArray(waiting) ? waiting : []).filter(isTrackedOperationRecord)
  } catch (error) {
    recordDiagnostic('ledger-error', { detail: 'pendingDeliveries: ' + safeErrorText(error) })
  }
  return { ledger, records, pending }
}

async function operationStatusSummary() {
  const { records, pending } = await readOperationSnapshot()
  const active = records.filter(record => record.state === 'queued' || record.state === 'running')
  return {
    transport: transportName(),
    operations: {
      active: active.length,
      pendingDelivery: pending.length,
      total: records.length,
    },
  }
}

async function recoveryStateSnapshot() {
  const connected = activeSession !== undefined
  const { records, pending } = await readOperationSnapshot()
  const active = records
    .filter(record => record.state === 'queued' || record.state === 'running')
    .map(record => ({
      operationId: record.id,
      method: record.method ?? null,
      tabId: Number.isInteger(record.tabId) ? record.tabId : null,
      state: record.state,
      startedAt: record.startedAt,
    }))
  const pendingDelivery = pending.map(record => ({
    operationId: record.id,
    method: record.method ?? null,
    state: record.state,
    attempts: Number.isFinite(record.delivery?.attempts) ? record.delivery.attempts : 0,
    lastError: record.delivery?.lastError,
  }))
  return {
    ok: true,
    connected,
    transport: transportName(),
    active,
    pendingDelivery,
    totalStored: records.length,
    idleWatchdog: await idleWatchdogSnapshot(active.length),
  }
}

// --- Tab operation release and reset ---------------------------------------

function releaseTabOperationEntry(entry, error) {
  clearEntryTimer(entry)
  detachEntryExternalSignal(entry)
  entry.released = true
  if (entry.state !== 'done') {
    try { entry.controller.abort(error) } catch {}
  }
  entry.state = 'done'
  return finishEntryCaller(entry, undefined, error)
}

function releaseTabOperationEntries(tabId, reason, options = {}) {
  const state = tabOperationStates.get(tabId)
  let released = 0
  let aborted = 0
  const releaseErrorFor = entry => {
    if (typeof reason === 'function') {
      const produced = reason(entry)
      if (produced instanceof Error) return produced
    }
    if (reason instanceof Error) return reason
    return operationInterruptedError(String(reason ?? SESSION_ENDED_INTERRUPTED_MESSAGE))
  }
  if (state !== undefined) {
    const preserveActive = state.active !== null
      && typeof options.preserveActiveMethod === 'string'
      && state.active.method === options.preserveActiveMethod
    const entries = []
    if (state.active !== null && !preserveActive) entries.push(state.active)
    for (const entry of state.queue) entries.push(entry)
    state.queue.length = 0
    for (const entry of entries) {
      released += 1
      if (releaseTabOperationEntry(entry, releaseErrorFor(entry))) aborted += 1
    }
    if (!preserveActive) {
      state.released = true
      state.active = null
      if (tabOperationStates.get(tabId) === state) tabOperationStates.delete(tabId)
      activeTabOperations.delete(tabId)
      tabOperationTails.delete(tabId)
      dragTraceByTab.delete(tabId)
    }
  } else {
    activeTabOperations.delete(tabId)
    tabOperationTails.delete(tabId)
    dragTraceByTab.delete(tabId)
  }
  return { released, aborted }
}

function releaseAllTabOperations(reason, options = {}) {
  let released = 0
  let aborted = 0
  for (const tabId of [...tabOperationStates.keys()]) {
    const counts = releaseTabOperationEntries(tabId, reason, options)
    released += counts.released
    aborted += counts.aborted
  }
  return { released, aborted }
}

function releaseTablessOperations(reason) {
  let released = 0
  let aborted = 0
  for (const entry of [...tablessOperationEntries]) {
    tablessOperationEntries.delete(entry)
    released += 1
    const error = reason instanceof Error
      ? reason
      : typeof reason === 'function'
        ? reason(entry)
        : operationInterruptedError(String(reason ?? SESSION_ENDED_INTERRUPTED_MESSAGE))
    if (releaseTabOperationEntry(entry, error instanceof Error ? error : operationInterruptedError())) aborted += 1
  }
  return { released, aborted }
}

function runBoundedPromise(promise, ms, label) {
  if (!isReliabilityTimerAvailable()) return Promise.resolve(promise)
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(String(label) + ' timed out after ' + String(ms) + ' ms'))
    }, Math.max(1, ms))
    Promise.resolve(promise).then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

async function detachDebuggerTargetForTab(tabId, options = {}) {
  const target = activeDebuggerTargets.get(tabId)
  if (target === undefined) return { debuggerDetached: false, warnings: [] }
  activeDebuggerTargets.delete(tabId)
  browserDialogs.delete(tabId)
  const warnings = []
  try {
    if (typeof chrome === 'undefined' || chrome?.debugger?.detach === undefined) {
      return { debuggerDetached: false, warnings }
    }
    await runBoundedPromise(chrome.debugger.detach(target), TAB_RESET_DETACH_TIMEOUT_MS, 'Chrome debugger detach')
    return { debuggerDetached: true, warnings }
  } catch (error) {
    warnings.push('Could not detach debugger for tab ' + String(tabId) + ': ' + safeErrorText(error))
    return { debuggerDetached: false, warnings }
  }
}

async function resetTab(tabIdValue) {
  const tabId = requireTabId(tabIdValue)
  const { released, aborted } = releaseTabOperationEntries(
    tabId,
    operationInterruptedError(RESET_INTERRUPTED_MESSAGE),
    { event: 'tab-reset', detail: 'tab ' + tabId },
  )
  const { debuggerDetached, warnings } = await detachDebuggerTargetForTab(tabId)
  browserDialogs.delete(tabId)
  captureSessions.delete(tabId)
  clearTabFrameState(tabId)
  dragTraceByTab.delete(tabId)
  activeTabOperations.delete(tabId)
  tabOperationTails.delete(tabId)
  recordDiagnostic('tab-reset', {
    detail: 'tab ' + tabId + ': released ' + released + ', aborted ' + aborted + ', detached ' + String(debuggerDetached),
  })
  return { tabId, released, aborted, debuggerDetached, warnings }
}

// --- Result delivery outbox ------------------------------------------------

function cancelOutboxRetryTimer(id) {
  const timer = outboxRetryTimers.get(id)
  if (timer !== undefined) {
    stopReliabilityTimer(timer)
    outboxRetryTimers.delete(id)
  }
}

function scheduleOutboxRetryTimer(id, delayMs) {
  cancelOutboxRetryTimer(id)
  const timer = startReliabilityTimer(() => {
    outboxRetryTimers.delete(id)
    requestOutboxDelivery(id)
  }, delayMs)
  if (timer !== undefined) outboxRetryTimers.set(id, timer)
}

function pauseOutboxForSession() {
  for (const timer of outboxRetryTimers.values()) stopReliabilityTimer(timer)
  outboxRetryTimers.clear()
  rejectAllWebSocketResultWaiters(new Error('Chrome browser session ended'))
}

async function clearOutboxAndLedger() {
  for (const timer of outboxRetryTimers.values()) stopReliabilityTimer(timer)
  outboxRetryTimers.clear()
  rejectAllWebSocketResultWaiters(new Error('Chrome browser session ended'))
  const ledger = operationLedger ?? await ensureLedger().catch(() => undefined)
  if (ledger !== undefined) {
    try {
      await ledger.clear()
    } catch (error) {
      recordDiagnostic('ledger-error', { detail: 'clear: ' + safeErrorText(error) })
    }
  }
  await clearOutboxAlarm()
  startupRecoveryTask = undefined
  recordDiagnostic('ledger-cleared', { detail: 'explicit disconnect' })
}

async function ensureOutboxAlarm() {
  try {
    if (typeof chrome === 'undefined' || chrome?.alarms?.get === undefined || chrome?.alarms?.create === undefined) return
    if (await chrome.alarms.get(OUTBOX_ALARM) === undefined) {
      await chrome.alarms.create(OUTBOX_ALARM, { periodInMinutes: OUTBOX_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // Outbox retry timers still work while the worker stays alive.
  }
}

async function clearOutboxAlarm() {
  try {
    if (typeof chrome === 'undefined' || chrome?.alarms?.clear === undefined) return
    await chrome.alarms.clear(OUTBOX_ALARM)
  } catch {
    // best effort
  }
}

function registerWebSocketResultWaiter(id, timeoutMs) {
  let waiter
  let timer
  const cleanup = () => {
    stopReliabilityTimer(timer)
    const waiters = wsResultWaiters.get(id)
    if (waiters !== undefined) {
      waiters.delete(waiter)
      if (waiters.size === 0 && wsResultWaiters.get(id) === waiters) wsResultWaiters.delete(id)
    }
  }
  const promise = new Promise((resolve, reject) => {
    waiter = {
      resolve(value) { cleanup(); resolve(value) },
      reject(error) { cleanup(); reject(error) },
    }
    const waiters = wsResultWaiters.get(id) ?? new Set()
    waiters.add(waiter)
    wsResultWaiters.set(id, waiters)
    timer = startReliabilityTimer(() => {
      waiter.reject(new Error('WebSocket result acknowledgement timed out after ' + String(timeoutMs) + ' ms'))
    }, timeoutMs)
  })
  promise.catch(() => {})
  return {
    promise,
    cancel() { waiter.reject(new Error('WebSocket result wait cancelled')) },
  }
}

function resolveWebSocketResultAccepted(id) {
  const waiters = wsResultWaiters.get(id)
  if (waiters === undefined) return
  for (const waiter of [...waiters]) waiter.resolve({ accepted: true })
}

function rejectAllWebSocketResultWaiters(error) {
  for (const waiters of [...wsResultWaiters.values()]) {
    for (const waiter of [...waiters]) waiter.reject(error)
  }
  wsResultWaiters.clear()
}

async function deliverResultOverWebSocket(session, id, payload) {
  if (!wsReady || wsPeer === undefined || activeSession?.sessionToken !== session.sessionToken) {
    throw new Error('WebSocket transport is not ready')
  }
  const waiter = registerWebSocketResultWaiter(id, WS_RESULT_ACK_TIMEOUT_MS)
  const frame = payload.ok
    ? { type: 'result', id, ok: true, result: payload.result }
    : { type: 'result', id, ok: false, error: payload.error }
  const sent = wsPeer.sendJson(frame)
  if (!sent) {
    waiter.cancel()
    throw new Error('WebSocket result send failed')
  }
  await waiter.promise
}

async function deliverOperationResult(id) {
  const session = activeSession
  if (session === undefined) return
  const ledger = await ensureStartupRecovery().catch(() => undefined)
  if (ledger === undefined) return
  const record = await ledger.get(id).catch(error => {
    recordDiagnostic('ledger-error', { operationId: id, detail: 'get: ' + safeErrorText(error) })
    return undefined
  })
  if (record === undefined) return
  const delivery = isRecord(record.delivery) ? record.delivery : { state: 'pending', attempts: 0 }
  if (delivery.state === 'delivered' || record.resultDropped === true) return
  if (!['completed', 'failed', 'interrupted', 'cancelled'].includes(record.state)) return
  const payload = { sessionToken: session.sessionToken, id, ok: record.state === 'completed' }
  if (payload.ok) payload.result = record.result
  else payload.error = { message: record.error?.message ?? 'Chrome browser operation did not complete' }
  const timeoutMs = deliveryTimeoutMs(record)
  let lastError
  let deliveredVia
  if (wsReady && wsPeer !== undefined && activeSession?.sessionToken === session.sessionToken) {
    recordDiagnostic('delivery-attempt', { operationId: id, method: record.method, detail: 'websocket' })
    try {
      await deliverResultOverWebSocket(session, id, payload)
      deliveredVia = 'websocket'
    } catch (error) {
      lastError = error
      recordDiagnostic('delivery-failure', { operationId: id, method: record.method, detail: 'websocket: ' + safeErrorText(error) })
    }
  }
  if (deliveredVia === undefined && activeSession?.sessionToken === session.sessionToken) {
    recordDiagnostic('delivery-attempt', { operationId: id, method: record.method, detail: 'http' })
    try {
      await postJson(session.origin, RESPONSE_PATH, payload, sessionSignalFor(session), timeoutMs)
      deliveredVia = 'http'
    } catch (error) {
      if (activeSession?.sessionToken !== session.sessionToken) {
        recordDiagnostic('delivery-interrupted', { operationId: id, method: record.method, detail: safeErrorText(error) })
        return
      }
      lastError = error
      recordDiagnostic('delivery-failure', { operationId: id, method: record.method, detail: 'http: ' + safeErrorText(error) })
    }
  }
  if (deliveredVia !== undefined) {
    const deliveredAt = Date.now()
    await updateOperationRecord(ledger, id, current => {
      const previous = isRecord(current.delivery) ? current.delivery : { attempts: 0 }
      return {
        ...current,
        delivery: {
          ...previous,
          state: 'delivered',
          attempts: (Number.isFinite(previous.attempts) ? previous.attempts : 0) + 1,
          lastAttemptAt: deliveredAt,
          deliveredAt,
          via: deliveredVia,
          nextAttemptAt: undefined,
          lastError: undefined,
        },
      }
    })
    recordDiagnostic('delivery-success', { operationId: id, method: record.method, detail: deliveredVia })
    return
  }
  if (activeSession?.sessionToken !== session.sessionToken) return
  if (lastError === undefined) lastError = new Error('Result delivery failed')
  const failedAt = Date.now()
  let scheduled
  await updateOperationRecord(ledger, id, current => {
    const previous = isRecord(current.delivery) ? current.delivery : { attempts: 0 }
    const attemptsBefore = Number.isFinite(previous.attempts) ? previous.attempts : 0
    const attempts = attemptsBefore + 1
    const delay = outboxRetryDelayMs(attemptsBefore)
    scheduled = { attempts, delay, nextAttemptAt: failedAt + delay }
    return {
      ...current,
      delivery: {
        ...previous,
        state: 'pending',
        attempts,
        lastAttemptAt: failedAt,
        nextAttemptAt: failedAt + delay,
        lastError: safeErrorText(lastError, 500),
      },
    }
  })
  if (scheduled === undefined) {
    const delay = outboxRetryDelayMs(0)
    scheduled = { attempts: 1, delay, nextAttemptAt: failedAt + delay }
  }
  scheduleOutboxRetryTimer(id, scheduled.delay)
  void ensureOutboxAlarm()
  recordDiagnostic('outbox-retry', {
    operationId: id,
    method: record.method,
    detail: 'attempt ' + String(scheduled.attempts) + ' failed; retry in ' + String(scheduled.delay) + ' ms',
  })
}

function runOutboxFor(id) {
  const existing = outboxInFlight.get(id)
  if (existing !== undefined) return existing
  const task = deliverOperationResult(id).catch(error => {
    recordDiagnostic('delivery-error', { operationId: id, detail: safeErrorText(error) })
  }).finally(() => {
    if (outboxInFlight.get(id) === task) outboxInFlight.delete(id)
  })
  outboxInFlight.set(id, task)
  return task
}

function requestOutboxDelivery(id) {
  cancelOutboxRetryTimer(id)
  void runOutboxFor(id)
}

async function kickOutbox({ reason = 'manual', immediate = false, onlyDue = false } = {}) {
  const ledger = await ensureStartupRecovery().catch(() => undefined)
  if (ledger === undefined) return 0
  let pending
  try {
    pending = await ledger.pendingDeliveries()
  } catch (error) {
    recordDiagnostic('outbox-error', { detail: 'pendingDeliveries: ' + safeErrorText(error) })
    return 0
  }
  const list = (Array.isArray(pending) ? pending : []).filter(record => record && typeof record.id === 'string')
  const now = Date.now()
  for (const record of list) {
    if (immediate) {
      cancelOutboxRetryTimer(record.id)
      if (!outboxInFlight.has(record.id)) requestOutboxDelivery(record.id)
    } else if (onlyDue) {
      const nextAttemptAt = record.delivery?.nextAttemptAt
      if (Number.isFinite(nextAttemptAt) && nextAttemptAt > now) {
        scheduleOutboxRetryTimer(record.id, nextAttemptAt - now)
      } else if (!outboxInFlight.has(record.id)) {
        requestOutboxDelivery(record.id)
      }
    } else {
      cancelOutboxRetryTimer(record.id)
      if (!outboxInFlight.has(record.id)) requestOutboxDelivery(record.id)
    }
  }
  if (list.length > 0 && activeSession !== undefined) void ensureOutboxAlarm()
  recordDiagnostic('outbox-kick', { detail: reason + ': ' + String(list.length) + ' pending' })
  return list.length
}

async function ensureDuplicateDelivery(id) {
  const ledger = await ensureStartupRecovery().catch(() => undefined)
  if (ledger === undefined) return
  const record = await ledger.get(id).catch(() => undefined)
  if (record === undefined) return
  if (record.state === 'completed' || record.state === 'failed' || record.state === 'interrupted') {
    const delivery = isRecord(record.delivery) ? record.delivery : {}
    if (delivery.state !== 'delivered' && record.resultDropped !== true) requestOutboxDelivery(id)
  }
}

// --- Command acknowledgement and WebSocket transport ------------------------

function acknowledgeIncomingCommand(id, transport) {
  if (typeof id !== 'string' || id === '') return
  if (transport === 'websocket' && wsReady && wsPeer !== undefined) {
    let sent = false
    try { sent = wsPeer.sendJson({ type: 'ack', ids: [id] }) } catch { sent = false }
    if (sent) {
      pendingAcks.delete(id)
      recordDiagnostic('ack', { operationId: id, detail: 'websocket' })
      return
    }
  }
  pendingAcks.add(id)
  if (pendingAcks.size > MAX_PENDING_ACKS * 2) {
    pendingAcks.delete(pendingAcks.values().next().value)
  }
  recordDiagnostic('ack', { operationId: id, detail: transport === 'websocket' ? 'websocket-pending' : 'poll' })
}

function takePendingAcks() {
  if (pendingAcks.size === 0) return []
  return [...pendingAcks].slice(0, MAX_PENDING_ACKS)
}

function confirmPendingAcks(ids) {
  for (const id of ids) pendingAcks.delete(id)
}

function flushPendingAcks() {
  if (!wsReady || wsPeer === undefined || pendingAcks.size === 0) return
  while (pendingAcks.size > 0) {
    const batch = takePendingAcks()
    if (batch.length === 0) break
    let sent = false
    try { sent = wsPeer.sendJson({ type: 'ack', ids: batch }) } catch { sent = false }
    if (!sent) break
    confirmPendingAcks(batch)
    for (const id of batch) recordDiagnostic('ack', { operationId: id, detail: 'websocket' })
  }
}

function webSocketFeatureAvailable(session) {
  return session !== undefined
    && Array.isArray(session.features)
    && session.features.includes('websocket')
    && typeof globalThis.WebSocket === 'function'
}

function clearWsReconnectTimer() {
  if (wsReconnectTimer !== undefined) {
    stopReliabilityTimer(wsReconnectTimer)
    wsReconnectTimer = undefined
  }
}

function handleWebSocketClosed(generation, session, token, info = {}) {
  if (generation !== wsGeneration) return
  if (wsClosedGeneration === generation) return
  wsClosedGeneration = generation
  const wasReady = wsReady === true || info.wasReady === true
  wsConnecting = false
  wsReady = false
  wsPeer = undefined
  wsSessionToken = undefined
  rejectAllWebSocketResultWaiters(new Error('WebSocket connection closed'))
  recordDiagnostic('ws-close', {
    detail: (info.reason ? safeErrorText(info.reason) : 'closed') + (wasReady ? ' (authenticated)' : ' (before ready)'),
  })
  if (wasReady) recordDiagnostic('ws-disconnect', { detail: 'falling back to polling' })
  if (activeSession === undefined || activeSession.sessionToken !== token) {
    setTransportMode('none')
    return
  }
  setTransportMode('poll')
  startPollLoop(activeSession)
  if (webSocketFeatureAvailable(activeSession) && activeSession.sessionToken === token) {
    const delayMs = WS_RECONNECT_BACKOFF_MS[Math.min(wsReconnectAttempt, WS_RECONNECT_BACKOFF_MS.length - 1)]
    wsReconnectAttempt += 1
    clearWsReconnectTimer()
    wsReconnectTimer = startReliabilityTimer(() => {
      wsReconnectTimer = undefined
      if (activeSession !== undefined && activeSession.sessionToken === token) {
        maybeStartWebSocket(activeSession, { immediate: true })
      }
    }, delayMs)
  }
}

function handleWebSocketFrame(frame, session) {
  if (!isRecord(frame) || typeof frame.type !== 'string') return
  if (frame.type === 'command') {
    const command = frame.command
    void receiveBrowserCommand(session, command, { transport: 'websocket' }).catch(error => {
      recordDiagnostic('command-error', {
        operationId: isRecord(command) && typeof command.id === 'string' ? command.id : undefined,
        method: isRecord(command) && typeof command.method === 'string' ? command.method : undefined,
        detail: safeErrorText(error),
      })
    })
    return
  }
  if (frame.type === 'cancel') {
    handleCancelledCommandIds(Array.isArray(frame.ids) ? frame.ids : [], 'websocket')
    return
  }
  if (frame.type === 'result-accepted') {
    if (typeof frame.id === 'string') resolveWebSocketResultAccepted(frame.id)
    return
  }
  if (frame.type === 'error') {
    recordDiagnostic('ws-error', { detail: typeof frame.error === 'string' ? frame.error : 'WebSocket error frame' })
  }
}

function maybeStartWebSocket(session, options = {}) {
  if (session === undefined || activeSession === undefined || activeSession.sessionToken !== session.sessionToken) return
  if (!webSocketFeatureAvailable(session)) return
  if (wsReady || wsConnecting) return
  if (wsReconnectTimer !== undefined && options.immediate !== true) return
  clearWsReconnectTimer()
  if (typeof connectExtensionSocket !== 'function') return
  const generation = ++wsGeneration
  const token = session.sessionToken
  wsSessionToken = token
  wsConnecting = true
  let task
  try {
    task = connectExtensionSocket({
      origin: session.origin,
      sessionToken: token,
      WebSocketImpl: globalThis.WebSocket,
      timeoutMs: 15_000,
      heartbeatMs: 20_000,
      onMessage: frame => {
        if (generation !== wsGeneration || activeSession?.sessionToken !== token) return
        handleWebSocketFrame(frame, session)
      },
      onClose: info => {
        handleWebSocketClosed(generation, session, token, info)
      },
    })
  } catch (error) {
    wsConnecting = false
    handleWebSocketClosed(generation, session, token, { code: 0, reason: safeErrorText(error), wasReady: false })
    return
  }
  Promise.resolve(task).then(peer => {
    if (generation !== wsGeneration || activeSession?.sessionToken !== token) {
      try { peer?.close?.(1000, 'stale') } catch {}
      return
    }
    wsConnecting = false
    wsPeer = peer
    wsReady = true
    wsReconnectAttempt = 0
    recordDiagnostic('ws-connect', { detail: 'authenticated' })
    stopPollLoop('WebSocket transport active')
    setTransportMode('websocket')
    flushPendingAcks()
    void kickOutbox({ reason: 'websocket-ready' })
  }, error => {
    wsConnecting = false
    handleWebSocketClosed(generation, session, token, { code: 0, reason: safeErrorText(error), wasReady: false })
  })
}

function stopWebSocketTransport(reason = 'session-ended') {
  const hadActivity = wsPeer !== undefined || wsReady || wsConnecting || wsReconnectTimer !== undefined
  wsGeneration += 1
  wsReconnectAttempt = 0
  clearWsReconnectTimer()
  const peer = wsPeer
  wsPeer = undefined
  wsReady = false
  wsConnecting = false
  wsSessionToken = undefined
  rejectAllWebSocketResultWaiters(new Error('WebSocket transport stopped'))
  if (peer !== undefined) {
    try { peer.close?.(1000, 'transport stopped') } catch {}
  }
  setTransportMode('none')
  if (hadActivity) recordDiagnostic('ws-close', { detail: 'stopped: ' + reason })
}

async function postJson(origin, path, payload, sessionSignal, timeoutMs = 10_000) {
  const controller = new AbortController()
  const abortFromSession = () => controller.abort(sessionSignal.reason)
  if (sessionSignal?.aborted) abortFromSession()
  else sessionSignal?.addEventListener('abort', abortFromSession, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('Local DSH request timed out')), timeoutMs)
  try {
    const response = await fetch(new URL(path, origin), {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    const value = await response.json().catch(() => null)
    if (!response.ok) {
      const error = new Error(typeof value?.error === 'string' ? value.error : 'Local DSH request failed')
      error.status = response.status
      throw error
    }
    return value
  } finally {
    clearTimeout(timer)
    sessionSignal?.removeEventListener('abort', abortFromSession)
  }
}

/** Exchange the saved pairing code for a short-lived token without a page tab. */
async function requestPairTokenFromWorker(origin, pairingCode) {
  const result = await postJson(origin, AUTHORIZE_PATH, { pairingCode })
  if (!isRecord(result) || result.protocol !== 1 || typeof result.pairToken !== 'string') {
    throw new Error('DSH Web returned an invalid pairing response')
  }
  return result.pairToken
}

async function pairWithDsh(origin, pairingCode) {
  // Reconnecting after an unexpected session loss must keep the operation
  // ledger and its pending result deliveries; an explicit disconnect clears it.
  await disconnect({ preserveLedger: activeSession === undefined })
  const pairToken = await requestPairTokenFromWorker(origin, pairingCode)
  const result = await postJson(origin, CONNECT_PATH, { pairToken })
  if (!isRecord(result) || result.protocol !== 1 || typeof result.sessionToken !== 'string') {
    throw new Error('DSH Web returned an invalid browser session')
  }
  const features = Array.isArray(result.features) ? result.features.filter(feature => typeof feature === 'string') : []
  activeSession = { origin, sessionToken: result.sessionToken, features }
  await chrome.storage.session.set({ [SESSION_KEY]: activeSession })
  stopReconnect()
  startKeepalive()
  startPollLoop(activeSession)
  setTransportMode('poll')
  maybeStartWebSocket(activeSession)
  void kickOutbox({ reason: 'paired' })
}

/** Create the heartbeat alarm once; alarms persist and wake a suspended service worker. */
async function ensureKeepalive() {
  if (activeSession === undefined) return
  try {
    if (await chrome.alarms.get(KEEPALIVE_ALARM) === undefined) {
      if (activeSession === undefined) return
      await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // Keep-alive is best-effort; pairing still works while the worker stays resident.
  }
}

/** Reset the MV3 idle timer on an interval and schedule the wake-up heartbeat alarm. */
function startKeepalive() {
  if (activeSession === undefined || keepaliveInterval !== undefined) return
  void ensureKeepalive()
  keepaliveInterval = setInterval(() => {
    chrome.runtime.getPlatformInfo().catch(() => {})
  }, KEEPALIVE_INTERVAL_MS)
}

function stopKeepalive() {
  if (keepaliveInterval !== undefined) clearInterval(keepaliveInterval)
  keepaliveInterval = undefined
  void chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {})
}

function startPollLoop(session) {
  if (pollTask !== undefined && activeSession?.sessionToken === session.sessionToken) return
  pollController?.abort(new Error('Replacing Chrome browser poll loop'))
  const controller = new AbortController()
  pollController = controller
  const task = pollLoop(session, controller.signal).finally(() => {
    if (pollController === controller) pollController = undefined
    if (pollTask === task) pollTask = undefined
    if (activeSession?.sessionToken === session.sessionToken && !controller.signal.aborted) {
      void clearSession(session)
    }
  })
  pollTask = task
}

function stopPollLoop(reason = 'Polling stopped') {
  const controller = pollController
  pollController = undefined
  pollTask = undefined
  if (controller !== undefined) controller.abort(new Error(reason))
}

let inFlightCommands = 0
const commandSlotWaiters = []

function acquireCommandSlot() {
  if (inFlightCommands < MAX_IN_FLIGHT_COMMANDS) {
    inFlightCommands += 1
    return Promise.resolve()
  }
  return new Promise(resolve => commandSlotWaiters.push(resolve))
}

function releaseCommandSlot() {
  inFlightCommands -= 1
  const next = commandSlotWaiters.shift()
  if (next !== undefined) {
    inFlightCommands += 1
    next()
  }
}

async function pollLoop(session, signal) {
  // A few long-poll workers (bounded by Chrome's per-host connection limit) each
  // receive batches of queued commands; the semaphore caps concurrent execution
  // at MAX_IN_FLIGHT_COMMANDS so different tabs are driven in parallel without
  // drowning the browser.
  const workers = []
  for (let i = 0; i < MAX_POLL_WORKERS; i++) workers.push(pollWorker(session, signal))
  await Promise.allSettled(workers)
}

async function pollWorker(session, signal) {
  let failures = 0
  while (!signal.aborted && activeSession?.sessionToken === session.sessionToken) {
    const acknowledgementIds = takePendingAcks()
    try {
      const value = await postJson(
        session.origin,
        POLL_PATH,
        {
          sessionToken: session.sessionToken,
          protocol: 2,
          ...(acknowledgementIds.length > 0 ? { acknowledged: acknowledgementIds } : {}),
        },
        signal,
        POLL_TIMEOUT_MS,
      )
      failures = 0
      if (acknowledgementIds.length > 0) confirmPendingAcks(acknowledgementIds)
      handleCancelledCommandIds(Array.isArray(value?.cancelled) ? value.cancelled : [], 'poll')
      const commands = Array.isArray(value?.commands)
        ? value.commands
        : value?.command == null ? [] : [value.command]
      for (const command of commands) {
        // Dispatch without blocking this worker. receiveBrowserCommand acks,
        // dedupes, takes a slot when needed, executes, and schedules delivery.
        void receiveBrowserCommand(session, command, { transport: 'poll' }).catch(error => {
          recordDiagnostic('command-error', {
            operationId: isRecord(command) && typeof command.id === 'string' ? command.id : undefined,
            method: isRecord(command) && typeof command.method === 'string' ? command.method : undefined,
            detail: safeErrorText(error),
          })
        })
      }
    } catch (error) {
      if (signal.aborted || activeSession?.sessionToken !== session.sessionToken) break
      if (error?.status === 401 || error?.status === 403) {
        await clearSession(session)
        break
      }
      failures += 1
      if (failures >= 5) {
        await clearSession(session)
        break
      }
      try {
        await delay(Math.min(1000 * failures, 5000), signal)
      } catch {
        break
      }
    }
  }
}

function completeIncomingCommand(id, method) {
  commandRegistry.set(id, { state: 'done', method, at: Date.now() })
  completedCommandIds.add(id)
  if (completedCommandIds.size > 512) completedCommandIds.delete(completedCommandIds.values().next().value)
  cancelledCommandIds.delete(id)
  if (commandRegistry.size > 1024) {
    for (const [key, value] of commandRegistry) {
      if (value.state === 'done') { commandRegistry.delete(key); break }
    }
  }
}

function handleCancelledCommandIds(ids, source = 'poll') {
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || id === '') continue
    if (completedCommandIds.has(id)) continue
    const controller = commandControllers.get(id)
    if (controller !== undefined) {
      try { controller.abort(operationCancelledError()) } catch {}
    } else {
      cancelledCommandIds.add(id)
      if (cancelledCommandIds.size > 512) cancelledCommandIds.delete(cancelledCommandIds.values().next().value)
    }
    recordDiagnostic('cancel-received', { operationId: id, detail: source })
  }
}

async function reportInvalidBrowserCommand(session, command, transport) {
  const id = isRecord(command) && typeof command.id === 'string' ? command.id : 'invalid'
  const error = { message: 'DSH sent an invalid browser command' }
  if (transport === 'websocket' && wsReady && wsPeer !== undefined) {
    try {
      if (wsPeer.sendJson({ type: 'result', id, ok: false, error })) return
    } catch {}
  }
  try {
    await postJson(session.origin, RESPONSE_PATH, {
      sessionToken: session.sessionToken,
      id,
      ok: false,
      error,
    }, sessionSignalFor(session), DELIVERY_TIMEOUT_MS)
  } catch {
    // Best effort: an invalid command cannot be stored in the ledger.
  }
}

function classifyBrowserOperationFailure(error, commandSignal) {
  const code = error?.code ?? commandSignal?.reason?.code
  if (code === 'operation-cancelled') return 'cancelled'
  if (code === 'operation-timeout' || code === 'debugger-command-timeout' || code === 'operation-interrupted') {
    return 'interrupted'
  }
  if (commandSignal?.aborted) {
    const reasonCode = commandSignal.reason?.code
    if (reasonCode === 'operation-cancelled') return 'cancelled'
    if (reasonCode === 'operation-interrupted') return 'interrupted'
  }
  return 'failed'
}

async function markBrowserOperationCancelled(ledger, id, method) {
  if (ledger === undefined) return
  const at = Date.now()
  await updateOperationRecord(ledger, id, record => operationStageRecord(record, 'cancelled', {
    state: 'cancelled',
    error: { message: CANCELLED_BY_DSH_MESSAGE },
    completedAt: at,
    resultDropped: true,
    delivery: {
      ...(isRecord(record.delivery) ? record.delivery : { attempts: 0 }),
      state: 'unavailable',
      nextAttemptAt: undefined,
    },
  }, at))
  recordDiagnostic('execute-error', {
    operationId: id,
    method,
    detail: 'cancelled before execution',
  })
}

async function markBrowserOperationInterrupted(ledger, id, method, error) {
  if (ledger === undefined) return
  const at = Date.now()
  const message = error instanceof Error ? error.message : String(error)
  await updateOperationRecord(ledger, id, record => operationStageRecord(record, 'interrupted', {
    state: 'interrupted',
    error: { message },
    completedAt: at,
    delivery: {
      ...(isRecord(record.delivery) ? record.delivery : { attempts: 0 }),
      state: 'pending',
      nextAttemptAt: undefined,
    },
  }, at))
  recordDiagnostic('execute-error', { operationId: id, method, detail: 'interrupted before execution: ' + safeErrorText(error) })
  requestOutboxDelivery(id)
}

async function receiveBrowserCommand(session, command, options = {}) {
  const transport = options.transport === 'websocket' ? 'websocket' : 'poll'
  noteCommandActivity()
  // Ack on receipt: over WS immediately, or in the next poll body.
  if (isRecord(command) && typeof command.id === 'string') acknowledgeIncomingCommand(command.id, transport)
  if (!isRecord(command) || typeof command.id !== 'string' || typeof command.method !== 'string'
    || !isRecord(command.params ?? {})) {
    await reportInvalidBrowserCommand(session, command, transport)
    return
  }
  const id = command.id
  const method = command.method
  // Dedupe duplicates already seen in this worker (and terminal ids from the
  // previous worker before the ledger record is read).
  if (commandRegistry.has(id) || completedCommandIds.has(id)) {
    recordDiagnostic('duplicate-skipped', { operationId: id, method, detail: transport })
    await ensureDuplicateDelivery(id)
    return
  }
  commandRegistry.set(id, { state: 'received', method, at: Date.now() })
  try {
    let ledger = await ensureStartupRecovery().catch(() => undefined)
    if (ledger === undefined) ledger = await ensureLedger().catch(() => undefined)
    if (ledger !== undefined) {
      const existing = await ledger.get(id).catch(error => {
        recordDiagnostic('ledger-error', { operationId: id, detail: 'get: ' + safeErrorText(error) })
        return undefined
      })
      if (existing !== undefined) {
        completeIncomingCommand(id, method)
        recordDiagnostic('duplicate-skipped', { operationId: id, method, detail: 'ledger-' + transport })
        await ensureDuplicateDelivery(id)
        return
      }
      const tabId = Number.isSafeInteger(command.params?.tabId) ? command.params.tabId : undefined
      const timeoutMs = Number.isFinite(command.timeoutMs) && command.timeoutMs > 0 ? command.timeoutMs : undefined
      await ledger.create({ id, method, tabId, timeoutMs }).catch(error => {
        recordDiagnostic('ledger-error', { operationId: id, detail: 'create: ' + safeErrorText(error) })
      })
    }
    recordDiagnostic('command-received', { operationId: id, method, detail: transport + (ledger === undefined ? ' (memory only)' : '') })

    if (cancelledCommandIds.delete(id)) {
      await markBrowserOperationCancelled(ledger, id, method)
      completeIncomingCommand(id, method)
      return
    }
    const sessionSignal = sessionSignalFor(session)
    if (sessionSignal.aborted) {
      const reason = sessionSignal.reason instanceof Error ? sessionSignal.reason : operationInterruptedError()
      await markBrowserOperationInterrupted(ledger, id, method, reason)
      completeIncomingCommand(id, method)
      return
    }

    // Dialog control and recovery commands bypass the 32-command semaphore.
    const bypassSlot = isQueueBypassCommand(method)
    let slotHeld = false
    if (!bypassSlot) {
      await acquireCommandSlot()
      slotHeld = true
    }
    if (cancelledCommandIds.delete(id)) {
      if (slotHeld) { releaseCommandSlot(); slotHeld = false }
      await markBrowserOperationCancelled(ledger, id, method)
      completeIncomingCommand(id, method)
      return
    }
    if (sessionSignal.aborted) {
      if (slotHeld) { releaseCommandSlot(); slotHeld = false }
      const reason = sessionSignal.reason instanceof Error ? sessionSignal.reason : operationInterruptedError()
      await markBrowserOperationInterrupted(ledger, id, method, reason)
      completeIncomingCommand(id, method)
      return
    }

    const commandController = new AbortController()
    commandControllers.set(id, commandController)
    const abortFromSession = () => {
      const reason = sessionSignal.reason instanceof Error ? sessionSignal.reason : operationInterruptedError()
      try { commandController.abort(reason) } catch {}
    }
    sessionSignal.addEventListener('abort', abortFromSession, { once: true })
    try {
      await handleBrowserRequest(session, command, sessionSignal, commandController.signal, { transport, ledger })
    } catch (error) {
      recordDiagnostic('command-error', { operationId: id, method, detail: safeErrorText(error) })
    } finally {
      sessionSignal.removeEventListener('abort', abortFromSession)
      if (commandControllers.get(id) === commandController) commandControllers.delete(id)
      if (slotHeld) releaseCommandSlot()
      completeIncomingCommand(id, method)
    }
  } catch (error) {
    recordDiagnostic('command-error', { operationId: id, method, detail: safeErrorText(error) })
    completeIncomingCommand(id, method)
  }
}

async function handleBrowserRequest(session, command, signal, commandSignal, meta = {}) {
  if (!isRecord(command) || typeof command.id !== 'string' || typeof command.method !== 'string'
    || !isRecord(command.params ?? {})) {
    await reportInvalidBrowserCommand(session, command, meta.transport)
    return
  }
  const id = command.id
  const method = command.method
  const dragTabId = method === 'page.drag' && Number.isSafeInteger(command.params?.tabId)
    ? command.params.tabId
    : undefined
  const dragTraceId = dragTabId === undefined ? undefined : id
  if (dragTraceId !== undefined) {
    dragTraceByTab.set(dragTabId, dragTraceId)
    logDragTrace(dragTraceId, 'command-received')
  }
  let ledger = meta.ledger
  if (ledger === undefined) {
    ledger = await ensureStartupRecovery().catch(() => undefined)
    if (ledger === undefined) ledger = await ensureLedger().catch(() => undefined)
  }
  if (ledger === undefined) {
    // The durable ledger could not be opened: keep the legacy direct path.
    try {
      if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-start')
      const result = await executeBrowserOperation(method, command.params ?? {}, commandSignal, {
        operationId: id,
        timeoutMs: command.timeoutMs,
      })
      if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-finished')
      await postJson(session.origin, RESPONSE_PATH, {
        sessionToken: session.sessionToken,
        id,
        ok: true,
        result,
      }, signal, responseTimeoutMs(method, result))
    } catch (error) {
      if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-or-response-error', {
        error: String(error instanceof Error ? error.message : error).slice(0, 200),
      })
      await postJson(session.origin, RESPONSE_PATH, {
        sessionToken: session.sessionToken,
        id,
        ok: false,
        error: { message: error instanceof Error ? error.message : String(error) },
      }, signal).catch(() => {})
    } finally {
      if (dragTraceId !== undefined) {
        if (dragTraceByTab.get(dragTabId) === dragTraceId) dragTraceByTab.delete(dragTabId)
        logDragTrace(dragTraceId, 'command-finished')
      }
    }
    return
  }
  await ledger.create({
    id,
    method,
    tabId: Number.isSafeInteger(command.params?.tabId) ? command.params.tabId : undefined,
    timeoutMs: Number.isFinite(command.timeoutMs) && command.timeoutMs > 0 ? command.timeoutMs : undefined,
  }).catch(() => {})
  const startedAt = Date.now()
  await updateOperationRecord(ledger, id, record => operationStageRecord(record, 'running', {
    state: 'running',
    startedAt: record.startedAt ?? startedAt,
    error: undefined,
    completedAt: undefined,
  }, startedAt))
  recordDiagnostic('execute-start', { operationId: id, method })
  let result
  let failure
  try {
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-start')
    result = await executeBrowserOperation(method, command.params ?? {}, commandSignal, {
      operationId: id,
      timeoutMs: command.timeoutMs,
      transport: meta.transport,
    })
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-finished')
  } catch (error) {
    failure = error
    if (dragTraceId !== undefined) logDragTrace(dragTraceId, 'operation-or-response-error', {
      error: String(error instanceof Error ? error.message : error).slice(0, 200),
    })
  }
  try {
    if (failure === undefined) {
      const completedAt = Date.now()
      await updateOperationRecord(ledger, id, record => operationStageRecord(record, 'completed', {
        state: 'completed',
        result,
        error: undefined,
        completedAt,
        delivery: {
          ...(isRecord(record.delivery) ? record.delivery : { attempts: 0 }),
          state: 'pending',
          nextAttemptAt: undefined,
          lastError: undefined,
        },
      }, completedAt))
      recordDiagnostic('execute-finish', { operationId: id, method })
      // Delivery happens in the outbox, so a slow DSH response never turns a
      // completed action into a failed one.
      requestOutboxDelivery(id)
    } else {
      const completedAt = Date.now()
      const classification = classifyBrowserOperationFailure(failure, commandSignal)
      const message = failure instanceof Error ? failure.message : String(failure)
      if (classification === 'cancelled') {
        await updateOperationRecord(ledger, id, record => operationStageRecord(record, 'cancelled', {
          state: 'cancelled',
          error: { message },
          completedAt,
          resultDropped: true,
          delivery: {
            ...(isRecord(record.delivery) ? record.delivery : { attempts: 0 }),
            state: 'unavailable',
            nextAttemptAt: undefined,
          },
        }, completedAt))
        recordDiagnostic('execute-error', { operationId: id, method, detail: 'cancelled: ' + safeErrorText(failure) })
      } else {
        const state = classification === 'interrupted' ? 'interrupted' : 'failed'
        await updateOperationRecord(ledger, id, record => operationStageRecord(record, state, {
          state,
          error: { message },
          completedAt,
          delivery: {
            ...(isRecord(record.delivery) ? record.delivery : { attempts: 0 }),
            state: 'pending',
            nextAttemptAt: undefined,
            lastError: undefined,
          },
        }, completedAt))
        recordDiagnostic('execute-error', { operationId: id, method, detail: state + ': ' + safeErrorText(failure) })
        requestOutboxDelivery(id)
      }
    }
  } finally {
    if (dragTraceId !== undefined) {
      if (dragTraceByTab.get(dragTabId) === dragTraceId) dragTraceByTab.delete(dragTabId)
      logDragTrace(dragTraceId, 'command-finished')
    }
  }
}

function logDragTrace(id, event, details = {}) {
  console.info('[dsh-browser-drag-trace]', JSON.stringify({
    id,
    side: 'extension',
    event,
    at: Date.now(),
    elapsedMs: details.elapsedMs,
    method: details.method,
    error: details.error,
  }))
}

function ensureTrustedLocalStorage() {
  trustedStorageTask ??= chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch(error => { trustedStorageTask = undefined; throw error })
  return trustedStorageTask
}

/** Read the configured origin and the persistent code supplied by the user. */
async function readConnectionSettings() {
  await ensureTrustedLocalStorage()
  const stored = await chrome.storage.local.get(CONNECTION_SETTINGS_KEY)
  const settings = stored?.[CONNECTION_SETTINGS_KEY]
  const origin = settings?.origin === undefined ? DEFAULT_DSH_ORIGIN : normalizeDshOrigin(settings.origin)
  if (origin === undefined) throw new Error('Set a loopback or HTTPS DSH Web address in Settings')
  return {
    origin,
    pairingCode: typeof settings?.pairingCode === 'string' ? settings.pairingCode.trim() : '',
    autoConnect: settings?.autoConnect !== false,
    idleRestartEnabled: settings?.idleRestartEnabled !== false,
    idleRestartMinutes: normalizeIdleRestartMinutes(settings?.idleRestartMinutes),
  }
}

/** Keep the reconnect alarm armed until a session exists again. */
async function scheduleReconnect() {
  if (activeSession !== undefined) return
  reconnectWanted = true
  try { await chrome.storage.local.set({ [RECONNECT_WANTED_KEY]: true }) } catch {
    // The alarm still retries while this worker is alive.
  }
  try {
    if (await chrome.alarms.get(RECONNECT_ALARM) === undefined) {
      await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_ALARM_PERIOD_MINUTES })
    }
  } catch {
    // best effort
  }
}

/** Stop automatic reconnection (explicit user disconnect or successful pair). */
function stopReconnect() {
  reconnectWanted = false
  void chrome.storage.local.remove(RECONNECT_WANTED_KEY).catch(() => {})
  void chrome.alarms.clear(RECONNECT_ALARM).catch(() => {})
}

/**
 * Re-pair automatically after an unexpected session loss (host restart, expired
 * token, network drop), on Chrome startup or extension load when enabled, or when the
 * user clicks Connect. Uses the saved origin and code without creating a tab.
 */
async function attemptAutoReconnect() {
  if (activeSession !== undefined) return
  if (!reconnectWanted) return
  if (reconnectTask !== undefined) return reconnectTask
  reconnectTask = (async () => {
    const settings = await readConnectionSettings()
    if (!PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
      throw new Error('Save the pairing code from DSH Web in extension Settings')
    }
    try {
      await pairWithDsh(settings.origin, settings.pairingCode)
    } catch (error) {
      if (error?.status === 401) stopReconnect()
      throw error
    }
  })().finally(() => {
    reconnectTask = undefined
  })
  return reconnectTask
}

async function clearSession(session, options = {}) {
  if (activeSession?.sessionToken !== session.sessionToken) return
  activeSession = undefined
  const sessionError = operationInterruptedError(SESSION_ENDED_INTERRUPTED_MESSAGE)
  abortSessionOperations(sessionError)
  releaseAllTabOperations(sessionError)
  releaseTablessOperations(sessionError)
  stopWebSocketTransport('session-ended')
  stopPollLoop('Chrome browser session ended')
  pauseOutboxForSession()
  clearInMemoryCommandState()
  stopKeepalive()
  await detachAllDebuggerTargets()
  await chrome.storage.session.remove(SESSION_KEY)
  // The ledger and pending deliveries survive an unexpected session loss so
  // they can be delivered after reconnect.
  if (options.autoReconnect !== false) {
    const settings = await readConnectionSettings().catch(() => undefined)
    if (settings?.autoConnect === true && PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
      await scheduleReconnect()
      // Defer: pairWithDsh waits for the previous poll task, which is the caller here.
      setTimeout(() => { void attemptAutoReconnect().catch(() => {}) }, 50)
    }
  }
}

async function disconnect(options = {}) {
  const preserveLedger = options.preserveLedger === true
  const session = activeSession
  const previousPoll = pollTask
  activeSession = undefined
  const sessionError = operationInterruptedError(SESSION_ENDED_INTERRUPTED_MESSAGE)
  abortSessionOperations(sessionError)
  releaseAllTabOperations(sessionError)
  releaseTablessOperations(sessionError)
  stopWebSocketTransport('disconnected')
  stopPollLoop('Disconnected by user')
  pauseOutboxForSession()
  clearInMemoryCommandState()
  stopKeepalive()
  if (!preserveLedger) await clearOutboxAndLedger()
  await detachAllDebuggerTargets()
  await chrome.storage.session.remove(SESSION_KEY)
  if (session !== undefined) {
    await postJson(session.origin, DISCONNECT_PATH, { sessionToken: session.sessionToken }, undefined, 3000).catch(() => {})
  }
  await previousPoll?.catch(() => {})
  if (pollTask === previousPoll) pollTask = undefined
}

async function restoreSession() {
  if (restoreTask !== undefined) return restoreTask
  restoreTask = chrome.storage.session.get(SESSION_KEY).then(async value => {
    const stored = value[SESSION_KEY]
    if (isRecord(stored) && typeof stored.origin === 'string' && typeof stored.sessionToken === 'string') {
      const previousToken = activeSession?.sessionToken
      const sessionChanged = activeSession === undefined || previousToken !== stored.sessionToken
      activeSession = {
        ...stored,
        features: Array.isArray(stored.features) ? stored.features.filter(feature => typeof feature === 'string') : [],
      }
      startKeepalive()
      if (!wsReady && pollTask === undefined) startPollLoop(activeSession)
      if (sessionChanged) {
        setTransportMode(wsReady ? 'websocket' : 'poll')
        void kickOutbox({ reason: 'session-restored' })
      }
      maybeStartWebSocket(activeSession)
      return
    }
    stopKeepalive()
    // Resume an interrupted auto-reconnect (e.g. the worker was recycled mid-retry).
    const wanted = await chrome.storage.local.get(RECONNECT_WANTED_KEY).catch(() => ({}))
    if (wanted?.[RECONNECT_WANTED_KEY] === true) {
      const settings = await readConnectionSettings().catch(() => undefined)
      if (settings?.autoConnect === true && PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
        reconnectWanted = true
        await scheduleReconnect()
        void attemptAutoReconnect().catch(() => {})
      } else stopReconnect()
    }
  }).catch(() => {}).finally(() => {
    restoreTask = undefined
  })
  return restoreTask
}

/** Open the durable ledger, recover stale operations, and rearm the outbox alarm. */
async function initializeReliability() {
  if (reliabilityInitTask !== undefined) return reliabilityInitTask
  reliabilityInitTask = (async () => {
    await ensureStartupRecovery().catch(() => undefined)
    await ensureOutboxAlarm()
    try {
      await restoreSession()
    } catch (error) {
      recordDiagnostic('startup-error', { detail: 'restoreSession: ' + safeErrorText(error) })
    }
    if (activeSession !== undefined) maybeStartWebSocket(activeSession)
    await consumeExtensionRestartWanted()
  })().catch(error => {
    recordDiagnostic('startup-error', { detail: safeErrorText(error) })
  })
  return reliabilityInitTask
}

function normalizeSequenceCommand(params, defaultDelayMs = DEFAULT_BEHAVIOR_SETTINGS.sequenceDelayMs) {
  const tabId = requireTabId(params.tabId)
  if (!Array.isArray(params.steps) || params.steps.length < 1 || params.steps.length > 32) {
    throw new Error('A browser sequence must contain between 1 and 32 actions')
  }
  const interActionDelayMs = params.interActionDelayMs === undefined ? defaultDelayMs : params.interActionDelayMs
  if (!Number.isSafeInteger(interActionDelayMs) || interActionDelayMs < 0 || interActionDelayMs > 1000) {
    throw new Error('interActionDelayMs must be an integer between 0 and 1000')
  }
  const specs = {
    click: { method: 'page.click', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'x', 'y'] },
    type_human: { method: 'page.typeHuman', required: ['text'], allowed: ['text', 'selector', 'delayMs'] },
    type_fast: { method: 'page.typeFast', required: ['text'], allowed: ['text', 'selector'] },
    fill: { method: 'page.fill', required: ['selector', 'text'], allowed: ['selector', 'text', 'delayMs'] },
    paste: { method: 'page.paste', required: ['text'], allowed: ['text', 'selector'] },
    keypress: { method: 'page.keypress', required: ['key'], allowed: ['key'] },
    mouse_move: { method: 'page.mouseMove', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'x', 'y'] },
    drag: { method: 'page.drag', required: [], allowed: ['fromSelector', 'toSelector', 'fromX', 'fromY', 'toX', 'toY', 'durationMs'] },
    scroll: { method: 'page.scroll', required: [], allowed: ['selector', 'xpath', 'text', 'index', 'frameId', 'containerSelector', 'deltaX', 'deltaY'] },
    navigate: { method: 'page.navigate', required: ['url'], allowed: ['url'] },
    back: { method: 'page.back', required: [], allowed: [] },
    forward: { method: 'page.forward', required: [], allowed: [] },
    reload: { method: 'page.reload', required: [], allowed: [] },
    wait: { method: 'page.wait', required: ['durationMs'], allowed: ['durationMs'] },
    wait_for_element: { method: 'page.waitForElement', required: ['selector'], allowed: ['selector', 'state', 'timeoutMs', 'pollIntervalMs'] },
    evaluate: { method: 'page.evaluate', required: ['expression'], allowed: ['expression', 'timeoutMs', 'maxChars'] },
    snapshot: { method: 'page.snapshot', required: [], allowed: ['maxChars', 'maxLinks', 'includeLinks', 'frameId'] },
    get_html: { method: 'page.html', required: [], allowed: ['selector', 'maxChars'] },
    get_source: { method: 'page.source', required: [], allowed: ['maxChars'] },
    extract: { method: 'page.extract', required: ['kind'], allowed: ['kind', 'selector', 'maxItems', 'maxChars'] },
    focus: { method: 'page.focus', required: ['selector'], allowed: ['selector'] },
    blur: { method: 'page.blur', required: ['selector'], allowed: ['selector'] },
    select: { method: 'page.selectOption', required: ['selector'], allowed: ['selector', 'value', 'label', 'index', 'search'] },
  }
  const steps = params.steps.map((step, index) => {
    if (!isRecord(step) || typeof step.action !== 'string' || !isRecord(step.params)) {
      throw new Error('Sequence step ' + String(index + 1) + ' is malformed')
    }
    if (Object.keys(step).some(key => !['action', 'method', 'params'].includes(key))) {
      throw new Error('Sequence step ' + String(index + 1) + ' has unexpected fields')
    }
    const spec = specs[step.action]
    if (spec === undefined || step.method !== spec.method) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an unsupported action')
    }
    const stepParams = step.params
    if (stepParams.tabId !== tabId) throw new Error('Every sequence step must use the sequence tabId')
    for (const key of Object.keys(stepParams)) {
      if (key !== 'tabId' && !spec.allowed.includes(key)) {
        throw new Error('Sequence step ' + String(index + 1) + ' does not accept ' + key)
      }
    }
    for (const key of spec.required) {
      if (stepParams[key] === undefined) throw new Error('Sequence step ' + String(index + 1) + ' requires ' + key)
    }
    if (step.action === 'select') {
      const choices = ['value', 'label', 'index'].filter(key => stepParams[key] !== undefined)
      if (choices.length !== 1) throw new Error('Sequence select step must provide exactly one of value, label, or index')
    }
    for (const key of spec.allowed) {
      const value = stepParams[key]
      if (value === undefined) continue
      const expected = ['x', 'y', 'fromX', 'fromY', 'toX', 'toY', 'deltaX', 'deltaY'].includes(key) ? 'number'
        : ['delayMs', 'timeoutMs', 'maxChars', 'maxLinks', 'maxItems', 'durationMs', 'pollIntervalMs', 'index', 'frameId'].includes(key) ? 'integer'
            : key === 'includeLinks' ? 'boolean'
              : 'string'
      const valid = expected === 'integer' ? Number.isSafeInteger(value)
        : expected === 'number' ? Number.isFinite(value)
          : typeof value === expected
      if (!valid) throw new Error('Sequence step ' + String(index + 1) + ' has invalid ' + key)
    }
    // Reject what page.snapshot would otherwise clamp, as the plugin does.
    if (step.action === 'snapshot' && stepParams.maxLinks !== undefined
      && (stepParams.maxLinks < 1 || stepParams.maxLinks > 100)) {
      throw new Error('Sequence snapshot maxLinks must be between 1 and 100')
    }
    if (step.action === 'click' || step.action === 'mouse_move') {
      const mode = requireTargetDeclaration(stepParams)
      const hasElement = mode !== undefined
      const hasCoordinates = stepParams.x !== undefined || stepParams.y !== undefined
      if (hasElement === hasCoordinates) {
        throw new Error('Sequence ' + step.action + ' step ' + String(index + 1) + ' requires one element target or both coordinates')
      }
      if (hasCoordinates && !(Number.isFinite(stepParams.x) && Number.isFinite(stepParams.y))) {
        throw new Error('Sequence ' + step.action + ' step ' + String(index + 1) + ' requires both finite coordinates')
      }
    }
    if (step.action === 'scroll') {
      try {
        validateScrollParams(stepParams)
      } catch (error) {
        throw new Error('Sequence scroll step ' + String(index + 1) + ': ' + error.message)
      }
    }
    if (step.action === 'drag') {
      const hasSelectors = stepParams.fromSelector !== undefined || stepParams.toSelector !== undefined
      const coordinateKeys = ['fromX', 'fromY', 'toX', 'toY']
      const hasCoordinates = coordinateKeys.some(key => stepParams[key] !== undefined)
      if (hasSelectors === hasCoordinates
        || (hasSelectors && (stepParams.fromSelector === undefined || stepParams.toSelector === undefined))
        || (hasCoordinates && !coordinateKeys.every(key => Number.isFinite(stepParams[key])))) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' requires two selectors or all four coordinates')
      }
      if (coordinateKeys.some(key => stepParams[key] !== undefined && (stepParams[key] < 0 || stepParams[key] > 10_000))) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' has out-of-range coordinates')
      }
      if (stepParams.durationMs !== undefined
        && (stepParams.durationMs < MIN_DRAG_DURATION_MS || stepParams.durationMs > MAX_DRAG_DURATION_MS)) {
        throw new Error('Sequence drag step ' + String(index + 1) + ' has out-of-range durationMs')
      }
      for (const key of ['fromSelector', 'toSelector']) {
        if (stepParams[key] !== undefined) requireCssSelector(stepParams[key], 'The drag CSS selector')
      }
    }
    if (step.action === 'wait' && (stepParams.durationMs < 0 || stepParams.durationMs > MAX_EXPLICIT_WAIT_MS)) {
      throw new Error('Sequence wait step ' + String(index + 1) + ' durationMs must be between 0 and 25000')
    }
    if (step.action === 'wait_for_element') {
      requireCssSelector(stepParams.selector, 'The wait CSS selector')
      if (stepParams.state !== undefined && !['visible', 'hidden', 'attached', 'detached'].includes(stepParams.state)) {
        throw new Error('Sequence wait_for_element step ' + String(index + 1) + ' has an invalid state')
      }
      const timeoutMs = stepParams.timeoutMs ?? DEFAULT_ELEMENT_WAIT_TIMEOUT_MS
      const pollIntervalMs = stepParams.pollIntervalMs ?? DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS
      if (timeoutMs < 1 || timeoutMs > MAX_EXPLICIT_WAIT_MS
        || pollIntervalMs < MIN_ELEMENT_WAIT_POLL_INTERVAL_MS
        || pollIntervalMs > MAX_ELEMENT_WAIT_POLL_INTERVAL_MS) {
        throw new Error('Sequence wait_for_element step ' + String(index + 1) + ' has out-of-range timing')
      }
    }
    if (['click', 'type_human', 'type_fast', 'fill', 'paste', 'get_html', 'focus', 'blur', 'select', 'extract', 'mouse_move'].includes(step.action)
      && stepParams.selector !== undefined) {
      requireCssSelector(stepParams.selector)
    }
    if (['type_human', 'type_fast', 'fill'].includes(step.action)) {
      const max = step.action === 'type_fast' ? MAX_CLIPBOARD_TEXT_CHARS : MAX_HUMAN_TEXT_CHARS
      if (stepParams.text.length > max || (step.action !== 'type_fast' && stepParams.text.length === 0)) {
        throw new Error('Sequence step ' + String(index + 1) + ' has text outside the supported length')
      }
      if (step.action === 'fill' && /[\r\n\t]/u.test(stepParams.text)) {
        throw new Error('Sequence fill step ' + String(index + 1) + ' cannot contain tabs or line breaks')
      }
    }
    if (step.action === 'paste' && (stepParams.text.length === 0 || stepParams.text.length > MAX_CLIPBOARD_TEXT_CHARS)) {
      throw new Error('Sequence step ' + String(index + 1) + ' has text outside the supported length')
    }
    if (step.action === 'keypress' && KEYS[stepParams.key] === undefined && parseKeyChord(stepParams.key) === undefined) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an unsupported key')
    }
    if (['click', 'mouse_move'].includes(step.action)) {
      for (const key of ['x', 'y']) {
        if (stepParams[key] !== undefined && (stepParams[key] < 0 || stepParams[key] > 10_000)) {
          throw new Error('Sequence step ' + String(index + 1) + ' has out-of-range coordinates')
        }
      }
    }
    if (step.action === 'navigate') httpUrl(stepParams.url)
    if (step.action === 'evaluate' && (stepParams.expression.trim() === ''
      || stepParams.expression.length > MAX_EVALUATION_CHARS)) {
      throw new Error('Sequence step ' + String(index + 1) + ' has an invalid JavaScript expression')
    }
    if (step.action === 'evaluate' && stepParams.maxChars !== undefined
      && (stepParams.maxChars < 1 || stepParams.maxChars > MAX_EVALUATION_RESULT_CHARS)) {
      throw new Error('Sequence evaluate maxChars must be between 1 and ' + String(MAX_EVALUATION_RESULT_CHARS))
    }
    if (step.action === 'snapshot' && stepParams.maxChars !== undefined
      && stepParams.maxChars < 1) throw new Error('Sequence snapshot maxChars must be positive')
    if (['get_html', 'get_source'].includes(step.action) && stepParams.maxChars !== undefined
      && stepParams.maxChars < 1) throw new Error('Sequence content maxChars must be positive')
    return { action: step.action, method: spec.method, params: stepParams }
  })
  return { tabId, steps, interActionDelayMs }
}

/**
 * Clipboard access is opt-in: the user must both acknowledge the risks and
 * enable the toggle in extension Settings. Both flags are required so a stray
 * "enabled" write without acknowledgement cannot silently turn it on.
 */
async function clipboardAccessAllowed() {
  const stored = (await chrome.storage.local.get(CLIPBOARD_SETTINGS_KEY))[CLIPBOARD_SETTINGS_KEY]
  return isRecord(stored) && stored.enabled === true && stored.acknowledged === true
}

/**
 * Unsafe downloads are opt-in too: the user must both acknowledge that a save
 * may write without sandbox confinement and enable the toggle in extension
 * Settings. Both flags are required, so a stray "enabled" write cannot turn it
 * on by itself.
 */
async function unsafeDownloadsAllowed() {
  const stored = (await chrome.storage.local.get(UNSAFE_DOWNLOADS_SETTINGS_KEY))[UNSAFE_DOWNLOADS_SETTINGS_KEY]
  return isRecord(stored) && stored.enabled === true && stored.acknowledged === true
}

/**
 * Report the user's unsafe-downloads opt-in with a save-file fetch result, so
 * the plugin knows whether it may fall back to an unconfined write when no
 * sandbox backend is usable on this host.
 */
async function withUnsafeDownloads(result) {
  return isRecord(result) ? { ...result, unsafeDownloads: await unsafeDownloadsAllowed() } : result
}

/** Create the offscreen clipboard bridge once; recreate after worker recycling. */
async function ensureClipboardOffscreen() {
  if (typeof chrome.offscreen === 'undefined') {
    throw new Error('This Chrome version does not support the offscreen document API required for clipboard access')
  }
  if (await chrome.offscreen.hasDocument()) return
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['CLIPBOARD'],
    justification: 'Read or write the system clipboard for DSH browser tools when the user enabled clipboard access in extension Settings.',
  })
}

/** Relay one clipboard operation to the offscreen document, gated by the Settings toggle. */
/**
 * Read the system clipboard from the active tab. The Async Clipboard API cannot
 * run in the offscreen document (it can never be focused, so readText always
 * throws "Document is not focused" there) or in the service worker, so the read
 * runs in the active tab: readText when the document is focused, with an
 * execCommand('paste') fallback into a hidden textarea.
 */
async function readClipboardFromActiveTab(policy, signal) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (tab?.id === undefined) throw new Error('No active tab to read the clipboard from')
  const read = () => readClipboardFromTab(tab.id)
  return policy.mode === 'off' ? read() : withDomainTabAccess(tab.id, policy, signal, read)
}

async function readClipboardFromTab(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const hasFocus = document.hasFocus()
      let text = ''
      let usedFallback = false
      try {
        text = await navigator.clipboard.readText()
      } catch {
        const ta = document.createElement('textarea')
        ta.setAttribute('readonly', '')
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        try {
          if (document.execCommand('paste')) text = ta.value
        } catch {
          // reported via hasFocus below
        }
        ta.remove()
        usedFallback = true
      }
      return { text, hasFocus, usedFallback }
    },
  })
  const value = result?.result
  if (!isRecord(value)) throw new Error('Could not read the clipboard from the active tab')
  if (value.text === '' && value.hasFocus === false) {
    throw new Error('The active tab document is not focused; focus the Chrome window and retry')
  }
  return { ok: true, text: value.text, totalChars: value.text.length, fallback: value.usedFallback }
}

async function requireClipboardAccess() {
  if (!(await clipboardAccessAllowed())) {
    throw new Error('Clipboard access is disabled. Enable it in the extension Settings page after acknowledging the risks.')
  }
}

async function clipboardOperation(action, text) {
  await requireClipboardAccess()
  await ensureClipboardOffscreen()
  const response = await chrome.runtime.sendMessage({ dshClipboard: true, action, text })
  if (!isRecord(response) || response.ok !== true) {
    throw new Error(typeof response?.error === 'string' ? response.error : 'The clipboard operation failed')
  }
  return response
}

function requireClipboardText(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('text must be a non-empty string')
  }
  if (value.length > MAX_CLIPBOARD_TEXT_CHARS) {
    throw new Error('text must be at most ' + String(MAX_CLIPBOARD_TEXT_CHARS) + ' characters')
  }
  return value
}

/**
 * Shared real-pointer click dispatch used by ordinary and saved-point clicks.
 * beforeMove, when given, runs after the cursor animation and before the real
 * pointer moves, so a replaced target receives neither hover nor press.
 */
async function dispatchClickAt(target, tabId, x, y, beforePress, beforeMove) {
  const signal = activeTabOperations.get(tabId)?.signal
  signal?.throwIfAborted()
  await visualCursorMove(tabId, x, y, true)
  signal?.throwIfAborted()
  if (beforeMove !== undefined) await beforeMove()
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0,
  })
  if (beforePress !== undefined && await beforePress() === false) return
  signal?.throwIfAborted()
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', clickCount: 1,
  })
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', clickCount: 1,
  })
}

const FORM_REVIEW_TTL_MS = 120_000
const formReviews = new Map()

// Restoring a pairing from Chrome storage creates a new object for the same session.
function sameBrowserPairing(left, right) {
  return Boolean(left && right && left.origin === right.origin && left.sessionToken === right.sessionToken)
}

async function runFormReview(method, params, signal, policy) {
  const tabId = requireTabId(params.tabId)
  const prepare = method === 'page.formReviewPrepare'
  const session = activeSession
  const now = Date.now()
  const stale = reason => ({ status: 'stale', reason: reason + ' Request a fresh review.' })
  for (const [id, review] of formReviews) {
    if (id !== params.reviewId && (review.expires <= now || !sameBrowserPairing(review.session, session))) formReviews.delete(id)
  }
  if (!session) return stale('The browser pairing is no longer active.')
  if (prepare && formReviews.size >= 32) throw new Error('Too many pending form reviews')
  const reviewId = prepare ? crypto.randomUUID() : params.reviewId
  const review = formReviews.get(reviewId)
  if (!prepare) {
    if (!review || review.tabId !== tabId) return stale('The extension no longer holds this pending review.')
    formReviews.delete(reviewId)
    if (!sameBrowserPairing(review.session, session)) return stale('The browser pairing changed.')
    if (review.expires <= now) return stale('The review expired before the click.')
  }

  const selectors = prepare ? params.previewSelectors : []
  const validSelector = value => typeof value === 'string' && value.trim() !== '' && value.length <= 512
  if (prepare && (!validSelector(params.buttonSelector) || !Array.isArray(selectors)
    || selectors.length > 8 || !selectors.every(validSelector))) {
    throw new Error('Provide a button selector and up to eight preview selectors')
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || tab.pendingUrl || !/^https?:\/\//u.test(tab.url ?? '') || !tabDomainAllows(policy, tab)) return stale('The tab is unavailable, navigating, or blocked by the domain filter.')
  if (!prepare) {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null)
    if (tab.url !== review.url) return stale('The tab URL changed.')
    if (!frame?.documentId) return stale('Chrome could no longer identify the reviewed document.')
    if (frame.documentId !== review.documentId) return stale('The reviewed document was replaced.')
    await enableTabDialogEvents(tabId, signal)
  }
  signal?.throwIfAborted()
  if (!sameBrowserPairing(activeSession, session)) return stale('The browser pairing changed.')
  const expires = prepare ? now + FORM_REVIEW_TTL_MS : review.expires
  const [injection] = await chrome.scripting.executeScript({
    target: prepare ? { tabId, frameIds: [0] } : { tabId, documentIds: [review.documentId] },
    world: 'ISOLATED',
    func: formReviewPayload,
    args: [prepare, reviewId, expires, tab.url, prepare ? params.buttonSelector : null, selectors],
  })
  if (!prepare) {
    if (!injection) return { status: 'unverified', reason: 'Inspect the tab before attempting another click.' }
    if (injection.result?.status === 'dispatched') return injection.result
    return stale(injection.result?.reason ?? 'The reviewed document could no longer be checked.')
  }
  if (!sameBrowserPairing(activeSession, session) || !injection?.documentId || !injection.result?.fields) {
    throw new Error('Could not stage the top-level form')
  }
  formReviews.set(reviewId, { tabId, documentId: injection.documentId, url: tab.url, session, expires })
  return { reviewId, ...injection.result }
}

/** Capture and compare in Chrome's isolated world. Raw comparison values stay in the document. */
function formReviewPayload(prepare, id, expires, expectedUrl, buttonSelector, selectors) {
  const stale = reason => ({ status: 'stale', reason })
  if (window !== window.top || location.href !== expectedUrl) return stale('The document or URL changed.')
  if (Date.now() >= expires) return stale('The review expired before the document check.')
  const reviews = globalThis.__dshFormReviews ??= new Map()
  const pack = element => JSON.stringify([
    element.outerHTML,
    element.value, element.checked, element.indeterminate, element.matches(':disabled'),
    element instanceof HTMLSelectElement ? [...element.options].map(option => option.selected) : null,
  ])
  const ready = button => button.isConnected && !button.matches(':disabled, [aria-disabled="true"]')
    && !button.closest('[inert], [hidden]') && button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const formTarget = (form, button) => JSON.stringify([
    form.action, form.method, form.enctype, form.target, form.noValidate,
    button.formAction, button.formMethod, button.formEnctype, button.formTarget, button.formNoValidate,
    form.getAttribute('action'), button.getAttribute('formaction'),
  ])
  if (!prepare) {
    const draft = reviews.get(id)
    if (!draft) return stale('The document no longer holds its review snapshot.')
    draft.clear()
    const { button, form, controls, state, target, selector } = draft
    const matches = document.querySelectorAll(selector)
    if (matches.length !== 1 || matches[0] !== button || button.form !== form) {
      return stale('The pending button or its form was replaced.')
    }
    if (!ready(button)) return stale('The pending button is no longer available.')
    if (formTarget(form, button) !== target) return stale('The form submission settings changed.')
    if (pack(button) !== draft.buttonState) return stale('The pending button changed.')
    const current = [...form.elements]
    if (current.length !== controls.length || current.some((control, index) => control !== controls[index])) {
      return stale('The set of form controls changed.')
    }
    if (current.some((control, index) => pack(control) !== state[index]
      || (control.type === 'file' && control.files?.length))) return stale('A form control value, state, or markup changed.')
    // Compare and dispatch in the same document task so another DOM task cannot intervene.
    HTMLElement.prototype.click.call(button)
    return { status: 'dispatched' }
  }

  const matches = document.querySelectorAll(buttonSelector)
  const button = matches[0]
  if (matches.length !== 1 || !(button instanceof HTMLButtonElement || button instanceof HTMLInputElement)
    || !['button', 'submit'].includes(button.type) || !button.form || !ready(button)) return null
  const form = button.form
  const controls = [...form.elements]
  if (controls.length > 200 || controls.some(control => control.type === 'file' && control.files?.length)) return null

  const shorten = (value, max) => String(value ?? '').trim().slice(0, max)
  const labelFor = field => [...(field.labels ?? [])].map(label => label.textContent).join(' ').trim()
    || field.getAttribute('aria-label') || field.name || field.id || 'Field'
  const fields = []
  for (const selector of new Set(selectors)) {
    const matches = document.querySelectorAll(selector)
    const field = matches[0]
    if (matches.length !== 1 || field.form !== form) return null
    if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement)
      || ['hidden', 'file', 'submit', 'reset', 'button', 'image'].includes(field.type)
      || !field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    const label = labelFor(field)
    const hints = [label, field.name, field.id, field.autocomplete, field.placeholder, field.type].join(' ')
    const sensitive = /password|password|passcode|otp|one.?time|verification.?code|security.?code|token|secret|cc-|credit.?card|card.?(?:num|exp|name)|cv[cv]|csc|social.?security|ssn|\bpin\b/iu.test(hints)
    const value = sensitive ? '[masked]' : ['checkbox', 'radio'].includes(field.type) ? String(field.checked)
      : field instanceof HTMLSelectElement ? [...field.selectedOptions].map(option => option.label).join(', ') : field.value
    fields.push({ label: shorten(label, 80), value: shorten(value, 160) })
  }

  const state = controls.map(pack)
  const buttonState = pack(button)
  if (state.reduce((length, control) => length + control.length, buttonState.length) > 128_000) return null
  const clear = () => {
    reviews.delete(id)
    window.removeEventListener('pagehide', clear)
    clearTimeout(timer)
  }
  const timer = setTimeout(clear, Math.max(0, expires - Date.now()))
  window.addEventListener('pagehide', clear, { once: true })
  reviews.set(id, {
    button, form, controls, selector: buttonSelector, buttonState, state, target: formTarget(form, button), clear,
  })
  return {
    title: shorten(document.title, 120),
    origin: location.origin,
    button: shorten(button.getAttribute('aria-label') || button.textContent || button.value, 120) || 'Form button',
    fields,
  }
}

function isBrowserDialogCommand(method) {
  return method === 'page.dialogInspect' || method === 'page.dialogRespond'
}

function onBrowserDialogEvent(source, method, params) {
  const tabId = source.tabId
  const target = activeDebuggerTargets.get(tabId)
  if (target === undefined || source.sessionId !== undefined) return
  if (method === 'Page.javascriptDialogClosed') {
    browserDialogs.delete(tabId)
    return
  }
  if (method !== 'Page.javascriptDialogOpening' || activeSession === undefined
    || !JAVASCRIPT_DIALOG_TYPES.has(params?.type)) return

  let origin = ''
  try {
    const url = new URL(params.url)
    if (url.origin !== 'null') origin = url.origin
  } catch {}
  const message = typeof params.message === 'string' ? params.message : ''
  const info = {
    id: crypto.randomUUID(),
    type: params.type,
    origin,
    message: message.slice(0, MAX_DIALOG_MESSAGE_CHARS),
    ...(message.length > MAX_DIALOG_MESSAGE_CHARS ? { messageTruncated: true } : {}),
  }
  browserDialogs.set(tabId, { info, target, session: activeSession, responding: false })
  activeTabOperations.get(tabId)?.onDialog(info.id)
}

async function runBrowserDialogCommand(method, params, signal) {
  const tabId = requireTabId(params.tabId)
  const dialog = browserDialogs.get(tabId)
  const respond = method === 'page.dialogRespond'
  const closed = { tabId, status: 'closed' }
  const isCurrent = () => dialog !== undefined && browserDialogs.get(tabId) === dialog
    && activeDebuggerTargets.get(tabId) === dialog.target && sameBrowserPairing(dialog.session, activeSession)

  if (!isCurrent() || ((respond || params.dialogId !== undefined) && dialog.info.id !== params.dialogId)) return closed
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  const policy = await getDomainFilter()
  signal?.throwIfAborted()
  if (!tab || !isCurrent()) return closed
  requireTabDomainAccess(policy, tab)

  if (dialog.responding) return { tabId, status: 'response_started' }
  if (!respond) return { tabId, status: 'open', dialog: dialog.info }

  const { accept, promptText } = params
  if (typeof accept !== 'boolean' || (dialog.info.type === 'alert' && !accept)) {
    throw new Error('Invalid action for this browser dialog')
  }
  const needsText = dialog.info.type === 'prompt' && accept
  if (needsText ? typeof promptText !== 'string' || promptText.length > MAX_DIALOG_PROMPT_CHARS : promptText !== undefined) {
    throw new Error('Invalid text for this browser dialog')
  }
  dialog.responding = true
  await debuggerCommand(dialog.target, 'Page.handleJavaScriptDialog', { accept, ...(needsText ? { promptText } : {}) })
  if (browserDialogs.get(tabId) === dialog) browserDialogs.delete(tabId)
  return { tabId, status: accept ? 'accepted' : 'dismissed' }
}

function nextOperationEntryId() {
  tabOperationEntrySeq += 1
  return 'local-' + String(tabOperationEntrySeq)
}

function createOperationEntry(tabId, method, params, externalSignal, options = {}) {
  const operationId = typeof options.operationId === 'string' && options.operationId !== '' ? options.operationId : undefined
  return {
    id: operationId ?? nextOperationEntryId(),
    operationId,
    method,
    tabId,
    params,
    externalSignal,
    controller: new AbortController(),
    timer: undefined,
    watchdogMs: commandWatchdogMs(method, options.timeoutMs),
    state: 'queued',
    stateRef: undefined,
    callerSettled: false,
    released: false,
    dialogInterrupted: false,
    callerResolve: undefined,
    callerReject: undefined,
    externalAbortListener: undefined,
    underlying: undefined,
    startedAt: undefined,
  }
}

function armEntryWatchdog(entry) {
  if (entry.timer !== undefined) return
  entry.timer = startReliabilityTimer(() => {
    entry.timer = undefined
    onEntryWatchdogTimeout(entry)
  }, entry.watchdogMs)
}

function clearEntryTimer(entry) {
  if (entry.timer === undefined) return
  stopReliabilityTimer(entry.timer)
  entry.timer = undefined
}

function attachEntryExternalSignal(entry) {
  const signal = entry.externalSignal
  if (signal === undefined || signal === null) return
  const onAbort = () => {
    const reason = signal.reason instanceof Error ? signal.reason : operationInterruptedError()
    handleEntryExternalAbort(entry, reason)
  }
  entry.externalAbortListener = onAbort
  signal.addEventListener('abort', onAbort, { once: true })
}

function detachEntryExternalSignal(entry) {
  if (entry.externalAbortListener !== undefined && entry.externalSignal !== undefined) {
    entry.externalSignal.removeEventListener('abort', entry.externalAbortListener)
  }
  entry.externalAbortListener = undefined
}

function finishEntryCaller(entry, result, error) {
  if (entry.callerSettled) return false
  entry.callerSettled = true
  const resolve = entry.callerResolve
  const reject = entry.callerReject
  entry.callerResolve = undefined
  entry.callerReject = undefined
  if (resolve === undefined || reject === undefined) return false
  if (error !== undefined) reject(error)
  else resolve(result)
  return true
}

function removeQueuedEntry(state, entry) {
  if (state === undefined) return
  const index = state.queue.indexOf(entry)
  if (index >= 0) state.queue.splice(index, 1)
}

function handleEntryExternalAbort(entry, reason) {
  if (entry.state === 'done' || entry.released) return
  if (entry.state === 'queued') {
    removeQueuedEntry(entry.stateRef, entry)
    clearEntryTimer(entry)
    detachEntryExternalSignal(entry)
    entry.state = 'done'
    finishEntryCaller(entry, undefined, reason)
    return
  }
  // Running: abort the underlying operation and reject the caller now so a
  // stuck CDP promise cannot hold the request. The watchdog stays armed until
  // the underlying call settles or releases the tab queue.
  try { entry.controller.abort(reason) } catch {}
  if (!entry.callerSettled) finishEntryCaller(entry, undefined, reason)
}

function startNextTabOperation(state, tabId) {
  if (state.released || state.active !== null || tabOperationStates.get(tabId) !== state) return
  while (state.active === null && state.queue.length > 0) {
    const entry = state.queue.shift()
    if (entry.released || entry.state === 'done') continue
    if (entry.externalSignal?.aborted) {
      const reason = entry.externalSignal.reason instanceof Error ? entry.externalSignal.reason : operationInterruptedError()
      clearEntryTimer(entry)
      detachEntryExternalSignal(entry)
      entry.state = 'done'
      finishEntryCaller(entry, undefined, reason)
      continue
    }
    const pending = browserDialogs.get(tabId)
    if (pending !== undefined) {
      clearEntryTimer(entry)
      detachEntryExternalSignal(entry)
      entry.state = 'done'
      finishEntryCaller(entry, { blockedByDialog: pending.info.id })
      continue
    }
    runTabOperationEntry(state, tabId, entry)
  }
  if (state.active === null && state.queue.length === 0 && tabOperationStates.get(tabId) === state) {
    tabOperationStates.delete(tabId)
  }
}

function runTabOperationEntry(state, tabId, entry) {
  entry.state = 'running'
  entry.startedAt = Date.now()
  state.active = entry
  const operationSignal = entry.externalSignal !== undefined && entry.externalSignal !== null
    ? AbortSignal.any([entry.externalSignal, entry.controller.signal])
    : entry.controller.signal
  activeTabOperations.set(tabId, {
    signal: operationSignal,
    entry,
    onDialog(id) {
      if (entry.callerSettled) return
      clearEntryTimer(entry)
      entry.dialogInterrupted = true
      finishEntryCaller(entry, { blockedByDialog: id })
      entry.controller.abort(new Error('A browser dialog interrupted this action'))
    },
  })
  entry.underlying = executeBrowserOperationNow(entry.method, entry.params, operationSignal).then(
    result => settleTabOperationEntry(entry, { result }),
    error => settleTabOperationEntry(entry, { error }),
  )
}

function settleTabOperationEntry(entry, outcome) {
  clearEntryTimer(entry)
  detachEntryExternalSignal(entry)
  entry.underlying = undefined
  const state = entry.stateRef
  const tabId = entry.tabId
  if (entry.state === 'running' && state !== undefined && tabOperationStates.get(tabId) === state) {
    if (state.active === entry) state.active = null
    const activeOperation = activeTabOperations.get(tabId)
    if (activeOperation?.entry === entry) activeTabOperations.delete(tabId)
  }
  if (entry.released || entry.state === 'done') {
    entry.state = 'done'
    return
  }
  const callerAlreadySettled = entry.callerSettled
  entry.state = 'done'
  if (outcome.error !== undefined) {
    if (!callerAlreadySettled) finishEntryCaller(entry, undefined, outcome.error)
  } else if (!callerAlreadySettled) {
    finishEntryCaller(entry, outcome.result)
  }
  // A stuck underlying call from a released entry never touches a newer state.
  if (state !== undefined && !state.released && tabOperationStates.get(tabId) === state) {
    startNextTabOperation(state, tabId)
  }
}

function onEntryWatchdogTimeout(entry) {
  if (entry.released || entry.state === 'done') return
  const error = operationTimeoutError(entry.operationId, entry.watchdogMs)
  recordDiagnostic('watchdog-timeout', {
    operationId: entry.operationId,
    method: entry.method,
    detail: (entry.state === 'queued' ? 'queued' : 'running') + '; ' + String(entry.watchdogMs) + ' ms',
  })
  if (entry.state === 'queued') {
    removeQueuedEntry(entry.stateRef, entry)
    clearEntryTimer(entry)
    detachEntryExternalSignal(entry)
    entry.state = 'done'
    finishEntryCaller(entry, undefined, error)
    return
  }
  const tabId = entry.tabId
  if (tabId !== undefined) {
    const state = entry.stateRef
    if (state !== undefined && tabOperationStates.get(tabId) === state) {
      releaseTabOperationEntries(
        tabId,
        releasedEntry => releasedEntry === entry
          ? error
          : operationTimeoutError(releasedEntry.operationId, releasedEntry.watchdogMs),
        { event: 'watchdog-timeout', detail: 'tab ' + String(tabId) },
      )
      void detachDebuggerTargetForTab(tabId, { reason: 'watchdog' }).catch(() => {})
    } else {
      releaseTabOperationEntry(entry, error)
    }
    return
  }
  tablessOperationEntries.delete(entry)
  releaseTabOperationEntry(entry, error)
}

function startTablessOperation(method, params, signal, options = {}) {
  const entry = createOperationEntry(undefined, method, params, signal, options)
  const promise = new Promise((resolve, reject) => {
    entry.callerResolve = resolve
    entry.callerReject = reject
  })
  entry.state = 'running'
  entry.startedAt = Date.now()
  tablessOperationEntries.add(entry)
  armEntryWatchdog(entry)
  attachEntryExternalSignal(entry)
  const operationSignal = signal !== undefined && signal !== null
    ? AbortSignal.any([signal, entry.controller.signal])
    : entry.controller.signal
  entry.underlying = executeBrowserOperationNow(method, params, operationSignal).then(
    result => settleTablessOperationEntry(entry, { result }),
    error => settleTablessOperationEntry(entry, { error }),
  )
  return promise
}

function settleTablessOperationEntry(entry, outcome) {
  clearEntryTimer(entry)
  detachEntryExternalSignal(entry)
  entry.underlying = undefined
  tablessOperationEntries.delete(entry)
  if (entry.released || entry.state === 'done') {
    entry.state = 'done'
    return
  }
  const callerAlreadySettled = entry.callerSettled
  entry.state = 'done'
  if (outcome.error !== undefined) {
    if (!callerAlreadySettled) finishEntryCaller(entry, undefined, outcome.error)
  } else if (!callerAlreadySettled) {
    finishEntryCaller(entry, outcome.result)
  }
}

function enqueueTabOperation(tabId, method, params, signal, options = {}) {
  let state = tabOperationStates.get(tabId)
  if (state === undefined || state.released) {
    state = { generation: ++tabOperationEntrySeq, active: null, queue: [], released: false }
    tabOperationStates.set(tabId, state)
  }
  const entry = createOperationEntry(tabId, method, params, signal, options)
  entry.stateRef = state
  const promise = new Promise((resolve, reject) => {
    entry.callerResolve = resolve
    entry.callerReject = reject
  })
  state.queue.push(entry)
  armEntryWatchdog(entry)
  attachEntryExternalSignal(entry)
  startNextTabOperation(state, tabId)
  return promise
}

function executeBrowserOperation(method, params, signal, options = {}) {
  if (isRecoveryCommand(method)) return runRecoveryCommand(method, params, signal)
  if (isBrowserDialogCommand(method)) return runBrowserDialogCommand(method, params, signal)
  const tabId = Number.isSafeInteger(params?.tabId) ? params.tabId : undefined
  if (signal?.aborted) return Promise.reject(signal.reason ?? operationInterruptedError())
  if (tabId === undefined) return startTablessOperation(method, params, signal, options)
  const pending = browserDialogs.get(tabId)
  if (pending) return Promise.resolve({ blockedByDialog: pending.info.id })
  return enqueueTabOperation(tabId, method, params, signal, options)
}

async function executeBrowserOperationNow(method, params, signal) {
  if (isRecoveryCommand(method)) return runRecoveryCommand(method, params, signal)
  const policy = await getDomainFilter()
  signal?.throwIfAborted()
  if (policy.mode === 'off' || !Number.isSafeInteger(params.tabId)) {
    return dispatchBrowserOperation(method, params, signal, policy)
  }
  return withDomainTabAccess(params.tabId, policy, signal, guardedSignal =>
    dispatchBrowserOperation(method, params, guardedSignal, policy), method === 'tabs.close')
}

/** Whether a sequence step navigates the tab, so its reply carries a load state. */
const SEQUENCE_NAVIGATION_METHODS = new Set(['page.navigate', 'page.back', 'page.forward', 'page.reload'])


/**
 * Run one normalized sequence in order. A step that throws, or a navigation step
 * that reports Chrome's error page as loaded, stops the sequence there; later
 * steps never run against the failed page.
 */
async function runPageSequence(sequence, signal) {
  const results = []
  for (let index = 0; index < sequence.steps.length; index++) {
    const step = sequence.steps[index]
    try {
      signal?.throwIfAborted()
      if (index > 0 && sequence.interActionDelayMs > 0) {
        await delay(sequence.interActionDelayMs, signal ?? new AbortController().signal)
      }
      signal?.throwIfAborted()
      const result = await executeBrowserOperationNow(step.method, step.params, signal)
      // A navigation step that lands on Chrome's error document has not landed.
      // Stop the sequence here instead of reporting the error page as the result.
      if (SEQUENCE_NAVIGATION_METHODS.has(step.method) && replyReportsFailedLoad(result)) {
        throw new Error('Chrome showed its error page instead of loading the requested URL')
      }
      results.push({ index: index + 1, action: step.action, result })
    } catch (error) {
      if (signal?.aborted) throw error
      return {
        ok: false,
        completedSteps: results.length,
        failedStep: index + 1,
        failedAction: step.action,
        error: error instanceof Error ? error.message : String(error),
        results,
      }
    }
  }
  return { ok: true, completedSteps: results.length, results }
}

/**
 * Make one tab active in its window and bring that window to the front.
 * Workbook navigation, editing, and scans require a focused tab and window;
 * calling this at workbook dispatch keeps callers from forgetting to activate
 * the workbook after working in another tab. Window-focus failures are ignored
 * so platforms without window activation can still use the active tab.
 */
async function activateTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true })
  if (Number.isSafeInteger(tab?.windowId)) {
    await chrome.windows?.update(tab.windowId, { focused: true }).catch(() => {})
  }
  return tab
}

async function dispatchBrowserOperation(method, params, signal, policy) {
  if (method === 'browser.operationStatus' || method === 'browser.operationList'
    || method === 'browser.operationDiagnostics' || method === 'browser.resetTab') {
    return runRecoveryCommand(method, params, signal)
  }
  // Shortcut discovery is a read-only catalog lookup. It needs no tab, so it
  // must not take the automatic workbook activation path below.
  if (method === 'page.googleSheets' && params?.action === 'shortcuts') {
    return await dispatchGoogleSheets(params, signal)
  }
  if (method === 'page.workbookShortcuts') return await dispatchWorkbookShortcuts(params, signal)
  if (typeof method === 'string' && (method.startsWith('page.workbook') || method === 'page.googleSheets')) {
    // Every workbook command targets a dedicated Excel Online or Google Sheets
    // tab. Activate it before validation/resolution and before any UI work so
    // LLM callers do not have to remember a separate tabs.activate step.
    signal?.throwIfAborted()
    const tabId = requireTabId(params?.tabId)
    const previousTab = await chrome.tabs.get(tabId)
    await activateTab(tabId)
    // Switching to a background tab and window takes a moment to settle; wait
    // before typing or pressing keys so Excel does not drop early keystrokes.
    if (previousTab?.active !== true) {
      await delay(WORKBOOK_TAB_ACTIVATION_SETTLE_MS, signal ?? new AbortController().signal)
    }
    signal?.throwIfAborted()
  }
  switch (method) {
    case 'page.formReviewPrepare':
    case 'page.formReviewClick':
      return runFormReview(method, params, signal, policy)
    case 'page.sequence': {
      const settings = await getBehaviorSettings()
      return runPageSequence(normalizeSequenceCommand(params, settings.sequenceDelayMs), signal)
    }
    case 'page.networkCapture':
      return captureNetworkCommand(params, signal)
    case 'page.captureDownload':
      return captureDownload(params, signal)
    case 'page.captureDownloadFinish':
      return finishCaptureDownload(params)
    case 'page.consoleCapture':
      return captureConsoleCommand(params, signal)
    case 'page.extract':
      return extractPage(params)
    case 'page.extractPaginatedTable':
      return extractPaginatedTable(params, signal, policy)
    case 'page.focus':
    case 'page.blur': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        if (method === 'page.focus') {
          await debuggerCommand(target, 'DOM.focus', { nodeId })
          const focused = await callNodeFunction(target, nodeId, 'function () { return document.activeElement === this }')
          return { tabId, selector, focused: focused === true }
        }
        const blurred = await callNodeFunction(target, nodeId, 'function () { this.blur(); return document.activeElement !== this }')
        return { tabId, selector, blurred: blurred === true }
      })
    }
    case 'page.selectOption': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      const matchCount = ['value', 'label', 'index'].filter(key => params[key] !== undefined).length
      if (matchCount !== 1) throw new Error('Provide exactly one of value, label, or index')
      if (params.search !== undefined && (typeof params.search !== 'string' || params.search.trim() === ''
        || params.search.length > 200 || /[\u0000-\u001f\u007f]/u.test(params.search))) {
        throw new Error('search must be 1 to 200 characters of single-line text')
      }
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        const result = await callNodeFunction(target, nodeId, `function (value, label, index, hasSearch) {
          if (!(this instanceof HTMLSelectElement)) return null
          if (hasSearch) throw new Error('search requires an editable custom combobox')
          const options = Array.from(this.options)
          let matches
          if (index !== undefined && index !== null) {
            if (!Number.isInteger(index) || index < 0 || index >= options.length) throw new Error('Option index is out of range')
            matches = [options[index]]
          } else if (label !== undefined && label !== null) {
            matches = options.filter(option => option.label.trim() === label)
            if (matches.length !== 1) throw new Error('The option label must match exactly one option')
          } else {
            const values = Array.isArray(value) ? value : [value]
            matches = values.map(item => options.find(option => option.value === item)).filter(Boolean)
            if (matches.length !== values.length) throw new Error('One or more option values were not found')
            if (!this.multiple && values.length !== 1) throw new Error('A single-select control accepts one value')
          }
          if (this.multiple) {
            for (const option of options) option.selected = matches.includes(option)
          } else {
            this.selectedIndex = options.indexOf(matches[0])
          }
          this.dispatchEvent(new Event('input', { bubbles: true }))
          this.dispatchEvent(new Event('change', { bubbles: true }))
          return Array.from(this.selectedOptions, option => ({ value: option.value, label: option.label }))
        }`, [params.value ?? null, params.label ?? null, params.index ?? null, params.search !== undefined])
        if (result === null) return selectCustomDropdown(target, nodeId, params, signal)
        return { tabId, selector, selected: result }
      })
    }
    case 'page.uploadFiles':
    case 'page.frameUpload': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector)
      const frameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const paths = params.paths
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 10
        || paths.some(path => typeof path !== 'string' || path.length > 4_096
          || !(/^[A-Za-z]:[\\/]/u.test(path) || /^\\\\/u.test(path) || /^\//u.test(path)))) {
        throw new Error('paths must contain 1 to 10 absolute file paths')
      }
      if (method === 'page.frameUpload' && frameId === undefined) {
        throw new Error('A frameId from dsh_browser_frames is required for a frame upload')
      }
      if (frameId !== undefined) return uploadToFrameFileInput(tabId, frameId, selector, paths, policy)
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        const metadata = await callNodeFunction(target, nodeId, FILE_INPUT_METADATA_FUNCTION)
        requireAttachableFileInput(metadata, paths, 'The selected element')
        await debuggerCommand(target, 'DOM.setFileInputFiles', { nodeId, files: paths })
        const files = await callNodeFunction(target, nodeId, FILE_INPUT_FILES_FUNCTION)
        return { tabId, selector, selectedCount: Array.isArray(files) ? files.length : 0, files }
      })
    }
    case 'page.fetchFile':
      return withUnsafeDownloads(await fetchFileWithTabSession(params))
    case 'page.fetchFileRetry':
      return withUnsafeDownloads(await fetchFileApprovedRetry(params))
    case 'downloads.start':
      return startDownload(params)
    case 'downloads.status':
      return getDownloadStatus(params.downloadId)
    case 'downloads.cancel':
      await chrome.downloads.cancel(params.downloadId)
      return { downloadId: params.downloadId, cancelled: true }
    case 'tabs.list':
      return { tabs: await getTabs(policy) }
    case 'tabs.open': {
      const url = httpUrl(params.url)
      requireDomainAccess(policy, url)
      // A plugin older than this extension sends neither waitForLoad nor
      // timeoutMs. Its open returned the created tab and never reported load
      // state, so keep that shape rather than silently turning every open into
      // a blocking wait.
      const legacyPlugin = params.waitForLoad === undefined && params.timeoutMs === undefined
      const waitForLoad = params.waitForLoad !== false
      const timeoutMs = legacyPlugin
        ? NAVIGATION_TIMEOUT_MS
        : params.timeoutMs === undefined ? TABS_OPEN_TIMEOUT_MS : params.timeoutMs
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > NAVIGATION_TIMEOUT_MS) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(NAVIGATION_TIMEOUT_MS))
      }
      // Site access must see where the new tab lands before it is reported, so
      // it cannot return before the load. Refuse before any tab is created.
      if (policy.mode !== 'off' && !waitForLoad) {
        throw new Error('waitForLoad: false is unavailable while Site access is enabled: tabs open must check where the new tab lands. Omit waitForLoad.')
      }
      const tab = await chrome.tabs.create({ url, active: params.active !== false })
      if (policy.mode !== 'off') {
        // Bounded by the caller's timeout; a timeout or cancellation rejects,
        // so an unchecked destination is never reported as loaded. Cancellation
        // closes the tab too: its destination was never checked. That close is
        // a base-PR security trade-off and applies to a legacy caller as well.
        // It is a deliberate deviation from pre-PR behaviour, which left the
        // denied tab open; the error text for a closed or failed wait also
        // differs now, so this branch is not a byte-for-byte reproduction.
        let finalTab
        try {
          finalTab = await navigateTabAndWait(tab.id, url, signal, true, timeoutMs)
          // A failed navigation shows Chrome's error document, which is not an
          // http(s) destination; say the load failed rather than letting the
          // domain filter report it as a blocked site.
          if (isFailedPage(finalTab)) {
            throw new Error('The opened page failed to load: Chrome showed its error page instead of ' + url + '.')
          }
          requireTabDomainAccess(policy, finalTab)
        } catch (error) {
          // A tab whose destination is denied or was never checked must not be
          // left open on a page the agent cannot see. If closing it fails, say
          // so: tabs list hides it and tabs close refuses a denied URL, so only
          // the user can close it.
          if (await closeTabIfOpen(tab.id)) throw error
          throw new Error(`${error?.message ?? String(error)}. The tab it opened (tabId ${tab.id}) could not be closed and is still open; ask the user to close it in Chrome.`, { cause: error })
        }
        // A legacy plugin does not read a loaded field; keep its old shape.
        // The url fallback is the requested URL where the pre-PR extension
        // returned the empty string a loading tab reports. The old plugin
        // forwarded the whole reply to the model, so that value was visible;
        // it is more informative now and no caller branches on it.
        if (legacyPlugin) return { tabId: tab.id, url: finalTab.url || url, title: finalTab.title ?? '' }
        return { tabId: tab.id, url: finalTab.url || url, title: finalTab.title ?? '', loaded: true }
      }
      // A tab still loading reports url '', so fall back to the requested URL.
      if (!waitForLoad || legacyPlugin) {
        // No wait happened, so there is no load state to report. A legacy
        // plugin has no waited field to read, so its old shape is unchanged.
        return legacyPlugin
          ? { tabId: tab.id, url: tab.url || url, title: tab.title ?? '' }
          : { tabId: tab.id, url: tab.url || url, title: tab.title ?? '', waited: false }
      }
      let wait
      try {
        wait = await waitForTabLoad(tab.id, timeoutMs, signal)
      } catch (error) {
        // Without Site access the tab is left open on cancellation; name it so
        // the caller can find or close it.
        throw new Error(`${error?.message ?? String(error)}. The tab it opened (tabId ${tab.id}) is still open.`, { cause: error })
      }
      // A completed load reports the tab as it was at completion; a timeout or
      // removal reports whatever the tab shows now, if it still exists.
      const finalTab = wait.tab ?? await chrome.tabs.get(tab.id).catch(() => undefined)
      return {
        tabId: tab.id,
        url: finalTab?.url || url,
        title: finalTab?.title ?? '',
        loaded: wait.loaded,
      }
    }
    case 'tabs.activate': {
      const tabId = requireTabId(params.tabId)
      const tab = await activateTab(tabId)
      return { tabId, active: tab.active === true, url: tab.url ?? '' }
    }
    case 'tabs.close': {
      const tabId = requireTabId(params.tabId)
      await enableTabDialogEvents(tabId, signal)
      await chrome.tabs.remove(tabId)
      return { tabId, closed: true }
    }
    case 'page.frames': {
      const tabId = requireTabId(params.tabId)
      return listFrames(tabId)
    }
    case 'page.googleSheets': {
      return await dispatchGoogleSheets(params, signal)
    }
    case 'page.workbookStatus': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
      const state = workbook.state
      return {
        tabId,
        frameId: workbook.frameId,
        provider: state.provider,
        capabilities: {
          canReadStatus: state.recognized === true,
          canNavigate: state.nameBoxReady === true && typeof state.activeSheetName === 'string' && state.editing !== true,
          canConfirmSelection: state.nameBoxReady === true,
        },
        sheet: { activeName: state.activeSheetName ?? null },
        editGuard: state.editGuard ?? null,
        focusedControl: state.focusedControl ?? null,
        editButtons: state.editButtons ?? null,
        nameBox: {
          address: state.address ?? null,
          focused: state.focused === true,
          ready: state.nameBoxReady === true,
        },
      }
    }
    case 'page.workbookNavigate': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const parsedAddress = requireExcelA1Address(params.address)
      if (params.sheetName !== undefined
        && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
        throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
      }
      const requestedSheetName = params.sheetName
      return withDebugger(tabId, async target => {
        signal?.throwIfAborted()
        const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
        const frameId = workbook.frameId
        let expectedSheetName = workbook.state.activeSheetName
        if (typeof expectedSheetName !== 'string' || expectedSheetName === '') {
          throw new Error('The active sheet name is unavailable')
        }
        if (requestedSheetName !== undefined) {
          if (requestedSheetName.toLowerCase() !== expectedSheetName.toLowerCase()) {
            throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
          }
          expectedSheetName = requestedSheetName
        }

        let state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        // Recover from an earlier failed name-box entry that left the field
        // focused with a partial address.
        if (state.focused === true && state.editing !== true) {
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
            ['blur', state.activeSheetName ?? '', state.address ?? ''], 'MAIN')
        }
        requireWorkbookNavigationReady(state)
        if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
          throw new Error('The active sheet changed before navigation could start')
        }
        if (state.editing === true) {
          throw workbookNavigationEditError(state)
        }
        const initialAddress = state.address
        if (typeof initialAddress !== 'string' || initialAddress === '') {
          throw new Error('The current workbook selection is unavailable in the name box')
        }

        if (workbook.state.provider === 'google-sheets') {
          const preflight = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
            ['locate', expectedSheetName, initialAddress], 'MAIN')
          requireWorkbookNavigationReady(preflight)
          const point = preflight.nameBoxPoint
          if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
            throw new Error('The Google Sheets name box has no clickable point')
          }
          signal?.throwIfAborted()
          await dispatchClickAt(target, tabId, point.x, point.y)
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        } else {
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
            ['focus', expectedSheetName, initialAddress], 'MAIN')
        }
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== initialAddress) {
          throw new Error('The workbook selection changed before the name box was focused')
        }

        signal?.throwIfAborted()
        await pressKey(target, { key: 'a', code: 'KeyA', virtualKey: 65, modifiers: 2 })
        state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== initialAddress) {
          throw new Error('The workbook name box changed before address entry; Enter was not pressed')
        }
        if (state.selectionRangeAvailable === true
          && (state.selectionStart !== 0 || state.selectionEnd !== initialAddress.length)) {
          throw new Error('Ctrl+A did not select the complete workbook name-box value; Enter was not pressed')
        }
        let typedPrefix = ''
        let previousCharacter = ''
        for (const character of parsedAddress.address) {
          signal?.throwIfAborted()
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          requireWorkbookNavigationFocused(state, expectedSheetName)
          if (state.address !== (typedPrefix === '' ? initialAddress : typedPrefix)) {
            throw new Error('The workbook name box changed during navigation; Enter was not pressed')
          }
          await typeCharacter(target, character, previousCharacter, 0, FAST_TYPE_SETTINGS, signal)
          typedPrefix += character
          previousCharacter = character
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          requireWorkbookNavigationFocused(state, expectedSheetName)
          if (state.address !== typedPrefix) {
            throw new Error('The workbook name box lost the requested address during entry; Enter was not pressed')
          }
        }

        signal?.throwIfAborted()
        state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        requireWorkbookNavigationFocused(state, expectedSheetName)
        if (state.address !== parsedAddress.address) {
          throw new Error('The workbook name box does not contain the requested address; Enter was not pressed')
        }
        await pressKey(target, KEYS.Enter)
        // settleWorkbookNavigation recognizes the retained-focus committed state
        // itself (name-box-focused-commit). A lost Enter or stuck box times out
        // unconfirmed with focusRetained/recoverable diagnostics; the edit layer's
        // selectWorkbookCellWithRetry does the single bounded blur + full
        // re-dispatch, and direct callers get a clean pre-flight blur on retry.
        // We never blur-confirm on weak post-blur text: persisted typed text is
        // not proof the grid selection actually moved.
        return settleWorkbookNavigation(tabId, frameId, expectedSheetName, parsedAddress, signal)
      })
    }
    case 'page.workbookClipboard': {
      return await dispatchWorkbookClipboard(params, signal, policy)
    }
    case 'page.workbookEdit': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const parsedAddress = requireExcelA1Address(params.address)
      if (parsedAddress.normalized.includes(':')) {
        throw new Error('address must be a single Excel cell such as B14')
      }
      if (typeof params.value !== 'string' || params.value.length > MAX_WORKBOOK_EDIT_VALUE_CHARS) {
        throw new Error('value must be a string of at most ' + String(MAX_WORKBOOK_EDIT_VALUE_CHARS) + ' characters')
      }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(params.value)) {
        throw new Error('value must not contain control characters')
      }
      if (params.discardExistingEdit !== undefined && typeof params.discardExistingEdit !== 'boolean') {
        throw new Error('discardExistingEdit must be a boolean')
      }
      if (params.sheetName !== undefined
        && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
        throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
      }
      const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
      if (workbook.state.provider !== 'excel-online') {
        throw new Error('Workbook cell editing is currently available only for Excel Online')
      }
      const frameId = workbook.frameId
      let expectedSheetName = workbook.state.activeSheetName
      if (typeof expectedSheetName !== 'string' || expectedSheetName === '') {
        throw new Error('The active sheet name is unavailable')
      }
      if (params.sheetName !== undefined && params.sheetName.toLowerCase() !== expectedSheetName.toLowerCase()) {
        throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
      }
      expectedSheetName = params.sheetName ?? expectedSheetName

      let state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
      if (!isRecord(state) || state.recognized !== true) {
        throw new Error('The Excel workbook frame is unavailable')
      }
      if (state.focused === true && state.editing !== true) {
        state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
          ['blur', expectedSheetName, state.address ?? ''], 'MAIN')
      }
      if (state.editing === true) {
        if (params.discardExistingEdit !== true) {
          throw new Error(workbookNavigationEditError(state).message
            + ' Set discardExistingEdit: true to discard the current edit and continue.')
        }
        await withDebugger(tabId, async target => {
          await pressKey(target, KEYS.Escape)
        })
        const deadline = Date.now() + EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS
        let cleared = false
        while (Date.now() < deadline) {
          signal?.throwIfAborted()
          state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          if (isRecord(state) && state.editing !== true) {
            cleared = true
            break
          }
          await delay(EXCEL_NAVIGATION_POLL_MS, signal ?? new AbortController().signal)
        }
        if (!cleared) throw new Error('The current workbook edit could not be discarded')
      }

      const navigation = await selectWorkbookCellWithRetry(
        tabId, frameId, parsedAddress.normalized, expectedSheetName, signal, policy)
      if (!isRecord(navigation) || navigation.confirmed !== true) {
        throw new Error('Workbook edit could not select ' + parsedAddress.normalized + ': '
          + String(navigation?.reason ?? 'the selection was not confirmed'))
      }

      return withDebugger(tabId, async target => {
        const focused = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
          ['formula', expectedSheetName, parsedAddress.normalized], 'MAIN')
        if (!isRecord(focused) || focused.error !== undefined) {
          throw new Error(String(focused?.error ?? 'The Excel formula bar is unavailable'))
        }
        // Excel needs the formula editor to settle before it accepts the first
        // key event; otherwise the first character is dropped. It can also
        // restore the old cell text during that settle, so clear it again
        // immediately before typing.
        await delay(150, signal ?? new AbortController().signal)
        const cleared = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
          ['clear-formula', expectedSheetName, parsedAddress.normalized], 'MAIN')
        if (!isRecord(cleared) || cleared.error !== undefined) {
          throw new Error(String(cleared?.error ?? 'The Excel formula bar could not be cleared'))
        }
        await delay(30, signal ?? new AbortController().signal)
        if (params.value === '') {
          await pressKey(target, KEYS.Delete)
        } else {
          // Input.insertText is not accepted by Excel's Quill formula editor;
          // type real key events as the navigation path does.
          await typeFastIntoTarget(target, params.value, signal)
        }
        await pressKey(target, KEYS.Enter)
        await delay(350, signal ?? new AbortController().signal)

        let readback = null
        let readbackReason = null
        let readbackNavigation = null
        for (let attempt = 0; attempt < 2 && readback === null; attempt++) {
          if (attempt > 0) await delay(250, signal ?? new AbortController().signal)
          try {
            readbackNavigation = await dispatchBrowserOperation('page.workbookNavigate', {
              tabId,
              frameId,
              address: parsedAddress.normalized,
              sheetName: expectedSheetName,
            }, signal, policy)
          } catch {
            readbackNavigation = null
          }
          if (readbackNavigation?.confirmed === true) {
            let after = null
            try {
              after = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
            } catch {
              // A transient frame/CDP read must not escape the committed edit;
              // leave readback null so the loop/fallback reports a reason.
              after = null
            }
            // One strict predicate for the primary read and the fallback: never
            // read an active edit buffer, a wrong/next cell, or a null editor.
            const evaluated = evaluateWorkbookReadback(after, expectedSheetName, parsedAddress.anchor, false)
            if (evaluated.readback !== null) {
              readback = evaluated.readback
            } else {
              readbackReason = evaluated.readbackReason
            }
          }
        }
        if (readback === null) {
          // Both readback navigations were unconfirmed (or their inspect failed).
          // One direct inspect can still recover the committed value from the
          // formula bar when Name Box focus was retained (issue #51).
          let fallbackState = null
          try {
            fallbackState = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
          } catch {
            fallbackState = null
          }
          const fallback = evaluateWorkbookReadback(
            fallbackState, expectedSheetName, parsedAddress.anchor, true)
          if (fallback.readback !== null) {
            readback = fallback.readback
          } else {
            readbackReason = fallback.readbackReason ?? readbackReason
          }
        }
        const editResult = {
          tabId,
          frameId,
          address: parsedAddress.normalized,
          sheetName: expectedSheetName,
          committed: true,
          verified: readback !== null && workbookEditReadbackMatches(params.value, readback.text),
          readback,
          selection: navigation.selection,
        }
        if (readback === null) {
          editResult.readbackReason = readbackReason ?? 'selection-unconfirmed'
        }
        return editResult
      })
    }
    case 'page.workbookSearchArea': {
      const tabId = requireTabId(params.tabId)
      const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
      const workbookSettings = await readWorkbookSettings(chrome.storage)
      const area = requireWorkbookArea(
        params.address, workbookSettings.areaCellLimit, workbookSettings.allowLargeScans)
      if (params.sheetName !== undefined
        && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
        throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
      }
      signal?.throwIfAborted()
      const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
      if (workbook.state.provider !== 'excel-online') {
        throw new Error('Workbook area reads are currently available only for Excel Online')
      }
      const frameId = workbook.frameId
      const expectedSheetName = workbook.state.activeSheetName
      if (typeof expectedSheetName !== 'string' || expectedSheetName === '') {
        throw new Error('The active sheet name is unavailable')
      }
      if (params.sheetName !== undefined && !sameExcelSheetName(params.sheetName, expectedSheetName)) {
        throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
      }
      if (workbook.state.editing === true) throw workbookNavigationEditError(workbook.state)

      // Select the area through the same bounded retry used by edits; for
      // multi-cell areas this first selects the anchor so Excel's same-range
      // Go To quirk cannot leave the first Tab on the wrong internal cell.
      await selectWorkbookArea(tabId, frameId, area, expectedSheetName, signal, policy)

      const scanBudgetMs = workbookAreaScanBudget(area.cellCount)
      let scan
      try {
        scan = await withDebugger(tabId, target =>
          scanWorkbookAreaCells(target, tabId, frameId, area, expectedSheetName, signal, scanBudgetMs))
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error
        // The range selection already committed, so return an explicit partial
        // result rather than losing it to a debugger/attach error.
        scan = {
          complete: false,
          cells: new Array(area.cellCount).fill(null),
          cellsRead: 0,
          failedAt: { address: area.cells[0] ?? null, reason: String(error?.message ?? error).slice(0, 240) },
        }
      }
      const rendered = renderWorkbookAreaTable(area, scan.cells)
      const result = {
        tabId,
        frameId,
        provider: 'excel-online',
        sheetName: expectedSheetName,
        address: area.normalized,
        rowCount: area.rowCount,
        columnCount: area.columnCount,
        complete: scan.complete === true,
        cellsRead: scan.cellsRead,
        table: rendered.table,
        values: rendered.values,
      }
      if (rendered.truncatedCells.length > 0) result.truncatedCells = rendered.truncatedCells
      if (scan.complete !== true) result.failedAt = scan.failedAt
      return result
    }
    case 'page.workbookValues': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      if (params.address !== undefined && typeof params.address !== 'string') {
        throw new Error('address must be an A1 cell or rectangle string')
      }
      if (params.sheetName !== undefined && typeof params.sheetName !== 'string') {
        throw new Error('sheetName must be a string')
      }
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId })
      if (frameId === 0 && isGoogleSheetsUrl(frame?.url)) {
        throw new Error('Google Sheets supports workbook status and navigation. Workbook range reads are currently available only for Excel Online.')
      }
      if (!isExcelAppFrameUrl(frame?.url)) throw new Error('The requested frame is not an Excel Online workbook frame')
      signal?.throwIfAborted()
      const payload = await runInFrame(tabId, frameId, frameWorkbookValuesPayload,
        [MAX_WORKBOOK_CELLS, MAX_WORKBOOK_RESULT_CHARS, params.address ?? null, params.sheetName ?? null], 'MAIN')
      if (!isRecord(payload)) throw new Error('The frame returned no workbook data')
      if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
      return { tabId, frameId, ...payload }
    }
    case 'page.elementWatch': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      const action = params.action ?? 'read'
      if (!['start', 'stop', 'read'].includes(action)) throw new Error('elementWatch action must be start, stop, or read')
      let selector = params.selector
      let labelSelector = typeof params.labelSelector === 'string' && params.labelSelector !== ''
        ? params.labelSelector
        : null
      if (params.preset === 'excel-online') {
        // Excel for the web: watch the formula bar content, labelled by the name box address.
        selector = selector ?? '#formulaBarTextDivId_textElement'
        labelSelector = labelSelector ?? '#FormulaBar-NameBox-input'
      }
      if (action === 'start') requireCssSelector(selector, 'The watch selector')
      if (labelSelector !== null) requireCssSelector(labelSelector, 'The label selector')
      const watchId = params.watchId
      if (watchId !== undefined && (typeof watchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(watchId))) {
        throw new Error('watchId must be 1 to 64 letters, numbers, underscores, or hyphens, starting with a letter or number')
      }
      const payload = await runInFrame(tabId, frameId, frameElementWatchPayload, [{
        action,
        watchId: watchId ?? null,
        selector: action === 'start' ? selector : null,
        labelSelector: action === 'start' ? labelSelector : null,
        clear: params.clear === true,
      }])
      if (!isRecord(payload)) throw new Error('The frame returned no element watch result')
      if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
      return { tabId, frameId, action, ...(watchId === undefined ? {} : { watchId }), ...payload }
    }
    case 'page.workbookResize': {
      return await dispatchWorkbookResize(params, signal)
    }
    case 'page.workbookFill': {
      return await dispatchWorkbookFill(params, signal, policy)
    }
    case 'page.workbookShortcut': {
      return await dispatchWorkbookShortcut(params, signal)
    }
    case 'page.workbookProbe': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      const payload = await runInFrame(tabId, frameId, frameWorkbookProbePayload, [], 'MAIN')
      if (!isRecord(payload)) throw new Error('The frame returned no workbook API probe')
      return { tabId, frameId, ...payload }
    }
    case 'page.workbookFile': {
      const tabId = requireTabId(params.tabId)
      const frameId = requireFrameId(params.frameId)
      // The WOPI token is read inside the app frame but only ever handled in this service
      // worker; the extension's host permissions allow the fetch without CORS. The result
      // returned to DSH contains used-range text or file bytes.
      const wopi = await runInFrame(tabId, frameId, frameWopiContextPayload, [])
      if (!isRecord(wopi)) throw new Error('The frame returned no result')
      if (typeof wopi.error === 'string') throw new Error(PAGE_ERROR_PREFIX + wopi.error)
      if (typeof wopi.wopisrc !== 'string' || typeof wopi.token !== 'string') {
        throw new Error('The frame has no WOPI context')
      }
      // Prefer the ExcelRest used-range text (small, directly readable); fall back to the
      // raw file bytes via WOPI /contents. Token variants: Bearer header, then query param.
      const baseHeaders = { 'X-Requested-With': 'XMLHttpRequest' }
      if (typeof wopi.usid === 'string' && wopi.usid !== '') baseHeaders['X-UserSessionId'] = wopi.usid
      const attempts = []
      if (typeof wopi.restUrl === 'string' && wopi.restUrl !== '') {
        const base = wopi.restUrl.replace(/\/+$/, '')
        const sheetPath = "Sheets('" + String(wopi.sheetName ?? 'Sheet1').replace(/'/g, '') + "')"
        attempts.push({ kind: 'text', url: base + '/' + sheetPath + '/UsedRange/Text', headers: { ...baseHeaders, Authorization: 'Bearer ' + wopi.token } })
        attempts.push({ kind: 'text', url: base + '/' + sheetPath + '/UsedRange/Text?access_token=' + encodeURIComponent(wopi.token), headers: baseHeaders })
      }
      attempts.push({ kind: 'file', url: wopi.wopisrc + '/contents', headers: { ...baseHeaders, Authorization: 'Bearer ' + wopi.token } })
      attempts.push({ kind: 'file', url: wopi.wopisrc + '/contents?access_token=' + encodeURIComponent(wopi.token), headers: baseHeaders })
      let lastStatus = 0
      for (const attempt of attempts) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new Error('request timed out')), 8_000)
        let response
        try {
          response = await fetch(attempt.url, {
            headers: attempt.headers,
            cache: 'no-store',
            credentials: 'include',
            signal: controller.signal,
          })
        } catch {
          response = undefined
        } finally {
          clearTimeout(timer)
        }
        if (response === undefined) continue
        lastStatus = response.status
        if (!response.ok) continue
        if (attempt.kind === 'text') {
          return { tabId, frameId, kind: 'text', text: await response.text() }
        }
        const buffer = await response.arrayBuffer()
        const bytes = new Uint8Array(buffer)
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
        }
        return { tabId, frameId, kind: 'file', bytes: bytes.length, base64: btoa(binary) }
      }
      throw new Error('WOPI/ExcelRest request failed with status ' + String(lastStatus))
    }
    case 'page.navigate': {
      const tabId = requireTabId(params.tabId)
      const url = httpUrl(params.url)
      requireDomainAccess(policy, url)
      await enableTabDialogEvents(tabId, signal)
      const tab = await navigateTabAndWait(tabId, url, signal)
      // Report the failed load as such. With Site access on, letting the
      // domain filter see the error document would turn a network failure into
      // a blocked-destination error and invite a settings change.
      if (isFailedPage(tab)) {
        throw new Error('The navigation failed: Chrome showed its error page instead of loading ' + url + '. The tab still shows that error page.')
      }
      requireTabDomainAccess(policy, tab)
      return { tabId, url: tab.url ?? url, title: tab.title ?? '', loaded: true }
    }
    case 'page.back':
    case 'page.forward':
    case 'page.reload': {
      const tabId = requireTabId(params.tabId)
      const action = method === 'page.back' ? 'back' : method === 'page.forward' ? 'forward' : 'reload'
      await enableTabDialogEvents(tabId, signal)
      const { tab, navigationObserved, navigationMethod } = await historyTabAndWait(tabId, action, signal, policy)
      requireTabDomainAccess(policy, tab)
      return {
        tabId,
        action,
        navigated: navigationObserved,
        via: navigationMethod,
        url: tab.url ?? '',
        title: tab.title ?? '',
        loaded: tab.status === 'complete',
      }
    }
    case 'page.wait': {
      const tabId = requireTabId(params.tabId)
      const durationMs = params.durationMs
      if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_EXPLICIT_WAIT_MS) {
        throw new Error('durationMs must be an integer between 0 and ' + String(MAX_EXPLICIT_WAIT_MS))
      }
      await delay(durationMs, signal ?? new AbortController().signal)
      return { tabId, waitedMs: durationMs }
    }
    case 'page.waitForElement': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      const state = params.state ?? 'visible'
      const timeoutMs = params.timeoutMs ?? DEFAULT_ELEMENT_WAIT_TIMEOUT_MS
      const pollIntervalMs = params.pollIntervalMs ?? DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS
      if (!['visible', 'hidden', 'attached', 'detached'].includes(state)) {
        throw new Error('state must be visible, hidden, attached, or detached')
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ELEMENT_WAIT_TIMEOUT_MS) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(MAX_ELEMENT_WAIT_TIMEOUT_MS))
      }
      if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < MIN_ELEMENT_WAIT_POLL_INTERVAL_MS
        || pollIntervalMs > MAX_ELEMENT_WAIT_POLL_INTERVAL_MS) {
        throw new Error('pollIntervalMs must be an integer between ' + String(MIN_ELEMENT_WAIT_POLL_INTERVAL_MS)
          + ' and ' + String(MAX_ELEMENT_WAIT_POLL_INTERVAL_MS))
      }
      const expression = `(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        if (element === null) return { exists: false, visible: false }
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        const visible = style.display !== 'none' && style.visibility !== 'hidden'
          && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0
          && element.getClientRects().length > 0
        return { exists: true, visible, tag: element.tagName.toLowerCase(),
          text: (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300),
          bounds: { x: rect.left, y: rect.top, width: rect.width, height: rect.height } }
      })()`
      const startedAt = Date.now()
      return withDebugger(tabId, async target => {
        while (true) {
          signal?.throwIfAborted()
          const response = await debuggerCommand(target, 'Runtime.evaluate', {
            expression,
            returnByValue: true,
          })
          if (response.exceptionDetails !== undefined) {
            const detail = response.exceptionDetails.exception?.description
              ?? response.exceptionDetails.text
              ?? 'The page element query failed'
            throw new Error(PAGE_ERROR_PREFIX + String(detail))
          }
          const element = response.result?.value
          if (!isRecord(element)) throw new Error('Chrome returned no element state')
          const matched = state === 'attached' ? element.exists === true
            : state === 'detached' ? element.exists !== true
              : state === 'visible' ? element.visible === true
                : element.visible !== true
          if (matched) {
            if (element.visible === true) debuggerTargetsNeedingFreshCoordinates.delete(target)
            return { tabId, selector, state, found: true, waitedMs: Date.now() - startedAt, element }
          }
          const remainingMs = timeoutMs - (Date.now() - startedAt)
          if (remainingMs <= 0) throw new Error('Timed out waiting for selector to become ' + state)
          await delay(Math.min(pollIntervalMs, remainingMs), signal ?? new AbortController().signal)
        }
      })
    }
    case 'page.waitForChange': {
      const tabId = requireTabId(params.tabId)
      const { action = 'wait', watchId, afterChange = 0, mode = 'text', attribute, expectedText } = params
      if (!['arm', 'wait', 'stop'].includes(action)) throw new Error('action must be arm, wait, or stop')
      if (watchId !== undefined && (typeof watchId !== 'string' || !/^[a-f0-9-]{36}$/u.test(watchId))) {
        throw new Error('watchId must be an ID returned by arm')
      }
      if (action === 'arm' && watchId !== undefined) throw new Error('arm does not accept watchId')
      if (action === 'stop' && watchId === undefined) throw new Error('stop requires watchId')
      if (watchId !== undefined && [params.selector, params.mode, attribute].some(value => value !== undefined)) {
        throw new Error('The watchId already identifies the selector, mode, and attribute')
      }
      if (params.afterChange !== undefined && (action !== 'wait' || watchId === undefined
        || !Number.isSafeInteger(afterChange) || afterChange < 0)) {
        throw new Error('afterChange requires an armed watch and a nonnegative integer')
      }
      if (action !== 'wait' && (expectedText !== undefined || params.timeoutMs !== undefined)) {
        throw new Error('expectedText and timeoutMs apply to wait')
      }
      const selector = watchId === undefined ? requireCssSelector(params.selector) : undefined
      const watchLifetimeMs = 600_000
      const timeoutMs = params.timeoutMs ?? watchLifetimeMs
      const maxChars = 10_000
      if (!['text', 'value', 'attribute'].includes(mode)) {
        throw new Error('mode must be text, value, or attribute')
      }
      if (mode === 'attribute') {
        if (typeof attribute !== 'string' || !/^[^\s]+$/u.test(attribute) || attribute.length > 256) {
          throw new Error('attribute must be a non-empty attribute name of at most 256 characters')
        }
      } else if (attribute !== undefined) {
        throw new Error('attribute requires attribute mode')
      }
      if (expectedText !== undefined && (typeof expectedText !== 'string' || expectedText.length > maxChars)) {
        throw new Error('expectedText must be a string of at most ' + String(maxChars) + ' characters')
      }
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > watchLifetimeMs) {
        throw new Error('timeoutMs must be an integer between 1 and ' + String(watchLifetimeMs))
      }
      const query = Object.fromEntries(Object.entries({
        action, watchId, afterChange, selector, mode, attribute, expectedText, maxChars, watchLifetimeMs,
      }).filter(([, value]) => value !== undefined))
      if (action === 'arm' || action === 'stop') {
        if (action === 'arm') query.watchId = crypto.randomUUID()
        const result = await runInFrame(tabId, 0, elementChangePayload, [query])
        if (result?.error !== undefined) throw new Error(result.error)
        if (result === undefined) throw new Error('Chrome returned no element watch result')
        return { tabId, ...result }
      }
      const startedAt = Date.now()
      const deadline = startedAt + timeoutMs
      const waitSignal = signal ?? new AbortController().signal
      let documentId
      let previousValue
      do {
        waitSignal.throwIfAborted()
        const target = documentId === undefined ? { tabId, frameIds: [0] } : { tabId, documentIds: [documentId] }
        const [sample] = await chrome.scripting.executeScript({
          target,
          func: elementChangePayload,
          args: [query],
        })
        waitSignal.throwIfAborted()
        if (sample?.documentId === undefined || sample.result === undefined) {
          throw new Error('Chrome returned no element change sample')
        }
        documentId = sample.documentId
        const { value, error, change, missedChanges } = sample.result
        if (error !== undefined) throw new Error(error)
        const waitedMs = Date.now() - startedAt
        if (waitedMs >= timeoutMs) break
        if (change !== undefined) {
          return { tabId, watchId, changed: true, ...change, missedChanges, waitedMs }
        }
        if (watchId === undefined && value !== undefined) {
          if (previousValue === undefined) {
            previousValue = value
          } else if (value !== previousValue && (expectedText === undefined || value === expectedText)) {
            return { tabId, selector, mode, changed: true, previousValue, value, waitedMs }
          }
        }
        await delay(Math.max(0, Math.min(DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS, deadline - Date.now())), waitSignal)
      } while (Date.now() < deadline)
      throw new Error('Timed out waiting for the selected element to change')
    }
    case 'page.elementNotes':
      return readElementNotes(params, policy)
    case 'page.poiList':
      return readPois(params, policy)
    case 'page.poiClick':
      return clickSavedPoi(params)
    case 'page.clipboardRead': {
      await requireClipboardAccess()
      const response = await readClipboardFromActiveTab(policy, signal)
      let text = typeof response.text === 'string' ? response.text : ''
      const totalChars = typeof response.totalChars === 'number' ? response.totalChars : text.length
      const truncated = totalChars > MAX_CLIPBOARD_TEXT_CHARS
      if (truncated) text = text.slice(0, MAX_CLIPBOARD_TEXT_CHARS)
      return { text, totalChars, truncated }
    }
    case 'page.clipboardWrite': {
      const text = requireClipboardText(params.text)
      await clipboardOperation('write', text)
      return { written: true, chars: text.length }
    }
    case 'page.paste': {
      const tabId = requireTabId(params.tabId)
      const text = requireClipboardText(params.text)
      if (params.selector !== undefined) requireCssSelector(params.selector, 'The paste CSS selector')
      // Preload: decide the clipboard path up front. When clipboard access is
      // disabled in Settings, skip the clipboard entirely and hyper-type.
      const clipboardEnabled = await clipboardAccessAllowed()
      let clipboardError
      if (clipboardEnabled) {
        try {
          await clipboardOperation('write', text)
        } catch (error) {
          clipboardError = error instanceof Error ? error.message : String(error)
        }
      } else {
        clipboardError = 'disabled'
      }
      return withDebugger(tabId, async target => {
        const focusTarget = async () => {
          if (params.selector !== undefined) {
            const nodeId = await querySelectorNode(target, params.selector)
            await debuggerCommand(target, 'DOM.focus', { nodeId })
          }
        }
        const resultBase = { tabId, chars: text.length, ...(params.selector !== undefined ? { selector: params.selector } : {}) }
        // Try the real Ctrl+V when the clipboard write succeeded; verify by reading the field back.
        if (clipboardEnabled && clipboardError === undefined) {
          await focusTarget()
          const chord = parseKeyChord('Control+v')
          if (chord === undefined) throw new Error('Could not build the paste key chord')
          await pressKey(target, chord)
          const after = await readFieldText(target, params.selector)
          if (fieldTextOf(after).includes(text)) {
            return { ...resultBase, pasted: true, hyper: false, verified: true }
          }
          clipboardError = 'paste did not change the field'
        }
        // Hyper fallback: type the preloaded text as fast as possible (per-keystroke),
        // then verify the written text and retry once after clearing on mismatch.
        // Scope note: this paste recovery path deliberately ignores the
        // dshBrowserTypeFastSettings opt-in. It runs when clipboard access is
        // disabled, when the clipboard write fails, and when the pasted text
        // does not verify; the setting governs model-requested
        // dsh_browser_type_fast and type_fast sequence steps instead. Keep the
        // options copy and docs explicit about that boundary.
        await focusTarget()
        await typeFastIntoTarget(target, text, signal)
        let verified = fieldTextOf(await readFieldText(target, params.selector)).includes(text)
        if (!verified) {
          await clearField(target, params.selector)
          await focusTarget()
          await typeFastIntoTarget(target, text, signal)
          verified = fieldTextOf(await readFieldText(target, params.selector)).includes(text)
        }
        return {
          ...resultBase,
          pasted: false,
          hyper: true,
          verified,
          clipboard: clipboardError === 'disabled' ? 'disabled' : 'failed',
          ...(clipboardError !== 'disabled' ? { clipboardError } : {}),
        }
      })
    }
    case 'page.typeFast': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > MAX_CLIPBOARD_TEXT_CHARS) {
        throw new Error('Text must be a non-empty string of at most ' + String(MAX_CLIPBOARD_TEXT_CHARS) + ' characters')
      }
      if (params.selector !== undefined) requireCssSelector(params.selector, 'The type_fast CSS selector')
      return typeFastOrHumanIntoField(tabId, params, signal)
    }
    case 'page.snapshot': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_SNAPSHOT_CHARS, params.maxChars))
        : 20_000
      const maxLinks = Number.isInteger(params.maxLinks)
        ? Math.max(1, Math.min(100, params.maxLinks))
        : 100
      const includeLinks = params.includeLinks !== false
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        const payload = await runInFrame(tabId, frameId, frameSnapshotPayload, [
          maxChars, maxLinks, includeLinks, TOKEN_MASK_RULES, TOKEN_MASK_REPLACEMENT,
        ])
        return {
          tabId,
          frameId,
          ...(isRecord(payload)
            ? boundSnapshotLinks(payload)
            : { title: '', url: '', text: '', links: [], totalLinks: 0, linksTruncated: false, grid: { cellCount: 0, cells: [], canvasCount: 0, gridRoleCount: 0 } }),
        }
      }
      const expression = `(() => {
        const maskRules = ${JSON.stringify(TOKEN_MASK_RULES)}
        const maskReplacement = ${JSON.stringify(TOKEN_MASK_REPLACEMENT)}
        const maskQueryKeys = ${MASK_QUERY_KEYS_SOURCE}
        const redact = value => {
          const masked = maskQueryKeys(String(value))
          return maskRules.reduce(
            (text, [source, flags]) => text.replace(new RegExp(source, flags), maskReplacement),
            masked,
          )
        }
        // A masked URL is flagged, so the agent knows its destination changed.
        const maskUrl = (value, flag) => {
          const text = String(value)
          // Long data: URLs are elided by boundSnapshotLinks; masking their
          // bytes first would scan the whole payload for no useful result.
          if (/^data:/iu.test(text) && text.length > 256) return { url: text }
          const url = redact(text)
          return url === text ? { url } : { url, [flag]: true }
        }
        const anchors = Array.from(document.querySelectorAll('a[href]'))
        const links = ${includeLinks} ? anchors.slice(0, ${maxLinks}).map(link => ({
          text: redact((link.innerText || link.getAttribute('aria-label') || '').slice(0, 1024)).trim().slice(0, 120),
          ...maskUrl(link.href, 'urlMasked'),
        })) : []
        const page = maskUrl(location.href, 'pageUrlMasked')
        const bodyText = (document.body?.innerText ?? '').slice(0, ${String(maxChars + 2_048)})
        return {
          title: redact(document.title.slice(0, 4_096)),
          ...page,
          text: redact(bodyText).slice(0, ${maxChars}),
          links,
          totalLinks: anchors.length,
          linksTruncated: ${includeLinks} && anchors.length > links.length,
        }
      })()`
      return withDebugger(tabId, async target => {
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
          awaitPromise: true,
        })
        if (response.exceptionDetails !== undefined) throw new Error('The page snapshot could not be read')
        // The page masks tokens; URL length bounds are applied after masking.
        return boundSnapshotLinks(response.result?.value)
          ?? { title: '', url: '', text: '', links: [], totalLinks: 0, linksTruncated: false }
      })
    }
    case 'page.find': {
      const tabId = requireTabId(params.tabId)
      if (params.limit !== undefined && (!Number.isInteger(params.limit)
        || params.limit < 1 || params.limit > MAX_FIND_RESULTS)) {
        throw new Error('Find limit must be an integer between 1 and ' + String(MAX_FIND_RESULTS))
      }
      const limit = params.limit ?? 20
      if (params.page !== undefined && (!Number.isInteger(params.page) || params.page < 1)) {
        throw new Error('Find page must be a positive integer')
      }
      const page = params.page ?? 1
      if (params.keyword !== undefined && (typeof params.keyword !== 'string'
        || params.keyword.trim() === '' || params.keyword.length > MAX_FIND_KEYWORD_CHARS)) {
        throw new Error('Find keyword must be a non-empty string of at most ' + String(MAX_FIND_KEYWORD_CHARS) + ' characters')
      }
      const keyword = params.keyword
      const hasQuery = typeof params.query === 'string' && params.query.trim() !== ''
      const hasRole = params.role !== undefined
      const hasName = params.name !== undefined
      if (params.query !== undefined && !hasQuery) throw new Error('Find query must be non-empty when supplied')
      if (hasQuery && (hasRole || hasName)) {
        throw new Error('Use query, or role/name, not both')
      }
      if (!hasQuery && !hasRole && !hasName) {
        throw new Error('Find requires query, role, or name')
      }
      if (!hasQuery) {
        if (params.strategy !== undefined) throw new Error('strategy is only valid with query')
        if (hasRole && (typeof params.role !== 'string' || params.role.trim() === ''
          || params.role.length > MAX_FIND_ROLE_CHARS)) {
          throw new Error('Find role must be a non-empty string of at most ' + String(MAX_FIND_ROLE_CHARS) + ' characters')
        }
        if (hasName && (typeof params.name !== 'string' || params.name.trim() === ''
          || params.name.length > MAX_FIND_NAME_CHARS)) {
          throw new Error('Find name must be a non-empty string of at most ' + String(MAX_FIND_NAME_CHARS) + ' characters')
        }
        return findPageAccessible(tabId, params, limit)
      }
      if (typeof params.query !== 'string' || params.query.trim() === ''
        || params.query.length > MAX_FIND_QUERY_CHARS) {
        throw new Error('Find query must be non-empty and at most ' + String(MAX_FIND_QUERY_CHARS) + ' characters')
      }
      const strategy = params.strategy ?? 'css'
      if (strategy !== 'css' && strategy !== 'xpath') throw new Error('Find strategy must be css or xpath')
      const expression = buildFindQueryExpression({ query: params.query, strategy, keyword, page, limit })
      return withDebugger(tabId, async target => {
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression,
          returnByValue: true,
        })
        if (response.exceptionDetails !== undefined) {
          const detail = response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text
            ?? 'The page query could not be evaluated'
          throw new Error(PAGE_ERROR_PREFIX + String(detail))
        }
        if (!isRecord(response.result?.value)) throw new Error('Chrome returned no element matches')
        if (Array.isArray(response.result.value.candidates) && response.result.value.candidates.length > 0) {
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        }
        return { tabId, ...response.result.value }
      })
    }
    case 'page.inspect': {
      const tabId = requireTabId(params.tabId)
      if (!(await readDevtoolsInspectEnabled(chrome.storage))) {
        throw new Error('Element inspection is disabled. Enable Allow DevTools-style element inspection in the extension Settings.')
      }
      if (params.frameId !== undefined) {
        throw new Error('Element inspection works in the main document only; omit frameId')
      }
      if (typeof params.selector !== 'string' || params.selector.trim() === ''
        || params.selector.length > MAX_INSPECT_SELECTOR_CHARS) {
        throw new Error('selector must be a non-empty CSS selector of at most ' + String(MAX_INSPECT_SELECTOR_CHARS) + ' characters')
      }
      let computed
      if (params.computed !== undefined) {
        if (!Array.isArray(params.computed) || params.computed.length > MAX_INSPECT_COMPUTED) {
          throw new Error('computed must be an array of at most ' + String(MAX_INSPECT_COMPUTED) + ' CSS property names')
        }
        computed = normalizeInspectComputed(params.computed)
      }
      if (params.includeRules !== undefined && typeof params.includeRules !== 'boolean') {
        throw new Error('includeRules must be a boolean')
      }
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_INSPECT_CHARS, params.maxChars))
        : DEFAULT_INSPECT_CHARS
      if (maxChars < 64) throw new Error('maxChars is too small for an inspection result')
      return withDebugger(tabId, async target => {
        const result = await inspectElement({
          send: (method, cdpParams) => debuggerCommand(target, method, cdpParams),
          selector: params.selector,
          computed,
          includeRules: params.includeRules !== false,
          maxChars,
          tabId,
        })
        return result
      })
    }
    case 'page.style': {
      const tabId = requireTabId(params.tabId)
      if (!(await readDevtoolsEditEnabled(chrome.storage))) {
        throw new Error('Element editing is disabled. Enable Allow DevTools-style element editing in the extension Settings.')
      }
      if (typeof params.selector !== 'string' || params.selector.trim() === ''
        || params.selector.length > MAX_EDIT_SELECTOR_CHARS) {
        throw new Error('selector must be a non-empty CSS selector of at most ' + String(MAX_EDIT_SELECTOR_CHARS) + ' characters')
      }
      const target = normalizeEditTarget(params.target)
      const declarations = normalizeEditDeclarations(params.declarations)
      let frameId = 0
      if (params.frameId !== undefined) frameId = requireFrameId(params.frameId)
      const args = { selector: params.selector, target, declarations }
      const raw = await runBoundEditInFrame(tabId, frameId, policy, pageApplyStyles, args)
      const shaped = shapeStyleReply(raw, args)
      return { tabId, frameId, ...shaped }
    }
    case 'page.setAttribute': {
      const tabId = requireTabId(params.tabId)
      if (!(await readDevtoolsEditEnabled(chrome.storage))) {
        throw new Error('Element editing is disabled. Enable Allow DevTools-style element editing in the extension Settings.')
      }
      if (typeof params.selector !== 'string' || params.selector.trim() === ''
        || params.selector.length > MAX_EDIT_SELECTOR_CHARS) {
        throw new Error('selector must be a non-empty CSS selector of at most ' + String(MAX_EDIT_SELECTOR_CHARS) + ' characters')
      }
      const nameProblem = editAttributeNameProblem(params.name)
      if (nameProblem !== null) throw new Error(nameProblem)
      if (params.remove !== undefined && typeof params.remove !== 'boolean') throw new Error('remove must be a boolean')
      const remove = params.remove === true
      if (remove && params.value !== undefined) throw new Error('Provide either value or remove: true, not both')
      if (!remove && typeof params.value !== 'string') throw new Error('value is required unless remove is true')
      if (!remove) {
        const valueProblem = editAttributeValueProblem(params.name, params.value)
        if (valueProblem !== null) throw new Error(valueProblem)
        if (params.value.length > MAX_EDIT_ATTRIBUTE_VALUE_CHARS) {
          throw new Error('value must be at most ' + String(MAX_EDIT_ATTRIBUTE_VALUE_CHARS) + ' characters')
        }
      }
      let frameId = 0
      if (params.frameId !== undefined) frameId = requireFrameId(params.frameId)
      const args = remove
        ? { selector: params.selector, name: params.name, remove: true }
        : { selector: params.selector, name: params.name, value: params.value }
      const raw = await runBoundEditInFrame(tabId, frameId, policy, pageApplyAttribute, args)
      const shaped = shapeAttributeReply(raw, args)
      return { tabId, frameId, ...shaped }
    }
    case 'page.html': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_HTML_CHARS, params.maxChars))
        : 50_000
      if (params.selector !== undefined) requireCssSelector(params.selector)
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        const payload = await runInFrame(tabId, frameId, frameHtmlPayload, [params.selector ?? null, maxChars])
        return { tabId, frameId, ...(isRecord(payload) ? payload : {}), source: 'live-dom' }
      }
      return withDebugger(tabId, async target => {
        const nodeId = params.selector === undefined
          ? await rootNodeId(target)
          : await querySelectorNode(target, params.selector)
        const result = await debuggerCommand(target, 'DOM.getOuterHTML', { nodeId })
        if (typeof result.outerHTML !== 'string') throw new Error('Chrome returned no HTML')
        return {
          tabId,
          html: result.outerHTML.slice(0, maxChars),
          totalChars: result.outerHTML.length,
          truncated: result.outerHTML.length > maxChars,
          source: 'live-dom',
        }
      })
    }
    case 'page.evaluate':
    case 'page.frameEvaluate': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.expression !== 'string' || params.expression.trim() === ''
        || params.expression.length > MAX_EVALUATION_CHARS) {
        throw new Error('JavaScript expression must be non-empty and at most ' + String(MAX_EVALUATION_CHARS) + ' characters')
      }
      const timeoutMs = Number.isInteger(params.timeoutMs)
        ? Math.max(1, Math.min(MAX_EVALUATION_TIMEOUT_MS, params.timeoutMs))
        : DEFAULT_EVALUATION_TIMEOUT_MS
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_EVALUATION_RESULT_CHARS, params.maxChars))
        : DEFAULT_EVALUATION_RESULT_CHARS
      if (params.frameId !== undefined) {
        const frameId = requireFrameId(params.frameId)
        const payload = await evaluateInFrame(tabId, frameId, params.expression, maxChars, timeoutMs, policy)
        return { tabId, ...payload }
      }
      if (method === 'page.frameEvaluate') {
        throw new Error('A frameId from dsh_browser_frames is required for a frame evaluation')
      }
      return withDebugger(tabId, async target => {
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression: params.expression,
          returnByValue: true,
          awaitPromise: true,
          timeout: timeoutMs,
        })
        if (response.exceptionDetails !== undefined) {
          const detail = response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text
            ?? 'JavaScript evaluation failed'
          throw new Error(PAGE_ERROR_PREFIX + String(detail))
        }
        return { tabId, ...shapeEvaluationRemote(response.result, maxChars) }
      })
    }
    case 'page.source': {
      const tabId = requireTabId(params.tabId)
      const maxChars = Number.isInteger(params.maxChars)
        ? Math.max(1, Math.min(MAX_SOURCE_CHARS, params.maxChars))
        : 50_000
      return withDebugger(tabId, async target => {
        await debuggerCommand(target, 'Page.enable').catch(() => {})
        const tree = await debuggerCommand(target, 'Page.getResourceTree')
        const frame = tree.frameTree?.frame
        if (!isRecord(frame) || typeof frame.id !== 'string' || typeof frame.url !== 'string') {
          throw new Error('The page resource tree is unavailable')
        }
        let content
        try {
          content = await debuggerCommand(target, 'Page.getResourceContent', { frameId: frame.id, url: frame.url })
        } catch {
          throw new Error('Chrome no longer retains the original main-document content for this tab')
        }
        if (!isRecord(content) || typeof content.content !== 'string') {
          throw new Error('Chrome returned no original source content')
        }
        const text = content.base64Encoded === true ? decodeBase64Utf8(content.content) : content.content
        return {
          tabId,
          url: frame.url,
          source: text.slice(0, maxChars),
          totalChars: text.length,
          truncated: text.length > maxChars,
          base64Encoded: content.base64Encoded === true,
        }
      })
    }
    case 'page.scroll':
    case 'page.scrollTarget': {
      const tabId = requireTabId(params.tabId)
      const mode = validateScrollParams(params)
      const deltaX = params.deltaX ?? 0
      const deltaY = params.deltaY ?? 0
      if (mode === 'xpath' || mode === 'text') {
        return withDebugger(tabId, async target => {
          const resolved = await resolveElementTarget(params, target)
          const info = await targetCommand(() => callNodeFunction(target, resolved.nodeId, SCROLL_TO_VIEW_FUNCTION,
            [], resolved.contextId))
          if (!isRecord(info) || info.visible !== true) {
            throw new Error('The selected element could not be brought into the viewport')
          }
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          return {
            tabId, scrolled: true, ...resolved.result,
            x: (info.left + info.right) / 2,
            y: (info.top + info.bottom) / 2,
            viewportWidth: info.width,
            viewportHeight: info.height,
          }
        })
      }
      if (params.frameId !== undefined || params.containerSelector !== undefined) {
        const frameId = params.frameId ?? 0
        const result = await runInFrame(tabId, frameId, scrollFramePayload, [
          params.selector ?? null, params.containerSelector ?? null, deltaX, deltaY,
        ])
        if (!isRecord(result)) throw new Error('The frame returned no scroll result')
        if (result.error) throw new Error(result.error)
        return { tabId, frameId, ...result }
      }
      return withDebugger(tabId, async target => {
        if (params.selector !== undefined) {
          const nodeId = await querySelectorNode(target, params.selector)
          const info = await callNodeFunction(target, nodeId, SCROLL_TO_VIEW_FUNCTION)
          if (!isRecord(info) || info.visible !== true) {
            throw new Error('The selected element could not be brought into the viewport')
          }
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          return {
            tabId, scrolled: true, selector: params.selector,
            x: (info.left + info.right) / 2,
            y: (info.top + info.bottom) / 2,
            viewportWidth: info.width,
            viewportHeight: info.height,
          }
        }
        const response = await debuggerCommand(target, 'Runtime.evaluate', {
          expression: '(() => { window.scrollBy({ left: ' + String(deltaX)
            + ', top: ' + String(deltaY)
            + ', behavior: "instant" }); return { x: window.scrollX, y: window.scrollY, width: window.innerWidth, height: window.innerHeight } })()',
          returnByValue: true,
        })
        const position = response.result?.value
        if (!isRecord(position)) throw new Error('The page could not be scrolled')
        return { tabId, scrolled: true, ...position }
      })
    }
    case 'page.click': {
      const tabId = requireTabId(params.tabId)
      const mode = requireClickTarget(params)
      return withDebugger(tabId, async target => {
        const clickPoint = await resolveClickPoint(params, mode, target)
        // The press goes to the node chosen above or to nothing: after the
        // cursor animation it is checked again, so a replacement drawn into
        // the same place is never clicked.
        await dispatchClickAt(target, tabId, clickPoint.x, clickPoint.y, clickPoint.beforePress, clickPoint.beforePress)
        return { tabId, clicked: true, ...clickPoint.elementResult, x: clickPoint.x, y: clickPoint.y }
      })
    }
    case 'page.drag': {
      const tabId = requireTabId(params.tabId)
      const traceId = dragTraceByTab.get(tabId)
      const hasSelectors = params.fromSelector !== undefined || params.toSelector !== undefined
      const hasCoordinates = params.fromX !== undefined || params.fromY !== undefined
        || params.toX !== undefined || params.toY !== undefined
      if (hasSelectors === hasCoordinates) {
        throw new Error('Provide both drag selectors or all four drag coordinates')
      }
      const settings = await getBehaviorSettings()
      let durationMs = params.durationMs ?? settings.dragDurationMs
      if (!Number.isSafeInteger(durationMs) || durationMs < MIN_DRAG_DURATION_MS || durationMs > MAX_DRAG_DURATION_MS) {
        throw new Error('durationMs must be an integer between 100 and 2000')
      }
      const animate = true
      return withDebugger(tabId, async target => {
        if (traceId !== undefined) logDragTrace(traceId, 'drag-geometry-start')
        let from
        let to
        if (hasSelectors) {
          if (typeof params.fromSelector !== 'string' || typeof params.toSelector !== 'string') {
            throw new Error('Provide both fromSelector and toSelector')
          }
          requireCssSelector(params.fromSelector, 'The source CSS selector')
          requireCssSelector(params.toSelector, 'The destination CSS selector')
          from = await resolveElementPoint(target, { selector: params.fromSelector })
          to = await resolveElementPoint(target, { selector: params.toSelector })
          const fromViewport = await viewportSize(target)
          if (from.x >= fromViewport.width || from.y >= fromViewport.height) {
            throw new Error('The drag source moved out of view while bringing the destination into view')
          }
          const fromNodeId = await querySelectorNode(target, params.fromSelector)
          const fromHit = await callNodeFunction(target, fromNodeId, CLICK_HIT_TEST_FUNCTION, [from.x, from.y])
          if (fromHit !== true) throw new Error('The drag source is no longer visible at its center point')
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        } else {
          if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
            throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use CSS selectors, then retry.')
          }
          const values = [params.fromX, params.fromY, params.toX, params.toY]
          if (!values.every(Number.isFinite) || values.some(value => value < 0 || value > 10_000)) {
            throw new Error('All drag coordinates must be between 0 and 10000')
          }
          const viewport = await viewportSize(target)
          if (params.fromX >= viewport.width || params.fromY >= viewport.height
            || params.toX >= viewport.width || params.toY >= viewport.height) {
            throw new Error('Drag coordinates must be within the current viewport')
          }
          from = { x: params.fromX, y: params.fromY }
          to = { x: params.toX, y: params.toY }
        }
        const distance = Math.hypot(to.x - from.x, to.y - from.y)
        if (distance < 1) throw new Error('Drag start and end points must be different')
        const steps = Math.max(8, Math.min(40, Math.round(distance / 20)))
        const stepDelayMs = durationMs / steps
        let current = from
        let pressed = false
        try {
          if (animate) {
            if (traceId !== undefined) logDragTrace(traceId, 'cursor-origin-start')
            await visualCursorMove(tabId, from.x, from.y, true)
            if (traceId !== undefined) logDragTrace(traceId, 'cursor-origin-finished')
          }
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved', x: from.x, y: from.y, button: 'none', buttons: 0, modifiers: 0,
          })
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1,
            clickCount: 1, modifiers: 0,
          })
          pressed = true
          if (traceId !== undefined) logDragTrace(traceId, 'drag-loop-start', { method: String(steps) + '-steps' })
          const overlayMove = animate
            ? visualCursorMove(tabId, to.x, to.y, true, durationMs).then(() => {
              if (traceId !== undefined) logDragTrace(traceId, 'cursor-target-finished')
            })
            : Promise.resolve()
          if (animate && traceId !== undefined) logDragTrace(traceId, 'cursor-target-start')
          for (let index = 1; index <= steps; index++) {
            signal?.throwIfAborted()
            await delay(stepDelayMs, signal ?? new AbortController().signal)
            const progress = index / steps
            const eased = progress * progress * (3 - 2 * progress)
            current = {
              x: from.x + (to.x - from.x) * eased,
              y: from.y + (to.y - from.y) * eased,
            }
            await debuggerCommand(target, 'Input.dispatchMouseEvent', {
              type: 'mouseMoved', x: current.x, y: current.y,
              button: 'left', buttons: 1, modifiers: 0,
            })
          }
          await debuggerCommand(target, 'Input.dispatchMouseEvent', {
            type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0,
            clickCount: 1, modifiers: 0,
          })
          pressed = false
          if (traceId !== undefined) logDragTrace(traceId, 'mouse-release-finished')
          await overlayMove
          if (traceId !== undefined) logDragTrace(traceId, 'drag-complete')
          return {
            tabId, dragged: true, from, to, durationMs, steps, animated: animate,
          }
        } finally {
          if (pressed) {
            await debuggerCommand(target, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: current.x, y: current.y, button: 'left', buttons: 0,
              clickCount: 1, modifiers: 0,
            }).catch(() => {})
          }
        }
      })
    }
    case 'page.type': {
      throw new Error('Bulk text insertion (page.type) is not allowed; use page.typeHuman / dsh_browser_type_human so text is entered per keystroke')
    }
    case 'page.typeHuman': {
      const tabId = requireTabId(params.tabId)
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > MAX_HUMAN_TEXT_CHARS) {
        throw new Error('Text must be a non-empty string of at most ' + String(MAX_HUMAN_TEXT_CHARS) + ' characters')
      }
      return typeHumanIntoField(tabId, params.text, params.selector, params.delayMs, signal)
    }
    case 'page.mouseMove': {
      const tabId = requireTabId(params.tabId)
      const mode = requireTargetDeclaration(params)
      const hasSelector = mode === 'selector'
      const hasElement = mode !== undefined
      const hasCoordinates = params.x !== undefined || params.y !== undefined
      if (hasElement === hasCoordinates) throw new Error('Provide a selector, xpath, or text, or both x and y mouse coordinates')
      if (hasSelector) requireCssSelector(params.selector)
      if (hasCoordinates && (!Number.isFinite(params.x) || !Number.isFinite(params.y)
        || params.x < 0 || params.y < 0 || params.x > 10000 || params.y > 10000)) {
        throw new Error('Mouse coordinates must be between 0 and 10000')
      }
      const animate = true
      return withDebugger(tabId, async target => {
        let x = params.x
        let y = params.y
        let elementResult = {}
        let nodeId
        let contextId
        if (mode === 'xpath' || mode === 'text') {
          // Same reachability checks as click (pointer events, viewport, hit
          // test); a disabled control can still be hovered for its tooltip.
          const point = await resolveTargetPoint(target, params, mode, { allowDisabled: true })
          ;({ nodeId, contextId, x, y } = point)
          elementResult = point.result
        } else if (hasSelector) {
          const point = await resolveElementPoint(target, { selector: params.selector })
          x = point.x
          y = point.y
          debuggerTargetsNeedingFreshCoordinates.delete(target)
        } else if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
          throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
        }
        const viewport = await viewportSize(target)
        if (x >= viewport.width || y >= viewport.height) {
          throw new Error('Mouse coordinates are outside the viewport. Scroll the target into view and use current viewport coordinates.')
        }
        if (animate) await visualCursorMove(tabId, x, y, true)
        if (nodeId !== undefined) await requireTargetStillAtPoint(target, nodeId, x, y, contextId)
        await debuggerCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved', x, y, button: 'none', buttons: 0, modifiers: 0,
        })
        return {
          tabId, moved: true, ...elementResult,
          ...(hasSelector ? { selector: params.selector } : {}), x, y, animated: animate,
        }
      })
    }
    case 'page.fill': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      if (typeof params.text !== 'string' || params.text.length > MAX_HUMAN_TEXT_CHARS) {
        throw new Error('Text must be a string of at most ' + String(MAX_HUMAN_TEXT_CHARS) + ' characters')
      }
      if (/[\r\n\t]/u.test(params.text)) {
        throw new Error('Fill text cannot contain tabs or line breaks; use dsh_browser_type_human when those keystrokes are intended')
      }
      const settings = await getBehaviorSettings()
      const delayMs = Number.isInteger(params.delayMs)
        ? Math.max(0, Math.min(MAX_TYPE_DELAY_MS, params.delayMs))
        : settings.baseFlightDelayMs
      return withDebugger(tabId, async target => {
        const nodeId = await querySelectorNode(target, selector)
        // Focus the field, validate it is editable, and select its current text.
        const prepared = await callNodeFunction(target, nodeId, FILL_PREPARE_FUNCTION)
        if (isRecord(prepared) && prepared.selectAllByKey === true) {
          // Number inputs ignore el.select(); select all with Ctrl+A instead.
          // pressKey dispatches Control itself so the input tracker stays balanced.
          await pressKey(target, { key: 'a', code: 'KeyA', virtualKey: 65, modifiers: 2 })
        }
        // Type the replacement character by character (the selection is replaced
        // as we type), because some fields reject paste-style bulk insertion.
        let prevChar = ''
        for (const char of params.text) {
          signal?.throwIfAborted()
          await typeCharacter(target, char, prevChar, delayMs, settings, signal)
          prevChar = char
        }
        await callNodeFunction(target, nodeId, FILL_CHANGE_FUNCTION)
        return { tabId, filled: true, selector, characters: params.text.length, human: true }
      })
    }
    case 'page.submit': {
      const tabId = requireTabId(params.tabId)
      const selector = requireCssSelector(params.selector, 'A non-empty CSS selector')
      if (params.submitter !== undefined) requireCssSelector(params.submitter, 'The submitter selector')
      return withDebugger(tabId, async target => {
        const objectId = await querySelectorObjectId(target, selector)
        const args = params.submitter === undefined
          ? []
          : [{ objectId: await querySelectorObjectId(target, params.submitter) }]
        const response = await debuggerCommand(target, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: SUBMIT_FUNCTION,
          arguments: args,
          returnByValue: true,
          awaitPromise: true,
        })
        if (response.exceptionDetails !== undefined) {
          throw new Error(PAGE_ERROR_PREFIX + String(response.exceptionDetails.exception?.description
            ?? response.exceptionDetails.text ?? 'The form could not be submitted'))
        }
        const value = isRecord(response.result?.value) ? response.result.value : {}
        return {
          tabId,
          attempted: true,
          valid: value.valid === true,
          validationSkipped: value.validationSkipped === true,
          // requestSubmit() was called; it only submits when the form is valid.
          selector,
        }
      })
    }
    case 'page.keypress': {
      const tabId = requireTabId(params.tabId)
      const key = KEYS[params.key] ?? parseKeyChord(params.key)
      if (key === undefined) {
        throw new Error('The requested key is not supported; use a key name (Enter, Tab, Escape, arrows, Home, End, PageUp, PageDown, Space, letters, digits) or a chord like Ctrl+l, Control+Shift+ArrowRight (lowercase chord letters do not add Shift). Window/tab-closing chords (Alt+F4, Ctrl+W, Cmd+W, Ctrl+Shift+Q) are refused')
      }
      return withDebugger(tabId, async target => {
        await pressKey(target, key)
        const hint = keyChordCaseHint(params.key)
        return {
          tabId,
          key: params.key,
          pressed: true,
          modifiers: key.modifiers ?? 0,
          ...(hint === undefined ? {} : { hint }),
        }
      })
    }
    case 'page.screenshot': {
      const tabId = requireTabId(params.tabId)
      // Hide the cosmetic cursor overlay so it never pollutes captures.
      await sendOverlayControl(tabId, 'DSH_CURSOR_HIDE')
      try {
        return await withDebugger(tabId, async target => {
          const response = await debuggerCommand(target, 'Page.captureScreenshot', {
            format: 'png',
            captureBeyondViewport: false,
          })
          if (typeof response.data !== 'string') throw new Error('Chrome returned no screenshot data')
          debuggerTargetsNeedingFreshCoordinates.delete(target)
          const viewport = await readScreenshotViewport(target)
          return {
            tabId,
            data: response.data,
            mimeType: 'image/png',
            ...(viewport === undefined ? {} : { viewport }),
          }
        })
      } finally {
        await sendOverlayControl(tabId, 'DSH_CURSOR_SHOW')
      }
    }
    default:
      throw new Error('Unsupported Chrome browser operation: ' + method)
  }
}

const SCREENSHOT_VIEWPORT_EXPRESSION = '({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio })'

/**
 * Read the CSS-pixel viewport while the debugger is attached, so the plugin can
 * report how screenshot pixels map to click coordinates. Best-effort: never
 * fails the screenshot; undefined when the viewport cannot be read, and the
 * plugin then says the scale is unavailable.
 *
 * The read runs in an isolated world: page scripts there cannot redefine
 * innerWidth, innerHeight, or devicePixelRatio, so a page cannot skew the
 * ratios that later coordinate clicks rely on. innerWidth and innerHeight
 * include the scrollbars, as the captured image does. There is deliberately no
 * Page.getLayoutMetrics fallback: cssLayoutViewport excludes the scrollbars,
 * so its numbers would describe a narrower region than the image.
 */
async function readScreenshotViewport(target) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const contextId = await screenshotIsolatedWorld(target)
      const response = await debuggerCommand(target, 'Runtime.evaluate', {
        expression: SCREENSHOT_VIEWPORT_EXPRESSION,
        contextId,
        returnByValue: true,
      })
      const value = response?.result?.value
      if (!isRecord(value) || !Number.isFinite(value.width) || !Number.isFinite(value.height)) return undefined
      return {
        width: value.width,
        height: value.height,
        ...(Number.isFinite(value.devicePixelRatio) ? { devicePixelRatio: value.devicePixelRatio } : {}),
      }
    } catch {
      // A cached world can outlive its document between the frame-tree read
      // and the evaluation; drop it and build a fresh one once.
      screenshotWorlds.delete(target)
    }
  }
  return undefined
}

/**
 * One isolated world per debugger target and document. A world belongs to one
 * document, so the cache is keyed by the main frame's loaderId and replaced
 * after a navigation; it is dropped with the target object when the debugger
 * detaches. This keeps repeated screenshots from piling up worlds.
 */
const screenshotWorlds = new WeakMap()

async function screenshotIsolatedWorld(target) {
  const tree = await debuggerCommand(target, 'Page.getFrameTree')
  const frame = tree?.frameTree?.frame
  if (typeof frame?.id !== 'string') throw new Error('The page document is unavailable')
  const cached = screenshotWorlds.get(target)
  if (cached !== undefined && typeof frame.loaderId === 'string' && cached.loaderId === frame.loaderId) {
    return cached.contextId
  }
  const world = await debuggerCommand(target, 'Page.createIsolatedWorld', {
    frameId: frame.id,
    worldName: 'dsh-browser-screenshot',
  })
  if (!Number.isInteger(world?.executionContextId)) throw new Error('The page document is unavailable')
  if (typeof frame.loaderId === 'string') {
    screenshotWorlds.set(target, { loaderId: frame.loaderId, contextId: world.executionContextId })
  }
  return world.executionContextId
}

async function getDomainFilter() {
  await ensureTrustedLocalStorage()
  const stored = (await chrome.storage.local.get(DOMAIN_FILTER_KEY))[DOMAIN_FILTER_KEY]
  return compileDomainFilter(stored)
}

function requireDomainAccess(policy, url) {
  if (!policy.allows(url)) throw domainFilterError(policy)
}

function domainFilterError(policy) {
  return new Error('Blocked by the browser domain filter (' + policy.mode + '). Ask the user to review the extension Settings if this tab is needed.')
}

function tabDomainAllows(policy, tab) {
  return policy.allows(tab.url) && (!tab.pendingUrl || policy.allows(tab.pendingUrl))
}

function requireTabDomainAccess(policy, tab) {
  if (!tabDomainAllows(policy, tab)) throw domainFilterError(policy)
}

async function withDomainTabAccess(tabId, policy, signal, operation, closesTab = false) {
  const controller = new AbortController()
  const guardedSignal = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const onNavigation = ({ tabId: changedTabId, frameId, url, documentLifecycle }) => {
    if (changedTabId !== tabId || frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active')) return
    if (!policy.allows(url)) controller.abort(domainFilterError(policy))
  }
  const { onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated } = chrome.webNavigation
  const navigationEvents = [onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated]
  for (const event of navigationEvents) event.addListener(onNavigation)
  try {
    requireTabDomainAccess(policy, await chrome.tabs.get(tabId))
    guardedSignal.throwIfAborted()
    const result = await operation(guardedSignal)
    if (!closesTab) requireTabDomainAccess(policy, await chrome.tabs.get(tabId))
    guardedSignal.throwIfAborted()
    return result
  } catch (error) {
    controller.signal.throwIfAborted()
    throw error
  } finally {
    for (const event of navigationEvents) event.removeListener(onNavigation)
  }
}

async function getTabs(policy) {
  const tabs = await chrome.tabs.query({})
  return tabs
    .filter(tab => Number.isInteger(tab.id) && tabDomainAllows(policy, tab))
    .map(tab => ({
      tabId: tab.id,
      windowId: tab.windowId,
      active: tab.active === true,
      title: typeof tab.title === 'string' ? tab.title : '',
      url: typeof tab.url === 'string' ? tab.url : '',
    }))
}

function requireTabId(value) {
  if (!Number.isInteger(value) || value < 0) throw new Error('A valid Chrome tabId is required')
  return value
}

function httpUrl(value) {
  if (typeof value !== 'string') throw new Error('A URL is required')
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error('The URL is invalid')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS pages can be opened')
  }
  return url.href
}

/**
 * Wait for one tab to load a committed page, bounded by timeoutMs. A 'complete'
 * status only counts when the tab shows a committed page (isCommittedPage), so
 * a new tab's initial blank document is not reported as loaded. A failed
 * navigation also completes, showing Chrome's error document; that settles at
 * once as { loaded: false } instead of waiting out the timeout. Resolves
 * { loaded: true, tab } with the tab as it was at completion, or
 * { loaded: false } on timeout, tab removal, or a failed load. Rejects with the
 * abort reason when signal is cancelled. Every listener and the timer are
 * removed before it settles.
 */
function waitForTabLoad(tabId, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    let settled = false
    let timer
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const settle = (error, loaded) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(loaded)
    }
    const loadedAs = tab => settle(undefined, { loaded: true, tab })
    const notLoaded = () => settle(undefined, { loaded: false })
    const onAbort = () => settle(signal.reason ?? new Error('Tab load wait cancelled'))
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId || changeInfo?.status !== 'complete') return
      // A failed navigation still completes, showing Chrome's error document.
      // Settle then, or the wait would sit until the timeout on a page that
      // already finished failing.
      if (isFailedPage(tab)) notLoaded()
      else if (isCommittedPage(tab)) loadedAs(tab)
    }
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) notLoaded()
    }
    timer = setTimeout(notLoaded, timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    // The tab may already be complete, or gone, when this starts waiting.
    chrome.tabs.get(tabId).then(tab => {
      if (isFailedPage(tab)) notLoaded()
      else if (tab?.status === 'complete' && isCommittedPage(tab)) loadedAs(tab)
    }, notLoaded)
  })
}


// Close a tab and report whether it is gone. A tab already closed counts as
// gone; a failed remove on a tab that still exists does not.
async function closeTabIfOpen(tabId) {
  try {
    await chrome.tabs.remove(tabId)
    return true
  } catch {
    return chrome.tabs.get(tabId).then(() => false, () => true)
  }
}

function navigateTabAndWait(tabId, url, signal, alreadyOpening = false, timeoutMs = NAVIGATION_TIMEOUT_MS) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    let sawLoading = false
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error, tab) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(tab)
    }
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === 'loading') sawLoading = true
      if (changeInfo.status !== 'complete' || !(sawLoading || alreadyOpening)) return
      // A new tab can report 'complete' for its initial blank document before
      // the requested navigation commits; that is not the requested page. A
      // failed navigation is terminal though: it finishes at once showing the
      // error document, so report the tab instead of waiting out the timeout.
      if (isFailedPage(tab) || isCommittedPage(tab)) finish(undefined, tab)
    }
    // A closed tab will never finish loading; say so instead of waiting out
    // the timeout and reporting a misleading timeout error.
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) finish(new Error('The tab was closed before the page finished loading'))
    }
    const onAbort = () => finish(signal.reason ?? new Error('Navigation cancelled'))
    const timer = setTimeout(() => finish(new Error('Navigation did not finish before timeout')), timeoutMs)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    const navigation = alreadyOpening ? chrome.tabs.get(tabId) : chrome.tabs.update(tabId, { url })
    navigation.then(tab => {
      if (tab?.status !== 'complete') return
      // A completed read after the navigation was issued is the navigated page,
      // including Chrome's error document when the navigation failed. Without
      // this a fast-failing navigation would wait out the timeout, because the
      // loading/complete events can arrive before tabs.update resolves.
      if (isFailedPage(tab)) return finish(undefined, tab)
      // Same-URL updates and fast navigations may already be complete by the
      // time tabs.update resolves, before the loading/complete events are seen.
      if (isCommittedPage(tab) && (alreadyOpening || tab.url === url)) finish(undefined, tab)
    }, error => finish(error))
  })
}

function historyTabAndWait(tabId, action, signal, policy) {
  signal?.throwIfAborted()
  return chrome.tabs.get(tabId).then(before => new Promise((resolve, reject) => {
    let sawLoading = false
    let navigationObserved = false
    let navigationMethod = 'chrome-tabs'
    let settled = false
    let settleTimer
    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(settleTimer)
      chrome.tabs.onUpdated.removeListener(onUpdated)
      chrome.tabs.onRemoved.removeListener(onRemoved)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (error, tab) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve({ tab, navigationObserved, navigationMethod })
    }
    const onUpdated = (updatedTabId, changeInfo, tab) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === 'loading') {
        sawLoading = true
        navigationObserved = true
      }
      if (changeInfo.url !== undefined && tab.url !== before.url) navigationObserved = true
      if (changeInfo.status === 'complete' && sawLoading) finish(undefined, tab)
      else if (!sawLoading && changeInfo.url !== undefined && tab.url !== before.url
        && tab.status === 'complete') finish(undefined, tab)
    }
    const onRemoved = removedTabId => {
      if (removedTabId === tabId) finish(new Error('The tab was closed before the page finished loading'))
    }
    const onAbort = () => finish(signal.reason ?? new Error('Navigation cancelled'))
    const timer = setTimeout(() => finish(new Error('Tab navigation did not finish before timeout')), NAVIGATION_TIMEOUT_MS)
    chrome.tabs.onUpdated.addListener(onUpdated)
    chrome.tabs.onRemoved.addListener(onRemoved)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    let operation
    const guardedHistory = action !== 'reload' && policy.mode !== 'off'
    try {
      if (guardedHistory) {
        navigationMethod = 'cdp-history'
        operation = navigateHistoryViaDebugger(tabId, action, policy, signal).then(() => { navigationObserved = true })
      } else operation = action === 'back' ? chrome.tabs.goBack(tabId)
        : action === 'forward' ? chrome.tabs.goForward(tabId)
          : chrome.tabs.reload(tabId)
    } catch (error) {
      finish(error)
      return
    }
    Promise.resolve(operation).catch(async error => {
      signal?.throwIfAborted()
      if (action === 'reload' || guardedHistory) throw error
      try {
        const historyResult = await navigateHistoryViaDebugger(tabId, action, policy, signal)
        navigationObserved = true
        navigationMethod = 'cdp-history'
        return historyResult
      } catch (fallbackError) {
        throw new Error(fallbackError instanceof Error ? fallbackError.message : String(error))
      }
    }).then(() => {
      if (settled) return
      return chrome.tabs.get(tabId).then(tab => {
        if (tab.status === 'complete' && tab.url !== before.url) {
          navigationObserved = true
          finish(undefined, tab)
          return
        }
        // Same-document history steps may not emit a loading event or change the URL.
        settleTimer = setTimeout(() => {
          chrome.tabs.get(tabId).then(current => {
            if (current.status === 'complete') finish(undefined, current)
          }, error => finish(error))
        }, action === 'reload' ? 1_000 : 400)
      }, error => finish(error))
    }, error => finish(error))
  }))
}

async function navigateHistoryViaDebugger(tabId, action, policy = { mode: 'off' }, signal) {
  return withDebugger(tabId, async target => {
    await debuggerCommand(target, 'Page.enable').catch(() => {})
    const history = await debuggerCommand(target, 'Page.getNavigationHistory')
    const index = Number.isInteger(history.currentIndex) ? history.currentIndex : -1
    const targetIndex = action === 'back' ? index - 1 : index + 1
    const entry = Array.isArray(history.entries) ? history.entries[targetIndex] : undefined
    if (!Number.isInteger(entry?.id)) {
      throw new Error(action === 'back'
        ? 'No previous page exists in the tab navigation history'
        : 'No next page exists in the tab navigation history')
    }
    requireDomainAccess(policy, entry.url)
    signal?.throwIfAborted()
    await debuggerCommand(target, 'Page.navigateToHistoryEntry', { entryId: entry.id })
    return { targetUrl: entry.url, targetTitle: entry.title }
  })
}

async function enableTabDialogEvents(tabId, signal) {
  if (!activeDebuggerTargets.has(tabId)) {
    const tab = await chrome.tabs.get(tabId)
    signal?.throwIfAborted()
    // Keep Chrome's ordinary navigation and form behavior available on tabs
    // where Chrome refuses a debugger attachment.
    if (/^https?:\/\//u.test(tab.url ?? '')) await withDebugger(tabId, () => {}).catch(() => {})
  }
  signal?.throwIfAborted()
}

async function detachDebuggerTargetQuietly(target) {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.debugger?.detach === 'function') {
      await chrome.debugger.detach(target)
    }
  } catch {
    // The target may already be gone.
  }
}

/**
 * Bound chrome.debugger.attach so a hung attach cannot hold the tab queue.
 * If the attach resolves after the timeout/abort, detach it so no debugger
 * attachment leaks.
 */
function attachDebuggerTarget(target, signal) {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer
    let abortListener
    const cleanup = () => {
      if (timer !== undefined) { stopReliabilityTimer(timer); timer = undefined }
      if (abortListener !== undefined && signal !== undefined) signal.removeEventListener('abort', abortListener)
      abortListener = undefined
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== undefined) reject(error)
      else resolve(value)
    }
    const onAbort = () => {
      const reason = signal?.reason instanceof Error ? signal.reason : operationInterruptedError()
      finish(reason)
    }
    if (signal?.aborted) {
      onAbort()
      return
    }
    if (signal !== undefined) {
      abortListener = onAbort
      signal.addEventListener('abort', abortListener, { once: true })
    }
    timer = startReliabilityTimer(() => {
      finish(debuggerCommandTimeoutError('chrome.debugger.attach', DEBUGGER_ATTACH_TIMEOUT_MS))
    }, DEBUGGER_ATTACH_TIMEOUT_MS)
    let attachPromise
    try {
      attachPromise = chrome.debugger.attach(target, '1.3')
    } catch (error) {
      finish(error)
      return
    }
    Promise.resolve(attachPromise).then(value => {
      if (settled) {
        // The attach finished after a timeout/abort: do not leak the attachment.
        if (activeDebuggerTargets.get(target.tabId) !== target) void detachDebuggerTargetQuietly(target)
        return
      }
      finish(undefined, value)
    }, error => finish(error))
  })
}

async function withDebugger(tabIdValue, operation) {
  const tabId = requireTabId(tabIdValue)
  const signal = activeTabOperations.get(tabId)?.signal
  signal?.throwIfAborted()
  const traceId = dragTraceByTab.get(tabId)
  const existing = activeDebuggerTargets.get(tabId)
  if (existing !== undefined) {
    if (traceId !== undefined) logDragTrace(traceId, 'debugger-reuse')
    return operation(existing)
  }
  const target = { tabId }
  debuggerTargetsNeedingFreshCoordinates.add(target)
  const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function'
  const attachStartedAt = hasPerf ? performance.now() : Date.now()
  if (traceId !== undefined) logDragTrace(traceId, 'debugger-attach-start')
  await attachDebuggerTarget(target, signal)
  if (traceId !== undefined) {
    logDragTrace(traceId, 'debugger-attach-finished', {
      elapsedMs: Math.round((hasPerf ? performance.now() : Date.now()) - attachStartedAt),
    })
  }
  try {
    signal?.throwIfAborted()
  } catch (error) {
    await detachDebuggerTargetQuietly(target)
    throw error
  }
  const concurrentlyAttached = activeDebuggerTargets.get(tabId)
  if (concurrentlyAttached !== undefined) {
    await detachDebuggerTargetQuietly(target)
    return operation(concurrentlyAttached)
  }
  activeDebuggerTargets.set(tabId, target)
  try {
    await debuggerCommand(target, 'Page.enable')
    await waitForStableViewport(target)
  } catch (error) {
    if (activeDebuggerTargets.get(tabId) === target) {
      activeDebuggerTargets.delete(tabId)
      browserDialogs.delete(tabId)
    }
    await detachDebuggerTargetQuietly(target)
    throw error
  }
  try {
    signal?.throwIfAborted()
  } catch (error) {
    if (activeDebuggerTargets.get(tabId) === target) {
      activeDebuggerTargets.delete(tabId)
      browserDialogs.delete(tabId)
      await detachDebuggerTargetQuietly(target)
    }
    throw error
  }
  return operation(target)
}

async function detachAllDebuggerTargets() {
  const targets = [...activeDebuggerTargets.values()]
  activeDebuggerTargets.clear()
  browserDialogs.clear()
  captureSessions.clear()
  frameChildSessions.clear()
  frameChildSessionSupport.clear()
  frameTabContexts.clear()
  frameProbeWorlds.clear()
  await Promise.all(targets.map(target => chrome.debugger.detach(target).catch(() => {})))
}

/** Validate a frameId supplied by the caller (webNavigation/scripting integer frame id). */
function requireFrameId(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('A valid frameId from page.frames is required')
  }
  return value
}

function requireExcelA1Address(value) {
  if (typeof value !== 'string' || value.length > 32) {
    throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  }
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6}))?$/u.exec(value)
  if (match === null) throw new Error('address must be an A1 cell or range such as A1 or B2:D9')
  const startColumn = excelColumnIndex(match[1])
  const startRow = Number(match[2])
  const endColumn = match[3] === undefined ? startColumn : excelColumnIndex(match[3])
  const endRow = match[4] === undefined ? startRow : Number(match[4])
  if (startColumn > 16_384 || endColumn > 16_384 || startRow > 1_048_576 || endRow > 1_048_576
    || startColumn > endColumn || startRow > endRow) {
    throw new Error('address is outside Excel limits or has its range bounds reversed')
  }
  const normalized = value.replace(/\$/gu, '').toUpperCase()
  return {
    address: value,
    normalized,
    // Excel's name box shows the active cell, which is the range's top-left.
    anchor: normalized.includes(':') ? normalized.split(':')[0] : normalized,
    startRow,
    endRow,
    startColumn,
    endColumn,
  }
}

/** Convert an Excel column number (1-based) to its letters (1 -> A, 16384 -> XFD). */
function excelColumnName(columnNumber) {
  let value = columnNumber
  let name = ''
  while (value > 0) {
    const remainder = (value - 1) % 26
    name = String.fromCharCode(65 + remainder) + name
    value = Math.floor((value - 1) / 26)
  }
  return name
}

/** Convert Excel column letters to a 1-based number (A -> 1, XFD -> 16384). */
function excelColumnIndex(letters) {
  return Array.from(String(letters).toUpperCase()).reduce(
    (total, character) => total * 26 + character.charCodeAt(0) - 64, 0)
}

/**
 * Validate a requested workbook area and build its row-major cell addresses.
 * requireExcelA1Address supplies the A1 grammar, Excel row/column bounds, and
 * parsed numbers, including multi-letter columns such as AA, AZ, and BBZ.
 *
 * Hard shape cap: 1020 rows by 1020 columns (1,040,400 cells). Scans over
 * 100 x 100 cells (10,000 cells) require the large-scan setting, and the
 * configured cell limit (default 100) applies on top of that. Address arrays
 * are only built after those checks pass.
 */
function requireWorkbookArea(value, maxCells = DEFAULT_WORKBOOK_AREA_CELLS, allowLargeScans = false) {
  const parsed = requireExcelA1Address(value)
  const { startRow, endRow, startColumn, endColumn } = parsed
  const rowCount = endRow - startRow + 1
  const columnCount = endColumn - startColumn + 1
  if (rowCount > MAX_WORKBOOK_AREA_ROWS || columnCount > MAX_WORKBOOK_AREA_COLUMNS) {
    throw new Error('The requested area is ' + String(rowCount) + ' rows x ' + String(columnCount)
      + ' columns; the maximum workbook area is ' + String(MAX_WORKBOOK_AREA_ROWS) + ' rows x '
      + String(MAX_WORKBOOK_AREA_COLUMNS) + ' columns (1,040,400 cells). Split it into smaller ranges.')
  }
  const cellCount = rowCount * columnCount
  // A malformed limit falls back to the default, never to an unlimited scan.
  const limit = Number.isSafeInteger(maxCells) && maxCells >= 1 && maxCells <= MAX_WORKBOOK_AREA_SETTING_CELLS
    ? maxCells : DEFAULT_WORKBOOK_AREA_CELLS
  if (cellCount > LARGE_WORKBOOK_AREA_CELL_THRESHOLD && allowLargeScans !== true) {
    const raiseLimit = cellCount > limit
      ? ' Enable "Allow large scans" in Chrome Controller settings (Spreadsheet Settings tab, Excel Online section) and raise the area scan cell limit to at least ' + String(cellCount) + ' cells.'
      : ' Enable "Allow large scans" in Chrome Controller settings (Spreadsheet Settings tab, Excel Online section).'
    const largeScanCells = String(LARGE_WORKBOOK_AREA_CELL_THRESHOLD).replace(/\B(?=(\d{3})+(?!\d))/gu, ',')
    throw new Error('The requested area has ' + String(cellCount) + ' cells; scans over 100 x 100 cells ('
      + largeScanCells + ' cells) are disabled by default.' + raiseLimit
      + ' Estimated scan time: ' + formatWorkbookAreaScanEstimate(cellCount) + '.')
  }
  if (cellCount > limit) {
    throw new Error('The requested area has ' + String(cellCount) + ' cells; the workbook area read limit is '
      + String(limit) + ' cells. Split it into smaller ranges.')
  }
  const columnLabels = []
  for (let column = startColumn; column <= endColumn; column++) columnLabels.push(excelColumnName(column))
  const cells = []
  for (let row = startRow; row <= endRow; row++) {
    for (const columnLabel of columnLabels) cells.push(columnLabel + String(row))
  }
  return {
    normalized: parsed.normalized,
    anchor: parsed.anchor,
    startRow,
    rowCount,
    columnCount,
    cellCount,
    columnLabels,
    cells,
  }
}

/**
 * Total scan budget. The 45 s base covers small areas; larger configured
 * limits grow the budget by one per-cell timeout per cell, up to about 12 days
 * for the 1020 x 1020 maximum, so a slow but successful scan is not cut off
 * early by the extension itself.
 */
function workbookAreaScanBudget(cellCount) {
  return Math.max(MAX_WORKBOOK_AREA_SCAN_MS, cellCount * WORKBOOK_AREA_CELL_TIMEOUT_MS)
}

/** Escape one cell for a Markdown table (pipe, backslash, newlines, tabs). */
function escapeMarkdownWorkbookCell(text) {
  return String(text)
    .replace(/\\/gu, '\\\\')
    .replace(/\|/gu, '\\|')
    .replace(/\r\n|\r|\n/gu, '<br>')
    .replace(/\t/gu, ' ')
}

/**
 * Turn scanned area values into the Markdown reply and values matrix.
 * A null/undefined entry is an unread cell ([unread] in the table, null in
 * values). Values are formula-bar strings. Characters are counted as Unicode
 * code points so an astral character is never split; cells longer than
 * MAX_WORKBOOK_AREA_CELL_CHARS are capped and listed in truncatedCells, and
 * visible truncation is marked with "...".
 */
function renderWorkbookAreaTable(area, cells) {
  const cap = MAX_WORKBOOK_AREA_CELL_CHARS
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
    displayCells.push(escapeMarkdownWorkbookCell(kept) + (truncated ? '...' : ''))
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

function normalizeExcelAddress(value) {
  return typeof value === 'string' ? value.replace(/\$/gu, '').toUpperCase() : ''
}

/** Compare a requested cell value with the formula-bar readback. */
function workbookEditReadbackMatches(requested, actual) {
  // A missing readback (null/undefined) can never verify, even for a clear:
  // String(null ?? '') would otherwise coerce to '' and match an empty request.
  if (actual === null || actual === undefined) return false
  const left = String(requested).trim()
  const right = String(actual).trim()
  if (left === right) return true
  const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)$/u
  return numeric.test(left) && numeric.test(right) && Number(left) === Number(right)
}

function sameExcelSheetName(left, right) {
  return typeof left === 'string' && typeof right === 'string'
    && left.toLowerCase() === right.toLowerCase()
}


/**
 * Wait for a transient Excel edit guard to clear, then require a clean
 * non-editing state. Persisted edit controls mean the user is mid-edit.
 */
async function waitForWorkbookClipboardReady(tabId, frameId, expectedSheetName, signal) {
  let state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
  if (!isRecord(state) || state.recognized !== true) throw new Error('The Excel workbook frame is unavailable')
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
    throw new Error('The active sheet changed before the clipboard command could start')
  }
  const deadline = Date.now() + WORKBOOK_CLIPBOARD_EDIT_GRACE_MS
  while (state.editing === true && Date.now() < deadline) {
    signal?.throwIfAborted()
    await delay(EXCEL_NAVIGATION_POLL_MS, signal ?? new AbortController().signal)
    state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    if (!isRecord(state) || state.recognized !== true) throw new Error('The Excel workbook frame is unavailable')
    if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
      throw new Error('The active sheet changed before the clipboard command could start')
    }
  }
  if (state.editing === true) throw workbookNavigationEditError(state)
  return state
}

/**
 * Move keyboard focus to Excel's idle grid sink without changing the selected
 * range. Clipboard shortcuts only reach the grid's command handler when the
 * grid has focus; a retained Name Box would swallow them.
 */
async function focusWorkbookClipboardGrid(tabId, frameId, expectedSheetName) {
  const focused = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['focus-grid'], 'MAIN')
  if (!isRecord(focused) || typeof focused.error === 'string') {
    throw new Error(PAGE_ERROR_PREFIX + String(focused?.error ?? 'The Excel grid keyboard focus could not be restored'))
  }
  if (!sameExcelSheetName(focused.activeSheetName, expectedSheetName)) {
    throw new Error('The active sheet changed before the clipboard command could run')
  }
  if (focused.editing === true) throw workbookNavigationEditError(focused)
  if (focused.activeElementId !== EXCEL_GRID_KEYBOARD_ID) {
    throw new Error('The Excel grid did not take keyboard focus')
  }
  return focused
}

/** Send one trusted Excel clipboard shortcut through CDP. */
async function sendWorkbookClipboardShortcut(tabId, action, signal) {
  const key = WORKBOOK_CLIPBOARD_SHORTCUTS[action]
  if (key === undefined) throw new Error('Unsupported workbook clipboard action: ' + String(action))
  await withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    await delay(60, signal ?? new AbortController().signal)
    await pressKey(target, key)
  })
}

/**
 * Read only clipboard format names, text length, and Excel-format presence from
 * the page. Content stays in the page; page-level clipboard failures become an
 * unavailable summary instead of leaking a page error string.
 */
async function inspectWorkbookClipboardSummary(tabId, frameId) {
  const unavailable = { available: false, formats: [], textLength: 0, hasText: false, hasExcelFormats: false }
  try {
    const payload = await runInFrame(tabId, frameId, frameWorkbookClipboardPayload, ['clipboard-summary'], 'MAIN')
    if (!isRecord(payload) || payload.available !== true || !Array.isArray(payload.formats)) return unavailable
    return {
      available: true,
      formats: payload.formats.filter(type => typeof type === 'string').slice(0, 32).map(type => type.slice(0, 80)),
      textLength: Number.isFinite(payload.textLength) ? Math.max(0, Math.trunc(payload.textLength)) : 0,
      hasText: payload.hasText === true,
      hasExcelFormats: payload.hasExcelFormats === true,
    }
  } catch {
    return unavailable
  }
}

/** Return page-authored dialog text, capped; callers must fence it in errors. */
async function inspectWorkbookClipboardDialogs(tabId, frameId) {
  try {
    const payload = await runInFrame(tabId, frameId, frameWorkbookClipboardPayload, ['dialogs'], 'MAIN')
    if (!isRecord(payload) || !Array.isArray(payload.dialogs)) return []
    return payload.dialogs.filter(text => typeof text === 'string' && text.trim() !== '').slice(0, 4)
  } catch {
    return []
  }
}

function workbookClipboardDialogError(dialogs) {
  return new Error(PAGE_ERROR_PREFIX + 'Excel is showing a dialog: ' + dialogs.join(' | ').slice(0, 400))
}

function workbookClipboardSummaryResult(summary) {
  return {
    formats: summary.formats,
    textLength: summary.textLength,
    hasText: summary.hasText,
    hasExcelFormats: summary.hasExcelFormats,
  }
}

/**
 * After Ctrl+C/Ctrl+X, poll until the clipboard contains something (Excel
 * formats on the normal async path, or text on a fallback path). When the
 * clipboard cannot be inspected, wait a shorter fixed period and report
 * verification as unavailable rather than failing a dispatched command.
 */
async function confirmWorkbookClipboardWrite(tabId, frameId, signal) {
  const deadline = Date.now() + WORKBOOK_CLIPBOARD_COPY_CONFIRM_TIMEOUT_MS
  let lastSummary = { available: false, formats: [], textLength: 0, hasText: false, hasExcelFormats: false }
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
    if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
    const summary = await inspectWorkbookClipboardSummary(tabId, frameId)
    lastSummary = summary
    if (summary.available === true) {
      if (summary.formats.length > 0 || summary.textLength > 0) {
        // The sync phase is on the clipboard; give the async rich-content write
        // a brief grace period before returning to the caller.
        await delay(WORKBOOK_CLIPBOARD_COPY_ASYNC_GRACE_MS, signal ?? new AbortController().signal)
        return { summary, verified: true }
      }
    } else {
      await delay(WORKBOOK_CLIPBOARD_COPY_FALLBACK_WAIT_MS, signal ?? new AbortController().signal)
      return { summary, verified: null }
    }
    await delay(WORKBOOK_CLIPBOARD_POLL_MS, signal ?? new AbortController().signal)
  }
  const lateDialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
  if (lateDialogs.length > 0) throw workbookClipboardDialogError(lateDialogs)
  return { summary: lastSummary, verified: lastSummary.available === true ? false : null }
}

/**
 * Wait for a paste to apply and settle. Returns the observed post-paste state.
 * Error dialogs abort immediately; an edit guard that persists past the extra
 * wait is reported rather than claiming a clean paste.
 */
async function waitForWorkbookClipboardPaste(tabId, frameId, expectedSheetName, signal) {
  const minimumDeadline = Date.now() + WORKBOOK_CLIPBOARD_PASTE_SETTLE_MS
  const finalDeadline = minimumDeadline + WORKBOOK_CLIPBOARD_PASTE_EXTRA_WAIT_MS
  let lastState = null
  while (Date.now() <= finalDeadline) {
    signal?.throwIfAborted()
    const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
    if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
    let state = null
    try {
      state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    } catch {
      state = null
    }
    if (isRecord(state) && state.recognized === true) {
      if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
        throw new Error('The active sheet changed during paste')
      }
      lastState = state
      if (Date.now() >= minimumDeadline && state.editing !== true) {
        await delay(160, signal ?? new AbortController().signal)
        const lateDialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
        if (lateDialogs.length > 0) throw workbookClipboardDialogError(lateDialogs)
        return state
      }
    }
    await delay(WORKBOOK_CLIPBOARD_POLL_MS, signal ?? new AbortController().signal)
  }
  if (lastState?.editing === true) throw workbookNavigationEditError(lastState)
  if (lastState === null) throw new Error('The workbook state could not be read after pasting')
  return lastState
}

/**
 * Excel Online clipboard tool. Copy/cut/paste are triggered through trusted
 * Ctrl+C/Ctrl+X/Ctrl+V key events after selecting the target through the name
 * box and focusing Excel's grid keyboard sink. The commands are the same
 * CopyPasteCommandHandler commands used by the grid context menu.
 */
async function dispatchWorkbookClipboard(params, signal, policy) {
  const tabId = requireTabId(params.tabId)
  const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
  const action = params.action
  if (typeof action !== 'string' || !WORKBOOK_CLIPBOARD_ACTIONS.includes(action)) {
    throw new Error('action must be one of ' + WORKBOOK_CLIPBOARD_ACTIONS.join(', '))
  }
  const requestedAddress = params.address === undefined ? null : requireExcelA1Address(params.address)
  if (params.sheetName !== undefined
    && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
    throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
  }
  if (action !== 'cancel' && !(await clipboardAccessAllowed())) {
    throw new Error('Clipboard access is disabled. Enable Clipboard access in the extension Settings page to use Excel workbook clipboard commands.')
  }
  signal?.throwIfAborted()
  const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
  if (workbook.state.provider !== 'excel-online') {
    throw new Error('Workbook clipboard commands are currently available only for Excel Online')
  }
  const frameId = workbook.frameId
  let expectedSheetName = workbook.state.activeSheetName
  if (typeof expectedSheetName !== 'string' || expectedSheetName === '') {
    throw new Error('The active Excel sheet name is unavailable')
  }
  if (params.sheetName !== undefined) {
    if (!sameExcelSheetName(params.sheetName, expectedSheetName)) {
      throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
    }
    expectedSheetName = params.sheetName
  }
  let state = await waitForWorkbookClipboardReady(tabId, frameId, expectedSheetName, signal)

  if (action === 'cancel') {
    await focusWorkbookClipboardGrid(tabId, frameId, expectedSheetName)
    const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
    if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await pressKey(target, KEYS.Escape)
    })
    await delay(350, signal ?? new AbortController().signal)
    let after = null
    try {
      after = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    } catch {
      after = null
    }
    if (!isRecord(after) || after.recognized !== true) after = state
    return {
      tabId,
      frameId,
      provider: 'excel-online',
      action: 'cancel',
      sheetName: expectedSheetName,
      confirmed: true,
      cancelled: true,
      address: normalizeExcelAddress(after.address) || null,
      selection: {
        sheetName: after.activeSheetName ?? expectedSheetName,
        address: after.address ?? null,
      },
    }
  }

  let clipboardSummary = null
  if (action === 'paste') {
    clipboardSummary = await inspectWorkbookClipboardSummary(tabId, frameId)
    if (clipboardSummary.available === true && clipboardSummary.formats.length === 0 && clipboardSummary.textLength === 0) {
      throw new Error('The clipboard is empty. Copy an Excel range or write text to the clipboard before pasting.')
    }
  }

  let selection
  let targetAddress
  if (requestedAddress !== null) {
    const navigation = await selectWorkbookCellWithRetry(
      tabId, frameId, requestedAddress.normalized, expectedSheetName, signal, policy)
    if (!isRecord(navigation) || navigation.confirmed !== true) {
      throw new Error(PAGE_ERROR_PREFIX + 'Workbook clipboard could not select ' + requestedAddress.normalized + ': '
        + String(navigation?.reason ?? 'the selection was not confirmed'))
    }
    selection = navigation.selection
    targetAddress = requestedAddress.normalized
  } else {
    if (typeof state.address !== 'string' || state.address === '') {
      throw new Error('The current workbook selection is unavailable in the name box')
    }
    selection = { sheetName: expectedSheetName, address: state.address }
    targetAddress = normalizeExcelAddress(state.address) || state.address
  }

  await focusWorkbookClipboardGrid(tabId, frameId, expectedSheetName)
  const preDialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
  if (preDialogs.length > 0) throw workbookClipboardDialogError(preDialogs)

  if (action === 'paste') {
    await sendWorkbookClipboardShortcut(tabId, 'paste', signal)
    const after = await waitForWorkbookClipboardPaste(tabId, frameId, expectedSheetName, signal)
    const result = {
      tabId,
      frameId,
      provider: 'excel-online',
      action,
      sheetName: expectedSheetName,
      address: targetAddress,
      confirmed: true,
      selection: {
        sheetName: after.activeSheetName ?? expectedSheetName,
        address: after.address ?? null,
      },
    }
    if (clipboardSummary?.available === true) result.clipboard = workbookClipboardSummaryResult(clipboardSummary)
    else result.clipboardVerification = 'unavailable'
    return result
  }

  await sendWorkbookClipboardShortcut(tabId, action, signal)
  const confirmation = await confirmWorkbookClipboardWrite(tabId, frameId, signal)
  if (confirmation.verified === false) {
    throw new Error('Excel did not write the selection to the clipboard. Check the selection and grid focus, then retry.')
  }
  const result = {
    tabId,
    frameId,
    provider: 'excel-online',
    action,
    sheetName: expectedSheetName,
    address: targetAddress,
    confirmed: true,
    selection,
    clipboardVerified: confirmation.verified,
  }
  if (confirmation.summary.available === true) result.clipboard = workbookClipboardSummaryResult(confirmation.summary)
  else result.clipboardVerification = 'unavailable'
  if (action === 'cut') result.pending = true
  return result
}

// ---------------------------------------------------------------------------
// Experimental Google Sheets tool (page.googleSheets). Kept separate from the
// Excel workbook handlers so the existing workbook_* tools and their payloads
// are not changed. All page-derived text in errors is fenced with
// PAGE_ERROR_PREFIX; range reads use the Clipboard setting and restore it.
// ---------------------------------------------------------------------------

async function inspectGoogleSheetsState(tabId) {
  const state = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['state'], 'MAIN')
  if (!isRecord(state)) throw new Error('The Google Sheets frame returned no state')
  if (state.recognized !== true) throw new Error('The requested tab is not a Google Sheets spreadsheet')
  return state
}

async function requireGoogleSheetsMainFrame(tabId) {
  let frame
  try {
    frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 })
  } catch {
    throw new Error('The requested tab is not a Google Sheets spreadsheet')
  }
  if (!isGoogleSheetsUrl(frame?.url)) throw new Error('The requested tab is not a Google Sheets spreadsheet')
}

function sameGoogleSheetsSheetName(left, right) {
  return typeof left === 'string' && typeof right === 'string'
    && left.trim().toLowerCase() === right.trim().toLowerCase()
}

function requireGoogleSheetsSheet(state, requestedSheetName) {
  if (typeof state.activeSheetName !== 'string' || state.activeSheetName === '') {
    throw new Error('The active Google Sheets sheet name is unavailable')
  }
  if (requestedSheetName !== undefined && !sameGoogleSheetsSheetName(state.activeSheetName, requestedSheetName)) {
    throw new Error('The requested sheet does not match the active Google Sheets sheet; sheet switching is not supported')
  }
  return state.activeSheetName
}

function throwGoogleSheetsDialog(state) {
  throw new Error(PAGE_ERROR_PREFIX + 'Google Sheets shows a dialog: ' + String(state?.dialogText ?? '').slice(0, 240)
    + '. Dismiss or respond to the dialog in Chrome before retrying.')
}

function googleSheetsEditingError() {
  return new Error('Google Sheets is currently editing a cell. Commit or cancel the edit, or set discardExistingEdit: true.')
}

function googleSheetsSelectionCovers(selection, requested) {
  return selection.startRow <= requested.startRow && selection.endRow >= requested.endRow
    && selection.startColumn <= requested.startColumn && selection.endColumn >= requested.endColumn
}

async function saveGoogleSheetsClipboard(tabId) {
  if (!(await clipboardAccessAllowed())) {
    throw new Error('Google Sheets range reads use the clipboard. Enable Clipboard access in the extension Settings page after acknowledging the risks, then retry.')
  }
  let original
  try {
    original = await readClipboardFromTab(tabId)
  } catch (error) {
    throw new Error('Could not read the current clipboard before copying the Google Sheets range: ' + String(error?.message ?? error))
  }
  if (!isRecord(original) || typeof original.text !== 'string') {
    throw new Error('Could not read the current clipboard before copying the Google Sheets range')
  }
  return original.text
}

async function copyGoogleSheetsSelectionWithOriginal(tabId, originalText, signal) {
  let captured = null
  let failure = null
  try {
    const armed = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['arm-copy'], 'MAIN')
    if (!isRecord(armed) || armed.armed !== true) throw new Error('The Google Sheets copy listener could not be armed')
    await delay(120, signal ?? new AbortController().signal)
    await withDebugger(tabId, async target => {
      await pressKey(target, { key: 'c', code: 'KeyC', virtualKey: 67, modifiers: 2 })
    })
    const deadline = Date.now() + GOOGLE_SHEETS_COPY_TIMEOUT_MS
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const probe = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['read-copy'], 'MAIN')
      if (isRecord(probe) && probe.captured === true) {
        captured = {
          text: typeof probe.text === 'string' ? probe.text : '',
          types: Array.isArray(probe.types) ? probe.types : [],
        }
        break
      }
      await delay(60, signal ?? new AbortController().signal)
    }
    if (captured === null) {
      throw new Error('Google Sheets did not copy the selected range; make sure the range is selected in the grid and retry')
    }
  } catch (error) {
    failure = error
  }
  await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['clear-copy'], 'MAIN').catch(() => {})
  let restoreFailure = null
  try {
    await clipboardOperation('write', originalText)
  } catch (error) {
    restoreFailure = error
  }
  if (failure) {
    if (restoreFailure) {
      throw new Error(String(failure.message ?? failure) + ' The original clipboard also could not be restored.')
    }
    throw failure
  }
  if (restoreFailure) {
    throw new Error('The Google Sheets range was copied but the original clipboard could not be restored. Copy the desired content again if needed.')
  }
  return captured
}

async function selectGoogleSheetsRange(tabId, address, expectedSheetName, signal) {
  const requested = parseGoogleSheetsAddress(address)
  return withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    let state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    if (state.editing) throw googleSheetsEditingError()
    if (!sameGoogleSheetsSheetName(state.activeSheetName, expectedSheetName)) {
      throw new Error('The active Google Sheets sheet changed before navigation')
    }
    const located = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['locate-name-box'], 'MAIN')
    if (!isRecord(located)) throw new Error('The Google Sheets name box could not be located')
    if (typeof located.error === 'string') throw new Error(located.error)
    const point = located.nameBoxPoint
    if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) {
      throw new Error('The Google Sheets name box has no clickable point')
    }
    if (located.nameBoxObscured === true) {
      throw new Error('The Google Sheets name box is covered or outside the viewport')
    }
    signal?.throwIfAborted()
    await dispatchClickAt(target, tabId, point.x, point.y)
    state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    if (state.editing) throw googleSheetsEditingError()
    if (state.nameBoxFocused !== true) throw new Error('The Google Sheets name box did not take focus')
    await pressKey(target, { key: 'a', code: 'KeyA', virtualKey: 65, modifiers: 2 })
    let previousCharacter = ''
    for (const character of requested.normalized) {
      signal?.throwIfAborted()
      await typeCharacter(target, character, previousCharacter, 0, FAST_TYPE_SETTINGS, signal)
      previousCharacter = character
    }
    state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    if (state.nameBoxFocused !== true) throw new Error('The Google Sheets name box lost focus before Enter')
    if (String(state.nameBox ?? '').replace(/\s+/gu, '').toUpperCase() !== requested.normalized) {
      throw new Error('The Google Sheets name box does not contain the requested address; Enter was not pressed')
    }
    await pressKey(target, KEYS.Enter)
    const deadline = Date.now() + GOOGLE_SHEETS_SELECT_TIMEOUT_MS
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      state = await inspectGoogleSheetsState(tabId)
      if (state.dialogVisible) throwGoogleSheetsDialog(state)
      if (!sameGoogleSheetsSheetName(state.activeSheetName, expectedSheetName)) {
        throw new Error('The active Google Sheets sheet changed during navigation')
      }
      if (state.nameBoxFocused !== true && state.nameBoxReady === true
        && typeof state.nameBox === 'string' && state.nameBox !== '') {
        let actual = null
        try { actual = parseGoogleSheetsAddress(state.nameBox) } catch {}
        if (actual !== null && googleSheetsSelectionCovers(actual, requested)) {
          return { state, requested, selection: actual }
        }
      }
      await delay(GOOGLE_SHEETS_SELECT_POLL_MS, signal ?? new AbortController().signal)
    }
    throw new Error('Google Sheets did not confirm selecting ' + requested.normalized
      + '; the address may be outside the sheet bounds or the selection may still be pending')
  })
}

async function readGoogleSheetsArea(tabId, area, expectedSheetName, signal) {
  const originalText = await saveGoogleSheetsClipboard(tabId)
  const selected = await selectGoogleSheetsRange(tabId, area.normalized, expectedSheetName, signal)
  const captured = await copyGoogleSheetsSelectionWithOriginal(tabId, originalText, signal)
  const extracted = extractAreaCellsFromTsv(captured.text, area, selected.selection.normalized)
  return { cells: extracted.cells, selection: extracted.selection, state: selected.state, copyTypes: captured.types }
}

async function dispatchGoogleSheetsEdit(tabId, params, expectedSheetName, signal) {
  const parsed = parseGoogleSheetsAddress(params.address)
  if (parsed.isRange) throw new Error('address must be a single Google Sheets cell such as B14')
  if (typeof params.value !== 'string' || params.value.length > GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS) {
    throw new Error('value must be a string of at most ' + String(GOOGLE_SHEETS_MAX_EDIT_VALUE_CHARS) + ' characters')
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\t\r\n]/u.test(params.value)) {
    throw new Error('value must be a single line and must not contain control characters or tabs')
  }
  if (params.discardExistingEdit !== undefined && typeof params.discardExistingEdit !== 'boolean') {
    throw new Error('discardExistingEdit must be a boolean')
  }
  let state = await inspectGoogleSheetsState(tabId)
  if (state.dialogVisible) throwGoogleSheetsDialog(state)
  const activeSheet = requireGoogleSheetsSheet(state, expectedSheetName)
  if (state.editing) {
    if (params.discardExistingEdit !== true) throw googleSheetsEditingError()
    await withDebugger(tabId, async target => {
      await pressKey(target, KEYS.Escape)
    })
    const discardDeadline = Date.now() + GOOGLE_SHEETS_SELECT_TIMEOUT_MS
    let discarded = false
    while (Date.now() < discardDeadline) {
      signal?.throwIfAborted()
      state = await inspectGoogleSheetsState(tabId)
      if (state.dialogVisible) throwGoogleSheetsDialog(state)
      if (state.editing !== true) { discarded = true; break }
      await delay(GOOGLE_SHEETS_SELECT_POLL_MS, signal ?? new AbortController().signal)
    }
    if (!discarded) throw new Error('The current Google Sheets edit could not be discarded')
  }
  await selectGoogleSheetsRange(tabId, parsed.normalized, activeSheet, signal)
  await withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    await delay(100, signal ?? new AbortController().signal)
    if (params.value === '') {
      await pressKey(target, KEYS.Delete)
    } else {
      await typeFastIntoTarget(target, params.value, signal)
      await pressKey(target, KEYS.Tab)
    }
  })
  let settledState = null
  let editEndedAt = null
  const settleDeadline = Date.now() + GOOGLE_SHEETS_SELECT_TIMEOUT_MS + 1_000
  while (Date.now() < settleDeadline) {
    signal?.throwIfAborted()
    state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    if (state.editing !== true) {
      if (editEndedAt === null) editEndedAt = Date.now()
      if (Date.now() - editEndedAt >= GOOGLE_SHEETS_EDIT_DIALOG_GRACE_MS) {
        settledState = state
        break
      }
    } else {
      editEndedAt = null
    }
    await delay(GOOGLE_SHEETS_SELECT_POLL_MS, signal ?? new AbortController().signal)
  }
  if (settledState === null) {
    throw new Error('Google Sheets is still editing ' + parsed.normalized + '; the edit was not committed')
  }
  let actual = null
  try { actual = typeof settledState.nameBox === 'string' ? parseGoogleSheetsAddress(settledState.nameBox) : null } catch {}
  if (actual === null || !googleSheetsSelectionCovers(actual, parsed)) {
    const reselected = await selectGoogleSheetsRange(tabId, parsed.normalized, activeSheet, signal)
    settledState = reselected.state
    actual = reselected.selection
  }
  const text = normalizeGoogleSheetsFormulaText(settledState.formulaText)
  const verified = googleSheetsEditReadbackMatches(params.value, text)
  const selectionSheet = settledState.activeSheetName ?? activeSheet
  const result = {
    tabId,
    frameId: 0,
    provider: 'google-sheets',
    requested: { sheetName: activeSheet, address: parsed.normalized },
    committed: true,
    verified,
    selection: {
      sheetName: selectionSheet,
      address: actual.normalized,
      ...(actual.isRange ? { range: actual.normalized } : {}),
    },
    readback: text === null
      ? null
      : { address: actual.normalized, sheetName: selectionSheet, text, editing: false },
  }
  if (text === null) result.readbackReason = 'readback-unavailable'
  state = await inspectGoogleSheetsState(tabId)
  if (state.dialogVisible) throwGoogleSheetsDialog(state)
  return result
}

async function dispatchGoogleSheetsRead(action, tabId, params, expectedSheetName, signal) {
  const sheetsSettings = await readGoogleSheetsSettings(chrome.storage)
  const area = requireGoogleSheetsArea(params.address, sheetsSettings.areaCellLimit, sheetsSettings.allowLargeReads)
  const read = await readGoogleSheetsArea(tabId, area, expectedSheetName, signal)
  const rendered = renderGoogleSheetsAreaTable(area, read.cells)
  const selectionSheet = read.state.activeSheetName ?? expectedSheetName
  const base = {
    tabId,
    frameId: 0,
    provider: 'google-sheets',
    sheetName: selectionSheet,
    address: area.normalized,
    rowCount: area.rowCount,
    columnCount: area.columnCount,
    selection: {
      sheetName: selectionSheet,
      address: read.selection.normalized,
      ...(read.selection.isRange ? { range: read.selection.normalized } : {}),
    },
    source: 'clipboard-tsv',
    fieldAvailability: { displayed: true, raw: false, formulas: false },
    limits: { areaCellLimit: sheetsSettings.areaCellLimit, allowLargeReads: sheetsSettings.allowLargeReads },
  }
  if (action === 'values') {
    return {
      ...base,
      cellsRead: area.cellCount,
      values: rendered.values,
      ...(rendered.truncatedCells.length > 0 ? { truncatedCells: rendered.truncatedCells } : {}),
    }
  }
  return {
    ...base,
    complete: true,
    cellsRead: area.cellCount,
    table: rendered.table,
    values: rendered.values,
    ...(rendered.truncatedCells.length > 0 ? { truncatedCells: rendered.truncatedCells } : {}),
  }
}

async function armGoogleSheetsClipboardProbe(tabId, guardEmptyPaste = false) {
  const args = guardEmptyPaste ? ['arm-clipboard', true] : ['arm-clipboard']
  const armed = await runInFrame(tabId, 0, frameGoogleSheetsPayload, args, 'MAIN')
  if (!isRecord(armed) || armed.armed !== true) {
    throw new Error('The Google Sheets clipboard event listener could not be armed')
  }
}

async function clearGoogleSheetsClipboardProbe(tabId) {
  try {
    await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['clear-clipboard-probe'], 'MAIN')
  } catch {
    // Best effort; the probe is inert once the action returns.
  }
}

/**
 * Wait for the native clipboard event produced by Ctrl+C/X/V and summarize its
 * formats and text length without returning clipboard content.
 */
async function waitForGoogleSheetsClipboardEvent(tabId, expectedType, signal) {
  const deadline = Date.now() + GOOGLE_SHEETS_CLIPBOARD_EVENT_TIMEOUT_MS
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    let probe = null
    try {
      probe = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['read-clipboard-probe'], 'MAIN')
    } catch {
      probe = null
    }
    if (isRecord(probe) && Array.isArray(probe.events)) {
      const event = probe.events.find(item => isRecord(item) && item.type === expectedType)
      if (event !== undefined) {
        const formats = Array.isArray(event.types)
          ? event.types.filter(type => typeof type === 'string' && type !== '').slice(0, 40)
          : []
        const textLength = Number.isFinite(event.textLength) ? Math.max(0, Math.trunc(event.textLength)) : 0
        const fileCount = Number.isFinite(event.fileCount) ? Math.max(0, Math.trunc(event.fileCount)) : 0
        return {
          event: expectedType,
          formats,
          textLength,
          fileCount,
          hasText: formats.includes('text/plain') || textLength > 0,
          hasInternalFormats: formats.some(type => type.startsWith('application/x-vnd.google')
            || type.startsWith('web application/x-vnd.google')),
        }
      }
    }
    await delay(GOOGLE_SHEETS_CLIPBOARD_POLL_MS, signal ?? new AbortController().signal)
  }
  return null
}

function googleSheetsClipboardSelection(address, sheetName) {
  return {
    sheetName,
    address: address.normalized,
    ...(address.isRange ? { range: address.normalized } : {}),
  }
}

/**
 * Google Sheets clipboard tool. Copy/cut/paste are triggered by trusted
 * Ctrl+C/Ctrl+X/Ctrl+V key events after selecting the target in the Name Box;
 * these reach the same docs-copy/docs-cut/docs-paste controller as the grid
 * context menu. Cut leaves the source in place until a paste resolves it.
 */
async function dispatchGoogleSheetsClipboard(tabId, action, params, expectedSheet, signal) {
  let state = await inspectGoogleSheetsState(tabId)
  if (state.dialogVisible) throwGoogleSheetsDialog(state)
  if (!sameGoogleSheetsSheetName(state.activeSheetName, expectedSheet)) {
    throw new Error('The active Google Sheets sheet changed before the clipboard command could start')
  }
  if (state.editing) throw googleSheetsEditingError()
  if (action !== 'cancel' && !(await clipboardAccessAllowed())) {
    throw new Error('Clipboard access is disabled. Enable Clipboard access in the extension Settings page to use Google Sheets clipboard commands.')
  }

  let targetAddress = null
  if (action !== 'cancel' && typeof params.address === 'string' && params.address.trim() !== '') {
    targetAddress = parseGoogleSheetsAddress(params.address).normalized
  }
  if (targetAddress === null) {
    let current = null
    if (typeof state.nameBox === 'string' && state.nameBox.trim() !== '') {
      try { current = parseGoogleSheetsAddress(state.nameBox) } catch {}
    }
    if (current !== null) targetAddress = current.normalized
    else if (action !== 'cancel') throw new Error('The current Google Sheets selection is unavailable in the name box')
  }

  let selected = null
  if (targetAddress !== null) {
    selected = await selectGoogleSheetsRange(tabId, targetAddress, expectedSheet, signal)
    state = selected.state
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    if (state.editing) throw googleSheetsEditingError()
  }

  if (action === 'cancel') {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await delay(60, signal ?? new AbortController().signal)
      await pressKey(target, KEYS.Escape)
    })
    await delay(350, signal ?? new AbortController().signal)
    let after = null
    try { after = await inspectGoogleSheetsState(tabId) } catch { after = null }
    if (!isRecord(after)) after = state
    if (after.dialogVisible === true) throwGoogleSheetsDialog(after)
    let afterParsed = null
    try { afterParsed = typeof after.nameBox === 'string' ? parseGoogleSheetsAddress(after.nameBox) : null } catch {}
    return {
      tabId,
      frameId: 0,
      provider: 'google-sheets',
      action: 'cancel',
      sheetName: expectedSheet,
      confirmed: true,
      cancelled: true,
      ...(targetAddress === null ? {} : { address: targetAddress }),
      selection: afterParsed === null
        ? { sheetName: after.activeSheetName ?? expectedSheet, address: after.nameBox ?? null }
        : googleSheetsClipboardSelection(afterParsed, after.activeSheetName ?? expectedSheet),
    }
  }

  const shortcut = GOOGLE_SHEETS_CLIPBOARD_SHORTCUTS[action]
  if (shortcut === undefined) throw new Error('Unsupported Google Sheets clipboard action: ' + String(action))
  let clipboardEvent = null
  await armGoogleSheetsClipboardProbe(tabId, action === 'paste')
  try {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await delay(80, signal ?? new AbortController().signal)
      await pressKey(target, shortcut)
    })
    const expectedEvent = action === 'paste' ? 'paste' : action
    clipboardEvent = await waitForGoogleSheetsClipboardEvent(tabId, expectedEvent, signal)
    if (clipboardEvent === null) {
      let current = null
      try { current = await inspectGoogleSheetsState(tabId) } catch { current = null }
      if (isRecord(current) && current.dialogVisible === true) throwGoogleSheetsDialog(current)
      throw new Error('Google Sheets did not produce a clipboard ' + action + ' event; make sure the range is selected in the grid and retry')
    }
    if (action === 'paste' && clipboardEvent.formats.length === 0 && clipboardEvent.textLength === 0
      && clipboardEvent.fileCount === 0) {
      throw new Error('The clipboard is empty. Copy a Google Sheets range or write text to the clipboard before pasting.')
    }
    if (action === 'copy' || action === 'cut') {
      if (clipboardEvent.formats.length === 0 && clipboardEvent.textLength === 0 && clipboardEvent.fileCount === 0) {
        throw new Error('Google Sheets did not put the selection on the clipboard')
      }
      await delay(GOOGLE_SHEETS_CLIPBOARD_WRITE_SETTLE_MS, signal ?? new AbortController().signal)
    } else {
      await delay(GOOGLE_SHEETS_CLIPBOARD_PASTE_SETTLE_MS, signal ?? new AbortController().signal)
    }
  } finally {
    await clearGoogleSheetsClipboardProbe(tabId)
  }

  let after = null
  try { after = await inspectGoogleSheetsState(tabId) } catch { after = null }
  if (isRecord(after) && after.dialogVisible === true) throwGoogleSheetsDialog(after)
  let afterParsed = null
  try { afterParsed = isRecord(after) && typeof after.nameBox === 'string' ? parseGoogleSheetsAddress(after.nameBox) : null } catch {}
  const selectionSheet = (isRecord(after) ? after.activeSheetName : null) ?? expectedSheet
  const parsedSelection = action === 'paste'
    ? (afterParsed ?? selected.selection)
    : selected.selection
  const result = {
    tabId,
    frameId: 0,
    provider: 'google-sheets',
    action,
    sheetName: expectedSheet,
    address: targetAddress,
    confirmed: true,
    selection: googleSheetsClipboardSelection(parsedSelection, selectionSheet),
    clipboard: clipboardEvent,
    clipboardVerified: true,
  }
  if (action === 'cut') result.pending = true
  return result
}

async function dispatchGoogleSheetsShortcut(tabId, params, signal) {
  const resolution = resolveGoogleSheetsShortcut({
    shortcut: params.shortcut,
    keys: params.keys,
    category: params.category,
    sequence: params.sequence,
    allowCompatible: params.allowCompatible === true,
    allowContext: params.allowContext === true,
    confirm: params.confirm === true,
  })
  let state = await inspectGoogleSheetsState(tabId)
  if (state.dialogVisible) throwGoogleSheetsDialog(state)
  const activeSheet = requireGoogleSheetsSheet(state, params.sheetName)
  const stateError = googleSheetsShortcutStateError(resolution, state)
  if (stateError !== null) throw new Error(stateError)
  const before = {
    sheetName: state.activeSheetName ?? activeSheet,
    address: state.nameBox ?? null,
    editing: state.editing === true,
    dialogVisible: state.dialogVisible === true,
    nameBoxFocused: state.nameBoxFocused === true,
    activeElementId: state.activeElementId ?? null,
  }
  const chords = resolution.normalizedChords
  await withDebugger(tabId, async target => {
    for (let index = 0; index < chords.length; index += 1) {
      signal?.throwIfAborted()
      const parsed = parseKeyChord(chords[index])
      if (parsed === undefined) throw new Error('Unsupported Google Sheets shortcut chord: ' + chords[index])
      // Shortcut chords are commands, not typed text. Omitting text keeps
      // Shift+Space (row selection), single-letter shortcuts, and function keys
      // from inserting characters while Chrome still receives the real key.
      await pressKey(target, { ...parsed, text: undefined }, { rawKeyDown: true })
      if (index < chords.length - 1) {
        await delay(GOOGLE_SHEETS_SHORTCUT_CHORD_DELAY_MS, signal ?? new AbortController().signal)
      }
    }
  })
  await delay(GOOGLE_SHEETS_SHORTCUT_SETTLE_MS, signal ?? new AbortController().signal)
  let after = null
  try {
    after = await inspectGoogleSheetsState(tabId)
  } catch {}
  const warnings = resolution.warnings.concat(googleSheetsShortcutAfterWarnings(resolution, after))
  return {
    tabId,
    frameId: 0,
    provider: 'google-sheets',
    sheetName: activeSheet,
    shortcut: {
      ...resolution.action,
      keys: resolution.keys,
      sequenceIndex: resolution.sequenceIndex,
      compatible: resolution.compatible,
      preferred: resolution.preferred,
      matchedBy: resolution.matchedBy,
    },
    pressed: true,
    chords: chords.slice(),
    warnings,
    before,
    after: after === null ? null : {
      sheetName: after.activeSheetName ?? null,
      address: after.nameBox ?? null,
      editing: after.editing === true,
      dialogVisible: after.dialogVisible === true,
      nameBoxFocused: after.nameBoxFocused === true,
      formulaFocused: after.formulaFocused === true,
      activeElementId: after.activeElementId ?? null,
    },
    verification: 'state-read',
  }
}

async function dispatchWorkbookShortcuts(params, signal) {
  signal?.throwIfAborted()
  if (!isRecord(params)) throw new Error('Excel shortcut parameters are required')
  if (params.tabId !== undefined || params.frameId !== undefined) {
    throw new Error('tabId and frameId do not apply to the shortcuts action')
  }
  if (params.query !== undefined && (typeof params.query !== 'string' || params.query.trim() === ''
    || params.query.length > 100 || /[\u0000-\u001f\u007f]/u.test(params.query))) {
    throw new Error('query must be 1 to 100 characters of single-line text')
  }
  if (params.category !== undefined && (typeof params.category !== 'string' || params.category.trim() === ''
    || params.category.length > 60 || /[\u0000-\u001f\u007f]/u.test(params.category))) {
    throw new Error('category must be 1 to 60 characters of single-line text')
  }
  if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 50)) {
    throw new Error('limit must be an integer between 1 and 50')
  }
  return listExcelShortcuts({ query: params.query, category: params.category, limit: params.limit })
}

function excelModifierDescriptor(name) {
  if (name === 'Alt') return { key: 'Alt', code: 'AltLeft', virtualKey: 18, bit: 1 }
  if (name === 'Ctrl') return { key: 'Control', code: 'ControlLeft', virtualKey: 17, bit: 2 }
  if (name === 'Meta') return { key: 'Meta', code: 'MetaLeft', virtualKey: 91, bit: 4 }
  if (name === 'Shift') return { key: 'Shift', code: 'ShiftLeft', virtualKey: 16, bit: 8 }
  throw new Error('Unsupported Excel shortcut modifier: ' + String(name))
}

function planExcelShortcutStep(descriptor) {
  if (!isRecord(descriptor) || typeof descriptor.kind !== 'string') {
    throw new Error('The Excel shortcut step plan is invalid')
  }
  if (descriptor.kind === 'modifier') {
    // A bare keytip modifier (Alt, Ctrl, Shift, Meta) must be pressed as a real
    // modifier: its own keydown event carries the modifier bit (for example
    // altKey: true). Excel does not enter Key Tips mode for altKey: false.
    return { kind: 'modifier', modifier: excelModifierDescriptor(descriptor.name) }
  }
  if (descriptor.kind === 'modifier-chord') {
    if (!Array.isArray(descriptor.modifiers) || descriptor.modifiers.length === 0) {
      throw new Error('The Excel shortcut modifier step is invalid')
    }
    return { kind: 'modifier-chord', modifiers: descriptor.modifiers.map(excelModifierDescriptor) }
  }
  if (descriptor.kind === 'chord') {
    const parsed = parseKeyChord(descriptor.canonical)
    if (parsed === undefined) {
      throw new Error('Unsupported Excel shortcut step: ' + String(descriptor.canonical ?? 'unknown'))
    }
    // Keep parsed.text on the plan step: keytip letters need it for their char
    // event; rawKeyDown chords ignore text because dispatchKey only adds text
    // for keyDown events.
    return { kind: 'chord', key: parsed }
  }
  throw new Error('Unsupported Excel shortcut step kind: ' + descriptor.kind)
}

/** Hold a pure modifier chord (for example Alt+Windows) and release it in reverse. */
async function pressModifierChord(target, modifiers) {
  const pressed = []
  let held = 0
  try {
    for (const modifier of modifiers) {
      held |= modifier.bit
      await dispatchKey(target, 'rawKeyDown', {
        key: modifier.key, code: modifier.code, vk: modifier.virtualKey,
      }, held)
      pressed.push(modifier)
    }
  } finally {
    while (pressed.length > 0) {
      const modifier = pressed.pop()
      held &= ~modifier.bit
      await dispatchKey(target, 'keyUp', {
        key: modifier.key, code: modifier.code, vk: modifier.virtualKey,
      }, held).catch(() => {})
    }
  }
}

/**
 * Send one keytip letter (after a bare modifier or modifier chord) with a real
 * char event. Excel consumes keytip letters on keypress/char, not on keydown
 * alone; a rawKeyDown-only letter is ignored and leaves Key Tips active.
 */
async function pressKeytipStep(target, key, signal) {
  // Printable key descriptors (CHAR_KEYS) carry no text field; derive the char
  // from the key itself for keytip letters such as w or h. Named keys and
  // modifier chords stay raw.
  const singleCharacterKey = Array.from(String(key.key)).length === 1
  const text = typeof key.text === 'string' && key.text !== ''
    ? key.text
    : (singleCharacterKey ? key.key : '')
  if (Array.from(text).length !== 1 || (key.modifiers & ~8) !== 0) {
    await pressKey(target, { ...key, text: undefined }, { rawKeyDown: true })
    return
  }
  await dispatchKey(target, 'rawKeyDown', { key: key.key, code: key.code, vk: key.virtualKey }, key.modifiers)
  try {
    signal?.throwIfAborted()
    await debuggerCommand(target, 'Input.dispatchKeyEvent', {
      type: 'char', key: key.key, code: key.code, modifiers: key.modifiers,
      text, unmodifiedText: text,
    })
  } finally {
    await dispatchKey(target, 'keyUp', { key: key.key, code: key.code, vk: key.virtualKey }, key.modifiers).catch(() => {})
  }
}

function summarizeExcelShortcutState(state) {
  if (!isRecord(state)) return null
  return {
    sheetName: typeof state.activeSheetName === 'string' ? state.activeSheetName : null,
    address: typeof state.address === 'string' ? state.address : null,
    editing: state.editing === true,
    dialogVisible: state.dialogVisible === true,
    ...(typeof state.dialogTitle === 'string' && state.dialogTitle !== '' ? { dialogTitle: state.dialogTitle } : {}),
    nameBoxFocused: state.focused === true,
    activeElementId: typeof state.activeElementId === 'string' ? state.activeElementId : null,
    documentFocused: state.documentFocused === true,
  }
}

async function dispatchWorkbookShortcut(params, signal) {
  if (!isRecord(params)) throw new Error('Excel shortcut parameters are required')
  const tabId = requireTabId(params.tabId)
  const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
  if (params.sheetName !== undefined
    && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 31)) {
    throw new Error('sheetName must be a non-empty Excel sheet name of at most 31 characters')
  }
  for (const key of ['allowCommon', 'allowContext', 'confirm']) {
    if (params[key] !== undefined && typeof params[key] !== 'boolean') throw new Error(key + ' must be a boolean')
  }
  const resolution = resolveExcelShortcut({
    shortcut: params.shortcut,
    keys: params.keys,
    category: params.category,
    sequence: params.sequence,
    allowCommon: params.allowCommon,
    allowContext: params.allowContext === true,
    confirm: params.confirm === true,
  })
  const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
  if (workbook.state.provider !== 'excel-online') {
    throw new Error('This tool works on Excel Online. For Google Sheets use dsh_browser_google_sheets actions shortcuts and shortcut.')
  }
  const frameId = workbook.frameId
  let state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
  if (!isRecord(state) || state.recognized !== true) throw new Error('The Excel workbook frame is no longer available')
  const activeSheetName = state.activeSheetName
  if (typeof activeSheetName !== 'string' || activeSheetName === '') {
    throw new Error('The active Excel sheet name is unavailable')
  }
  if (params.sheetName !== undefined && params.sheetName.toLowerCase() !== activeSheetName.toLowerCase()) {
    throw new Error('The requested sheet does not match the active Excel sheet; sheet switching is not supported')
  }
  const stateError = excelShortcutStateError(resolution, state)
  if (stateError !== null) throw new Error(stateError)
  const before = summarizeExcelShortcutState(state)
  let focusRestored = false
  let focusCleared = false
  if (resolution.context !== 'formula' && resolution.context !== 'dialog') {
    if (state.focused === true || state.activeElementId !== EXCEL_GRID_KEYBOARD_ID) {
      // If focus was on the ribbon, menu, or another non-grid control, Excel can
      // retain Key Tips or menu mode. Escape must reach that active ribbon mode
      // BEFORE the grid steals DOM focus; once focus is on the grid, Escape no
      // longer clears the Key Tips handler and the next Alt+letter can type a
      // literal character into the cell. Send Escape first, then focus the grid.
      const hadNonGridFocus = state.focused !== true && state.activeElementId !== null
        && state.activeElementId !== EXCEL_GRID_KEYBOARD_ID
      // Key Tips need a two-phase Escape: one while the ribbon still owns focus,
      // and one after the grid sink takes focus. A single Escape in either order
      // can leave Excel's keytip mode active, so the next Alt+letter only toggles
      // mode off and types the letter into the cell. Short pauses let each phase
      // settle before the next key event.
      if (hadNonGridFocus) {
        await withDebugger(tabId, async target => {
          signal?.throwIfAborted()
          await pressKey(target, KEYS.Escape)
        })
        focusCleared = true
        await delay(300, signal ?? new AbortController().signal)
      }
      let focused = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['focus-grid'], 'MAIN')
      if (!isRecord(focused) || typeof focused.error === 'string') {
        throw new Error(PAGE_ERROR_PREFIX + String(focused?.error ?? 'The Excel grid keyboard focus could not be restored'))
      }
      if (!sameExcelSheetName(focused.activeSheetName, activeSheetName)) {
        throw new Error('The active sheet changed before the shortcut could be sent')
      }
      if (focused.editing === true) {
        throw new Error('Excel is editing a cell. Commit or cancel the edit before sending this shortcut.')
      }
      if (focused.dialogVisible === true) {
        throw new Error('Excel shows a dialog; handle or dismiss it before sending a shortcut.')
      }
      if (focused.activeElementId !== EXCEL_GRID_KEYBOARD_ID) {
        throw new Error('The Excel grid did not take keyboard focus')
      }
      if (hadNonGridFocus) {
        await withDebugger(tabId, async target => {
          signal?.throwIfAborted()
          await pressKey(target, KEYS.Escape)
        })
        await delay(300, signal ?? new AbortController().signal)
        focused = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
        if (!isRecord(focused) || focused.recognized !== true) {
          throw new Error('The Excel workbook frame is no longer available after clearing the ribbon mode')
        }
        if (!sameExcelSheetName(focused.activeSheetName, activeSheetName)) {
          throw new Error('The active sheet changed before the shortcut could be sent')
        }
        if (focused.editing === true) {
          throw new Error('Excel is editing a cell. Commit or cancel the edit before sending this shortcut.')
        }
        if (focused.dialogVisible === true) {
          throw new Error('Excel shows a dialog; handle or dismiss it before sending a shortcut.')
        }
        if (focused.activeElementId !== EXCEL_GRID_KEYBOARD_ID) {
          throw new Error('The Excel grid did not take keyboard focus after clearing the ribbon mode')
        }
      }
      focusRestored = true
      state = focused
    }
  }
  if (state.documentFocused === false) {
    throw new Error('The Excel tab does not have document focus; activate the tab and try again.')
  }
  // Validate every step before sending any key so a bad later step cannot leave
  // a partial keytip or chord sequence behind. Once a bare modifier or modifier
  // chord opens Key Tips, following letter steps are keytip letters and need a
  // char event; held chords elsewhere stay raw key commands.
  let keytipMode = false
  const plan = resolution.steps.map((step, index) => {
    const planned = planExcelShortcutStep(resolution.stepDescriptors[index])
    if (planned.kind === 'modifier' || planned.kind === 'modifier-chord') {
      keytipMode = true
      return planned
    }
    return { ...planned, keytip: keytipMode }
  })
  await withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    await delay(40, signal ?? new AbortController().signal)
    for (let index = 0; index < plan.length; index += 1) {
      signal?.throwIfAborted()
      const step = plan[index]
      if (step.kind === 'modifier') await pressModifierChord(target, [step.modifier])
      else if (step.kind === 'modifier-chord') await pressModifierChord(target, step.modifiers)
      else if (step.keytip === true) await pressKeytipStep(target, step.key, signal)
      else await pressKey(target, step.key, { rawKeyDown: true })
      if (index < plan.length - 1) {
        await delay(EXCEL_SHORTCUT_STEP_DELAY_MS, signal ?? new AbortController().signal)
      }
    }
  })
  await delay(EXCEL_SHORTCUT_SETTLE_MS, signal ?? new AbortController().signal)
  let after = null
  try {
    after = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
  } catch {}
  const warnings = resolution.warnings.concat(excelShortcutAfterWarnings(resolution, after))
  return {
    tabId,
    frameId,
    provider: 'excel-online',
    sheetName: activeSheetName,
    shortcut: {
      ...resolution.action,
      keys: resolution.keys,
      sequenceIndex: resolution.sequenceIndex,
      status: resolution.status,
      common: resolution.common,
      preferred: resolution.preferred,
      windowsKey: resolution.windowsKey,
      matchedBy: resolution.matchedBy,
    },
    pressed: true,
    steps: resolution.steps.slice(),
    focusRestored,
    focusCleared,
    warnings,
    before,
    after: summarizeExcelShortcutState(after),
    selectionVerification: 'name-box-active-cell-only',
    verification: 'state-read',
  }
}

async function dispatchGoogleSheets(params, signal) {
  if (!isRecord(params)) throw new Error('Google Sheets parameters are required')
  const action = params.action
  const actions = ['status', 'navigate', 'edit', 'copy', 'cut', 'paste', 'cancel', 'values', 'search_area', 'probe', 'file', 'shortcuts', 'shortcut']
  if (typeof action !== 'string' || !actions.includes(action)) {
    throw new Error('action must be one of ' + actions.join(', '))
  }
  if (action === 'shortcuts') {
    if (params.query !== undefined && (typeof params.query !== 'string' || params.query.trim() === ''
      || params.query.length > 100 || /[\u0000-\u001f\u007f]/u.test(params.query))) {
      throw new Error('query must be 1 to 100 characters of single-line text')
    }
    if (params.category !== undefined && (typeof params.category !== 'string' || params.category.trim() === ''
      || params.category.length > 60 || /[\u0000-\u001f\u007f]/u.test(params.category))) {
      throw new Error('category must be 1 to 60 characters of single-line text')
    }
    if (params.limit !== undefined && (!Number.isSafeInteger(params.limit) || params.limit < 1 || params.limit > 50)) {
      throw new Error('limit must be an integer between 1 and 50')
    }
    if (params.tabId !== undefined) requireTabId(params.tabId)
    return {
      provider: 'google-sheets',
      ...listGoogleSheetsShortcuts({ query: params.query, category: params.category, limit: params.limit }),
    }
  }
  const tabId = requireTabId(params.tabId)
  if (params.sheetName !== undefined
    && (typeof params.sheetName !== 'string' || params.sheetName.length < 1 || params.sheetName.length > 100)) {
    throw new Error('sheetName must be a non-empty Google Sheets sheet name of at most 100 characters')
  }
  await requireGoogleSheetsMainFrame(tabId)

  if (action === 'shortcut') return await dispatchGoogleSheetsShortcut(tabId, params, signal)

  if (action === 'status') {
    const state = await inspectGoogleSheetsState(tabId)
    const limits = await readGoogleSheetsSettings(chrome.storage)
    return {
      tabId,
      frameId: 0,
      ...state,
      clipboardAccess: await clipboardAccessAllowed(),
      limits: {
        areaCellLimit: limits.areaCellLimit,
        allowLargeReads: limits.allowLargeReads,
        available: limits.available,
      },
      capabilities: {
        status: true, navigate: true, edit: true, copy: true, cut: true, paste: true, cancel: true,
        values: true, searchArea: true, probe: true, file: true, shortcuts: true, shortcut: true,
      },
    }
  }
  if (action === 'probe') {
    const payload = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['probe'], 'MAIN')
    if (!isRecord(payload)) throw new Error('The Google Sheets frame returned no probe result')
    const limits = await readGoogleSheetsSettings(chrome.storage)
    return {
      tabId,
      frameId: 0,
      clipboardAccess: await clipboardAccessAllowed(),
      limits: { areaCellLimit: limits.areaCellLimit, allowLargeReads: limits.allowLargeReads, available: limits.available },
      ...payload,
    }
  }
  if (action === 'file') {
    let state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible) throwGoogleSheetsDialog(state)
    const activeSheet = requireGoogleSheetsSheet(state, params.sheetName)
    const payload = await runInFrame(tabId, 0, frameGoogleSheetsPayload, ['fetch-csv'], 'MAIN')
    if (!isRecord(payload)) throw new Error('The Google Sheets frame returned no CSV result')
    if (typeof payload.error === 'string') throw new Error(payload.error)
    const truncated = truncateGoogleSheetsFileText(payload.text)
    const result = {
      tabId,
      frameId: 0,
      provider: 'google-sheets',
      sheetName: payload.sheetName ?? activeSheet,
      kind: 'text',
      format: 'csv',
      text: truncated.text,
      truncated: truncated.truncated,
      source: 'gviz-csv',
    }
    if (truncated.truncated) result.originalChars = Array.from(String(payload.text ?? '')).length
    return result
  }

  if (['navigate', 'edit', 'values', 'search_area'].includes(action)
    && (typeof params.address !== 'string' || params.address.trim() === '')) {
    throw new Error('address is required for the ' + action + ' action')
  }
  let state = await inspectGoogleSheetsState(tabId)
  if (state.dialogVisible) throwGoogleSheetsDialog(state)
  const expectedSheet = requireGoogleSheetsSheet(state, params.sheetName)
  if (state.editing && action !== 'edit') throw googleSheetsEditingError()
  if (GOOGLE_SHEETS_CLIPBOARD_ACTIONS.includes(action)) {
    return await dispatchGoogleSheetsClipboard(tabId, action, params, expectedSheet, signal)
  }
  if (action === 'navigate') {
    const selected = await selectGoogleSheetsRange(tabId, params.address, expectedSheet, signal)
    return {
      tabId,
      frameId: 0,
      provider: 'google-sheets',
      requested: { sheetName: expectedSheet, address: selected.requested.normalized },
      confirmed: true,
      selection: {
        sheetName: selected.state.activeSheetName ?? expectedSheet,
        address: selected.selection.normalized,
        ...(selected.selection.isRange ? { range: selected.selection.normalized } : {}),
      },
      confirmationSignal: 'name-box-selected',
    }
  }
  if (action === 'edit') return await dispatchGoogleSheetsEdit(tabId, params, expectedSheet, signal)
  if (action === 'values' || action === 'search_area') {
    return await dispatchGoogleSheetsRead(action, tabId, params, expectedSheet, signal)
  }
  throw new Error('Unsupported Google Sheets action')
}

function workbookResizeProviderLabel(provider) {
  return provider === 'google-sheets' ? 'Google Sheets' : 'Excel Online'
}

function workbookResizeMissingBoundaryError(provider, axis, index) {
  return new Error('Could not find the ' + axis + ' ' + String(index) + ' boundary in the visible '
    + workbookResizeProviderLabel(provider) + ' header area. Only boundaries visible from the top-left with no scroll, frozen panes, hidden headers, or right-to-left layout are supported.')
}

async function sendWorkbookResizeMouseMove(target, point, pressed) {
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: point.x, y: point.y,
    button: pressed === true ? 'left' : 'none', buttons: pressed === true ? 1 : 0, modifiers: 0,
  })
}

async function sendWorkbookResizeMousePress(target, point, clickCount) {
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1,
    clickCount: clickCount ?? 1, modifiers: 0,
  })
}

async function sendWorkbookResizeMouseRelease(target, point, clickCount) {
  await debuggerCommand(target, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0,
    clickCount: clickCount ?? 1, modifiers: 0,
  })
}

async function dragWorkbookResizeBoundary(target, start, end, deltaPx, signal) {
  const steps = workbookResizeDragSteps(deltaPx)
  const wait = ms => delay(ms, signal ?? new AbortController().signal)
  let pressed = false
  let current = start
  try {
    await sendWorkbookResizeMouseMove(target, start, false)
    await wait(WORKBOOK_RESIZE_PRESS_DELAY_MS)
    await sendWorkbookResizeMousePress(target, start, 1)
    pressed = true
    await wait(WORKBOOK_RESIZE_PRESS_DELAY_MS)
    for (let step = 1; step <= steps; step++) {
      signal?.throwIfAborted()
      const progress = step / steps
      current = {
        x: start.x + (end.x - start.x) * progress,
        y: start.y + (end.y - start.y) * progress,
      }
      await sendWorkbookResizeMouseMove(target, current, true)
      await wait(WORKBOOK_RESIZE_STEP_DELAY_MS)
    }
    await sendWorkbookResizeMouseRelease(target, end, 1)
    pressed = false
  } finally {
    if (pressed) await sendWorkbookResizeMouseRelease(target, current, 1).catch(() => {})
  }
}

async function doubleClickWorkbookResizeBoundary(target, point, signal) {
  const wait = ms => delay(ms, signal ?? new AbortController().signal)
  let pressed = false
  try {
    await sendWorkbookResizeMouseMove(target, point, false)
    await wait(WORKBOOK_RESIZE_PRESS_DELAY_MS)
    await sendWorkbookResizeMousePress(target, point, 1)
    pressed = true
    await wait(24)
    await sendWorkbookResizeMouseRelease(target, point, 1)
    pressed = false
    await wait(80)
    await sendWorkbookResizeMousePress(target, point, 2)
    pressed = true
    await wait(24)
    await sendWorkbookResizeMouseRelease(target, point, 2)
    pressed = false
  } finally {
    if (pressed) await sendWorkbookResizeMouseRelease(target, point, 1).catch(() => {})
  }
}

async function readWorkbookResizeActivity(tabId, frameId, provider) {
  const payload = provider === 'google-sheets'
    ? await runInFrame(tabId, 0, frameGoogleSheetsResizePayload, ['activity'], 'MAIN')
    : await runInFrame(tabId, frameId, frameWorkbookResizePayload, ['activity'], 'MAIN')
  return isRecord(payload) && payload.active === true
}

async function waitForWorkbookResizeIdle(tabId, frameId, provider, signal) {
  const deadline = Date.now() + WORKBOOK_RESIZE_ACTIVITY_TIMEOUT_MS
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    if (!(await readWorkbookResizeActivity(tabId, frameId, provider))) return true
    await delay(WORKBOOK_RESIZE_ACTIVITY_POLL_MS, signal ?? new AbortController().signal)
  }
  return false
}

async function readGoogleSheetsResizeLayout(tabId) {
  const layout = await runInFrame(tabId, 0, frameGoogleSheetsResizePayload, ['context'], 'MAIN')
  if (!isRecord(layout) || layout.recognized !== true) {
    throw new Error('The Google Sheets header area is unavailable for resizing')
  }
  if (layout.direction === 'rtl') {
    throw new Error('Google Sheets column and row resizing is not supported in right-to-left layouts')
  }
  return layout
}

async function readExcelResizeLayout(tabId, frameId) {
  const layout = await runInFrame(tabId, frameId, frameWorkbookResizePayload, ['context'], 'MAIN')
  if (!isRecord(layout) || layout.recognized !== true) {
    throw new Error('The Excel Online header area is unavailable for resizing')
  }
  if (layout.direction === 'rtl') {
    throw new Error('Excel Online column and row resizing is not supported in right-to-left layouts')
  }
  return layout
}

async function findGoogleSheetsResizeBoundary(tabId, target, axis, index, signal) {
  const layout = await readGoogleSheetsResizeLayout(tabId)
  const plan = workbookResizeScanPlan('google-sheets', axis, layout)
  if (plan === null) throw new Error('Could not locate the Google Sheets column and row header bands')
  const orientation = axis === 'column' ? 'vertical' : 'horizontal'
  let groupCount = 0
  let inGroup = false
  for (let position = plan.from; position <= plan.to; position += plan.step) {
    signal?.throwIfAborted()
    const point = workbookResizeScanPoint(plan, position)
    await sendWorkbookResizeMouseMove(target, point, false)
    await delay(WORKBOOK_RESIZE_HOVER_DELAY_MS, signal ?? new AbortController().signal)
    const overlay = await runInFrame(tabId, 0, frameGoogleSheetsResizePayload, ['overlay', orientation], 'MAIN')
    const match = googleResizeOverlayMatch(overlay, axis, point)
    if (match !== null) {
      if (!inGroup) {
        groupCount += 1
        inGroup = true
        if (groupCount === index) return { positionPx: match.positionPx, startPoint: match.startPoint, layout }
      }
    } else {
      inGroup = false
    }
  }
  return null
}

async function findWorkbookFrameOffset(tabId, frameId) {
  if (frameId === 0) return { x: 0, y: 0 }
  let offset = { x: 0, y: 0 }
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId })
    if (!Array.isArray(frames)) return offset
    const byId = new Map(frames.map(frame => [frame.frameId, frame]))
    const visited = new Set()
    let current = byId.get(frameId)
    while (current !== undefined && current.frameId !== 0 && !visited.has(current.frameId)) {
      visited.add(current.frameId)
      const parentId = current.parentFrameId
      if (!Number.isSafeInteger(parentId)) break
      const iframeRect = await runInFrame(tabId, parentId, function () {
        const visible = Array.from(document.querySelectorAll('iframe')).map(element => {
          const bounds = element.getBoundingClientRect()
          const style = getComputedStyle(element)
          return {
            x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
            visible: bounds.width > 100 && bounds.height > 100
              && style.display !== 'none' && style.visibility !== 'hidden',
          }
        }).filter(item => item.visible)
        visible.sort((left, right) => (right.width * right.height) - (left.width * left.height))
        return visible[0] ?? null
      }, [], 'ISOLATED')
      if (!isRecord(iframeRect) || !Number.isFinite(iframeRect.x) || !Number.isFinite(iframeRect.y)) break
      offset = { x: offset.x + iframeRect.x, y: offset.y + iframeRect.y }
      current = byId.get(parentId)
    }
  } catch {
    return offset
  }
  return offset
}

async function probeExcelResizeCursor(tabId, frameId, target, offset, localPoint, signal) {
  await sendWorkbookResizeMouseMove(target, { x: localPoint.x + offset.x, y: localPoint.y + offset.y }, false)
  await delay(WORKBOOK_RESIZE_HOVER_DELAY_MS, signal ?? new AbortController().signal)
  const probe = await runInFrame(tabId, frameId, frameWorkbookResizePayload,
    ['cursor', { x: localPoint.x, y: localPoint.y }], 'MAIN')
  if (!isRecord(probe) || probe.recognized !== true) return null
  return typeof probe.cursor === 'string' ? probe.cursor : null
}

async function refineExcelResizeCursorZone(tabId, frameId, target, offset, plan, hitPoint, expectedCursor, signal) {
  const hitPosition = plan.stepAxis === 'x' ? hitPoint.x : hitPoint.y
  let minimum = hitPosition
  let maximum = hitPosition
  for (let delta = 1; delta <= 16; delta++) {
    const position = hitPosition - delta
    if (position < 0) break
    const point = workbookResizeScanPoint(plan, position)
    const cursor = await probeExcelResizeCursor(tabId, frameId, target, offset, point, signal)
    if (cursor !== expectedCursor) break
    minimum = position
  }
  for (let delta = 1; delta <= 16; delta++) {
    const point = workbookResizeScanPoint(plan, hitPosition + delta)
    const cursor = await probeExcelResizeCursor(tabId, frameId, target, offset, point, signal)
    if (cursor !== expectedCursor) break
    maximum = hitPosition + delta
  }
  const center = (minimum + maximum) / 2
  return { positionPx: center, startPoint: workbookResizeScanPoint(plan, center) }
}

async function findExcelResizeBoundary(tabId, frameId, target, axis, index, offset, signal) {
  const layout = await readExcelResizeLayout(tabId, frameId)
  const plan = workbookResizeScanPlan('excel-online', axis, layout)
  if (plan === null) throw new Error('Could not locate the Excel Online column and row header bands')
  const expectedCursor = excelResizeCursorName(axis)
  let groupCount = 0
  let inGroup = false
  for (let position = plan.from; position <= plan.to; position += plan.step) {
    signal?.throwIfAborted()
    const point = workbookResizeScanPoint(plan, position)
    const cursor = await probeExcelResizeCursor(tabId, frameId, target, offset, point, signal)
    if (cursor === expectedCursor) {
      if (!inGroup) {
        groupCount += 1
        inGroup = true
        if (groupCount === index) {
          const zone = await refineExcelResizeCursorZone(tabId, frameId, target, offset, plan, point, expectedCursor, signal)
          return { positionPx: zone.positionPx, startPoint: zone.startPoint, layout }
        }
      }
    } else {
      inGroup = false
    }
  }
  return null
}

async function settleAndVerifyWorkbookResize(options) {
  const {
    tabId, frameId, provider, action, axis, index, deltaPx, expectedSheetName, selectionAddress,
    selectionCount = 1, selectedRange = null, before, readAfter, validateAfter, signal,
  } = options
  const idle = await waitForWorkbookResizeIdle(tabId, frameId, provider, signal)
  if (!idle) {
    throw new Error('The spreadsheet did not finish the resize gesture; the resize overlay is still active. Check the sheet before retrying.')
  }
  await delay(WORKBOOK_RESIZE_RELEASE_SETTLE_MS, signal ?? new AbortController().signal)
  await validateAfter()
  let after = await readAfter()
  let verification = verifyResizeBoundary({
    action, beforePx: before.positionPx, afterPx: after?.positionPx ?? null, deltaPx, selectionCount,
  })
  if (after === null || verification.verified !== true) {
    await delay(WORKBOOK_RESIZE_VERIFY_RETRY_DELAY_MS, signal ?? new AbortController().signal)
    await validateAfter()
    after = await readAfter()
    verification = verifyResizeBoundary({
      action, beforePx: before.positionPx, afterPx: after?.positionPx ?? null, deltaPx, selectionCount,
    })
  }
  return {
    tabId, frameId, provider, sheetName: expectedSheetName, action, axis, index,
    ...(action === 'resize' ? { deltaPx } : {}),
    selection: selectionAddress,
    ...(selectionCount > 1 ? { selectionCount, selectedRange } : {}),
    beforePx: verification.beforePx,
    afterPx: verification.afterPx,
    movedPx: verification.movedPx,
    ...(action === 'resize'
      ? { expectedAfterPx: verification.expectedAfterPx ?? null, deltaMatched: verification.deltaMatched === true }
      : {}),
    verified: verification.verified,
    verification: verification.verification,
  }
}

async function performGoogleSheetsResize(options) {
  const { tabId, target, action, params, expectedSheetName, selectionAddress, selectionCount, selectedRange, signal } = options
  const before = await findGoogleSheetsResizeBoundary(tabId, target, params.axis, params.index, signal)
  if (before === null) throw workbookResizeMissingBoundaryError('google-sheets', params.axis, params.index)
  const startPoint = before.startPoint
  if (!workbookResizePointInViewport(startPoint, before.layout.viewport)) {
    throw new Error('The Google Sheets resize boundary is outside the visible viewport')
  }
  await sendWorkbookResizeMouseMove(target, startPoint, false)
  await delay(WORKBOOK_RESIZE_HOVER_DELAY_MS, signal ?? new AbortController().signal)
  const orientation = params.axis === 'column' ? 'vertical' : 'horizontal'
  const overlay = await runInFrame(tabId, 0, frameGoogleSheetsResizePayload, ['overlay', orientation], 'MAIN')
  if (googleResizeOverlayMatch(overlay, params.axis, startPoint) === null) {
    throw new Error('The Google Sheets resize handle disappeared before the gesture started; retry the resize')
  }
  if (action === 'resize') {
    const endPoint = workbookResizeEndPoint(startPoint, params.axis, params.deltaPx)
    if (!workbookResizePointInViewport(endPoint, before.layout.viewport)) {
      throw new Error('The requested deltaPx would move past the visible spreadsheet viewport; use a smaller delta or scroll the target into view')
    }
    await dragWorkbookResizeBoundary(target, startPoint, endPoint, params.deltaPx, signal)
  } else {
    await doubleClickWorkbookResizeBoundary(target, startPoint, signal)
  }
  return await settleAndVerifyWorkbookResize({
    tabId, frameId: 0, provider: 'google-sheets', action, axis: params.axis, index: params.index,
    deltaPx: params.deltaPx, expectedSheetName, selectionAddress, selectionCount, selectedRange, before,
    readAfter: async () => {
      try {
        return await findGoogleSheetsResizeBoundary(tabId, target, params.axis, params.index, signal)
      } catch {
        return null
      }
    },
    validateAfter: async () => {
      const state = await inspectGoogleSheetsState(tabId)
      if (state.dialogVisible === true) throwGoogleSheetsDialog(state)
      if (typeof state.activeSheetName === 'string'
        && !sameGoogleSheetsSheetName(state.activeSheetName, expectedSheetName)) {
        throw new Error('The active Google Sheets sheet changed during the resize')
      }
    },
    signal,
  })
}

async function performExcelWorkbookResize(options) {
  const { tabId, frameId, target, action, params, expectedSheetName, selectionAddress, selectionCount, selectedRange, signal } = options
  const offset = await findWorkbookFrameOffset(tabId, frameId)
  const topViewport = await viewportSize(target)
  const before = await findExcelResizeBoundary(tabId, frameId, target, params.axis, params.index, offset, signal)
  if (before === null) throw workbookResizeMissingBoundaryError('excel-online', params.axis, params.index)
  const localStart = before.startPoint
  const topStart = { x: localStart.x + offset.x, y: localStart.y + offset.y }
  if (!workbookResizePointInViewport(localStart, before.layout.viewport)
    || !workbookResizePointInViewport(topStart, topViewport)) {
    throw new Error('The Excel Online resize boundary is outside the visible viewport')
  }
  const expectedCursor = excelResizeCursorName(params.axis)
  const cursor = await probeExcelResizeCursor(tabId, frameId, target, offset, localStart, signal)
  if (cursor !== expectedCursor) {
    throw new Error('The Excel Online resize boundary no longer shows a resize cursor before the gesture; retry the resize')
  }
  if (action === 'resize') {
    const localEnd = workbookResizeEndPoint(localStart, params.axis, params.deltaPx)
    const topEnd = { x: localEnd.x + offset.x, y: localEnd.y + offset.y }
    if (!workbookResizePointInViewport(localEnd, before.layout.viewport)
      || !workbookResizePointInViewport(topEnd, topViewport)) {
      throw new Error('The requested deltaPx would move past the visible spreadsheet viewport; use a smaller delta or scroll the target into view')
    }
    await dragWorkbookResizeBoundary(target, topStart, topEnd, params.deltaPx, signal)
  } else {
    await doubleClickWorkbookResizeBoundary(target, topStart, signal)
  }
  return await settleAndVerifyWorkbookResize({
    tabId, frameId, provider: 'excel-online', action, axis: params.axis, index: params.index,
    deltaPx: params.deltaPx, expectedSheetName, selectionAddress, selectionCount, selectedRange, before,
    readAfter: async () => {
      try {
        return await findExcelResizeBoundary(tabId, frameId, target, params.axis, params.index, offset, signal)
      } catch {
        return null
      }
    },
    validateAfter: async () => {
      const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
      if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
    },
    signal,
  })
}

async function dispatchWorkbookResize(params, signal) {
  const problem = workbookResizeParamProblem(params)
  if (problem !== null) throw new Error(problem)
  const tabId = requireTabId(params.tabId)
  const provider = params.provider
  const action = params.action === undefined ? 'resize' : params.action
  const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
  const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
  if (workbook.state.provider !== provider) {
    throw new Error('provider "' + provider + '" does not match the active workbook provider ("'
      + String(workbook.state.provider) + '")')
  }
  const frameId = workbook.frameId
  let expectedSheetName
  let selectionAddress = null
  if (provider === 'google-sheets') {
    const ensured = await ensureWorkbookFillSheet(
      tabId, 0, provider, { x: 0, y: 0 }, params.sheetName, signal, 'resizing')
    const state = ensured.state
    expectedSheetName = ensured.sheetName
    selectionAddress = typeof state.nameBox === 'string' ? state.nameBox : null
  } else {
    const offset = await findWorkbookFrameOffset(tabId, frameId)
    const ensured = await ensureWorkbookFillSheet(
      tabId, frameId, provider, offset, params.sheetName, signal, 'resizing')
    const state = ensured.state
    expectedSheetName = ensured.sheetName
    selectionAddress = typeof state.address === 'string' ? state.address : null
  }
  const selectionInfo = resizeSelectionInfo(selectionAddress)
  if (selectionInfo.issue !== null) throw new Error(selectionInfo.issue + ' Select a single cell before resizing.')
  let selectionCount = 1
  let selectedRange = null
  if (selectionInfo.type === 'columns' || selectionInfo.type === 'rows') {
    const selectedAxis = selectionInfo.type === 'columns' ? 'column' : 'row'
    if (params.axis !== selectedAxis) {
      throw new Error('Whole ' + selectionInfo.type + ' are highlighted; set axis to "' + selectedAxis
        + '" or select single cells instead.')
    }
    if (selectionInfo.startIndex !== null && params.index !== selectionInfo.endIndex) {
      throw new Error('Whole ' + selectionInfo.type + ' are highlighted; set index to '
        + String(selectionInfo.endIndex) + ' (the last highlighted ' + selectedAxis
        + ') so the trailing boundary resizes them together.')
    }
    if (selectionInfo.startIndex === null && params.index < selectionInfo.count) {
      throw new Error('The highlighted ' + selectionInfo.type + ' group is too wide for index '
        + String(params.index) + '; set index to the last highlighted ' + selectedAxis
        + ' so the trailing boundary resizes them together.')
    }
    const startIndex = selectionInfo.startIndex !== null
      ? selectionInfo.startIndex
      : params.index - selectionInfo.count + 1
    const endIndex = selectionInfo.startIndex !== null ? selectionInfo.endIndex : params.index
    selectionCount = selectionInfo.count
    selectedRange = selectionInfo.type === 'columns'
      ? fillColumnName(startIndex) + ':' + fillColumnName(endIndex)
      : String(startIndex) + ':' + String(endIndex)
  }
  signal?.throwIfAborted()
  if (provider === 'google-sheets') {
    return await withDebugger(tabId, async target => await performGoogleSheetsResize({
      tabId, target, action, params, expectedSheetName, selectionAddress, selectionCount, selectedRange, signal,
    }))
  }
  return await withDebugger(tabId, async target => await performExcelWorkbookResize({
    tabId, frameId, target, action, params, expectedSheetName, selectionAddress, selectionCount, selectedRange, signal,
  }))
}

// ---------------------------------------------------------------------------
// Spreadsheet fill-handle tool (page.workbookFill). One cross-provider flow:
// select the source range, prime and measure the fill handle with trusted
// pointer input, drag or double-click it, handle Excel's Auto Fill Options,
// then verify with clipboard TSV snapshots. Google and Excel keep separate
// selection, clipboard, and popup helpers; the orchestration lives below.
// ---------------------------------------------------------------------------

function workbookFillProviderLabel(provider) {
  return provider === 'google-sheets' ? 'Google Sheets' : 'Excel Online'
}

function pointInsideWorkbookFillViewport(point, viewport) {
  return Number.isFinite(point?.x) && Number.isFinite(point?.y)
    && Number.isFinite(viewport?.width) && Number.isFinite(viewport?.height)
    && point.x >= 0 && point.y >= 0 && point.x < viewport.width && point.y < viewport.height
}

async function readWorkbookFillTopViewport(tabId) {
  return await withDebugger(tabId, async target => await viewportSize(target))
}

async function clickWorkbookFillTopPoint(tabId, point, signal) {
  // Reuse the browser's ordinary click path (virtual cursor arrival, then the
  // real mouse move/press/release). This is the path proven to activate Excel's
  // Fluent UI buttons and worksheet tabs; a hand-rolled paced click did not open
  // the Auto Fill Options menu even at the correct coordinates.
  await withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    await dispatchClickAt(target, tabId, point.x, point.y)
  })
  await delay(120, signal ?? new AbortController().signal)
}

async function clickWorkbookFillLocalPoint(tabId, offset, localPoint, signal) {
  await clickWorkbookFillTopPoint(tabId, { x: localPoint.x + offset.x, y: localPoint.y + offset.y }, signal)
}

async function pressWorkbookFillEscape(tabId, signal) {
  await withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    await delay(60, signal ?? new AbortController().signal)
    await pressKey(target, KEYS.Escape)
  })
  await delay(120, signal ?? new AbortController().signal)
}

async function clearWorkbookFillCopyMarquee(tabId, signal) {
  try {
    await pressWorkbookFillEscape(tabId, signal)
  } catch {
    // Best effort: verification already has the copied values in memory.
  }
}

async function activateGoogleFillSheet(tabId, sheetName, signal) {
  const payload = await runInFrame(tabId, 0, frameGoogleSheetsFillPayload, ['sheet-tab', { sheetName }], 'MAIN')
  if (!isRecord(payload) || payload.recognized !== true) throw new Error('The Google Sheets sheet tabs are unavailable')
  const match = payload.match
  if (!isRecord(match)) {
    throw new Error('The requested Google Sheets sheet tab is not visible; only visible tabs can be activated')
  }
  if (match.active === true) return
  if (match.hit !== true || !isRecord(match.center)) {
    throw new Error('The requested Google Sheets sheet tab is covered or outside the viewport')
  }
  await clickWorkbookFillTopPoint(tabId, match.center, signal)
  const deadline = Date.now() + WORKBOOK_FILL_SHEET_SWITCH_TIMEOUT_MS
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible === true) throwGoogleSheetsDialog(state)
    if (sameGoogleSheetsSheetName(state.activeSheetName, sheetName)) {
      await delay(250, signal ?? new AbortController().signal)
      return
    }
    await delay(WORKBOOK_FILL_SHEET_SWITCH_POLL_MS, signal ?? new AbortController().signal)
  }
  throw new Error('Google Sheets did not activate sheet "' + sheetName + '"; the sheet tab may be out of view or still loading')
}

async function activateExcelFillSheet(tabId, frameId, sheetName, offset, signal) {
  const payload = await runInFrame(tabId, frameId, frameWorkbookFillPayload, ['sheet-tab', { sheetName }], 'MAIN')
  if (!isRecord(payload) || payload.recognized !== true) throw new Error('The Excel worksheet tabs are unavailable')
  const match = payload.match
  if (!isRecord(match)) {
    throw new Error('The requested Excel worksheet tab is not visible; only visible tabs can be activated')
  }
  if (match.active === true) return
  if (match.hit !== true || !isRecord(match.center)) {
    throw new Error('The requested Excel worksheet tab is covered or outside the viewport')
  }
  await clickWorkbookFillLocalPoint(tabId, offset, match.center, signal)
  const deadline = Date.now() + WORKBOOK_FILL_SHEET_SWITCH_TIMEOUT_MS
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const visual = await runInFrame(tabId, frameId, frameWorkbookFillPayload, ['sheet-tab', { sheetName }], 'MAIN')
    const active = isRecord(visual) && isRecord(visual.match) && visual.match.active === true
    if (active) {
      const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
      if (isRecord(state) && sameExcelSheetName(state.activeSheetName, sheetName)
        && state.nameBoxReady === true && state.editing !== true) {
        const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
        if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
        await delay(200, signal ?? new AbortController().signal)
        return
      }
    }
    await delay(WORKBOOK_FILL_SHEET_SWITCH_POLL_MS, signal ?? new AbortController().signal)
  }
  throw new Error('Excel did not activate worksheet "' + sheetName + '"; the sheet tab may be out of view or still loading')
}

async function readWorkbookFillState(tabId, frameId, provider, operation = 'filling') {
  if (provider === 'google-sheets') {
    const state = await inspectGoogleSheetsState(tabId)
    if (state.dialogVisible === true) throwGoogleSheetsDialog(state)
    if (state.editing === true) throw new Error('Google Sheets is currently editing a cell. Commit or cancel the edit before ' + operation + '.')
    if (typeof state.activeSheetName !== 'string' || state.activeSheetName === '') {
      throw new Error('The active Google Sheets sheet name is unavailable')
    }
    return state
  }
  const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
  if (!isRecord(state) || state.recognized !== true) throw new Error('The Excel workbook frame is unavailable')
  if (state.editing === true) throw workbookNavigationEditError(state)
  if (typeof state.activeSheetName !== 'string' || state.activeSheetName === '') {
    throw new Error('The active Excel sheet name is unavailable')
  }
  const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
  if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
  return state
}

// Shared by fill and resize: read the active workbook state, optionally activate
// a visible sheet tab, then confirm the requested sheet is active.
async function ensureWorkbookFillSheet(tabId, frameId, provider, offset, requestedSheetName, signal, operation = 'filling') {
  const sameSheet = provider === 'google-sheets' ? sameGoogleSheetsSheetName : sameExcelSheetName
  let state = await readWorkbookFillState(tabId, frameId, provider, operation)
  if (requestedSheetName !== undefined && !sameSheet(state.activeSheetName, requestedSheetName)) {
    if (provider === 'google-sheets') await activateGoogleFillSheet(tabId, requestedSheetName, signal)
    else await activateExcelFillSheet(tabId, frameId, requestedSheetName, offset, signal)
    state = await readWorkbookFillState(tabId, frameId, provider, operation)
    if (!sameSheet(state.activeSheetName, requestedSheetName)) {
      throw new Error('The active sheet changed before the operation could start')
    }
  }
  return { state, sheetName: state.activeSheetName }
}

async function readGoogleSheetsFillHandle(tabId) {
  const payload = await runInFrame(tabId, 0, frameGoogleSheetsFillPayload, ['handle'], 'MAIN')
  if (!isRecord(payload) || payload.recognized !== true) {
    throw new Error('The Google Sheets fill handle is unavailable in the top-level frame')
  }
  if (payload.direction === 'rtl') throw new Error('Google Sheets fill is not supported in right-to-left layouts')
  return payload
}

async function readExcelFillHandle(tabId, frameId) {
  const payload = await runInFrame(tabId, frameId, frameWorkbookFillPayload, ['handle'], 'MAIN')
  if (!isRecord(payload) || payload.recognized !== true) {
    throw new Error('The Excel Online fill handle is unavailable in the editor frame')
  }
  if (payload.direction === 'rtl') throw new Error('Excel Online fill is not supported in right-to-left layouts')
  return payload
}

function googleFillHandlePoint(payload) {
  if (!isRecord(payload) || payload.recognized !== true) return null
  const cover = payload.cover
  if (!isRecord(cover) || cover.width < 6 || cover.height < 6 || !isRecord(payload.center)) return null
  const point = { x: payload.center.x, y: payload.center.y }
  if (!pointInsideWorkbookFillViewport(point, payload.viewport)) return null
  return {
    pointTop: point,
    pointLocal: point,
    viewport: payload.viewport,
    handle: cover,
    hit: payload.hit,
    payload,
  }
}

function excelFillHandlePoint(payload, offset, topViewport) {
  if (!isRecord(payload) || payload.recognized !== true) return null
  const handle = payload.handle
  if (!isRecord(handle) || handle.width < 4 || handle.height < 4 || !isRecord(payload.center)) return null
  const localPoint = { x: payload.center.x, y: payload.center.y }
  if (!pointInsideWorkbookFillViewport(localPoint, payload.viewport)) return null
  const topPoint = { x: localPoint.x + offset.x, y: localPoint.y + offset.y }
  if (!pointInsideWorkbookFillViewport(topPoint, topViewport)) return null
  return {
    pointTop: topPoint,
    pointLocal: localPoint,
    viewport: payload.viewport,
    topViewport,
    handle,
    hit: payload.hit,
    payload,
  }
}

async function hoverGoogleFillHandle(tabId, signal) {
  const initial = await readGoogleSheetsFillHandle(tabId)
  const first = googleFillHandlePoint(initial)
  if (first === null) {
    throw new Error('The Google Sheets fill handle is unavailable or clipped for the selected source range; merged or unusual selections are not supported')
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await sendWorkbookResizeMouseMove(target, first.pointTop, false)
    })
    await delay(WORKBOOK_FILL_HOVER_SETTLE_MS, signal ?? new AbortController().signal)
    const current = await readGoogleSheetsFillHandle(tabId)
    const point = googleFillHandlePoint(current)
    if (point !== null && point.hit?.isHandle === true) return point
  }
  throw new Error('The Google Sheets fill handle could not be hovered or hit-tested; keep the source range visible and retry')
}

async function hoverExcelFillHandle(tabId, frameId, offset, topViewport, signal) {
  const initial = await readExcelFillHandle(tabId, frameId)
  const first = excelFillHandlePoint(initial, offset, topViewport)
  if (first === null) {
    throw new Error('The Excel Online fill handle is unavailable, clipped, or outside the viewport for the selected source range')
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await sendWorkbookResizeMouseMove(target, first.pointTop, false)
    })
    await delay(WORKBOOK_FILL_HOVER_SETTLE_MS, signal ?? new AbortController().signal)
    const current = await readExcelFillHandle(tabId, frameId)
    const point = excelFillHandlePoint(current, offset, topViewport)
    if (point !== null && point.hit?.isHandle === true) return point
  }
  throw new Error('The Excel Online fill handle could not be hovered or hit-tested; keep the source range visible and retry')
}

function verifyExcelFillSelection(navigation, requested) {
  if (!isRecord(navigation) || navigation.confirmed !== true) {
    throw new Error(PAGE_ERROR_PREFIX + 'Workbook fill could not select ' + requested.normalized + ': '
      + String(navigation?.reason ?? 'the selection was not confirmed'))
  }
  if (requested.isRange) {
    if (navigation.selection?.range !== requested.normalized) {
      throw new Error('Excel selected a different range than requested; merged or expanded selections are not supported for fill')
    }
  } else if (normalizeExcelAddress(navigation.selection?.address) !== requested.anchor) {
    throw new Error('Excel selected a different cell than requested; merged or expanded selections are not supported for fill')
  }
}

async function selectGoogleFillRange(tabId, range, expectedSheetName, signal) {
  const requested = parseWorkbookFillAddress(range)
  if (requested === null) throw new Error('The fill range is not a bounded A1 address')
  const selected = await selectGoogleSheetsRange(tabId, requested.normalized, expectedSheetName, signal)
  if (!isRecord(selected) || !isRecord(selected.selection) || selected.selection.normalized !== requested.normalized) {
    throw new Error('Google Sheets selected a different range than requested; merged or expanded selections are not supported for fill')
  }
  return selected
}

async function selectExcelFillRange(tabId, frameId, range, expectedSheetName, signal, policy) {
  const requested = parseWorkbookFillAddress(range)
  if (requested === null) throw new Error('The fill range is not a bounded A1 address')
  const navigation = await selectWorkbookCellWithRetry(tabId, frameId, requested.normalized, expectedSheetName, signal, policy)
  verifyExcelFillSelection(navigation, requested)
  return navigation
}

async function selectWorkbookFillRange(tabId, frameId, provider, range, expectedSheetName, signal, policy) {
  if (provider === 'google-sheets') return await selectGoogleFillRange(tabId, range, expectedSheetName, signal)
  return await selectExcelFillRange(tabId, frameId, range, expectedSheetName, signal, policy)
}

async function readGoogleFillMatrix(tabId, range, expectedSheetName, signal) {
  const area = requireGoogleSheetsArea(range, WORKBOOK_FILL_MAX_CELLS, true)
  const result = await readGoogleSheetsArea(tabId, area, expectedSheetName, signal)
  const rows = []
  for (let row = 0; row < area.rowCount; row++) {
    rows.push(result.cells.slice(row * area.columnCount, (row + 1) * area.columnCount))
  }
  await clearWorkbookFillCopyMarquee(tabId, signal)
  return rows
}

async function readExcelFillClipboardText(tabId, originalText, signal) {
  const started = Date.now()
  let lastText = null
  while (Date.now() - started < WORKBOOK_FILL_CLIPBOARD_TIMEOUT_MS) {
    signal?.throwIfAborted()
    try {
      const clip = await readClipboardFromTab(tabId)
      lastText = typeof clip.text === 'string' ? clip.text : ''
    } catch {
      await delay(WORKBOOK_FILL_CLIPBOARD_POLL_MS, signal ?? new AbortController().signal)
      continue
    }
    if (/retrieving data/iu.test(lastText)) {
      await delay(200, signal ?? new AbortController().signal)
      continue
    }
    if (lastText !== originalText) return lastText
    if (Date.now() - started >= 500) return lastText
    await delay(WORKBOOK_FILL_CLIPBOARD_POLL_MS, signal ?? new AbortController().signal)
  }
  throw new Error('Excel copied the selected range but the clipboard text could not be read; check Clipboard access and retry')
}

async function readExcelFillMatrix(tabId, frameId, range, expectedSheetName, signal, policy) {
  const requested = parseWorkbookFillAddress(range)
  if (requested === null) throw new Error('The verification range is not a bounded A1 address')
  let originalText
  try {
    const clip = await readClipboardFromTab(tabId)
    if (!isRecord(clip) || typeof clip.text !== 'string') throw new Error('The clipboard could not be read')
    originalText = clip.text
  } catch (error) {
    throw new Error('Could not read the current clipboard before verifying filled cells: ' + String(error?.message ?? error))
  }
  let failure = null
  let matrix = null
  try {
    const navigation = await selectWorkbookCellWithRetry(
      tabId, frameId, requested.normalized, expectedSheetName, signal, policy)
    verifyExcelFillSelection(navigation, requested)
    await focusWorkbookClipboardGrid(tabId, frameId, expectedSheetName)
    const dialogs = await inspectWorkbookClipboardDialogs(tabId, frameId)
    if (dialogs.length > 0) throw workbookClipboardDialogError(dialogs)
    await sendWorkbookClipboardShortcut(tabId, 'copy', signal)
    const confirmation = await confirmWorkbookClipboardWrite(tabId, frameId, signal)
    if (confirmation.verified === false) {
      throw new Error('Excel did not write the selected range to the clipboard; the fill could not be verified')
    }
    const text = await readExcelFillClipboardText(tabId, originalText, signal)
    const rows = text === '' ? [] : parseTsv(text)
    matrix = normalizeFillMatrix(rows, requested)
  } catch (error) {
    failure = error
  }
  await clearWorkbookFillCopyMarquee(tabId, signal)
  let restoreFailure = null
  try {
    await clipboardOperation('write', originalText)
  } catch (error) {
    restoreFailure = error
  }
  if (failure !== null) {
    if (restoreFailure !== null) {
      throw new Error(String(failure?.message ?? failure) + ' The original clipboard also could not be restored.')
    }
    throw failure
  }
  if (restoreFailure !== null) {
    throw new Error('Filled cells were read but the original clipboard could not be restored; copy the desired content again if needed.')
  }
  return matrix
}

async function readWorkbookFillMatrix(tabId, frameId, provider, range, expectedSheetName, signal, policy) {
  if (provider === 'google-sheets') return await readGoogleFillMatrix(tabId, range, expectedSheetName, signal)
  return await readExcelFillMatrix(tabId, frameId, range, expectedSheetName, signal, policy)
}

async function readExcelFillPopupPayload(tabId, frameId) {
  const payload = await runInFrame(tabId, frameId, frameWorkbookFillPayload, ['popup'], 'MAIN')
  if (!isRecord(payload) || payload.recognized !== true) throw new Error('The Excel Auto Fill Options popup is unavailable')
  return payload
}

async function waitForExcelFillPopup(tabId, frameId, signal, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let previousCenter = null
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    const payload = await readExcelFillPopupPayload(tabId, frameId)
    const center = payload.buttonCenter
    if (isRecord(payload.button) && isRecord(center)
      && pointInsideWorkbookFillViewport(center, payload.viewport)) {
      // Require the same positioned center on two consecutive polls so React
      // has finished moving the callout away from its hidden template origin.
      if (previousCenter !== null && pointDistance(previousCenter, center) <= 1) return payload
      previousCenter = center
    } else {
      previousCenter = null
    }
    await delay(WORKBOOK_FILL_POPUP_POLL_MS, signal ?? new AbortController().signal)
  }
  return null
}

async function dismissExcelFillPopup(tabId, frameId, signal) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const payload = await readExcelFillPopupPayload(tabId, frameId).catch(() => null)
    if (payload === null || (!isRecord(payload.button) && payload.menuOpen !== true)) return true
    await pressWorkbookFillEscape(tabId, signal)
    await delay(160, signal ?? new AbortController().signal)
  }
  const payload = await readExcelFillPopupPayload(tabId, frameId).catch(() => null)
  return payload === null || (!isRecord(payload.button) && payload.menuOpen !== true)
}

async function handleExcelFillPopupAfterDrag(tabId, frameId, offset, seriesMode, signal) {
  const popup = await waitForExcelFillPopup(tabId, frameId, signal, WORKBOOK_FILL_POPUP_TIMEOUT_MS)
  if (popup === null) {
    if (seriesMode === 'default') {
      return {
        popup: { appeared: false },
        warnings: ['Excel Auto Fill Options did not appear after the drag; the default fill, if any, remains in place.'],
      }
    }
    throw new Error('Excel Auto Fill Options did not appear after the drag; the requested seriesMode was not applied')
  }
  if (seriesMode === 'default') {
    const dismissed = await dismissExcelFillPopup(tabId, frameId, signal)
    return {
      popup: { appeared: true, chosen: null },
      warnings: dismissed ? [] : ['The Excel Auto Fill Options popup could not be dismissed; press Escape in Chrome if it remains visible.'],
    }
  }
  const label = seriesMode === 'copy' ? 'Copy Cells' : 'Fill Series'
  try {
    // Fluent UI shows the button before it is ready to receive the click;
    // clicking during that window dismisses the popup instead of opening the
    // menu. Wait out the entrance, then read the position again immediately
    // before clicking so the pointer lands on the live button.
    await delay(WORKBOOK_FILL_POPUP_CLICK_SETTLE_MS, signal ?? new AbortController().signal)
    const refreshed = await readExcelFillPopupPayload(tabId, frameId).catch(() => null)
    const livePopup = refreshed !== null && isRecord(refreshed.button) && isRecord(refreshed.buttonCenter)
      ? refreshed
      : popup
    if (!isRecord(livePopup.buttonCenter)) throw new Error('The Excel Auto Fill Options button is not clickable')
    const clickPoint = { x: livePopup.buttonCenter.x + offset.x, y: livePopup.buttonCenter.y + offset.y }
    await clickWorkbookFillLocalPoint(tabId, offset, livePopup.buttonCenter, signal)
    const deadline = Date.now() + WORKBOOK_FILL_POPUP_MENU_TIMEOUT_MS
    let menu = null
    let previousItemCenter = null
    let lastMenuState = 'no menu payload'
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const current = await readExcelFillPopupPayload(tabId, frameId)
      const candidate = current.menuOpen === true && Array.isArray(current.items)
        ? (current.items.find(entry => entry.label === label)
          ?? current.items.find(entry => entry.label.includes(label)))
        : null
      lastMenuState = 'menuOpen=' + String(current.menuOpen) + ' items=' + String(Array.isArray(current.items) ? current.items.length : 0)
      if (candidate !== null && candidate !== undefined && isRecord(candidate.center)
        && pointInsideWorkbookFillViewport(candidate.center, current.viewport)) {
        if (previousItemCenter !== null && pointDistance(previousItemCenter, candidate.center) <= 1) {
          menu = current
          break
        }
        previousItemCenter = candidate.center
      } else {
        previousItemCenter = null
      }
      await delay(WORKBOOK_FILL_POPUP_POLL_MS, signal ?? new AbortController().signal)
    }
    if (menu === null) {
      throw new Error('Excel did not open the Auto Fill Options menu after clicking (' + Math.round(clickPoint.x) + ', '
        + Math.round(clickPoint.y) + ') at popup center (' + Math.round(livePopup.buttonCenter.x) + ', '
        + Math.round(livePopup.buttonCenter.y) + ') with offset (' + Math.round(offset.x) + ', ' + Math.round(offset.y)
        + '); ' + lastMenuState)
    }
    await delay(WORKBOOK_FILL_POPUP_MENU_SETTLE_MS, signal ?? new AbortController().signal)
    const menuNow = await readExcelFillPopupPayload(tabId, frameId).catch(() => null)
    const finalMenu = menuNow !== null && menuNow.menuOpen === true && Array.isArray(menuNow.items)
      ? menuNow
      : menu
    const available = finalMenu.items.map(item => item.label).filter(label => typeof label === 'string')
    const item = finalMenu.items.find(entry => entry.label === label)
      ?? finalMenu.items.find(entry => entry.label.includes(label))
    if (!isRecord(item) || !isRecord(item.center)) {
      throw new Error('Excel Auto Fill Options does not offer a clickable "' + label + '" (available: ' + available.join(', ') + ')')
    }
    await clickWorkbookFillLocalPoint(tabId, offset, item.center, signal)
    await delay(500, signal ?? new AbortController().signal)
    return { popup: { appeared: true, available, chosen: label }, warnings: [] }
  } finally {
    await dismissExcelFillPopup(tabId, frameId, signal).catch(() => {})
  }
}

async function dragWorkbookFillHandle(tabId, startTop, endTop, signal) {
  let pressed = false
  let current = startTop
  try {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await sendWorkbookResizeMouseMove(target, startTop, false)
      await delay(WORKBOOK_FILL_PRESS_DELAY_MS, signal ?? new AbortController().signal)
      await sendWorkbookResizeMousePress(target, startTop, 1)
      pressed = true
      await delay(WORKBOOK_FILL_PRESS_DELAY_MS, signal ?? new AbortController().signal)
      for (let step = 1; step <= WORKBOOK_FILL_STEP_COUNT; step++) {
        signal?.throwIfAborted()
        const progress = step / WORKBOOK_FILL_STEP_COUNT
        current = {
          x: startTop.x + (endTop.x - startTop.x) * progress,
          y: startTop.y + (endTop.y - startTop.y) * progress,
        }
        await sendWorkbookResizeMouseMove(target, current, true)
        await delay(WORKBOOK_FILL_STEP_DELAY_MS, signal ?? new AbortController().signal)
      }
      await sendWorkbookResizeMouseRelease(target, endTop, 1)
      pressed = false
    })
  } finally {
    if (pressed) {
      await withDebugger(tabId, async target => {
        await sendWorkbookResizeMouseRelease(target, current, 1)
      }).catch(() => {})
    }
  }
}

async function doubleClickWorkbookFillHandle(tabId, pointTop, signal) {
  let pressed = false
  let count = 1
  try {
    await withDebugger(tabId, async target => {
      signal?.throwIfAborted()
      await sendWorkbookResizeMouseMove(target, pointTop, false)
      await delay(WORKBOOK_FILL_PRESS_DELAY_MS, signal ?? new AbortController().signal)
      await sendWorkbookResizeMousePress(target, pointTop, 1)
      pressed = true
      count = 1
      await delay(60, signal ?? new AbortController().signal)
      await sendWorkbookResizeMouseRelease(target, pointTop, 1)
      pressed = false
      await delay(80, signal ?? new AbortController().signal)
      await sendWorkbookResizeMousePress(target, pointTop, 2)
      pressed = true
      count = 2
      await delay(60, signal ?? new AbortController().signal)
      await sendWorkbookResizeMouseRelease(target, pointTop, 2)
      pressed = false
    })
  } finally {
    if (pressed) {
      await withDebugger(tabId, async target => {
        await sendWorkbookResizeMouseRelease(target, pointTop, count)
      }).catch(() => {})
    }
  }
}

async function hoverWorkbookFillHandle(tabId, frameId, provider, offset, topViewport, signal) {
  if (provider === 'google-sheets') return await hoverGoogleFillHandle(tabId, signal)
  return await hoverExcelFillHandle(tabId, frameId, offset, topViewport, signal)
}

async function readWorkbookFillHandlePoint(tabId, frameId, provider, offset, topViewport) {
  if (provider === 'google-sheets') {
    const payload = await readGoogleSheetsFillHandle(tabId)
    return googleFillHandlePoint(payload)
  }
  const payload = await readExcelFillHandle(tabId, frameId)
  return excelFillHandlePoint(payload, offset, topViewport)
}

function pointDistance(left, right) {
  return Math.hypot(left.x - right.x, left.y - right.y)
}

async function measureWorkbookFillDragTarget(options) {
  const { tabId, frameId, provider, plan, expectedSheetName, offset, topViewport, signal, policy } = options
  await selectWorkbookFillRange(tabId, frameId, provider, plan.sourceRange, expectedSheetName, signal, policy)
  let sourceHandle = await hoverWorkbookFillHandle(tabId, frameId, provider, offset, topViewport, signal)
  let initialPoint = sourceHandle.pointTop
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      signal?.throwIfAborted()
      await selectWorkbookFillRange(tabId, frameId, provider, plan.tempRange, expectedSheetName, signal, policy)
      const tempPoint = await readWorkbookFillHandlePoint(tabId, frameId, provider, offset, topViewport)
      if (tempPoint === null) {
        throw new Error('Could not measure the destination fill handle; the destination may be outside the visible viewport or clipped')
      }
      let targetTop
      if (provider === 'google-sheets') {
        targetTop = tempPoint.pointTop
        if (!pointInsideWorkbookFillViewport(targetTop, tempPoint.viewport)) {
          throw new Error('The destination is outside the current visible Google Sheets viewport; auto-scroll is not supported for fill drags, so bring the destination into view and retry')
        }
      } else {
        const targetLocal = excelFillTargetPoint(tempPoint.pointLocal, plan.direction)
        targetTop = { x: targetLocal.x + offset.x, y: targetLocal.y + offset.y }
        if (!pointInsideWorkbookFillViewport(targetLocal, tempPoint.viewport)
          || !pointInsideWorkbookFillViewport(targetTop, topViewport)) {
          throw new Error('The destination is outside the current visible Excel Online viewport; auto-scroll is not supported for fill drags, so bring the destination into view and retry')
        }
      }
      await selectWorkbookFillRange(tabId, frameId, provider, plan.sourceRange, expectedSheetName, signal, policy)
      sourceHandle = await hoverWorkbookFillHandle(tabId, frameId, provider, offset, topViewport, signal)
      const drift = pointDistance(sourceHandle.pointTop, initialPoint)
      if (drift <= 2) return { sourceHandle, sourcePoint: sourceHandle.pointTop, targetPoint: targetTop }
      initialPoint = sourceHandle.pointTop
    }
    throw new Error('The spreadsheet scrolled while measuring the destination; keep the source and destination visible together and retry')
  } catch (error) {
    await selectWorkbookFillRange(tabId, frameId, provider, plan.sourceRange, expectedSheetName, signal, policy).catch(() => {})
    throw error
  }
}

function boundWorkbookFillValues(matrix) {
  if (!Array.isArray(matrix)) return { values: null, truncated: false }
  const values = []
  let remaining = WORKBOOK_FILL_MAX_RESULT_VALUES
  let truncated = false
  for (const row of matrix) {
    if (remaining <= 0) {
      truncated = true
      break
    }
    if (!Array.isArray(row)) continue
    if (row.length > remaining) {
      values.push(row.slice(0, remaining))
      remaining = 0
      truncated = true
      continue
    }
    values.push(row.slice())
    remaining -= row.length
  }
  return { values, truncated }
}

function fillDownBelowRect(plan) {
  if (plan.source.endRow >= plan.windowRect.endRow) return null
  return {
    startRow: plan.source.endRow + 1,
    startColumn: plan.source.startColumn,
    endRow: plan.windowRect.endRow,
    endColumn: plan.source.endColumn,
  }
}

function fillReadbackErrorText(error) {
  const text = String(error?.message ?? error)
  return text.startsWith(PAGE_ERROR_PREFIX) ? text : 'Fill verification failed: ' + text
}

async function restoreBestEffortFillSelection(tabId, frameId, provider, range, expectedSheetName, signal, policy) {
  if (typeof range !== 'string' || range === '') return
  try {
    await selectWorkbookFillRange(tabId, frameId, provider, range, expectedSheetName, signal, policy)
  } catch {
    // The fill result and its verification are already established.
  }
}

async function verifyWorkbookFillDrag(options) {
  const {
    tabId, frameId, provider, plan, expectedSheetName, preMatrix, offset, topViewport, signal, policy,
    popup, warnings, seriesModeApplied,
  } = options
  let postMatrix = null
  let readbackError = null
  let destinationChanged = false
  let destinationHasData = false
  let sourceHasData = false
  let verification = 'readback-failed'
  let verified = false

  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted()
    postMatrix = null
    readbackError = null
    try {
      postMatrix = await readWorkbookFillMatrix(
        tabId, frameId, provider, plan.resultRange, expectedSheetName, signal, policy)
    } catch (error) {
      readbackError = error
      postMatrix = null
    }
    if (postMatrix !== null) {
      const preSource = extractFillMatrix(preMatrix, plan.resultRect, plan.source)
      const preDestination = extractFillMatrix(preMatrix, plan.resultRect, plan.destinationRect)
      const postDestination = extractFillMatrix(postMatrix, plan.resultRect, plan.destinationRect)
      sourceHasData = fillMatrixHasData(preSource)
      destinationHasData = fillMatrixHasData(postDestination)
      destinationChanged = !fillMatricesEqual(preDestination, postDestination)
      verified = !sourceHasData || destinationChanged
      verification = !sourceHasData ? 'source-empty' : (destinationChanged ? 'destination-changed' : 'destination-unchanged')
      if (verified || attempt === 2) break
    } else if (attempt === 2) {
      break
    }
    await delay(WORKBOOK_FILL_VERIFY_RETRY_DELAY_MS, signal ?? new AbortController().signal)
  }

  const resultWarnings = Array.isArray(warnings) ? warnings.slice() : []
  if (readbackError !== null && postMatrix === null) {
    resultWarnings.push(fillReadbackErrorText(readbackError))
    return {
      tabId, frameId, provider, sheetName: expectedSheetName, action: 'drag',
      sourceRange: plan.sourceRange, destinationRange: plan.destinationRange, direction: plan.direction,
      seriesMode: plan.seriesMode,
      ...(seriesModeApplied === undefined ? {} : { seriesModeApplied }),
      actualRange: plan.resultRange,
      verified: false,
      verification: 'readback-failed',
      changed: false,
      values: null,
      ...(popup === undefined ? {} : { popup }),
      ...(resultWarnings.length === 0 ? {} : { warnings: resultWarnings }),
    }
  }
  if (!sourceHasData) {
    resultWarnings.push('The source range is empty in displayed values, so no filled values were expected.')
  } else if (!destinationChanged) {
    resultWarnings.push('The destination values did not change after the fill; inspect the sheet before retrying.')
  }
  const bounded = boundWorkbookFillValues(postMatrix)
  if (bounded.truncated) resultWarnings.push('The returned values matrix was truncated; inspect the sheet for the full range.')
  await restoreBestEffortFillSelection(tabId, frameId, provider, plan.resultRange, expectedSheetName, signal, policy)
  return {
    tabId, frameId, provider, sheetName: expectedSheetName, action: 'drag',
    sourceRange: plan.sourceRange, destinationRange: plan.destinationRange, direction: plan.direction,
    seriesMode: plan.seriesMode,
    ...(seriesModeApplied === undefined ? {} : { seriesModeApplied }),
    actualRange: plan.resultRange,
    verified,
    verification,
    changed: destinationChanged,
    values: bounded.values,
    ...(bounded.truncated ? { valuesTruncated: true } : {}),
    ...(popup === undefined ? {} : { popup }),
    ...(resultWarnings.length === 0 ? {} : { warnings: resultWarnings }),
  }
}

async function verifyWorkbookFillDown(options) {
  const { tabId, frameId, provider, plan, expectedSheetName, preMatrix, signal, policy, warnings } = options
  let postMatrix = null
  let readbackError = null
  let changes = []
  for (let attempt = 1; attempt <= 2; attempt++) {
    signal?.throwIfAborted()
    postMatrix = null
    readbackError = null
    try {
      postMatrix = await readWorkbookFillMatrix(
        tabId, frameId, provider, plan.windowRange, expectedSheetName, signal, policy)
    } catch (error) {
      readbackError = error
      postMatrix = null
    }
    if (postMatrix !== null) {
      changes = changedFillCells(preMatrix, postMatrix, plan.windowRect, plan.source)
      if (changes.length > 0 || attempt === 2) break
    } else if (attempt === 2) {
      break
    }
    await delay(WORKBOOK_FILL_VERIFY_RETRY_DELAY_MS, signal ?? new AbortController().signal)
  }
  const resultWarnings = Array.isArray(warnings) ? warnings.slice() : []
  if (readbackError !== null && postMatrix === null) {
    resultWarnings.push(fillReadbackErrorText(readbackError))
    await restoreBestEffortFillSelection(tabId, frameId, provider, plan.sourceRange, expectedSheetName, signal, policy)
    return {
      tabId, frameId, provider, sheetName: expectedSheetName, action: 'fill_down',
      sourceRange: plan.sourceRange, seriesMode: 'default',
      actualRange: null,
      verified: false,
      verification: 'readback-failed',
      changedCellCount: 0,
      values: null,
      ...(resultWarnings.length === 0 ? {} : { warnings: resultWarnings }),
    }
  }
  if (changes.length === 0) {
    resultWarnings.push('No filled cells were detected below the source. The adjacent data may already be filled or the double-click may not have reached the fill handle.')
    await restoreBestEffortFillSelection(tabId, frameId, provider, plan.sourceRange, expectedSheetName, signal, policy)
    return {
      tabId, frameId, provider, sheetName: expectedSheetName, action: 'fill_down',
      sourceRange: plan.sourceRange, seriesMode: 'default',
      actualRange: null,
      verified: false,
      verification: 'no-filled-cells-detected',
      changedCellCount: 0,
      values: null,
      ...(resultWarnings.length === 0 ? {} : { warnings: resultWarnings }),
    }
  }
  const actualRect = fillRangeForChanges(plan.source, changes)
  const actualRange = fillAddressForRect(actualRect)
  const actualValues = extractFillMatrix(postMatrix, plan.windowRect, actualRect)
  const extentMayContinue = actualRect.endRow === plan.windowRect.endRow
    && plan.windowRect.endRow < WORKBOOK_FILL_MAX_ROW_INDEX
  const verified = !extentMayContinue
  const verification = extentMayContinue ? 'extent-may-exceed-verification-window' : 'cells-filled'
  if (extentMayContinue) {
    resultWarnings.push('The filled cells reach the last row of the verification window; the fill may extend further than the reported range.')
  }
  const bounded = boundWorkbookFillValues(actualValues)
  if (bounded.truncated) resultWarnings.push('The returned values matrix was truncated; inspect the sheet for the full range.')
  await restoreBestEffortFillSelection(tabId, frameId, provider, actualRange, expectedSheetName, signal, policy)
  return {
    tabId, frameId, provider, sheetName: expectedSheetName, action: 'fill_down',
    sourceRange: plan.sourceRange, seriesMode: 'default',
    actualRange,
    verified,
    verification,
    changedCellCount: changes.length,
    values: bounded.values,
    ...(bounded.truncated ? { valuesTruncated: true } : {}),
    ...(resultWarnings.length === 0 ? {} : { warnings: resultWarnings }),
  }
}

async function dispatchWorkbookFill(params, signal, policy) {
  const problem = workbookFillParamProblem(params)
  if (problem !== null) throw new Error(problem)
  const plan = workbookFillPlan(params)
  const tabId = requireTabId(params.tabId)
  const provider = params.provider
  const requestedFrameId = params.frameId === undefined ? undefined : requireFrameId(params.frameId)
  if (!(await clipboardAccessAllowed())) {
    throw new Error('Spreadsheet fill verification uses the clipboard. Enable Clipboard access in the extension Settings page after acknowledging the risks, then retry.')
  }
  const workbook = await resolveWorkbookFrame(tabId, requestedFrameId)
  if (workbook.state.provider !== provider) {
    throw new Error('provider "' + provider + '" does not match the active workbook provider ("'
      + String(workbook.state.provider) + '")')
  }
  const frameId = workbook.frameId
  const offset = provider === 'excel-online' ? await findWorkbookFrameOffset(tabId, frameId) : { x: 0, y: 0 }
  const { sheetName } = await ensureWorkbookFillSheet(tabId, frameId, provider, offset, params.sheetName, signal)
  signal?.throwIfAborted()
  const topViewport = provider === 'excel-online' ? await readWorkbookFillTopViewport(tabId) : null
  let xOffset = offset
  let topBounds = topViewport

  try {
    const preRange = plan.action === 'drag' ? plan.resultRange : plan.windowRange
    const preMatrix = await readWorkbookFillMatrix(
      tabId, frameId, provider, preRange, sheetName, signal, policy)

    if (plan.action === 'drag') {
      const preDestination = extractFillMatrix(preMatrix, plan.resultRect, plan.destinationRect)
      if (!plan.overwrite && fillMatrixHasData(preDestination)) {
        throw new Error('The destination range ' + plan.destinationRange
          + ' contains non-empty cells. Pass overwrite: true to allow the fill to replace them.')
      }
    } else {
      const belowRect = fillDownBelowRect(plan)
      const preBelow = belowRect === null ? null : extractFillMatrix(preMatrix, plan.windowRect, belowRect)
      if (!plan.overwrite && fillMatrixHasData(preBelow)) {
        throw new Error('Some cells below the source in ' + plan.sourceRange
          + ' contain data. Pass overwrite: true to allow the fill to replace them, or move the source to an empty area.')
      }
    }

    if (plan.action === 'drag') {
      const measured = await measureWorkbookFillDragTarget({
        tabId, frameId, provider, plan, expectedSheetName: sheetName,
        offset: xOffset, topViewport: topBounds, signal, policy,
      })
      await dragWorkbookFillHandle(tabId, measured.sourcePoint, measured.targetPoint, signal)
      let popup
      let warnings = []
      let seriesModeApplied = 'default'
      if (provider === 'excel-online') {
        const popupOutcome = await handleExcelFillPopupAfterDrag(
          tabId, frameId, xOffset, plan.seriesMode, signal)
        popup = popupOutcome.popup
        warnings = popupOutcome.warnings ?? []
        if (popup?.chosen) seriesModeApplied = plan.seriesMode
        await delay(300, signal ?? new AbortController().signal)
      } else {
        await delay(WORKBOOK_FILL_SETTLE_MS, signal ?? new AbortController().signal)
      }
      return await verifyWorkbookFillDrag({
        tabId, frameId, provider, plan, expectedSheetName: sheetName, preMatrix,
        offset: xOffset, topViewport: topBounds, signal, policy, popup, warnings, seriesModeApplied,
      })
    }

    await selectWorkbookFillRange(tabId, frameId, provider, plan.sourceRange, sheetName, signal, policy)
    const handle = await hoverWorkbookFillHandle(tabId, frameId, provider, xOffset, topBounds, signal)
    await doubleClickWorkbookFillHandle(tabId, handle.pointTop, signal)
    if (provider === 'excel-online') {
      const stray = await waitForExcelFillPopup(tabId, frameId, signal, 500).catch(() => null)
      if (stray !== null) await dismissExcelFillPopup(tabId, frameId, signal).catch(() => {})
      await delay(WORKBOOK_FILL_SETTLE_MS, signal ?? new AbortController().signal)
    } else {
      await delay(WORKBOOK_FILL_SETTLE_MS, signal ?? new AbortController().signal)
    }
    return await verifyWorkbookFillDown({
      tabId, frameId, provider, plan, expectedSheetName: sheetName, preMatrix, signal, policy,
    })
  } finally {
    if (provider === 'excel-online') {
      await dismissExcelFillPopup(tabId, frameId, new AbortController().signal).catch(() => {})
    }
  }
}

async function resolveWorkbookFrame(tabId, requestedFrameId) {
  const inspect = async frameId => {
    const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    if (!isRecord(state)) throw new Error('The frame returned no workbook status')
    return state
  }
  const frameList = await listFrames(tabId)
  const mainFrame = frameList.frames.find(frame => frame.frameId === 0)
  if (isGoogleSheetsUrl(mainFrame?.url)) {
    if (requestedFrameId !== undefined && requestedFrameId !== 0) {
      throw new Error('Google Sheets workbook tools use the top-level frame (frameId 0)')
    }
    const state = await inspect(0)
    if (state.recognized !== true || state.provider !== 'google-sheets') {
      throw new Error('The Google Sheets editor is unavailable in the top-level frame')
    }
    return { frameId: 0, state }
  }
  if (requestedFrameId !== undefined) {
    const requestedFrame = frameList.frames.find(frame => frame.frameId === requestedFrameId)
    if (requestedFrame === undefined || !isExcelAppFrameUrl(requestedFrame.url)) {
      throw new Error('frameId must identify the Excel Online app frame on excel.officeapps.live.com')
    }
    const state = await inspect(requestedFrameId)
    if (state.recognized !== true) throw new Error('No Excel Online workbook was found in the requested frame')
    return { frameId: requestedFrameId, state }
  }

  const matches = []
  for (const frame of frameList.frames) {
    if (!isExcelAppFrameUrl(frame.url)) continue
    try {
      const state = await inspect(frame.frameId)
      if (state.recognized === true) matches.push({ frameId: frame.frameId, state })
    } catch {
      // Some cross-origin or transient frames cannot be probed at this moment.
    }
  }
  if (matches.length === 0) throw new Error('No Excel Online or Google Sheets workbook was found in the tab')
  const contextMatches = matches.filter(match => match.state.hasWorkbookContext === true)
  const candidates = contextMatches.length > 0 ? contextMatches : matches
  if (candidates.length !== 1) {
    throw new Error('More than one Excel workbook frame was found; provide frameId from page.frames')
  }
  return candidates[0]
}

function isGoogleSheetsUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.origin === 'https://docs.google.com'
      && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(url.pathname)
  } catch {
    return false
  }
}

function isExcelAppFrameUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:'
      && url.hostname.toLowerCase() === 'excel.officeapps.live.com'
      && url.pathname.toLowerCase().includes('xlviewerinternal.aspx')
  } catch {
    return false
  }
}

function workbookNavigationEditError(state) {
  const details = JSON.stringify({
    editGuard: state.editGuard ?? null,
    focusedControl: state.focusedControl ?? null,
  })
  // The details include page-derived control state; the prefix lets the plugin
  // fence this page-authored text instead of surfacing it as extension text.
  return new Error(PAGE_ERROR_PREFIX + 'Workbook navigation stopped because focus is in an editable control. ' + details)
}

function requireWorkbookNavigationReady(state) {
  if (!isRecord(state) || state.recognized !== true) {
    throw new Error('The workbook frame is no longer available')
  }
  if (typeof state.error === 'string') {
    if (state.editing === true) throw workbookNavigationEditError(state)
    throw new Error(state.error)
  }
  if (state.nameBoxReady !== true) {
    throw new Error('The workbook name box is unavailable, hidden, disabled, or read-only')
  }
}

function requireWorkbookNavigationFocused(state, expectedSheetName) {
  requireWorkbookNavigationReady(state)
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
    throw new Error('The active sheet changed during navigation; Enter was not pressed')
  }
  if (state.editing === true) throw workbookNavigationEditError(state)
  if (state.focused !== true) {
    throw new Error('The workbook name box lost focus during navigation; Enter was not pressed')
  }
}

function excelWorkbookStateDiagnostics(state) {
  if (!isRecord(state)) return null
  return {
    focused: state.focused === true,
    nameBoxReady: state.nameBoxReady === true,
    address: typeof state.address === 'string' ? state.address : null,
    activeElementId: typeof state.activeElementId === 'string' ? state.activeElementId : null,
    activeElementTag: typeof state.activeElementTag === 'string' ? state.activeElementTag : null,
    ariaExpanded: typeof state.ariaExpanded === 'string' ? state.ariaExpanded : null,
    sheetName: typeof state.activeSheetName === 'string' ? state.activeSheetName : null,
    editing: state.editing === true,
    selectionStart: Number.isInteger(state.selectionStart) ? state.selectionStart : null,
    selectionEnd: Number.isInteger(state.selectionEnd) ? state.selectionEnd : null,
  }
}

function excelWorkbookDiagnosticsSummary(diagnostics) {
  if (!isRecord(diagnostics)) return 'no workbook state'
  return [
    'focused=' + String(diagnostics.focused === true),
    'ready=' + String(diagnostics.nameBoxReady === true),
    'address=' + JSON.stringify(diagnostics.address ?? null),
    'activeElementId=' + JSON.stringify(diagnostics.activeElementId ?? null),
    'aria-expanded=' + JSON.stringify(diagnostics.ariaExpanded ?? null),
    'sheet=' + JSON.stringify(diagnostics.sheetName ?? null),
  ].join(', ')
}

/**
 * The Name Box is a Fluent UI combobox. After Excel processes the Go To it can
 * leave DOM focus in the field with the committed address fully selected and
 * the popup collapsed. That is a committed selection even though focused is
 * true. A merely typed, unsubmitted address has the caret at its end and/or the
 * popup still open, so it does not match.
 */
function excelFocusedNameBoxCommitted(state, anchor) {
  if (!isRecord(state)) return false
  if (state.nameBoxReady !== true || state.focused !== true || state.editing === true) return false
  if (normalizeExcelAddress(state.address) !== anchor) return false
  const valueLength = String(state.address ?? '').length
  const fullySelected = state.selectionRangeAvailable === true
    && state.selectionStart === 0
    && state.selectionEnd === valueLength
  const collapsed = state.ariaExpanded === 'false' || state.ariaExpanded === false
  return fullySelected && collapsed
}

/** Ready Name Box focused on the requested anchor: the focus-retained failure. */
function excelNameBoxFocusRetained(state, anchor, expectedSheetName) {
  if (!isRecord(state) || state.recognized !== true) return false
  if (state.nameBoxReady !== true || state.focused !== true || state.editing === true) return false
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) return false
  return normalizeExcelAddress(state.address) === anchor
}

function workbookSelectionConfirmedResult(tabId, frameId, expectedSheetName, parsedAddress, state, confirmationSignal) {
  return {
    tabId,
    frameId,
    requested: { sheetName: expectedSheetName, address: parsedAddress.address },
    confirmed: true,
    selection: {
      sheetName: state.activeSheetName,
      address: state.address,
      ...(parsedAddress.normalized.includes(':') ? { range: parsedAddress.normalized } : {}),
    },
    confirmationSignal,
  }
}

/** Decide whether an unconfirmed navigation is worth one bounded blur + retry. */
function isWorkbookSelectionRecoverable(result, address) {
  if (!isRecord(result) || result.confirmed === true) return false
  if (result.recoverable === true || result.focusRetained === true) return true
  const diagnostics = isRecord(result.diagnostics) ? result.diagnostics : null
  if (diagnostics === null || diagnostics.focused !== true) return false
  const shownAddress = diagnostics.address
    ?? (isRecord(result.selection) ? result.selection.address : null)
  // A range navigation reports its top-left anchor in the Name Box, so compare
  // against the requested anchor rather than the full "A5:C5" rectangle.
  const requestedAnchor = normalizeExcelAddress(address).split(':')[0]
  return normalizeExcelAddress(shownAddress) === requestedAnchor
}

/**
 * Strict, shared readback trust predicate for BOTH the post-confirm read and the
 * post-loop fallback. formulaText belongs to the active cell, so it is paired
 * with the Name Box anchor only when the sheet/address/ready/edit guards pass and
 * the retained Name Box committed signal (focused case) or a normal unfocused
 * committed grid read (primary confirmed-nav path) proves the Go To reached the
 * anchor; the post-loop fallback accepts retained Name Box focus only. An active
 * edit buffer, a null editor read, a wrong/next cell, or a stale box yields an
 * explicit readbackReason and no readback. The caller computes verified with
 * workbookEditReadbackMatches against readback.text.
 */
function evaluateWorkbookReadback(state, expectedSheetName, anchor, retainedOnly) {
  const unavailable = readbackReason => ({ readback: null, readbackReason })
  if (!isRecord(state) || state.recognized !== true) return unavailable('frame-unavailable')
  if (state.nameBoxReady !== true) return unavailable('selection-unconfirmed')
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) return unavailable('sheet-changed')
  if (normalizeExcelAddress(state.address) !== anchor) return unavailable('selection-unconfirmed')
  // Focus in the formula/grid editor after the write Enter means the edit is
  // still open: formulaText is the uncommitted buffer, not the target cell.
  if (state.editing === true) return unavailable('edit-active')
  // formulaText must be a real read: null/undefined means the editor was
  // unavailable, not an empty committed cell (an empty cell reads as '').
  if (typeof state.formulaText !== 'string') return unavailable('readback-unavailable')
  // Live focus/transition trust (no stale saved selection snapshot):
  //  - Name Box still focused: only the strong committed Go To signal is trusted.
  //  - Focus back in the grid on the primary confirmed-nav read: normal commit.
  //  - Focus back in the grid on the post-loop FALLBACK (readback nav unconfirmed):
  //    the lost-Enter -> external-blur persisted-text state is indistinguishable
  //    from a committed grid selection, so do not trust formulaText. Issue #51's
  //    fallback is specifically retained Name Box focus, handled by the first case.
  const committedSignal = excelFocusedNameBoxCommitted(state, anchor)
  if (state.focused === true) {
    if (committedSignal !== true) return unavailable('selection-unconfirmed')
  } else if (retainedOnly === true) {
    return unavailable('selection-unconfirmed')
  }
  return {
    readback: {
      address: state.address ?? null,
      sheetName: state.activeSheetName ?? null,
      text: state.formulaText,
      editing: false,
    },
    readbackReason: null,
  }
}

/**
 * Select through page.workbookNavigate with one bounded recovery for the
 * focus-retained Name Box state (issue #51). settleWorkbookNavigation confirms
 * the strong retained-commit signal itself and otherwise times out recoverable;
 * this helper blurs a leftover focused box as cleanup and re-dispatches the full
 * selection flow exactly once. Blur is cleanup, never confirmation; no cell
 * value is typed until the re-dispatched selection is confirmed.
 */
async function selectWorkbookCellWithRetry(tabId, frameId, address, sheetName, signal, policy) {
  const navigateParams = { tabId, frameId, address, sheetName }
  let navigation = await dispatchBrowserOperation('page.workbookNavigate', navigateParams, signal, policy)
  if (isWorkbookSelectionRecoverable(navigation, address)) {
    try {
      // The frame blur action clears Name Box focus unconditionally; sheet and
      // address are the uniform payload signature that the blur branch ignores.
      await runInFrame(tabId, frameId, frameWorkbookNavigationPayload,
        ['blur', sheetName, address], 'MAIN')
    } catch {
      // Best effort; the re-dispatched navigation runs its own pre-flight blur.
    }
    await delay(EXCEL_BLUR_RECOVERY_DELAY_MS, signal ?? new AbortController().signal)
    navigation = await dispatchBrowserOperation('page.workbookNavigate', navigateParams, signal, policy)
  }
  return navigation
}

/**
 * Select the requested area and return the confirmed range navigation result.
 *
 * Excel can keep the previous internal active cell after a Name Box Go To to
 * the range that is already selected: the Name Box and formula bar show the
 * new anchor, but the next Tab starts from the old active cell (or appears to
 * do nothing). That breaks the scan's first move. For a multi-cell area, select
 * the anchor cell first to change the selection away from the range, then
 * select the full rectangle. Single-cell areas press no Tab and go direct.
 */
async function selectWorkbookArea(tabId, frameId, area, expectedSheetName, signal, policy) {
  if (area.cellCount > 1) {
    const anchorNavigation = await selectWorkbookCellWithRetry(
      tabId, frameId, area.anchor, expectedSheetName, signal, policy)
    if (!isRecord(anchorNavigation) || anchorNavigation.confirmed !== true) {
      // The navigation reason includes page-derived diagnostics; the prefix
      // lets the plugin fence the message instead of surfacing it as extension text.
      throw new Error(PAGE_ERROR_PREFIX + 'Workbook area could not prepare ' + area.anchor + ' for selection: '
        + String(anchorNavigation?.reason ?? 'the anchor selection was not confirmed'))
    }
    const anchorSelection = anchorNavigation.selection
    if (!isRecord(anchorSelection)
      || !sameExcelSheetName(anchorSelection.sheetName, expectedSheetName)
      || normalizeExcelAddress(anchorSelection.address) !== area.anchor) {
      throw new Error('Workbook area anchor selection did not confirm ' + area.anchor)
    }
  }
  const navigation = await selectWorkbookCellWithRetry(
    tabId, frameId, area.normalized, expectedSheetName, signal, policy)
  if (!isRecord(navigation) || navigation.confirmed !== true) {
    // The navigation reason includes page-derived diagnostics; the prefix lets
    // the plugin fence the message instead of surfacing it as extension text.
    throw new Error(PAGE_ERROR_PREFIX + 'Workbook area could not select ' + area.normalized + ': '
      + String(navigation?.reason ?? 'the selection was not confirmed'))
  }
  const selection = navigation.selection
  const selectionConfirmed = isRecord(selection)
    && sameExcelSheetName(selection.sheetName, expectedSheetName)
    && normalizeExcelAddress(selection.address) === area.anchor
    && (area.cellCount === 1 || normalizeExcelAddress(selection.range) === area.normalized)
  if (!selectionConfirmed) {
    throw new Error('Workbook area selection did not confirm the requested range ' + area.normalized)
  }
  return navigation
}

async function settleWorkbookNavigation(tabId, frameId, expectedSheetName, parsedAddress, signal) {
  const deadline = Date.now() + EXCEL_NAVIGATION_SETTLE_TIMEOUT_MS
  const pollSignal = signal ?? new AbortController().signal
  let previousKey
  let stableSamples = 0
  let commitSamples = 0
  let uncommittedEditSeen = false
  let committedSignalSeen = false
  let lastState
  let readError
  while (Date.now() < deadline) {
    signal?.throwIfAborted()
    let state
    try {
      state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    } catch {
      readError = 'The workbook selection could not be re-read after Enter'
      break
    }
    if (!isRecord(state) || state.recognized !== true) {
      readError = 'The Excel workbook frame stopped responding after Enter'
      break
    }
    lastState = state
    if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
      readError = 'The active sheet changed before the selection could be confirmed'
      break
    }

    const addressMatches = state.nameBoxReady === true
      && normalizeExcelAddress(state.address) === parsedAddress.anchor
    const focusedNameBox = addressMatches && state.focused === true && state.editing !== true
    const committedNow = focusedNameBox
      && excelFocusedNameBoxCommitted(state, parsedAddress.anchor) === true

    // Live transition history after Enter. A focused Name Box on the target
    // WITHOUT the committed full-select+collapsed signature is a lost/still-open
    // edit. If Excel later commits it, the strong signal clears that flag; if
    // focus instead leaves to the grid with typed text persisted and no commit
    // ever appeared, the real selection is unproven (external-blur persist).
    if (committedNow) {
      committedSignalSeen = true
      uncommittedEditSeen = false
    } else if (focusedNameBox) {
      uncommittedEditSeen = true
    }
    const ambiguousExternalBlur = uncommittedEditSeen
      && !committedSignalSeen
      && state.focused !== true

    if (addressMatches && state.focused !== true && !ambiguousExternalBlur) {
      const key = state.activeSheetName + '\u0000' + normalizeExcelAddress(state.address)
      stableSamples = key === previousKey ? stableSamples + 1 : 1
      previousKey = key
      commitSamples = 0
      if (stableSamples >= 3) {
        return workbookSelectionConfirmedResult(tabId, frameId, expectedSheetName, parsedAddress, state,
          'stable-name-box-address-after-enter')
      }
    } else if (focusedNameBox && !ambiguousExternalBlur) {
      // Excel processed the Go To but retained Name Box focus (issue #51). Only
      // the strong committed signal confirms; a stuck caret-end/open-popup edit
      // keeps polling until it commits or blurs (the latter fails closed above).
      stableSamples = 0
      previousKey = undefined
      if (committedNow) {
        commitSamples += 1
        if (commitSamples >= EXCEL_FOCUS_RETAINED_COMMIT_SAMPLES) {
          return workbookSelectionConfirmedResult(tabId, frameId, expectedSheetName, parsedAddress, state,
            'name-box-focused-commit')
        }
      } else {
        commitSamples = 0
      }
    } else {
      // Reset for non-matching, stuck-editing, and ambiguous-blur states; keep
      // polling until the deadline, which returns confirmed:false.
      stableSamples = 0
      previousKey = undefined
      commitSamples = 0
    }

    await delay(EXCEL_NAVIGATION_POLL_MS, pollSignal)
  }

  const diagnostics = excelWorkbookStateDiagnostics(lastState)
  const focusRetained = excelNameBoxFocusRetained(lastState, parsedAddress.anchor, expectedSheetName)
  const reason = readError
    ?? ('Excel did not expose a stable name-box selection matching the requested address'
      + (diagnostics === null ? '' : ' (' + excelWorkbookDiagnosticsSummary(diagnostics) + ')'))
  return {
    tabId,
    frameId,
    requested: { sheetName: expectedSheetName, address: parsedAddress.address },
    confirmed: false,
    reason,
    selection: lastState === undefined
      ? null
      : { sheetName: lastState.activeSheetName ?? null, address: lastState.address ?? null },
    confirmationSignal: 'name-box-readback-unconfirmed',
    focusRetained,
    recoverable: focusRetained,
    diagnostics,
  }
}

/**
 * Return the failure reason when a scanned workbook state is no longer safe to
 * read, or null when the scan may continue. phase is 'before' (pre-scan),
 * 'restore' (after focus-grid), or 'scan' (inside the poll loop).
 */
function workbookAreaGuardReason(state, expectedSheetName, phase) {
  if (state.editing === true) {
    if (phase === 'restore') return 'A cell edit became active while restoring grid focus'
    return 'A cell edit became active ' + (phase === 'scan' ? 'during the scan' : 'before the scan could start')
      + ' (' + String(state.editGuard ?? 'edit guard') + ')'
  }
  if (!sameExcelSheetName(state.activeSheetName, expectedSheetName)) {
    return phase === 'scan'
      ? 'The active sheet changed during the scan'
      : 'The active sheet changed before the scan could start'
  }
  if (phase === 'scan' && state.focused === true) {
    return 'Focus moved back to the Name Box during the scan'
  }
  return null
}

/**
 * Walk the selected workbook rectangle and read one formula-bar value per cell.
 * The caller must already have selected area.normalized. Every step verifies the
 * Name Box address (and grid keyboard focus) before recording a value; any
 * mismatch stops the scan instead of guessing a cell or pressing Tab again.
 * Returns { complete, cells, cellsRead, failedAt? }. A failed cell leaves its
 * entry null so the table marks it [unread]; empty cells are recorded as "".
 */
async function scanWorkbookAreaCells(target, tabId, frameId, area, expectedSheetName, signal,
  scanBudgetMs = MAX_WORKBOOK_AREA_SCAN_MS) {
  const budgetMs = Number.isFinite(scanBudgetMs) && scanBudgetMs >= 0 ? scanBudgetMs : MAX_WORKBOOK_AREA_SCAN_MS
  const deadline = Date.now() + budgetMs
  const cells = new Array(area.cellCount).fill(null)
  let cellsRead = 0
  let activeIndex = 0
  const incomplete = (index, reason) => ({
    complete: false,
    cells,
    cellsRead,
    failedAt: {
      address: area.cells[index] ?? null,
      reason: String(reason ?? 'The workbook area scan stopped').slice(0, 240),
    },
  })
  const inspect = async () => {
    const state = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['inspect'], 'MAIN')
    if (!isRecord(state) || state.recognized !== true) {
      throw new Error('The Excel workbook state is unavailable')
    }
    return state
  }
  try {
    signal?.throwIfAborted()
    let state = await inspect()
    const beforeReason = workbookAreaGuardReason(state, expectedSheetName, 'before')
    if (beforeReason !== null) return incomplete(0, beforeReason)
    if (state.focused === true || state.activeElementId !== EXCEL_GRID_KEYBOARD_ID) {
      let focusedState = null
      try {
        focusedState = await runInFrame(tabId, frameId, frameWorkbookNavigationPayload, ['focus-grid'], 'MAIN')
      } catch (error) {
        if (signal?.aborted || error?.name === 'AbortError') throw error
        return incomplete(0, 'The Excel grid keyboard focus could not be restored: '
          + String(error?.message ?? error))
      }
      if (!isRecord(focusedState) || focusedState.error !== undefined) {
        return incomplete(0, String(focusedState?.error ?? 'The Excel grid keyboard focus could not be restored'))
      }
      state = focusedState
      const restoreReason = workbookAreaGuardReason(state, expectedSheetName, 'restore')
      if (restoreReason !== null) return incomplete(0, restoreReason)
    }

    for (let index = 0; index < area.cellCount; index++) {
      activeIndex = index
      signal?.throwIfAborted()
      if (Date.now() >= deadline) return incomplete(index, 'The area scan time budget was reached')
      if (index > 0) await pressKey(target, KEYS.Tab)
      const expectedAddress = area.cells[index]
      const cellDeadline = Math.min(deadline, Date.now() + WORKBOOK_AREA_CELL_TIMEOUT_MS)
      let previousSignature = null
      let stableSamples = 0
      let lastState = null
      let lastPollError = null
      let formulaUnavailable = false
      let read = null
      while (Date.now() < cellDeadline) {
        signal?.throwIfAborted()
        let current
        try {
          current = await inspect()
          lastPollError = null
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error
          lastPollError = String(error?.message ?? error)
          if (Date.now() >= cellDeadline) break
          await delay(Math.min(WORKBOOK_AREA_POLL_MS, Math.max(1, cellDeadline - Date.now())),
            signal ?? new AbortController().signal)
          continue
        }
        lastState = current
        const guardFailure = workbookAreaGuardReason(current, expectedSheetName, 'scan')
        if (guardFailure !== null) {
          read = { ok: false, reason: guardFailure }
          break
        }
        const onExpected = current.nameBoxReady === true
          && normalizeExcelAddress(current.address) === expectedAddress
          && current.activeElementId === EXCEL_GRID_KEYBOARD_ID
        if (onExpected && typeof current.formulaText === 'string') {
          formulaUnavailable = false
          const signature = expectedAddress + '|' + current.formulaText
          stableSamples = signature === previousSignature ? stableSamples + 1 : 1
          previousSignature = signature
          if (stableSamples >= 2) {
            read = { ok: true, value: current.formulaText }
            break
          }
        } else {
          if (onExpected && typeof current.formulaText !== 'string') formulaUnavailable = true
          stableSamples = 0
          previousSignature = null
        }
        const remaining = cellDeadline - Date.now()
        if (remaining <= 0) break
        await delay(Math.min(WORKBOOK_AREA_POLL_MS, remaining), signal ?? new AbortController().signal)
      }
      if (read === null) {
        const budgetHit = Date.now() >= deadline
        const shown = lastState === null ? '' : normalizeExcelAddress(lastState.address)
        const focusMoved = lastState !== null
          && lastState.focused !== true
          && lastState.activeElementId !== EXCEL_GRID_KEYBOARD_ID
        const lastOnExpected = lastState !== null
          && lastState.focused !== true
          && lastState.activeElementId === EXCEL_GRID_KEYBOARD_ID
          && shown === expectedAddress
        let reason = 'The Name Box did not show ' + expectedAddress + ' within '
          + String(WORKBOOK_AREA_CELL_TIMEOUT_MS) + ' ms'
          + (shown === '' ? '' : ' (last shown: ' + shown + ')')
        if (budgetHit) reason = 'The area scan time budget was reached'
        else if (lastPollError !== null) reason = 'The workbook state could not be read: ' + lastPollError
        else if (formulaUnavailable) reason = 'The formula bar value was unavailable for ' + expectedAddress
        else if (lastOnExpected && lastState.nameBoxReady === true) {
          reason = 'The formula bar value did not stabilize for ' + expectedAddress + ' within '
            + String(WORKBOOK_AREA_CELL_TIMEOUT_MS) + ' ms'
        } else if (focusMoved) reason = 'Keyboard focus left the Excel grid during the scan'
        else if (lastOnExpected) {
          reason = 'The Name Box was not ready for ' + expectedAddress + ' within '
            + String(WORKBOOK_AREA_CELL_TIMEOUT_MS) + ' ms'
        }
        return incomplete(index, reason)
      }
      if (read.ok !== true) return incomplete(index, read.reason)
      cells[index] = read.value
      cellsRead += 1
    }
    return { complete: true, cells, cellsRead }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw error
    return incomplete(activeIndex, String(error?.message ?? error))
  }
}

/** List every frame of a tab, including cross-origin frames, via an all-frames script probe. */
async function listFrames(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: 'ISOLATED',
    injectImmediately: true,
    func: () => ({
      url: location.href,
      origin: location.origin,
      title: document.title,
      isMainFrame: window === window.parent,
    }),
  })
  const frames = results.map(result => ({
    frameId: result.frameId,
    isMainFrame: result.result?.isMainFrame === true,
    url: typeof result.result?.url === 'string' ? result.result.url : '',
    origin: typeof result.result?.origin === 'string' ? result.result.origin : '',
    title: typeof result.result?.title === 'string' ? result.result.title : '',
  }))
  return { tabId, frames }
}

/** Run one self-contained function inside a single frame, including cross-origin frames. */
async function runInFrame(tabId, frameId, func, args, world = 'ISOLATED') {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world,
    func,
    args,
  })
  const first = results[0]
  if (first === undefined) throw new Error('The frame returned no result')
  return first.result
}

/** The isolated world used to read the frame stamp, out of page script's reach. */
const FRAME_PROBE_WORLD = 'dsh-frame-probe'
/** CDP function bodies shared by the main-document and frame file-input paths. */
const FILE_INPUT_METADATA_FUNCTION = 'function () { return { tag: this.tagName, type: this.type, multiple: this.multiple === true } }'
const FILE_INPUT_FILES_FUNCTION = 'function () { return Array.from(this.files || [], file => ({ name: file.name, size: file.size, type: file.type })) }'

/** Validate a file-input metadata object shared by the main-document and frame paths. */
function requireAttachableFileInput(info, paths, description) {
  if (info?.tag !== 'INPUT' || info.type !== 'file') throw new Error(description + ' is not a file input')
  if (paths.length > 1 && info.multiple !== true) throw new Error('The file input does not allow multiple files')
}

/**
 * Send one CDP command to the tab target, or to an attached child target. For a
 * child, the session id is a property of the debugger target object, not a
 * separate argument. Every command is bounded so a stuck target cannot hold the
 * tab's serialized operation queue; an evaluation passes the caller's timeout
 * plus margin, because CDP itself aborts the expression at that timeout.
 */
async function debuggerSessionCommand(target, sessionId, method, params = {}, timeoutMs = FRAME_COMMAND_TIMEOUT_MS) {
  const debuggee = sessionId === undefined ? target : { ...target, sessionId }
  let timer
  let timedOut = false
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      reject(new Error('The frame debugger command timed out: ' + method))
    }, Math.max(1, timeoutMs))
  })
  try {
    return await Promise.race([chrome.debugger.sendCommand(debuggee, method, params), timeout])
  } catch (error) {
    // Only a command that actually hit this budget can have left Chrome
    // executing it. An ordinary protocol rejection (stale context, bad
    // parameter) must not terminate unrelated page script in the isolate.
    if (timedOut && method === 'Runtime.evaluate') {
      void chrome.debugger.sendCommand(debuggee, 'Runtime.terminateExecution', {}).catch(() => {})
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** Apply one Runtime execution-context lifecycle event to a context map. */
function applyFrameContextEvent(contexts, method, eventParams) {
  if (method === 'Runtime.executionContextCreated' && isRecord(eventParams.context)) {
    if (typeof eventParams.context.uniqueId === 'string') contexts.set(eventParams.context.uniqueId, eventParams.context)
  } else if (method === 'Runtime.executionContextDestroyed') {
    for (const key of [eventParams.executionContextUniqueId, eventParams.executionContextId]) {
      if (key !== undefined) contexts.delete(key)
    }
  } else if (method === 'Runtime.executionContextsCleared') {
    contexts.clear()
  }
}

/**
 * Record child target attachment and the execution contexts of attached child
 * sessions. A session entry appears when the target attaches and keeps its
 * contexts plus an enabled flag, so a later frame operation can retry enabling
 * a session whose first enable failed instead of losing it.
 */
function recordFrameChildEvent(source, method, eventParams = {}) {
  const tabId = source?.tabId
  if (!Number.isSafeInteger(tabId)) return
  if (method === 'Target.attachedToTarget') {
    const sessionId = eventParams.sessionId
    if (typeof sessionId !== 'string') return
    let sessions = frameChildSessions.get(tabId)
    if (sessions === undefined) {
      sessions = new Map()
      frameChildSessions.set(tabId, sessions)
    }
    sessions.set(sessionId, { contexts: new Map(), enabled: false })
    void enableFrameChildTarget(tabId, sessionId)
    return
  }
  if (method === 'Target.detachedFromTarget') {
    frameChildSessions.get(tabId)?.delete(eventParams.sessionId)
    frameProbeWorlds.delete(tabId)
    return
  }
  const sessionId = source.sessionId
  if (sessionId === undefined) {
    let contexts = frameTabContexts.get(tabId)
    if (contexts === undefined) {
      contexts = new Map()
      frameTabContexts.set(tabId, contexts)
    }
    applyFrameContextEvent(contexts, method, eventParams)
    if (method === 'Runtime.executionContextsCleared') frameProbeWorlds.delete(tabId)
    return
  }
  const contexts = frameChildSessions.get(tabId)?.get(sessionId)?.contexts
  if (contexts === undefined) return
  applyFrameContextEvent(contexts, method, eventParams)
  if (method === 'Runtime.executionContextsCleared') frameProbeWorlds.delete(tabId)
}

/**
 * Enable the domains a child target needs, and auto-attach its own children.
 * A failure leaves the session entry with enabled:false so a later frame
 * operation retries it; Chrome will not re-emit Target.attachedToTarget for a
 * target that is already attached.
 */
async function enableFrameChildTarget(tabId, sessionId) {
  const target = { tabId, sessionId }
  try {
    await debuggerSessionCommand(target, sessionId, 'Runtime.enable', {})
    await debuggerSessionCommand(target, sessionId, 'DOM.enable', {}).catch(() => {})
    await debuggerSessionCommand(target, sessionId, 'Page.enable', {}).catch(() => {})
    // Auto-attach is not recursive: enabling it on the child is what reaches a
    // nested out-of-process frame.
    await debuggerSessionCommand(target, sessionId, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    }).catch(() => {})
    const entry = frameChildSessions.get(tabId)?.get(sessionId)
    if (entry !== undefined) entry.enabled = true
    return true
  } catch {
    return false
  }
}

/** Retry enabling every child session whose first enable did not finish. */
async function ensureChildSessionsEnabled(tabId) {
  const sessions = frameChildSessions.get(tabId)
  if (sessions === undefined) return
  await Promise.all([...sessions.entries()].map(async ([sessionId, entry]) => {
    if (entry.enabled === true) return
    await enableFrameChildTarget(tabId, sessionId)
  }))
}

/**
 * Attach child targets once per successful attempt. A failure is not cached:
 * the next frame operation retries the auto-attach instead of latching the tab.
 */
async function ensureFrameChildSessions(tabId, target) {
  if (frameChildSessionSupport.get(tabId) === true) return true
  try {
    await debuggerSessionCommand(target, undefined, 'Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    })
  } catch {
    return false
  }
  frameChildSessionSupport.set(tabId, true)
  // Let Target.attachedToTarget arrive and each child report its contexts; an
  // out-of-process frame cannot be probed before that, so poll briefly instead
  // of assuming a fixed delay is enough on a busy page.
  const deadline = Date.now() + FRAME_CONTEXT_SETTLE_MS * 4
  while (Date.now() < deadline) {
    const sessions = frameChildSessions.get(tabId)
    if (sessions !== undefined && [...sessions.values()].some(entry => entry.contexts.size > 0)) break
    await delay(FRAME_CONTEXT_SETTLE_MS / 3, new AbortController().signal)
  }
  return true
}

/** Ensure the tab's execution contexts are recorded, then return them. */
async function collectTabFrameContexts(tabId, target) {
  let contexts = frameTabContexts.get(tabId)
  if (contexts === undefined) {
    contexts = new Map()
    frameTabContexts.set(tabId, contexts)
  }
  await debuggerSessionCommand(target, undefined, 'Runtime.enable', {})
  // Chrome replays existing contexts on enable; registered contexts also arrive
  // from a capture that already enabled Runtime. Give both a moment to land.
  await delay(FRAME_CONTEXT_SETTLE_MS, new AbortController().signal)
  return [...contexts.values()]
}

/** Cached isolated-world context for one frame, recreated when Chrome drops it. */
async function probeWorldContext(target, tabId, sessionId, frameId) {
  let worlds = frameProbeWorlds.get(tabId)
  if (worlds === undefined) {
    worlds = new Map()
    frameProbeWorlds.set(tabId, worlds)
  }
  const key = String(sessionId ?? 'tab') + ':' + frameId
  const cached = worlds.get(key)
  if (Number.isInteger(cached)) return cached
  const world = await debuggerSessionCommand(target, sessionId, 'Page.createIsolatedWorld', {
    frameId,
    worldName: FRAME_PROBE_WORLD,
  })
  const contextId = world?.executionContextId
  if (!Number.isInteger(contextId)) throw new Error('The frame probe world could not be created')
  worlds.set(key, contextId)
  return contextId
}

/** Forget one cached probe world so the next evaluation recreates it. */
function clearProbeWorld(tabId, sessionId, frameId) {
  frameProbeWorlds.get(tabId)?.delete(String(sessionId ?? 'tab') + ':' + frameId)
}

/**
 * Evaluate one expression in the isolated world of a frame. Page script cannot
 * patch the DOM accessors an isolated world uses, so this is also how upload
 * resolves the file input. A stale cached world is dropped and recreated once.
 */
async function evaluateInProbeWorld(target, tabId, sessionId, frameId, expression, params = {}) {
  const run = async contextId => debuggerSessionCommand(target, sessionId, 'Runtime.evaluate', {
    expression,
    contextId,
    returnByValue: true,
    ...params,
  })
  const contextId = await probeWorldContext(target, tabId, sessionId, frameId)
  try {
    return await run(contextId)
  } catch {
    // Only a stale cached world is retried; a world that cannot be created
    // fails closed on the first attempt.
    clearProbeWorld(tabId, sessionId, frameId)
    return run(await probeWorldContext(target, tabId, sessionId, frameId))
  }
}

const FRAME_DOCUMENT_TOKEN_KEY = 'dshFrameDocumentToken'

/** Statement that writes the per-action document token into the isolated world. */
function frameDocumentTokenExpression(token) {
  return 'globalThis.' + FRAME_DOCUMENT_TOKEN_KEY + ' = ' + JSON.stringify(token) + '; true'
}

/**
 * Wrap an expression so it runs only in the isolated world instance that holds
 * this action's token. A navigation replaces the document and its worlds, so
 * the token disappears and the guarded expression fails closed instead of
 * acting in the new document.
 */
function frameDocumentGuardExpression(expression, token) {
  return '(function () {'
    + ' if (globalThis.' + FRAME_DOCUMENT_TOKEN_KEY + ' !== ' + JSON.stringify(token) + ') {'
    + ' throw new Error("The selected frame document changed, so nothing was sent");'
    + ' }'
    + ' return (' + expression + ');'
    + ' })()'
}

/** Whether a Runtime.evaluate exception came from the document token guard. */
function frameDocumentChangedException(response) {
  const description = String(response?.exceptionDetails?.exception?.description ?? response?.exceptionDetails?.text ?? '')
  return description.includes('frame document changed')
}

/** Re-read the frame record and fail closed when its document changed. */
async function requireSameFrameDocument(tabId, frameId, documentId) {
  const current = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
  if (!isRecord(current) || current.documentId !== documentId) throw new Error(frameNavigatedError())
}

/** Mark the resolved document, then require it is still the resolved document. */
async function bindFrameDocument(target, tabId, resolution, token) {
  await evaluateInProbeWorld(target, tabId, resolution.sessionId, resolution.cdpFrameId, frameDocumentTokenExpression(token))
  await requireSameFrameDocument(tabId, resolution.frameId, resolution.documentId)
}

/**
 * Probe each context for the stamp and the frame URL. The probe runs in the
 * frame's isolated world, so page script cannot forge the attribute lookup or
 * the location; the main-world context chosen for the action is the one whose
 * isolated probe matched. A context whose isolated world cannot be created
 * fails closed.
 */
async function probeFrameContexts(target, tabId, attribute, expectedUrl, contexts) {
  if (contexts.length > MAX_FRAME_PROBE_CONTEXTS) {
    throw new Error('The tab has too many frame contexts to resolve safely; close some frames and retry')
  }
  return Promise.all(contexts.map(async context => {
    if (typeof context?.uniqueId !== 'string' || context.auxData?.isDefault !== true) return false
    const frameId = context.auxData?.frameId
    if (typeof frameId !== 'string' || frameId === '') return false
    try {
      const response = await evaluateInProbeWorld(target, tabId, context.sessionId, frameId, frameProbeExpression(attribute))
      return frameProbeMatches(response?.result?.value, expectedUrl)
    } catch {
      return false
    }
  }))
}

/**
 * Find the execution context (tab target or child session) that owns the frame.
 * More than one matching document fails closed: the stamp is unique per
 * attempt, so two matches mean a page copied it.
 */
async function findFrameContext(tabId, target, attribute, expectedUrl) {
  const tabContexts = await collectTabFrameContexts(tabId, target)
  const tabProbeContexts = tabContexts.map(context => ({ ...context, sessionId: undefined }))
  const tabMatched = await probeFrameContexts(target, tabId, attribute, expectedUrl, tabProbeContexts)
  if (tabMatched.filter(Boolean).length > 1) throw new Error(frameAmbiguousError())
  const tabChoice = chooseFrameContext(tabProbeContexts, tabMatched)
  if (tabChoice !== undefined) {
    return { uniqueContextId: tabChoice.uniqueId, sessionId: undefined, cdpFrameId: tabChoice.auxData?.frameId }
  }
  if (!(await ensureFrameChildSessions(tabId, target))) return undefined
  await ensureChildSessionsEnabled(tabId)
  const childContexts = []
  for (const [sessionId, entry] of frameChildSessions.get(tabId) ?? new Map()) {
    for (const context of entry.contexts.values()) childContexts.push({ ...context, sessionId })
  }
  const childMatched = await probeFrameContexts(target, tabId, attribute, expectedUrl, childContexts)
  if (childMatched.filter(Boolean).length > 1) throw new Error(frameAmbiguousError())
  const childChoice = chooseFrameContext(childContexts, childMatched)
  if (childChoice === undefined) return undefined
  return { uniqueContextId: childChoice.uniqueId, sessionId: childChoice.sessionId, cdpFrameId: childChoice.auxData?.frameId }
}

/**
 * Resolve one Chrome frame id to the CDP execution context that renders it.
 * Site access is checked against the same frame record this function stamps and
 * probes, so the checked document and the acted-on document are the same one.
 * The stamp is set through a content script (CSP-safe), the candidate contexts
 * are probed in isolated worlds for the stamp and the frame URL, and the
 * frame's documentId is re-read at the end: a frame that navigated during the
 * handshake fails closed instead of acting on a document the caller never saw.
 */
async function resolveFrameExecution(tabId, target, frameId, policy) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId })
  if (!isRecord(frame)) throw new Error('The selected frame is no longer available; call dsh_browser_frames again')
  await requireFrameDocumentAccess(tabId, frame, policy)
  const attribute = frameStampAttribute(createFrameStamp())
  try {
    let stamped = false
    try { stamped = (await runInFrame(tabId, frameId, frameStampPayload, [attribute])) === true } catch {}
    if (!stamped) throw new Error(frameContextError())
    const found = await findFrameContext(tabId, target, attribute, String(frame.url ?? ''))
    const current = await chrome.webNavigation.getFrame({ tabId, frameId })
    if (!isRecord(current) || current.documentId !== frame.documentId) throw new Error(frameNavigatedError())
    if (found === undefined) throw new Error(frameContextError())
    return { ...found, frameId, documentId: frame.documentId, url: String(frame.url ?? '') }
  } finally {
    try { await runInFrame(tabId, frameId, frameUnstampPayload, [attribute]) } catch {}
  }
}

/** Forget the cached tab-target contexts; call whenever Runtime is disabled. */
function clearFrameTabContexts(tabId) {
  if (Number.isSafeInteger(tabId)) frameTabContexts.delete(tabId)
}

/** Forget every piece of frame state for one tab. */
function clearTabFrameState(tabId) {
  if (!Number.isSafeInteger(tabId)) return
  frameChildSessions.delete(tabId)
  frameChildSessionSupport.delete(tabId)
  frameTabContexts.delete(tabId)
  frameProbeWorlds.delete(tabId)
}

/** The tab URL, or fail closed when the tab cannot be read. */
async function tabAccessUrl(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  if (!isRecord(tab) || typeof tab.url !== 'string' || tab.url === '') {
    throw new Error('The frame access check could not read the tab URL; call dsh_browser_tabs again and retry')
  }
  return tab.url
}

/**
 * The URL Site access should check for one frame record: an http(s) frame uses
 * its own URL, a blob: frame uses the origin encoded in it, and a document
 * without a URL of its own (about:blank, srcdoc, data:) inherits the nearest
 * ancestor frame's URL. The tab URL is used only when the walk reaches the top
 * frame with no ancestor carrying a URL; a failed ancestor read or a walk
 * deeper than the cap fails closed instead.
 */
async function frameEffectiveUrl(tabId, frame) {
  let current = frame
  for (let depth = 0; depth < 20; depth++) {
    const url = String(current.url ?? '')
    const blobOrigin = /^blob:(https?:\/\/[^/]+)/iu.exec(url)
    if (blobOrigin !== null) return blobOrigin[1]
    if (/^https?:/iu.test(url)) return url
    const parentFrameId = current.parentFrameId
    if (!Number.isSafeInteger(parentFrameId) || parentFrameId < 0) return tabAccessUrl(tabId)
    const parent = await chrome.webNavigation.getFrame({ tabId, frameId: parentFrameId }).catch(() => undefined)
    if (!isRecord(parent) || parent.parentFrameId === parentFrameId) {
      throw new Error('The frame access check could not read an ancestor frame; call dsh_browser_frames again and retry')
    }
    current = parent
  }
  throw new Error('The frame access check could not determine the frame origin; reload the page and retry')
}

/** Check the effective origin of one already-read frame record. */
async function requireFrameDocumentAccess(tabId, frame, policy) {
  if (!isRecord(policy)) {
    throw new Error('The frame access policy is unavailable; call dsh_browser_tabs again and retry')
  }
  if (policy.mode === 'off') return
  requireDomainAccess(policy, await frameEffectiveUrl(tabId, frame))
}

/** Read the selected frame and check its effective origin before touching it. */
async function frameAccessUrl(tabId, frameId) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
  if (!isRecord(frame)) {
    throw new Error('The frame access check could not read the selected frame; call dsh_browser_frames again and retry')
  }
  return frameEffectiveUrl(tabId, frame)
}

/** Refuse a frame action whose document's origin is outside Site access. */
async function requireFrameAccess(tabId, frameId, policy) {
  if (policy === undefined || policy.mode === 'off') return
  requireDomainAccess(policy, await frameAccessUrl(tabId, frameId))
}

/**
 * Run one self-contained edit in a frame's isolated world after the same
 * document passed Site access. The per-edit token is written into the isolated
 * world, the frame's documentId is re-read, and the page edit itself requires
 * the token. A navigation before the edit replaces that world, so the guarded
 * edit fails closed instead of changing a document the policy never checked.
 */
async function runBoundEditInFrame(tabId, frameId, policy, func, args) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
  if (!isRecord(frame)) {
    throw new Error('The frame access check could not read the selected frame; call dsh_browser_frames again and retry')
  }
  await requireFrameDocumentAccess(tabId, frame, policy)
  const token = createFrameStamp()
  let marked = false
  try {
    try {
      marked = (await runInFrame(tabId, frameId, markEditDocumentPayload, [token])) === true
    } catch {
      marked = false
    }
    if (!marked) {
      throw new Error('The edit could not run in the selected document; reload the page, list frames again, and retry')
    }
    const current = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
    if (!isRecord(current) || current.documentId !== frame.documentId) {
      throw new Error('The selected frame document changed before the edit ran; call dsh_browser_frames again and retry')
    }
    try {
      return await runInFrame(tabId, frameId, func, [args, token])
    } catch {
      throw new Error('The edit could not run in the selected document; reload the page, list frames again, and retry')
    }
  } finally {
    if (marked) {
      try { await runInFrame(tabId, frameId, clearEditDocumentPayload, [token]) } catch {}
    }
  }
}

/** Shape one CDP Runtime.evaluate remote object the way the tools report it. */
function shapeEvaluationRemote(remote, maxChars) {
  const result = remote ?? {}
  if (result.value !== undefined) {
    return { type: result.type ?? typeof result.value, ...sanitizeEvaluationValue(result.value, { maxChars }) }
  }
  if (result.unserializableValue !== undefined) return { type: result.type ?? 'undefined', value: result.unserializableValue }
  if (result.description !== undefined) return { type: result.type ?? 'object', description: result.description }
  return { type: result.type ?? 'undefined', undefined: true }
}

/** Shape one CDP Runtime.evaluate reply the way the page evaluation tools do. */
function frameEvaluationReply(frameId, response, maxChars) {
  if (response?.exceptionDetails !== undefined) {
    const detail = response.exceptionDetails.exception?.description
      ?? response.exceptionDetails.text
      ?? 'JavaScript evaluation failed'
    throw new Error(PAGE_ERROR_PREFIX + String(detail))
  }
  return { frameId, ...shapeEvaluationRemote(response?.result, maxChars) }
}

/**
 * Evaluate one expression inside a resolved frame context (main world). Site
 * access is checked before the frame is stamped or probed, and the command
 * budget covers the caller's evaluation timeout plus margin because CDP aborts
 * the expression itself at that timeout.
 */
async function evaluateInFrame(tabId, frameId, expression, maxChars, timeoutMs, policy) {
  await requireFrameAccess(tabId, frameId, policy)
  return withDebugger(tabId, async target => {
    const resolution = await resolveFrameExecution(tabId, target, frameId, policy)
    const commandTimeoutMs = Math.max(FRAME_COMMAND_TIMEOUT_MS, (timeoutMs ?? DEFAULT_EVALUATION_TIMEOUT_MS) + 5_000)
    const response = await debuggerSessionCommand(target, resolution.sessionId, 'Runtime.evaluate', {
      expression,
      uniqueContextId: resolution.uniqueContextId,
      returnByValue: true,
      awaitPromise: true,
      ...(timeoutMs === undefined ? {} : { timeout: timeoutMs }),
    }, commandTimeoutMs)
    return frameEvaluationReply(frameId, response, maxChars)
  })
}

/**
 * Attach files to an input[type=file] inside a resolved frame. Site access is
 * checked before the frame is touched; the selector must match exactly one
 * element, as in the main-document path. The element becomes a remote object in
 * the frame's main world; the DOM document is requested on the owning session
 * so DOM.requestNode can return a real node id for it.
 */
async function uploadToFrameFileInput(tabId, frameId, selector, paths, policy) {
  await requireFrameAccess(tabId, frameId, policy)
  return withDebugger(tabId, async target => {
    const resolution = await resolveFrameExecution(tabId, target, frameId, policy)
    // Bind the isolated world to the document the resolver checked. A later
    // navigation replaces the world, so every guarded lookup below fails
    // closed instead of attaching files in the new document.
    const token = createFrameStamp()
    await bindFrameDocument(target, tabId, resolution, token)
    const guarded = expression => frameDocumentGuardExpression(expression, token)
    const count = await evaluateInProbeWorld(
      target, tabId, resolution.sessionId, resolution.cdpFrameId, guarded(frameSelectorCountExpression(selector)),
    )
    if (count?.exceptionDetails !== undefined) {
      if (frameDocumentChangedException(count)) throw new Error(frameNavigatedError())
      throw new Error('The CSS selector is invalid')
    }
    const matches = count?.result?.value
    if (matches === 0) throw new Error('The CSS selector did not match an element in the selected frame')
    if (matches !== 1) throw new Error('The CSS selector matched more than one element in the selected frame')
    const query = await evaluateInProbeWorld(
      target, tabId, resolution.sessionId, resolution.cdpFrameId, guarded(frameSelectorExpression(selector)),
      { returnByValue: false, objectGroup: FRAME_OBJECT_GROUP },
    )
    if (query?.exceptionDetails !== undefined) {
      if (frameDocumentChangedException(query)) throw new Error(frameNavigatedError())
      throw new Error(PAGE_ERROR_PREFIX + String(query.exceptionDetails.exception?.description ?? query.exceptionDetails.text ?? 'Selector evaluation failed'))
    }
    const objectId = query?.result?.objectId
    if (typeof objectId !== 'string') throw new Error('The CSS selector did not match an element in the selected frame')
    try {
      const metadata = await debuggerSessionCommand(target, resolution.sessionId, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: FILE_INPUT_METADATA_FUNCTION,
        returnByValue: true,
      })
      if (metadata?.exceptionDetails !== undefined) {
        throw new Error(PAGE_ERROR_PREFIX + String(metadata.exceptionDetails.exception?.description ?? metadata.exceptionDetails.text ?? 'File input inspection failed'))
      }
      const info = metadata?.result?.value
      requireAttachableFileInput(info, paths, 'The selected frame element')
      // DOM.requestNode needs the session's DOM document, and node id 0 is
      // never a usable target: request the document first and reject 0.
      await requireSameFrameDocument(tabId, frameId, resolution.documentId)
      await debuggerSessionCommand(target, resolution.sessionId, 'DOM.getDocument', { depth: 1, pierce: true })
      const node = await debuggerSessionCommand(target, resolution.sessionId, 'DOM.requestNode', { objectId })
      if (!Number.isInteger(node?.nodeId) || node.nodeId <= 0) {
        throw new Error('The frame element could not be resolved to a DOM node')
      }
      // The node id belongs to the resolved document; a swap after this check
      // invalidates it and Chrome refuses the set instead of acting elsewhere.
      await requireSameFrameDocument(tabId, frameId, resolution.documentId)
      await debuggerSessionCommand(target, resolution.sessionId, 'DOM.setFileInputFiles', { nodeId: node.nodeId, files: paths })
      const reply = await debuggerSessionCommand(target, resolution.sessionId, 'Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: FILE_INPUT_FILES_FUNCTION,
        returnByValue: true,
      })
      if (reply?.exceptionDetails !== undefined) {
        throw new Error(PAGE_ERROR_PREFIX + String(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text ?? 'File input state could not be read'))
      }
      const files = Array.isArray(reply?.result?.value) ? reply.result.value : []
      return { tabId, frameId, selector, selectedCount: files.length, files }
    } finally {
      await debuggerSessionCommand(target, resolution.sessionId, 'Runtime.releaseObject', { objectId }).catch(() => {})
    }
  })
}

/**
 * Validate a scroll request and return its element mode ("selector", "xpath",
 * "text", or undefined for deltas). XPath and text targets resolve in the main
 * document only, so they cannot be combined with frameId or containerSelector.
 */
function validateScrollParams(params) {
  const { selector, containerSelector, frameId, deltaX, deltaY } = params
  const mode = requireTargetDeclaration(params)
  const hasDeltas = deltaX !== undefined || deltaY !== undefined
  if ((mode !== undefined) === hasDeltas) throw new Error('Provide a selector, xpath, or text, or one or both scroll deltas')
  if ((mode === 'xpath' || mode === 'text') && (frameId !== undefined || containerSelector !== undefined)) {
    throw new Error('xpath and text scroll targets work in the main document only; omit frameId and containerSelector')
  }
  if (containerSelector !== undefined && !hasDeltas) throw new Error('containerSelector requires scroll deltas')
  if (selector !== undefined) requireCssSelector(selector)
  if (containerSelector !== undefined) requireCssSelector(containerSelector, 'The scroll container CSS selector')
  if (frameId !== undefined) requireFrameId(frameId)
  if ([deltaX, deltaY].some(value => value !== undefined && (!Number.isFinite(value) || Math.abs(value) > 10_000))) {
    throw new Error('Scroll deltas must be between -10000 and 10000')
  }
  return mode
}

/** Runs inside the selected frame, so geometry and scroll offsets are frame-local. */
function scrollFramePayload(selector, containerSelector, deltaX, deltaY) {
  const query = selector ?? containerSelector
  let target
  if (query !== null) {
    let matches
    try {
      matches = document.querySelectorAll(query)
    } catch {
      return { error: 'The CSS selector is invalid' }
    }
    if (matches.length !== 1) return { error: 'The scroll selector must match exactly one element in the selected frame' }
    target = matches[0]
  }
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  if (selector !== null) {
    target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const rect = target.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0 || rect.right <= 0 || rect.bottom <= 0
      || rect.left >= viewportWidth || rect.top >= viewportHeight) {
      return { error: 'The selected element could not be brought into the frame viewport' }
    }
    return {
      scrolled: true, selector, viewportWidth, viewportHeight,
      x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
    }
  }
  const scroller = target ?? window
  const beforeX = target?.scrollLeft ?? window.scrollX
  const beforeY = target?.scrollTop ?? window.scrollY
  scroller.scrollBy({ left: deltaX, top: deltaY, behavior: 'instant' })
  const x = target?.scrollLeft ?? window.scrollX
  const y = target?.scrollTop ?? window.scrollY
  return {
    scrolled: true, moved: x !== beforeX || y !== beforeY, x, y,
    ...(containerSelector === null ? { width: viewportWidth, height: viewportHeight } : { containerSelector }),
  }
}

/** Sample an element or manage its change history in Chrome's isolated world. */
function elementChangePayload(query) {
  const { action, watchId, selector, mode, attribute, maxChars, watchLifetimeMs } = query

  function readValue() {
    let matches
    try {
      matches = document.querySelectorAll(selector)
    } catch {
      return { error: 'The CSS selector is invalid' }
    }
    if (matches.length === 0) return {}
    if (matches.length !== 1) return { error: 'The CSS selector matched more than one element' }
    const element = matches[0]
    let value
    if (mode === 'attribute') {
      value = element.getAttribute(attribute)
    } else if (mode === 'value') {
      if (typeof element.value !== 'string') return { error: 'The selected element has no string value' }
      value = element.value
    } else {
      value = (element.textContent ?? '').trim()
    }
    if (value !== null && value.length > maxChars) {
      return { error: 'The selected element value exceeds ' + String(maxChars) + ' characters' }
    }
    return { value }
  }

  if (watchId === undefined) return readValue()
  const watches = globalThis.__dshElementChangeWatches ??= new Map()
  const existing = watches.get(watchId)
  if (existing !== undefined && existing.expiresAt <= Date.now()) existing.stop()
  const watch = watches.get(watchId)
  if (action === 'stop') {
    watch?.stop()
    return { watchId, stopped: watch !== undefined }
  }
  if (action === 'wait') {
    if (watch === undefined) return { error: 'The element watch expired, was stopped, or its document changed. Arm a new watch.' }
    watch.expiresAt = Date.now() + watchLifetimeMs
    watch.record()
    const { afterChange, expectedText } = query
    const change = watch.history.find(entry => entry.changeNumber > afterChange
      && (expectedText === undefined || entry.value === expectedText))
    const oldestChange = watch.history[0]?.changeNumber ?? 1
    if (change !== undefined) return { change, missedChanges: Math.max(0, oldestChange - afterChange - 1) }
    return { error: watch.error }
  }

  const initial = readValue()
  if (initial.error !== undefined) return initial
  for (const active of watches.values()) {
    if (active.expiresAt <= Date.now()) active.stop()
  }
  if (watches.size >= 8) return { error: 'This page already has 8 armed element watches. Stop one before arming another.' }

  let previousValue = initial.value
  let changeNumber = 0
  const history = []
  const entry = { history, expiresAt: Date.now() + watchLifetimeMs }
  function record() {
    if (entry.expiresAt <= Date.now()) {
      entry.stop()
      return
    }
    const { value, error } = readValue()
    entry.error = error
    if (value === undefined || value === previousValue) return
    if (previousValue !== undefined) {
      history.push({ changeNumber: ++changeNumber, previousValue, value, observedAt: Date.now() })
      if (history.length > 30) history.shift()
    }
    previousValue = value
  }
  const observer = new MutationObserver(record)
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
  document.addEventListener('input', record, true)
  document.addEventListener('change', record, true)
  const timer = setInterval(record, 200)
  entry.record = record
  entry.stop = () => {
    observer.disconnect()
    document.removeEventListener('input', record, true)
    document.removeEventListener('change', record, true)
    clearInterval(timer)
    watches.delete(watchId)
  }
  watches.set(watchId, entry)
  return { watchId, armed: true, initialValue: initial.value, historyLimit: 30, idleTimeoutMs: watchLifetimeMs }
}

function poiViewKey(tabId) {
  return 'dshPoiView:' + tabId
}

function poiEditorKey(token) {
  return 'dshPoiEditor:' + token
}

function poiEntries(page) {
  return Array.isArray(page?.points) ? page.points : []
}

function publicPoiEntry(entry) {
  return {
    id: entry.id,
    text: entry.text,
    x: entry.x,
    y: entry.y,
    pageUrl: entry.pageUrl ?? null,
    canOpen: entry.canOpen === true,
    onCurrentPage: entry.onCurrentPage === true,
  }
}

function collectPois(stored, address, scope = 'domain', policy) {
  const pages = Object.entries(stored).filter(([key, page]) => {
    if (policy && !policy.allows(page.originalUrl ?? page.pageUrl)) return false
    if (address === undefined) return true
    return key === address.pageKey || (scope === 'domain' && page.site === address.site)
  })
  pages.sort(([aKey, a], [bKey, b]) => {
    const aCurrent = aKey === address?.pageKey
    const bCurrent = bKey === address?.pageKey
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
    return (a.pageUrl ?? '').localeCompare(b.pageUrl ?? '') || aKey.localeCompare(bKey)
  })
  return pages.flatMap(([pageKey, page]) => {
    const onCurrentPage = pageKey === address?.pageKey
    const meta = onCurrentPage ? address : page
    return poiEntries(page).map(point => ({
      ...point,
      pageKey,
      pageUrl: meta.pageUrl ?? null,
      canOpen: meta.canOpen === true,
      onCurrentPage,
    }))
  })
}

function collectMasterPois(stored) {
  return collectPois(stored).map(entry => {
    const page = stored[entry.pageKey]
    return { ...entry, site: page.site ?? null, originalUrl: page.originalUrl ?? null }
  })
}

async function readPoiStore() {
  await ensureTrustedLocalStorage()
  const stored = (await chrome.storage.local.get(POI_STORAGE_KEY))[POI_STORAGE_KEY]
  return isRecord(stored) ? stored : {}
}

let poiWriteTail = Promise.resolve()

function writePoiStore(mutate) {
  const write = poiWriteTail.then(async () => {
    const stored = await readPoiStore()
    if (mutate(stored)) await chrome.storage.local.set({ [POI_STORAGE_KEY]: stored })
    return stored
  })
  poiWriteTail = write.catch(() => {})
  return write
}

function updatePoi(draft, action, text, area) {
  return writePoiStore(stored => {
    const page = stored[draft.pageKey]
    const current = poiEntries(page)
    const existing = draft.id === undefined ? undefined : current.find(point => point.id === draft.id)
    if (action === 'save') {
      if (draft.savedOnly === true && existing === undefined) throw new Error('This point has already been removed')
      if (existing === undefined && current.length >= POI_PAGE_LIMIT) {
        throw new Error('This page has 30 points. Remove an existing point before adding another.')
      }
      const total = Object.values(stored).reduce((sum, item) => sum + poiEntries(item).length, 0)
      if (existing === undefined && total >= POI_TOTAL_LIMIT) {
        throw new Error('The extension has 300 saved points. Remove an existing point before adding another.')
      }
      const now = Date.now()
      const entry = {
        id: existing?.id ?? crypto.randomUUID(),
        text: normalizePoiText(text),
        x: existing?.x ?? draft.x,
        y: existing?.y ?? draft.y,
        frameStack: existing?.frameStack ?? draft.frameStack ?? [],
        frameUrl: existing?.frameUrl ?? draft.frameUrl,
        area: normalizePoiArea(area),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      if (!Number.isFinite(entry.x) || !Number.isFinite(entry.y)) throw new Error('A saved point requires finite x and y')
      const remaining = current.filter(point => point.id !== entry.id)
      remaining.unshift(entry)
      stored[draft.pageKey] = { ...(page ?? draft.address), points: remaining }
      return true
    }
    if (action === 'remove') {
      const remaining = current.filter(point => point.id !== draft.id)
      if (remaining.length === current.length) return false
      if (remaining.length === 0) delete stored[draft.pageKey]
      else stored[draft.pageKey] = { ...page, points: remaining }
      return true
    }
    throw new Error('Unknown point action')
  })
}

async function readPois(params, policy) {
  const offset = params.offset ?? 0
  const limit = params.limit ?? 10
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a nonnegative integer')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('limit must be an integer between 1 and 20')
  const scope = params.scope === undefined ? 'domain' : params.scope
  if (!['domain', 'page', 'all'].includes(scope)) throw new Error('scope must be domain, page, or all')
  let tabId
  let address
  if (scope !== 'all') {
    tabId = requireTabId(params.tabId)
    const tab = await chrome.tabs.get(tabId)
    address = await elementNoteAddress(tab.url)
    if (address === undefined) throw new Error('Points of interest are available on HTTP and HTTPS pages')
  }
  const all = collectPois(await readPoiStore(), address, scope, policy)
  const points = all.slice(offset, offset + limit).map(publicPoiEntry)
  const result = { scope, total: all.length, points }
  if (tabId !== undefined) result.tabId = tabId
  if (offset + points.length < all.length) result.nextOffset = offset + points.length
  return result
}

function requirePoiId(id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new Error('A valid saved point id is required')
  return id
}

/** Runs in a parent frame: iframe geometry for converting child CSS pixels. */
function poiFrameMetrics(xpath) {
  try {
    const element = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    if (!(element instanceof HTMLIFrameElement) && !(element instanceof HTMLFrameElement)) return null
    const rect = element.getBoundingClientRect()
    return {
      left: rect.left + element.clientLeft,
      top: rect.top + element.clientTop,
      scaleX: element.clientWidth > 0 ? rect.width / element.clientWidth : 1,
      scaleY: element.clientHeight > 0 ? rect.height / element.clientHeight : 1,
    }
  } catch {
    return null
  }
}

function poiViewportMetrics() {
  return { width: window.innerWidth, height: window.innerHeight, url: location.href }
}

function samePoiDocument(savedUrl, currentUrl) {
  if (typeof savedUrl !== 'string' || savedUrl === '') return true
  try {
    const a = new URL(savedUrl)
    const b = new URL(currentUrl)
    return a.origin === b.origin && a.pathname === b.pathname
  } catch {
    return false
  }
}

async function resolvePoiClickPoint(tabId, point) {
  const stack = Array.isArray(point.frameStack) ? point.frameStack : []
  let frameId = 0
  let offsetX = 0
  let offsetY = 0
  let scaleX = 1
  let scaleY = 1
  for (const segment of stack) {
    const metrics = await runInFrame(tabId, frameId, poiFrameMetrics, [segment])
    if (!isRecord(metrics)) throw new Error('The saved frame could not be found. Mark the point again.')
    offsetX += metrics.left * scaleX
    offsetY += metrics.top * scaleY
    scaleX *= metrics.scaleX
    scaleY *= metrics.scaleY
    frameId = await resolveChildFrameId(tabId, frameId, segment)
  }
  const viewport = await runInFrame(tabId, frameId, poiViewportMetrics, [])
  if (!samePoiDocument(point.frameUrl, viewport?.url)) {
    throw new Error('The saved frame changed pages. Mark the point again.')
  }
  if (!isRecord(viewport) || point.x < 0 || point.y < 0 || point.x > viewport.width || point.y > viewport.height) {
    throw new Error('The saved point is no longer visible. Mark it again on the current page.')
  }
  const local = clampPoiPoint(selectPoiPoint(point, Date.now()), viewport.width, viewport.height)
  return {
    x: offsetX + local.x * scaleX,
    y: offsetY + local.y * scaleY,
  }
}

async function clickSavedPoi(params) {
  const tabId = requireTabId(params.tabId)
  const id = requirePoiId(params.id)
  const stored = await readPoiStore()
  const entry = Object.entries(stored).flatMap(([pageKey, page]) => poiEntries(page).map(point => ({ pageKey, point })))
    .find(item => item.point.id === id)
  if (entry === undefined) throw new Error('That saved point no longer exists')
  const address = await elementNoteAddress((await chrome.tabs.get(tabId)).url)
  if (address?.pageKey !== entry.pageKey) throw new Error('Open the point\'s original page before clicking it')
  const point = await resolvePoiClickPoint(tabId, entry.point)
  return withDebugger(tabId, async target => {
    if (debuggerTargetsNeedingFreshCoordinates.has(target)) {
      throw new Error('Chrome changed the page viewport when browser control connected. Take a fresh screenshot or use a CSS selector, then retry.')
    }
    const viewport = await viewportSize(target)
    if (point.x < 0 || point.y < 0 || point.x >= viewport.width || point.y >= viewport.height) {
      throw new Error('The saved point is no longer visible. Mark it again on the current page.')
    }
    await dispatchClickAt(target, tabId, point.x, point.y)
    return { tabId, clicked: true, id }
  })
}

async function startPoiInFrame(tabId, view) {
  const frameId = view.frameId ?? 0
  let expectedUrl
  if (frameId === 0) expectedUrl = (await chrome.tabs.get(tabId)).url
  else expectedUrl = (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.url
  if (view.mode === 'pick') {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] }, world: 'MAIN', func: installNoteKeyGuard,
    }).catch(() => {})
  }
  const started = await runInFrame(tabId, frameId, startPoiView, [{
    mode: view.mode,
    token: view.token,
    points: view.mode === 'list' ? view.points ?? [] : [],
    lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
    expectedUrl,
    frameStack: view.frameStack ?? [],
    parentFrameId: view.parentFrameId ?? null,
  }])
  if (started !== true) throw new Error('Could not open points of interest on this frame')
}

async function resumePoiView(tabId, view) {
  const next = { ...view, expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS }
  if (next.mode === 'list') {
    const stored = await readPoiStore()
    next.points = collectPois(stored, next.address)
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: next })
  await startPoiInFrame(tabId, next)
}

async function openPoiView(tab, mode, frameId = 0, frameStack = [], parentFrameId = null) {
  const tabId = requireTabId(tab?.id)
  const address = await elementNoteAddress(tab.url)
  if (address === undefined) throw new Error('Open an HTTP or HTTPS page to use points of interest')
  const token = crypto.randomUUID()
  const stored = await readPoiStore()
  const view = {
    mode,
    token,
    address,
    points: mode === 'list' ? collectPois(stored, address) : [],
    frameId,
    frameStack,
    parentFrameId,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
  await startPoiInFrame(tabId, view)
  return { ok: true }
}

async function openPoiEditor(tabId, view, selected) {
  const token = crypto.randomUUID()
  const draft = {
    token,
    pageKey: view.address.pageKey,
    address: view.address,
    id: selected.id,
    x: selected.x,
    y: selected.y,
    frameStack: selected.frameStack ?? view.frameStack ?? [],
    frameUrl: selected.frameUrl,
    area: normalizePoiArea(selected.area),
    savedOnly: selected.savedOnly === true,
    picker: selected.savedOnly === true ? undefined : view,
    view: selected.savedOnly === true ? view : undefined,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiEditorKey(token)]: draft })
  const editor = new URL(chrome.runtime.getURL('popup.html'))
  editor.searchParams.set('poiTab', String(tabId))
  editor.searchParams.set('poiToken', token)
  try {
    await chrome.windows.create({ url: editor.href, type: 'popup', focused: true, width: 500, height: 590 })
  } catch (error) {
    await chrome.storage.session.remove(poiEditorKey(token))
    throw error
  }
  return { ok: true }
}

async function poiEditorMessage(message, sender) {
  const popup = chrome.runtime.getURL('popup.html')
  if (sender.url?.startsWith(popup + '?') !== true) throw new Error('Invalid point editor request')
  const draft = (await chrome.storage.session.get(poiEditorKey(message.token)))[poiEditorKey(message.token)]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This point editor expired. Open the point again.')
  }
  const stored = await readPoiStore()
  const existing = draft.id === undefined ? undefined : poiEntries(stored[draft.pageKey]).find(point => point.id === draft.id)
  if (message.action === 'read') {
    return {
      ok: true,
      id: draft.id,
      x: existing?.x ?? draft.x,
      y: existing?.y ?? draft.y,
      text: existing?.text ?? '',
      area: normalizePoiArea(existing?.area ?? draft.area),
    }
  }
  if (message.action === 'preview') {
    const tabId = Number.isSafeInteger(message.tabId) ? message.tabId : undefined
    const resume = draft.picker ?? draft.view
    if (tabId === undefined || resume === undefined) throw new Error('Point preview is unavailable')
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_POI_AREA_PREVIEW',
      token: resume.token,
      x: existing?.x ?? draft.x,
      y: existing?.y ?? draft.y,
      area: normalizePoiArea(message.area),
    }, { frameId: resume.frameId ?? 0 })
    return { ok: true }
  }
  if (!['save', 'remove', 'cancel'].includes(message.action)) throw new Error('Unknown point editor action')
  if (message.action !== 'cancel') await updatePoi(draft, message.action, message.text, message.area)
  const tabId = Number.isSafeInteger(message.tabId) ? message.tabId : undefined
  const resume = draft.picker ?? draft.view
  if (tabId !== undefined && resume !== undefined) await resumePoiView(tabId, resume)
  await chrome.storage.session.remove(poiEditorKey(message.token))
  return { ok: true }
}

/** Runs in Chrome's isolated world. Point editing happens in the extension window. */
function startPoiView({ mode, token, points, lifetimeMs, corner = 'top-right', expectedUrl, frameStack = [], parentFrameId = null }) {
  if (document.contentType !== 'text/html') throw new Error('Points of interest require an HTML document')
  if (expectedUrl !== undefined && window === window.top && location.href !== expectedUrl) return false
  globalThis.__dshStopPoiPicker?.()
  const controller = new AbortController()
  const listen = { signal: controller.signal }
  const pageUrl = location.href
  const host = document.createElement('div')
  host.id = 'dsh-note-picker-host'
  for (const [name, value] of Object.entries({
    all: 'initial', position: 'fixed', inset: '0', 'z-index': '2147483647',
    'pointer-events': 'none', overflow: 'hidden',
  })) host.style.setProperty(name, value, 'important')
  const shadow = host.attachShadow({ mode: 'closed' })
  const toolbar = document.createElement('section')
  toolbar.setAttribute('aria-label', mode === 'pick' ? 'Points of Interest' : 'Page Points')
  Object.assign(toolbar.style, {
    position: 'absolute', maxWidth: 'calc(100% - 32px)', boxSizing: 'border-box',
    pointerEvents: 'auto', padding: '12px', borderRadius: '8px', background: '#172337',
    color: '#fff', boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
  })
  const header = document.createElement('div')
  Object.assign(header.style, { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' })
  const status = document.createElement('span')
  status.setAttribute('role', 'status')
  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    Object.assign(button.style, {
      font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
      borderRadius: '4px', padding: '4px 8px', cursor: 'pointer',
    })
    return button
  }
  const position = document.createElement('select')
  position.setAttribute('aria-label', 'Panel position')
  Object.assign(position.style, {
    font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
    borderRadius: '4px', padding: '4px',
  })
  for (const [value, label] of [['top-left', 'Top left'], ['top-right', 'Top right'], ['bottom-left', 'Bottom left'], ['bottom-right', 'Bottom right']]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    position.append(option)
  }
  function placeToolbar(value) {
    corner = value
    toolbar.style.top = corner.startsWith('top-') ? '16px' : 'auto'
    toolbar.style.bottom = corner.startsWith('bottom-') ? '16px' : 'auto'
    toolbar.style.left = corner.endsWith('-left') ? '16px' : 'auto'
    toolbar.style.right = corner.endsWith('-right') ? '16px' : 'auto'
  }
  position.value = corner
  placeToolbar(corner)
  position.addEventListener('change', event => {
    if (!event.isTrusted) return
    placeToolbar(position.value)
    position.blur()
  }, listen)
  const close = makeButton(mode === 'pick' ? 'Done' : 'Close')
  header.append(status, position, close)
  toolbar.append(header)
  let cleanup = () => {}
  function stop() {
    controller.abort()
    host.remove()
    clearTimeout(timer)
    cleanup()
    if (globalThis.__dshStopPoiPicker === stop) delete globalThis.__dshStopPoiPicker
  }
  const timer = setTimeout(stop, lifetimeMs)
  globalThis.__dshStopPoiPicker = stop
  close.addEventListener('click', event => { if (event.isTrusted) stop() }, listen)
  window.addEventListener('hashchange', stop, listen)
  window.addEventListener('popstate', stop, listen)
  window.navigation?.addEventListener('currententrychange', () => { if (location.href !== pageUrl) stop() }, listen)

  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml' && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }
  function sameStack(other) {
    return Array.isArray(other) && other.length === frameStack.length && other.every((part, index) => part === frameStack[index])
  }
  function crosshair() {
    const marker = document.createElement('div')
    Object.assign(marker.style, {
      position: 'absolute', width: '18px', height: '18px', pointerEvents: 'none',
      border: '2px solid #fbbf24', borderRadius: '50%', boxSizing: 'border-box',
      transform: 'translate(-9px,-9px)', boxShadow: '0 0 0 1px #172337',
    })
    return marker
  }
  function placeMarker(marker, x, y) {
    marker.style.left = x + 'px'
    marker.style.top = y + 'px'
  }
  function areaMarker() {
    const marker = document.createElement('div')
    Object.assign(marker.style, {
      position: 'absolute', boxSizing: 'border-box', pointerEvents: 'none', display: 'none',
      border: '2px dashed #fbbf24', background: 'rgba(251,191,36,.08)',
    })
    return marker
  }
  function placeArea(marker, point, area) {
    if (point === null || area === undefined || area === null) {
      marker.style.display = 'none'
      return
    }
    if (area.shape === 'circle') {
      if (!(area.radius > 0)) {
        marker.style.display = 'none'
        return
      }
      Object.assign(marker.style, {
        display: 'block', left: (point.x - area.radius) + 'px', top: (point.y - area.radius) + 'px',
        width: (area.radius * 2) + 'px', height: (area.radius * 2) + 'px', borderRadius: '50%',
      })
    } else {
      if (!(area.width > 0) && !(area.height > 0)) {
        marker.style.display = 'none'
        return
      }
      Object.assign(marker.style, {
        display: 'block', left: (point.x - area.width / 2) + 'px', top: (point.y - area.height / 2) + 'px',
        width: area.width + 'px', height: area.height + 'px', borderRadius: '0',
      })
    }
  }

  if (mode === 'pick') {
    const shield = document.createElement('div')
    Object.assign(shield.style, { position: 'absolute', inset: '0', pointerEvents: 'auto', cursor: 'crosshair' })
    const marker = crosshair()
    marker.style.display = 'none'
    const outline = document.createElement('div')
    Object.assign(outline.style, {
      position: 'absolute', boxSizing: 'border-box', border: '2px solid #60a5fa',
      background: 'rgba(96,165,250,.12)', pointerEvents: 'none', display: 'none',
    })
    const clickArea = areaMarker()
    shadow.append(shield, clickArea, marker, outline, toolbar)
    let selected = null
    let selectedFrame = null
    let hovered = null
    const previousChildren = []
    let point = null
    let area = { shape: 'circle', radius: 0, width: 0, height: 0 }
    let opening = false
    function render() {
      marker.style.display = point === null ? 'none' : 'block'
      if (point !== null) placeMarker(marker, point.x, point.y)
      placeArea(clickArea, point, area)
      const rect = selected?.isConnected ? selected.getBoundingClientRect() : undefined
      if (rect !== undefined && rect.width > 0 && rect.height > 0) {
        Object.assign(outline.style, {
          display: 'block', left: rect.left + 'px', top: rect.top + 'px',
          width: rect.width + 'px', height: rect.height + 'px',
        })
      } else outline.style.display = 'none'
      status.textContent = opening ? 'Editing point...' : selectedFrame !== null
        ? 'Frame selected. Enter it or add a point. Up widens, Down narrows.'
        : 'Click to add a point here. Up widens, Down narrows.'
    }
    function update(event) {
      if (opening) return
      shield.style.pointerEvents = 'none'
      let hit
      try { hit = document.elementFromPoint(event.clientX, event.clientY) }
      finally { shield.style.pointerEvents = 'auto' }
      if (hit === host || hit === null) return
      if (hit !== hovered || selected?.isConnected === false) {
        hovered = hit
        selected = hit
        previousChildren.length = 0
        selectedFrame = hit.localName === 'iframe' || hit.localName === 'frame' ? hit : null
      }
      point = { x: event.clientX, y: event.clientY }
      render()
    }
    async function sendSelected() {
      if (opening || point === null) return
      opening = true
      status.textContent = 'Opening point editor...'
      try {
        const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_SELECTED', token, x: point.x, y: point.y })
        if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open the point editor')
        // Keep the marker and zone visible while the editor previews changes.
        shield.style.pointerEvents = 'none'
        render()
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
        opening = false
        shield.style.pointerEvents = 'auto'
      }
    }
    function onPreview(message) {
      if (message?.type !== 'DSH_POI_AREA_PREVIEW' || message.token !== token) return
      point = { x: message.x, y: message.y }
      area = message.area
      opening = true
      shield.style.pointerEvents = 'none'
      render()
    }
    chrome.runtime.onMessage.addListener(onPreview)
    cleanup = () => chrome.runtime.onMessage.removeListener(onPreview)
    async function drill(type, xpath) {
      const result = await chrome.runtime.sendMessage({ type, token, ...(xpath === undefined ? {} : { xpath }) })
      if (result?.ok === true) stop()
      else status.textContent = result?.error ?? 'Could not change frames'
    }
    function askFrame() {
      if (selectedFrame === null || opening) return
      const dialog = document.createElement('div')
      Object.assign(dialog.style, {
        position: 'absolute', left: '50%', top: '40%', transform: 'translate(-50%,-50%)',
        background: '#172337', color: '#fff', borderRadius: '8px', padding: '14px',
        boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
        pointerEvents: 'auto', textAlign: 'center', zIndex: '1',
      })
      const label = document.createElement('div')
      label.textContent = 'Frame selected'
      label.style.marginBottom = '10px'
      const row = document.createElement('div')
      Object.assign(row.style, { display: 'flex', gap: '8px', justifyContent: 'center' })
      const enter = makeButton('Enter frame')
      const add = makeButton('Add point')
      const stay = makeButton('Stay')
      row.append(enter, add, stay)
      dialog.append(label, row)
      shadow.appendChild(dialog)
      const dismiss = () => dialog.remove()
      stay.addEventListener('click', event => { if (event.isTrusted) dismiss() }, listen)
      add.addEventListener('click', event => { if (event.isTrusted) { dismiss(); void sendSelected() } }, listen)
      enter.addEventListener('click', event => {
        if (!event.isTrusted) return
        dismiss()
        void drill('DSH_POI_ENTER_FRAME', absoluteXPath(selectedFrame))
      }, listen)
    }
    shield.addEventListener('pointermove', update, listen)
    shield.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.isTrusted || opening) return
      update(event)
      if (selectedFrame !== null) askFrame()
      else void sendSelected()
    }, listen)
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.target === host || opening) return
      if (event.key === 'ArrowRight' && selectedFrame !== null) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void drill('DSH_POI_ENTER_FRAME', absoluteXPath(selectedFrame))
        return
      }
      if (event.key === 'ArrowLeft' && parentFrameId !== null && parentFrameId !== undefined) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void drill('DSH_POI_LEAVE_FRAME')
        return
      }
      if (selected === null || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'ArrowUp') {
        const parent = selected.parentElement
        if (parent !== null) {
          previousChildren.push(selected)
          selected = parent
        }
      } else {
        const child = previousChildren.pop()
        if (child?.parentElement === selected) selected = child
        else selected = Array.from(selected.children)
          .find(element => element !== host && element.getClientRects().length > 0) ?? selected
      }
      selectedFrame = selected.localName === 'iframe' || selected.localName === 'frame' ? selected : null
      const rect = selected.getBoundingClientRect()
      point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      render()
    }, { ...listen, capture: true })
    window.addEventListener('scroll', render, { ...listen, capture: true })
    window.addEventListener('resize', render, listen)
    render()
  } else {
    const markers = document.createElement('div')
    const list = document.createElement('div')
    toolbar.style.width = '360px'
    Object.assign(list.style, { maxHeight: '60vh', overflow: 'auto', marginTop: '8px' })
    toolbar.append(list)
    shadow.append(markers, toolbar)
    let currentPoints = points
    let preview = null
    function renderList() {
      status.textContent = currentPoints.length === 0 ? 'No points for this site.' : 'Points on this site'
      markers.replaceChildren()
      list.replaceChildren()
      currentPoints.forEach((point, index) => {
        if (point.onCurrentPage && sameStack(point.frameStack)
          && point.x >= 0 && point.y >= 0 && point.x <= window.innerWidth && point.y <= window.innerHeight) {
          const zone = areaMarker()
          placeArea(zone, point, point.area)
          markers.appendChild(zone)
          const marker = crosshair()
          placeMarker(marker, point.x, point.y)
          marker.title = String(index + 1) + '. ' + point.text
          markers.appendChild(marker)
        }
        const row = document.createElement('div')
        Object.assign(row.style, { borderTop: '1px solid #53627a', padding: '8px 0' })
        const source = document.createElement('div')
        Object.assign(source.style, { fontSize: '12px', color: '#c6d2e4', overflowWrap: 'anywhere' })
        source.textContent = point.onCurrentPage ? (sameStack(point.frameStack) ? 'This frame' : 'Another frame') : point.pageUrl
        const description = document.createElement('div')
        description.textContent = String(index + 1) + '. ' + point.text
        const coordinates = document.createElement('code')
        coordinates.textContent = Math.round(point.x) + ', ' + Math.round(point.y)
        Object.assign(coordinates.style, { display: 'block', fontSize: '12px', color: '#c6d2e4', marginTop: '4px' })
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', gap: '6px', marginTop: '6px' })
        const edit = makeButton('Edit')
        const remove = makeButton('Delete')
        actions.append(edit, remove)
        row.append(source, description, coordinates, actions)
        list.appendChild(row)
        edit.addEventListener('click', async event => {
          if (!event.isTrusted) return
          const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_OPEN_SAVED', token, id: point.id })
          if (result?.ok === true) {
            preview = { x: point.x, y: point.y, area: point.area }
            renderList()
          }
          status.textContent = result?.ok === true ? 'Opening point editor...' : result?.error ?? 'Could not open the point'
        }, listen)
        let lastClick
        remove.addEventListener('click', async event => {
          if (!event.isTrusted || event.button !== 0 || event.detail === 0) return
          const elapsed = event.timeStamp - lastClick
          if (lastClick === undefined || elapsed < 0 || elapsed > 200) {
            lastClick = event.timeStamp
            status.textContent = 'Click Delete again within 2 seconds to remove this point'
            setTimeout(() => { lastClick = undefined }, 2000)
            return
          }
          lastClick = undefined
          const result = await chrome.runtime.sendMessage({ type: 'DSH_POI_DELETE_SAVED', token, id: point.id })
          if (result?.ok === true) {
            currentPoints = result.points
            preview = null
            renderList()
          } else status.textContent = result?.error ?? 'Could not delete the point'
        }, listen)
      })
      if (preview !== null) {
        const zone = areaMarker()
        placeArea(zone, preview, preview.area)
        const marker = crosshair()
        placeMarker(marker, preview.x, preview.y)
        markers.append(zone, marker)
      }
    }
    function onUpdated(message) {
      if (message?.type === 'DSH_POI_LIST_UPDATED' && message.token === token) {
        currentPoints = message.points ?? []
        renderList()
      }
      if (message?.type === 'DSH_POI_AREA_PREVIEW' && message.token === token) {
        preview = { x: message.x, y: message.y, area: message.area }
        renderList()
      }
    }
    chrome.runtime.onMessage.addListener(onUpdated)
    cleanup = () => chrome.runtime.onMessage.removeListener(onUpdated)
    window.addEventListener('scroll', renderList, { ...listen, capture: true })
    window.addEventListener('resize', renderList, listen)
    renderList()
  }
  document.documentElement.appendChild(host)
  return true
}

function noteDraftKey(tabId) {
  return 'dshElementNoteDraft:' + tabId
}

function noteViewKey(tabId) {
  return 'dshElementNoteView:' + tabId
}

async function elementNoteAddress(rawUrl) {
  let url
  try { url = new URL(rawUrl) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  url.username = ''
  url.password = ''
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url.href))
  const pageKey = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  return {
    pageKey,
    site: url.host,
    pageUrl: url.origin + url.pathname,
    originalUrl: url.href,
    canOpen: !url.search && !url.hash,
  }
}

const NOTE_TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_id', 'utm_term', 'utm_content',
  'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic',
  'gclid', 'dclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid', 'ttclid',
])
let noteRedirectTail = Promise.resolve()

/** Drop known tracking fields while keeping the page's path, route, and identifying query. */
function normalizedNoteUrl(rawUrl) {
  let url
  try { url = new URL(rawUrl) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol)) return undefined
  url.username = ''
  url.password = ''
  const fields = url.search.slice(1).split('&')
  const stable = fields.filter(field => !NOTE_TRACKING_PARAMS.has(field.split('=', 1)[0].toLowerCase())
    && !/^(?:zx|_)=[0-9]+$/u.test(field))
  if (stable.length !== fields.length) url.search = stable.join('&')
  return url
}

function pageNoteAddress(rawUrl) {
  return elementNoteAddress(normalizedNoteUrl(rawUrl)?.href)
}

function noteRedirectKey(tabId) {
  return 'dshNoteRedirect:' + tabId
}

function rememberNoteRedirect({ tabId, frameId, requestId, url, redirectUrl }) {
  if (!Number.isInteger(tabId) || tabId < 0 || frameId !== 0 || typeof requestId !== 'string') return
  const source = normalizedNoteUrl(url)
  const target = normalizedNoteUrl(redirectUrl)
  if (!source || !target || source.origin === target.origin || source.port !== target.port
    || source.hostname.replace(/^www\./u, '') !== target.hostname.replace(/^www\./u, '')
    || source.pathname !== target.pathname || source.search !== target.search || source.hash !== target.hash
    || (source.protocol !== target.protocol && !(source.protocol === 'http:' && target.protocol === 'https:'))) return

  // Keep only the destination page hash and the verified source origins for this tab.
  const key = noteRedirectKey(tabId)
  const write = noteRedirectTail.then(async () => {
    const [from, to, pending] = await Promise.all([
      elementNoteAddress(source.href), elementNoteAddress(target.href), chrome.storage.session.get(key),
    ])
    const previous = pending[key]
    const chain = previous?.requestId === requestId && previous.target === from.pageKey ? previous.origins : []
    const origins = [...new Set([...chain, source.origin])].slice(-8)
    await chrome.storage.session.set({ [key]: { requestId, target: to.pageKey, origins } })
  })
  noteRedirectTail = write.catch(() => {})
  return write
}

function clearNoteRedirectOnNavigation(tabId, url) {
  const key = noteRedirectKey(tabId)
  const write = noteRedirectTail.then(async () => {
    const redirect = (await chrome.storage.session.get(key))[key]
    if (redirect && redirect.target !== (await pageNoteAddress(url))?.pageKey) {
      await chrome.storage.session.remove(key)
    }
  })
  noteRedirectTail = write.catch(() => {})
  return write
}

async function noteLocationUrls(address, tabId) {
  const urls = new Set([address.originalUrl])
  await noteRedirectTail
  const key = noteRedirectKey(tabId)
  const redirect = (await chrome.storage.session.get(key))[key]
  if (redirect?.target === address.pageKey) {
    const url = new URL(address.originalUrl)
    for (const origin of redirect.origins) urls.add(origin + url.pathname + url.search + url.hash)
  }
  return urls
}

async function noteContextMatchingEnabled() {
  await ensureTrustedLocalStorage()
  const stored = await chrome.storage.local.get(NOTE_CONTEXT_MATCHING_KEY)
  return stored[NOTE_CONTEXT_MATCHING_KEY] === true
}

function noteReference(entry) {
  return { id: entry.id, xpath: entry.xpath }
}

function requireNoteReference(message) {
  const xpath = requireNoteXPath(message.xpath)
  const id = message.id
  if (id !== undefined && (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id))) throw new Error('Invalid note ID')
  return { id, xpath }
}

function findNoteEntry(entries, { id, xpath }) {
  return id === undefined ? entries.find(entry => entry.id === undefined && entry.xpath === xpath)
    : entries.find(entry => entry.id === id)
}

function sameNoteAnchor(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

async function readSelectedNoteAnchor(value, sender) {
  if (!isRecord(value) || typeof value.tag !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/iu.test(value.tag)) return undefined
  const fields = [['role', 64], ['label', 120], ['heading', 120], ['elementId', 120], ['name', 120], ['kind', 300]]
  const anchor = { tag: value.tag }
  for (const [key, max] of fields) {
    const text = value[key]
    if (typeof text !== 'string' || text.length > max) return undefined
    anchor[key] = text
  }
  if (!anchor.label && !anchor.elementId && !anchor.name) return undefined
  if (sender.frameId !== 0) anchor.frame = (await elementNoteAddress(sender.url))?.pageUrl ?? null
  return anchor
}

function noteEntries(page) {
  return Array.isArray(page) ? page : page?.notes ?? []
}

function collectElementNotes(stored, address, scope = 'domain', policy) {
  const pages = Object.entries(stored).filter(([key, page]) => {
    if (address === undefined) return true
    return key === address.pageKey || (scope === 'domain' && page.site === address.site)
  })
  pages.sort(([aKey, a], [bKey, b]) => {
    const aCurrent = aKey === address?.pageKey
    const bCurrent = bKey === address?.pageKey
    if (aCurrent !== bCurrent) return aCurrent ? -1 : 1
    return (a.pageUrl ?? '').localeCompare(b.pageUrl ?? '') || aKey.localeCompare(bKey)
  })
  return pages.flatMap(([pageKey, page]) => {
    const onCurrentPage = pageKey === address?.pageKey
    const meta = onCurrentPage ? address : page
    return noteEntries(page)
      .filter(entry => !policy || policy.allows(entry.sourceUrl ?? page.originalUrl ?? page.pageUrl))
      .map(({ id, xpath, note, x, y, anchor }) => ({
        pageKey, ...(id === undefined ? {} : { id }), xpath, note, x, y,
        ...(anchor === undefined ? {} : { anchor }),
        pageUrl: meta.pageUrl ?? null, canOpen: meta.canOpen === true, onCurrentPage,
      }))
  })
}

function collectMasterElementNotes(stored) {
  return collectElementNotes(stored).map(({ anchor, ...entry }) => {
    const page = stored[entry.pageKey]
    const saved = findNoteEntry(noteEntries(page), entry)
    return { ...entry, site: page.site ?? null, originalUrl: saved?.sourceUrl ?? page.originalUrl ?? null }
  })
}

async function readNoteStore() {
  await ensureTrustedLocalStorage()
  const stored = (await chrome.storage.local.get(ELEMENT_NOTES_KEY))[ELEMENT_NOTES_KEY]
  return isRecord(stored) ? stored : {}
}

async function readElementNotes(params, policy) {
  const offset = params.offset ?? 0
  const limit = params.limit ?? 10
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a nonnegative integer')
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new Error('limit must be an integer between 1 and 20')
  const scope = params.scope === undefined ? 'domain' : params.scope
  if (!['domain', 'page', 'all'].includes(scope)) throw new Error('scope must be domain, page, or all')
  let tabId
  let tabUrl
  let all
  if (scope === 'all') {
    all = collectElementNotes(await readNoteStore(), undefined, scope, policy)
  } else {
    tabId = requireTabId(params.tabId)
    const tab = await chrome.tabs.get(tabId)
    tabUrl = tab.url
    const address = await pageNoteAddress(tabUrl)
    if (address === undefined) throw new Error('Element notes are available on HTTP and HTTPS pages')
    all = collectElementNotes(await readNoteStoreForAddress(address, tab), address, scope, policy)
  }
  const batch = all.slice(offset, offset + limit)
  const checkContext = tabId !== undefined && batch.some(entry => entry.onCurrentPage && entry.anchor)
    && await noteContextMatchingEnabled()
  // Resolve only notes in this result that belong to the exact current page.
  const targets = checkContext ? await runInFrame(tabId, 0, startElementNoteView, [{
    mode: 'resolve', expectedUrl: tabUrl,
    notes: batch.map(({ xpath, onCurrentPage, anchor }) => ({ xpath, onCurrentPage, anchor })),
  }]).catch(() => null) : null
  const notes = batch.map(({ anchor, ...entry }, index) => {
    if (!checkContext || !entry.onCurrentPage || !anchor) return entry
    const { x, y, ...note } = entry
    const target = targets?.[index]
    const targetStatus = target?.status ?? 'unavailable'
    if (targetStatus === 'matched') return { ...note, targetStatus, x: target.x, y: target.y }
    if (targetStatus === 'suggested') return { ...note, targetStatus, suggestedXPath: target.xpath }
    return { ...note, targetStatus }
  })
  const result = { scope, total: all.length, notes, notesHtml: formatElementNotes(notes) }
  if (tabId !== undefined) result.tabId = tabId
  if (offset + notes.length < all.length) result.nextOffset = offset + notes.length
  return result
}

function formatElementNotes(notes) {
  const escapeComment = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replace(/-{2,}/g, hyphens => '&#45;'.repeat(hyphens.length))
  return [
    '<!--- #-DSH-Chrome-Controller-Notes-# --->',
    ...notes.map(({ xpath, note, targetStatus }) => {
      const locator = targetStatus === undefined || targetStatus === 'matched' ? xpath : '[Note target ' + targetStatus + '. Check Page Notes.]'
      return '<!--- ' + escapeComment(locator) + ' = ' + escapeComment(note) + ' --->'
    }),
    '<!--- ##-DSH-Chrome-Controller-Notes-## --->',
  ].join('\n')
}

let noteWriteTail = Promise.resolve()

function writeNoteStore(mutate) {
  const write = noteWriteTail.then(async () => {
    const stored = await readNoteStore()
    if (mutate(stored)) await chrome.storage.local.set({ [ELEMENT_NOTES_KEY]: stored })
    return stored
  })
  noteWriteTail = write.catch(() => {})
  return write
}

async function readNoteStoreForAddress(address, tab) {
  const stored = await readNoteStore()
  if (Object.keys(stored).length === 0) return stored
  const urls = await noteLocationUrls(address, tab.id)
  const legacyKeys = new Map()
  if (Object.values(stored).some(page => typeof page?.originalUrl !== 'string')) {
    for (const legacy of await Promise.all([tab.url, ...urls].map(elementNoteAddress))) {
      if (legacy !== undefined) legacyKeys.set(legacy.pageKey, legacy.originalUrl)
    }
  }

  const aliases = current => Object.entries(current).flatMap(([key, page]) => {
    if (key === address.pageKey) return []
    const sourceUrl = page?.originalUrl ?? legacyKeys.get(key)
    return urls.has(normalizedNoteUrl(sourceUrl)?.href) ? [{ key, page, sourceUrl }] : []
  })
  const needsAddress = current => current[address.pageKey] !== undefined && current[address.pageKey].originalUrl === undefined
  if (aliases(stored).length === 0 && !needsAddress(stored)) return stored

  return writeNoteStore(current => {
    const moved = aliases(current)
    if (moved.length === 0 && !needsAddress(current)) return false
    const notes = [...noteEntries(current[address.pageKey])]
    for (const { key, page, sourceUrl } of moved) {
      for (const note of noteEntries(page)) {
        notes.push({ ...note, id: note.id ?? crypto.randomUUID(), sourceUrl: note.sourceUrl ?? sourceUrl })
      }
      delete current[key]
    }
    current[address.pageKey] = { ...address, notes }
    return true
  })
}

function requireNoteXPath(xpath) {
  // Chained frame paths look like `/main/frame >> /in/frame/element`; every
  // segment must be an absolute XPath evaluated in its parent document.
  if (typeof xpath !== 'string' || xpath.length > 4096 || /[\r\n]/u.test(xpath)) {
    throw new Error('This element does not have a supported XPath. Pick another element.')
  }
  const segments = xpath.split(' >> ')
  if (!segments.every(segment => segment.startsWith('/') && segment.length > 1)) {
    throw new Error('This element does not have a supported XPath. Pick another element.')
  }
  return xpath
}

function requireNoteText(note) {
  if (typeof note !== 'string' || note.trim() === '' || note.trim().length > 2000) {
    throw new Error('Enter a note of 1 to 2000 characters')
  }
  return note.trim()
}

function updateElementNote(draft, action, note) {
  return writeNoteStore(stored => {
    const page = stored[draft.pageKey]
    const current = noteEntries(page)
    const existing = draft.ref === undefined ? undefined : findNoteEntry(current, draft.ref)
    const remaining = current.filter(entry => entry !== existing)
    if (action === 'save' || action === 'reattach') {
      if (!existing && (draft.savedOnly || action === 'reattach')) throw new Error('This note has already been removed')
      if (!existing && draft.picked && current.some(entry => entry.xpath === draft.xpath
        && (!draft.contextMatching || entry.anchor === undefined || sameNoteAnchor(entry.anchor, draft.anchor)))) {
        throw new Error('A note was saved for this element. Open Page Notes to edit it.')
      }
      if (existing && draft.picked && (existing.xpath !== draft.ref.xpath || !sameNoteAnchor(existing.anchor, draft.previousAnchor))) {
        throw new Error('This note target changed. Reopen Page Notes and try again.')
      }
      if (!existing && remaining.length >= 30) throw new Error('This page already has at least 30 notes. Remove one before adding another.')
      const total = Object.values(stored).reduce((sum, page) => sum + noteEntries(page).length, 0)
      if (total >= 300 && !existing) {
        throw new Error('The extension has 300 saved notes. Remove an existing note before adding another.')
      }
      const entry = {
        ...existing, id: existing?.id ?? crypto.randomUUID(),
        xpath: draft.picked ? draft.xpath : existing?.xpath ?? draft.xpath,
        note: action === 'reattach' ? existing.note : note,
        ...(!existing && draft.sourceUrl ? { sourceUrl: draft.sourceUrl } : {}),
      }
      if (draft.picked) {
        if (draft.anchor) entry.anchor = draft.anchor
        else if (action === 'reattach') delete entry.anchor
        if (Number.isFinite(draft.x) && Number.isFinite(draft.y)) {
          entry.x = draft.x
          entry.y = draft.y
        } else {
          delete entry.x
          delete entry.y
        }
      }
      remaining.unshift(entry)
    }
    if (action === 'remove' && !existing) return false
    if (remaining.length === 0) delete stored[draft.pageKey]
    else if (draft.address !== undefined) stored[draft.pageKey] = { ...draft.address, notes: remaining }
    else if (Array.isArray(page)) stored[draft.pageKey] = remaining
    else stored[draft.pageKey] = { ...page, notes: remaining }
    return true
  })
}

async function resumeElementNotePicker(tabId, draft) {
  const key = noteDraftKey(tabId)
  try {
    const tab = await chrome.tabs.get(tabId)
    const address = await pageNoteAddress(tab.url)
    if (address?.pageKey !== draft.pageKey) return false
    const viewKey = noteViewKey(tabId)
    const pending = await chrome.storage.session.get([key, viewKey])
    if (pending[key]?.token !== draft.token || pending[viewKey]?.token !== draft.pickerToken) return false
    const picker = {
      mode: 'pick', token: draft.pickerToken, address, frameId: draft.frameId ?? 0,
      frameStack: draft.frameStack ?? [], parentFrameId: draft.parentFrameId ?? null,
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [key]: picker, [viewKey]: picker })
    const frameId = typeof draft.frameId === 'number' ? draft.frameId : 0
    let frameUrl = tab.url
    if (frameId !== 0) {
      const frame = await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined)
      if (frame?.url !== undefined) frameUrl = frame.url
    }
    const target = typeof draft.documentId === 'string' && frameId === 0
      ? { tabId, documentIds: [draft.documentId] }
      : { tabId, frameIds: [frameId] }
    const [result] = await chrome.scripting.executeScript({
      target,
      func: startElementNoteView,
      args: [{ mode: 'pick', token: picker.token, notes: [], lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
        corner: draft.corner, expectedUrl: frameUrl, frameStack: picker.frameStack, parentFrameId: picker.parentFrameId,
        contextMatching: await noteContextMatchingEnabled() }],
    })
    return result?.result === true
  } catch {
    // The note is already saved even if the tab or original document is gone.
    return false
  }
}

async function refreshOpenNoteLists(pageKey) {
  const state = await chrome.storage.session.get(null)
  const stored = await readNoteStore()
  const contextMatching = await noteContextMatchingEnabled()
  const site = stored[pageKey]?.site
  await Promise.allSettled(Object.entries(state).map(async ([key, view]) => {
    if (!key.startsWith(noteViewKey('')) || view?.mode !== 'list' || view.expiresAt <= Date.now()) return
    if (site !== undefined && view.address.site !== site) return
    const tabId = Number(key.slice(noteViewKey('').length))
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_NOTE_LIST_UPDATED', token: view.token, contextMatching,
      notes: collectElementNotes(stored, view.address),
    }, { frameId: 0 })
  }))
}

/**
 * Main-world key guard for note pick mode. While the picker host element exists
 * in the document, arrow keys are swallowed at window-capture so apps like
 * Excel Online cannot take them over. stopPropagation (not immediate) keeps the
 * picker's own isolated-world handler working. Once the picker closes and its
 * host is removed, keys flow to the page again.
 */
function installNoteKeyGuard() {
  if (globalThis.__dshNoteKeyGuardInstalled === true) return
  globalThis.__dshNoteKeyGuardInstalled = true
  window.addEventListener('keydown', event => {
    if (!event.isTrusted) return
    if (document.getElementById('dsh-note-picker-host') === null) return
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    event.stopPropagation()
  }, true)
}

/** Inject the note view into one frame of a tab. `view` carries token/mode/frame state. */
async function startPickerInFrame(tabId, view) {
  const frameId = view.frameId ?? 0
  let expectedUrl
  if (frameId === 0) {
    expectedUrl = (await chrome.tabs.get(tabId)).url
  } else {
    expectedUrl = (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.url
  }
  if (view.mode === 'pick') {
    // Take over the arrow keys in the page's main world while picking.
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: installNoteKeyGuard,
    }).catch(() => {})
  }
  const started = await runInFrame(tabId, frameId, startElementNoteView, [{
    mode: view.mode,
    token: view.token,
    notes: view.mode === 'list' ? view.notes ?? [] : [],
    lifetimeMs: ELEMENT_NOTE_DRAFT_MS,
    expectedUrl,
    useContextTarget: view.useContextTarget ?? false,
    frameStack: view.frameStack ?? [],
    parentFrameId: view.parentFrameId ?? null,
    contextMatching: await noteContextMatchingEnabled(),
    reattaching: view.reattach !== undefined,
  }])
  if (started !== true) throw new Error('Could not open element notes on this frame')
}

/**
 * Open note mode/list in one frame. Popup Note Mode starts in the top frame;
 * the user drills into a highlighted iframe with ArrowRight and back out with
 * ArrowLeft (frameStack holds one XPath segment per entered frame). A
 * right-click on a specific frame starts the picker in that frame with the
 * stack precomputed.
 */
async function openElementNoteView(tab, mode, useContextTarget = false, frameId = 0, frameStack = [], parentFrameId = null, reattach) {
  const tabId = requireTabId(tab?.id)
  const address = await pageNoteAddress(tab.url)
  if (address === undefined) throw new Error('Open an HTTP or HTTPS page to use element notes')
  if (reattach !== undefined && address.pageKey !== reattach.pageKey) throw new Error('Open the original page to reattach this note')
  const token = crypto.randomUUID()
  const stored = await readNoteStoreForAddress(address, tab)
  const notes = mode === 'list' ? collectElementNotes(stored, address) : []
  const view = {
    mode, token, address, notes, useContextTarget,
    frameId, frameStack, parentFrameId, ...(reattach === undefined ? {} : { reattach }),
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  const state = { [noteViewKey(tabId)]: view }
  if (mode === 'pick') state[noteDraftKey(tabId)] = view
  await chrome.storage.session.set(state)
  await startPickerInFrame(tabId, view)
  return { ok: true }
}

/**
 * Runs in a parent frame: return the absolute XPath of the <iframe> that hosts
 * the child frame with the given URL. Matches by normalized src, then by
 * contentDocument location for same-origin frames, then falls back to a sole
 * iframe when the parent has exactly one.
 */
function matchFrameXPath(childUrl) {
  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml'
        && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }
  const normalize = url => {
    try {
      const u = new URL(url, location.href)
      return u.origin + u.pathname
    } catch {
      return String(url)
    }
  }
  const target = normalize(childUrl)
  const frames = [...document.querySelectorAll('iframe, frame')]
  let match = frames.find(f => {
    const src = f.getAttribute('src')
    return src !== null && src !== '' && normalize(src) === target
  })
  if (match === undefined) {
    match = frames.find(f => {
      try {
        return f.contentDocument !== null && normalize(f.contentDocument.location.href) === target
      } catch {
        return false
      }
    })
  }
  if (match === undefined && frames.length === 1) match = frames[0]
  return match === undefined ? null : absoluteXPath(match)
}

/**
 * XPath segments of the frames above `frameId`, outermost first, so a picked
 * element in that frame becomes `/seg1 >> /seg2 >> /leaf`.
 */
async function frameChainSegments(tabId, frameId) {
  try {
    if (frameId === 0) return []
    const frames = await chrome.webNavigation.getAllFrames({ tabId })
    const byId = new Map(frames.map(f => [f.frameId, f]))
    const chain = []
    let current = byId.get(frameId)
    while (current !== undefined && current.frameId !== 0) {
      chain.unshift(current)
      current = byId.get(current.parentFrameId)
    }
    if (current === undefined || chain.length === 0) return []
    const segments = []
    for (const frame of chain) {
      const xp = await runInFrame(tabId, frame.parentFrameId, matchFrameXPath, [frame.url])
      if (typeof xp !== 'string' || !xp.startsWith('/')) return []
      segments.push(xp)
    }
    return segments
  } catch {
    return []
  }
}

/** Runs in a parent frame: record each child frame's URL onto its <iframe> via postMessage. */
function noteFrameProbeListener() {
  if (globalThis.__dshNoteProbeListener === true) return
  globalThis.__dshNoteProbeListener = true
  window.addEventListener('message', event => {
    const url = event.data?.dshNoteFrameProbe
    if (typeof url !== 'string') return
    for (const f of document.querySelectorAll('iframe, frame')) {
      if (f.contentWindow === event.source) f.dataset.dshChildUrl = url
    }
  })
}

/** Runs in a child frame: tell the parent this frame's URL (works cross-origin). */
function noteFrameProbe() {
  try { parent.postMessage({ dshNoteFrameProbe: location.href }, '*') } catch {}
}

/**
 * Given an <iframe> element's XPath in `parentFrameId`, find the child frame it
 * hosts. Child frames announce their URL via postMessage (matched by
 * contentWindow identity, so cross-origin frames work); src and sole-child are
 * fallbacks.
 *
 * Excel Online and similar apps often create iframes with `about:blank` or no
 * `src`, then populate them via JavaScript. In those cases
 * `chrome.webNavigation.getAllFrames` may report `about:blank` while the frame's
 * own `location.href` (delivered by the postMessage probe) is the real app URL.
 * Matching therefore tries: probe URL, src attribute, probe URL against ALL
 * tab frames (catches post-navigation about:blank frames), and finally the
 * sole-child fallback.
 */
async function resolveChildFrameId(tabId, parentFrameId, iframeXPath) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => [])
  const children = frames.filter(f => f.parentFrameId === parentFrameId)
  if (children.length === 0) {
    throw new Error('No child frames found in this frame. The selected element may not be an <iframe>, or its frame is not yet loaded.')
  }
  await runInFrame(tabId, parentFrameId, noteFrameProbeListener, []).catch(() => {})
  await Promise.allSettled(children.map(f => runInFrame(tabId, f.frameId, noteFrameProbe, []).catch(() => {})))
  const normalize = url => {
    try {
      const u = new URL(url, 'http://placeholder.invalid/')
      return u.origin + u.pathname
    } catch {
      return String(url)
    }
  }
  // Probes are async; poll briefly for the dataset to appear.
  let childUrl = null
  let src = null
  for (let attempt = 0; attempt < 10 && childUrl === null; attempt++) {
    const info = await runInFrame(tabId, parentFrameId, xpath => {
      try {
        const el = document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
        return el instanceof Element ? { childUrl: el.dataset.dshChildUrl ?? null, src: el.getAttribute('src') } : null
      } catch {
        return null
      }
    }, [iframeXPath]).catch(() => null)
    if (info !== null) {
      childUrl = info.childUrl
      src = info.src
    }
    if (childUrl === null) await new Promise(resolve => setTimeout(resolve, 100))
  }
  let match
  // Strategy 1: match by the child frame's own location.href (postMessage probe).
  if (typeof childUrl === 'string' && childUrl !== '') {
    match = children.find(f => normalize(f.url) === normalize(childUrl))
  }
  // Strategy 2: match by the iframe's src attribute.
  if (match === undefined && typeof src === 'string' && src !== '') {
    match = children.find(f => normalize(f.url) === normalize(src))
  }
  // Strategy 3: about:blank / post-navigation fallback. When webNavigation still
  // reports about:blank but the probe delivered a real URL, match that URL against
  // every frame in the tab (not just children of this parent).
  if (match === undefined && typeof childUrl === 'string' && childUrl !== '') {
    const allMatch = frames.find(f => normalize(f.url) === normalize(childUrl))
    if (allMatch !== undefined && allMatch.parentFrameId === parentFrameId) {
      match = allMatch
    }
  }
  // Strategy 4: sole-child fallback.
  if (match === undefined && children.length === 1) match = children[0]
  if (match === undefined) {
    const detail = children.map(c => `frameId=${c.frameId},url=${c.url ?? '(blank)'}`).join('; ')
    console.error('[dsh-browser] resolveChildFrameId: no match', { tabId, parentFrameId, iframeXPath, children, childUrl, src })
    throw new Error(`Could not match the selected iframe to a child frame. Child frames: ${detail}. For cross-origin or about:blank iframes (common in Excel Online), make sure the frame has finished loading, then try again.`)
  }
  return match.frameId
}

/**
 * Drill into a highlighted iframe (ArrowRight) or back out to the parent frame
 * (ArrowLeft) while note mode is open. Keeps the same picker token; frameStack
 * accumulates one XPath segment per entered frame.
 */
async function handleFrameDrill(tabId, key, draft, sender, message) {
  const enter = message.type === 'DSH_NOTE_ENTER_FRAME'
  if (enter) {
    const iframeXPath = requireNoteXPath(message.xpath)
    const childFrameId = await resolveChildFrameId(tabId, sender.frameId, iframeXPath)
    if (childFrameId === undefined) throw new Error('That element is not a frame, or its frame could not be found')
    const view = {
      ...draft,
      frameId: childFrameId,
      parentFrameId: sender.frameId,
      frameStack: [...(draft.frameStack ?? []), iframeXPath],
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [key]: view, [noteViewKey(tabId)]: view })
    await startPickerInFrame(tabId, view)
    return { ok: true, frameId: childFrameId }
  }
  const parentFrameId = draft.parentFrameId
  if (parentFrameId === null || parentFrameId === undefined) throw new Error('Already at the top frame')
  const stack = (draft.frameStack ?? []).slice(0, -1)
  const view = {
    ...draft,
    frameId: parentFrameId,
    parentFrameId: parentFrameId === 0 ? null : (await chrome.webNavigation.getFrame({ tabId, frameId: parentFrameId }).catch(() => undefined))?.parentFrameId ?? null,
    frameStack: stack,
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [key]: view, [noteViewKey(tabId)]: view })
  await startPickerInFrame(tabId, view)
  return { ok: true, frameId: parentFrameId }
}

async function refreshPoiLists(pageKey) {
  const state = await chrome.storage.session.get(null)
  const stored = await readPoiStore()
  const site = stored[pageKey]?.site
  await Promise.allSettled(Object.entries(state).map(async ([key, view]) => {
    if (!key.startsWith(poiViewKey('')) || view?.mode !== 'list' || view.expiresAt <= Date.now()) return
    if (site !== undefined && view.address.site !== site) return
    const tabId = Number(key.slice(poiViewKey('').length))
    await chrome.tabs.sendMessage(tabId, {
      type: 'DSH_POI_LIST_UPDATED', token: view.token,
      points: collectPois(stored, view.address),
    }, { frameId: view.frameId ?? 0 })
  }))
}

async function handlePoiFrameDrill(tabId, draft, sender, message) {
  const enter = message.type === 'DSH_POI_ENTER_FRAME'
  if (enter) {
    const iframeXPath = requireNoteXPath(message.xpath)
    const childFrameId = await resolveChildFrameId(tabId, sender.frameId, iframeXPath)
    const view = {
      ...draft,
      frameId: childFrameId,
      parentFrameId: sender.frameId,
      frameStack: [...(draft.frameStack ?? []), iframeXPath],
      expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
    }
    await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
    await startPoiInFrame(tabId, view)
    return { ok: true, frameId: childFrameId }
  }
  const parentFrameId = draft.parentFrameId
  if (parentFrameId === null || parentFrameId === undefined) throw new Error('Already at the top frame')
  const view = {
    ...draft,
    frameId: parentFrameId,
    parentFrameId: parentFrameId === 0 ? null
      : (await chrome.webNavigation.getFrame({ tabId, frameId: parentFrameId }).catch(() => undefined))?.parentFrameId ?? null,
    frameStack: (draft.frameStack ?? []).slice(0, -1),
    expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
  }
  await chrome.storage.session.set({ [poiViewKey(tabId)]: view })
  await startPoiInFrame(tabId, view)
  return { ok: true, frameId: parentFrameId }
}

async function handlePoiMessage(message, sender) {
  if (sender.id !== chrome.runtime.id) throw new Error('Invalid point request')
  const popup = chrome.runtime.getURL('popup.html')
  if (message.type === 'DSH_POI_ALL') {
    const manager = popup + '?allPois=1'
    if (message.action === 'open' && sender.url === popup) {
      await chrome.windows.create({ url: manager, type: 'popup', focused: true, width: 720, height: 760 })
      return { ok: true }
    }
    if (sender.url !== manager) throw new Error('Open All Points from the extension popup')
    if (message.action === 'list') return { ok: true, points: collectMasterPois(await readPoiStore()) }
    if (message.action !== 'save' && message.action !== 'remove') throw new Error('Unknown point action')
    if (typeof message.pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(message.pageKey)) throw new Error('Invalid point page')
    const id = requirePoiId(message.id)
    const draft = { pageKey: message.pageKey, id, savedOnly: true }
    const stored = await updatePoi(draft, message.action, message.text, message.area)
    void refreshPoiLists(message.pageKey).catch(() => {})
    return { ok: true, points: collectMasterPois(stored) }
  }
  if (message.type === 'DSH_POI_MODE' || message.type === 'DSH_POI_LIST') {
    if (sender.url !== popup) throw new Error('Open points of interest from the extension popup')
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return openPoiView(tab, message.type === 'DSH_POI_MODE' ? 'pick' : 'list')
  }
  if (message.type === 'DSH_POI_EDITOR') return poiEditorMessage(message, sender)
  const fromPage = ['DSH_POI_SELECTED', 'DSH_POI_OPEN_SAVED', 'DSH_POI_DELETE_SAVED',
    'DSH_POI_ENTER_FRAME', 'DSH_POI_LEAVE_FRAME'].includes(message.type)
  if (!fromPage || sender.tab === undefined) throw new Error('Invalid point request')
  const tabId = requireTabId(sender.tab.id)
  const draft = (await chrome.storage.session.get(poiViewKey(tabId)))[poiViewKey(tabId)]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This view expired. Open points of interest again from the extension popup.')
  }
  if (sender.frameId !== (draft.frameId ?? 0)) throw new Error('Invalid point request')
  if (message.type === 'DSH_POI_ENTER_FRAME' || message.type === 'DSH_POI_LEAVE_FRAME') {
    return handlePoiFrameDrill(tabId, draft, sender, message)
  }
  const address = await elementNoteAddress(sender.tab.url)
  if (address?.pageKey !== draft.address.pageKey) {
    throw new Error('The page changed. Open points of interest again from the extension popup.')
  }
  if (message.type === 'DSH_POI_SELECTED') {
    if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) throw new Error('A point requires finite viewport coordinates')
    if (message.x < 0 || message.y < 0 || message.x > 10000 || message.y > 10000) throw new Error('The point is outside the viewport')
    const frameUrl = sender.frameId === 0 ? sender.tab.url
      : (await chrome.webNavigation.getFrame({ tabId, frameId: sender.frameId }).catch(() => undefined))?.url
    return openPoiEditor(tabId, draft, { x: message.x, y: message.y, frameUrl })
  }
  const id = requirePoiId(message.id)
  const point = collectPois(await readPoiStore(), address).find(item => item.id === id)
  if (point === undefined) throw new Error('This point is no longer on the list. Reopen Page Points.')
  if (point.pageKey !== address.pageKey) throw new Error('Open the point\'s original page before editing it')
  if (message.type === 'DSH_POI_DELETE_SAVED') {
    if (draft.mode !== 'list') throw new Error('Open Page Points from the extension popup')
    const stored = await updatePoi({ pageKey: address.pageKey, id }, 'remove')
    void refreshPoiLists(address.pageKey).catch(() => {})
    return { ok: true, points: collectPois(stored, address) }
  }
  if (draft.mode !== 'list') throw new Error('Open Page Points from the extension popup')
  return openPoiEditor(tabId, draft, { ...point, savedOnly: true })
}

async function handleElementNoteMessage(message, sender) {
  if (sender.id !== chrome.runtime.id) throw new Error('Invalid note request')
  const popup = chrome.runtime.getURL('popup.html')
  const fromEditor = sender.url?.startsWith(popup + '?') === true

  const manager = popup + '?allNotes=1'
  if (message.type === 'DSH_NOTE_ALL') {
    if (message.action === 'open' && sender.url === popup) {
      await chrome.windows.create({ url: manager, type: 'popup', focused: true, width: 680, height: 720 })
      return { ok: true }
    }
    if (sender.url !== manager) throw new Error('Open All Notes from the extension popup')
    if (message.action === 'list') return { ok: true, notes: collectMasterElementNotes(await readNoteStore()) }
    if (message.action !== 'save' && message.action !== 'remove') throw new Error('Unknown note action')
    if (typeof message.pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(message.pageKey)) throw new Error('Invalid note page')
    const ref = requireNoteReference(message)
    const note = message.action === 'save' ? requireNoteText(message.note) : undefined
    const stored = await updateElementNote({ pageKey: message.pageKey, ref, savedOnly: true }, message.action, note)
    void refreshOpenNoteLists(message.pageKey).catch(() => {})
    return { ok: true, notes: collectMasterElementNotes(stored) }
  }

  if (message.type === 'DSH_NOTE_MODE' || message.type === 'DSH_NOTE_LIST') {
    if (sender.url !== popup) throw new Error('Open the notes from the extension popup')
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    return openElementNoteView(tab, message.type === 'DSH_NOTE_MODE' ? 'pick' : 'list')
  }

  const editingSaved = message.type === 'DSH_NOTE_OPEN_SAVED'
  const deletingSaved = message.type === 'DSH_NOTE_DELETE_SAVED'
  const reattachingSaved = message.type === 'DSH_NOTE_REATTACH'
  const fromList = editingSaved || deletingSaved || reattachingSaved
  const fromPage = fromList || message.type === 'DSH_NOTE_SELECTED'
    || message.type === 'DSH_NOTE_ENTER_FRAME' || message.type === 'DSH_NOTE_LEAVE_FRAME'
  if (fromPage ? sender.tab === undefined : !fromEditor) {
    throw new Error('Invalid note request')
  }
  const tabId = requireTabId(fromPage ? sender.tab.id : message.tabId)
  const key = noteDraftKey(tabId)
  const sourceKey = fromList ? noteViewKey(tabId) : key
  const draft = (await chrome.storage.session.get(sourceKey))[sourceKey]
  if (draft === undefined || typeof message.token !== 'string' || draft.token !== message.token
    || draft.expiresAt <= Date.now()) {
    throw new Error('This view expired. Open the notes again from the extension popup.')
  }

  if (fromList && draft.mode !== 'list') throw new Error('Open Page Notes from the extension popup')
  if (fromPage) {
    // The picker runs in a single frame at a time; the message must come from
    // that frame. The note stays keyed to the top page, with the entered-frame
    // chain folded into the XPath (`/frame >> /element`).
    if (sender.frameId !== (draft.frameId ?? 0)) throw new Error('Invalid note request')
    if (message.type === 'DSH_NOTE_ENTER_FRAME' || message.type === 'DSH_NOTE_LEAVE_FRAME') {
      return handleFrameDrill(tabId, key, draft, sender, message)
    }
    if (!fromList && draft.mode !== 'pick') throw new Error('Open Note Mode from the extension popup')
    const address = await pageNoteAddress(sender.tab.url)
    if (address?.pageKey !== draft.address.pageKey) {
      throw new Error('The page changed. Open the notes again from the extension popup.')
    }
    const pageKey = fromList ? message.pageKey : address.pageKey
    if (typeof pageKey !== 'string' || !/^[a-f0-9]{64}$/u.test(pageKey)) throw new Error('Invalid note page')
    const page = (await readNoteStore())[pageKey]
    const entries = noteEntries(page)
    const xpath = fromList ? requireNoteXPath(message.xpath)
      : requireNoteXPath([...(draft.frameStack ?? []), requireNoteXPath(message.xpath)].join(' >> '))
    const contextMatching = !fromList && await noteContextMatchingEnabled()
    const anchor = contextMatching ? await readSelectedNoteAnchor(message.anchor, sender) : undefined
    let entry
    if (fromList) {
      entry = findNoteEntry(entries, requireNoteReference(message))
      if (!entry || (pageKey !== address.pageKey && page?.site !== address.site)) {
        throw new Error('This note is no longer on the list. Reopen Page Notes.')
      }
      if (deletingSaved) {
        const stored = await updateElementNote({ pageKey, ref: noteReference(entry) }, 'remove')
        return { ok: true, notes: collectElementNotes(stored, address) }
      }
      if (reattachingSaved) {
        if (pageKey !== address.pageKey) throw new Error('Open the original page to reattach this note')
        return openElementNoteView(await chrome.tabs.get(tabId), 'pick', false, 0, [], null, {
          pageKey, ref: noteReference(entry), previousAnchor: entry.anchor,
        })
      }
    } else if (draft.reattach !== undefined) {
      const latest = (await chrome.storage.session.get(key))[key]
      const tab = await chrome.tabs.get(tabId)
      const frame = typeof sender.documentId === 'string'
        ? await chrome.webNavigation.getFrame({ tabId, frameId: sender.frameId }).catch(() => undefined) : undefined
      if (latest?.token !== draft.token || tab.url !== sender.tab.url
        || (typeof sender.documentId === 'string' && frame?.documentId !== sender.documentId)) {
        throw new Error('The page or note picker changed. Reopen Page Notes.')
      }
      await updateElementNote({
        ...draft.reattach, address, xpath, anchor, picked: true, x: message.x, y: message.y,
      }, 'reattach')
      const current = await chrome.storage.session.get([key, noteViewKey(tabId)])
      if (current[key]?.token === draft.token && current[noteViewKey(tabId)]?.token === draft.token) {
        await chrome.storage.session.remove(key)
        const active = await chrome.tabs.get(tabId).catch(() => undefined)
        if (active?.url === tab.url) await openElementNoteView(active, 'list').catch(() => {})
      }
      void refreshOpenNoteLists(pageKey).catch(() => {})
      return { ok: true }
    } else {
      const matches = entries.filter(saved => saved.xpath === xpath
        && (!contextMatching || saved.anchor === undefined || sameNoteAnchor(saved.anchor, anchor)))
      if (matches.length > 1) throw new Error('Multiple notes use this path. Edit the intended note in Page Notes.')
      entry = matches[0]
    }

    const editorToken = crypto.randomUUID()
    const editorDraft = {
      token: editorToken, pageKey, xpath, x: message.x, y: message.y, expiresAt: Date.now() + ELEMENT_NOTE_DRAFT_MS,
      ...(entry ? { ref: noteReference(entry), savedOnly: true } : {}),
    }
    if (!editingSaved) {
      editorDraft.address = address
      if (!entry) {
        const pickedAddress = await elementNoteAddress(sender.tab.url)
        if (pickedAddress.originalUrl !== address.originalUrl) editorDraft.sourceUrl = pickedAddress.originalUrl
      }
      editorDraft.picked = true
      editorDraft.anchor = anchor
      editorDraft.previousAnchor = entry?.anchor
      editorDraft.contextMatching = contextMatching
      editorDraft.pickerToken = draft.token
      editorDraft.documentId = sender.documentId
      editorDraft.frameId = sender.frameId
      editorDraft.frameStack = draft.frameStack ?? []
      editorDraft.parentFrameId = draft.parentFrameId ?? null
      editorDraft.corner = typeof message.corner === 'string' && /^(top|bottom)-(left|right)$/u.test(message.corner)
        ? message.corner : 'top-right'
    }
    await chrome.storage.session.set({ [key]: editorDraft })
    const editor = new URL(popup)
    editor.searchParams.set('noteTab', String(tabId))
    editor.searchParams.set('noteToken', editorToken)
    try {
      await chrome.windows.create({ url: editor.href, type: 'popup', focused: true, width: 480, height: 460 })
    } catch (error) {
      const current = (await chrome.storage.session.get(key))[key]
      if (current?.token === editorToken) {
        if (editingSaved) await chrome.storage.session.remove(key)
        else await chrome.storage.session.set({ [key]: draft })
      }
      throw error
    }
    return { ok: true }
  }

  if (draft.xpath === undefined) throw new Error('No element has been selected')
  if (message.action === 'read') {
    const stored = await readNoteStore()
    const entry = draft.ref === undefined ? undefined : findNoteEntry(noteEntries(stored[draft.pageKey]), draft.ref)
    const x = typeof entry?.x === 'number' ? entry.x : typeof draft.x === 'number' ? draft.x : undefined
    const y = typeof entry?.y === 'number' ? entry.y : typeof draft.y === 'number' ? draft.y : undefined
    return {
      ok: true,
      xpath: draft.xpath,
      note: entry?.note,
      ...(typeof x === 'number' && typeof y === 'number' ? { x, y } : {}),
    }
  }
  if (!['save', 'remove', 'cancel'].includes(message.action)) throw new Error('Unknown note action')
  const note = message.action === 'save' ? requireNoteText(message.note) : undefined
  if (message.action !== 'cancel') {
    if (draft.anchor && !await noteContextMatchingEnabled()) delete draft.anchor
    await updateElementNote(draft, message.action, note)
    void refreshOpenNoteLists(draft.pageKey).catch(() => {})
  }

  const canResume = draft.pickerToken !== undefined && typeof draft.documentId === 'string'
  const resumed = canResume && await resumeElementNotePicker(tabId, draft)
  if (!resumed) {
    const current = (await chrome.storage.session.get(key))[key]
    if (current?.token === draft.token) await chrome.storage.session.remove(key)
  }
  return { ok: true, resumed }
}

/** Runs in Chrome's isolated world. Notes are edited in the extension window. */
function startElementNoteView({
  mode, token, notes, lifetimeMs, corner = 'top-right', expectedUrl, useContextTarget = false,
  frameStack = [], parentFrameId = null, contextMatching = false, reattaching = false,
}) {
  if (document.contentType !== 'text/html') throw new Error('Element notes require an HTML document')
  if (expectedUrl !== undefined && window === window.top && location.href !== expectedUrl) return false

  const anchorFields = ['tag', 'role', 'label', 'heading', 'elementId', 'name', 'kind']

  function shortText(value, max = 120) {
    const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
    return text.length <= max ? text : ''
  }

  function ariaLabel(element) {
    if (!element) return ''
    const root = element.getRootNode()
    const ids = element.getAttribute('aria-labelledby')?.trim().split(/\s+/u) ?? []
    const label = ids.map(id => root.getElementById?.(id)?.textContent ?? '').join(' ')
    return shortText(label) || shortText(element.getAttribute('aria-label'))
  }

  function nearbyHeading(element, cache) {
    const selector = 'fieldset, section, article, form, main, [role="region"], [role="group"]'
    const body = element.ownerDocument.body
    let scope = element.parentElement?.closest(selector) ?? body
    while (scope) {
      if (!cache.has(scope)) {
        cache.set(scope, { label: ariaLabel(scope), headings: [...scope.querySelectorAll('legend, h1, h2, h3, h4, h5, h6, [role="heading"]')] })
      }
      const { label, headings } = cache.get(scope)
      if (label) return label
      let preceding
      for (const heading of headings) {
        if (heading === element || (heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING)) preceding = heading
        else break
      }
      const text = shortText((preceding ?? (headings.length === 1 ? headings[0] : undefined))?.textContent)
      if (text) return text
      scope = scope === body ? null : scope.parentElement?.closest(selector) ?? body
    }
    return ''
  }

  function describeNoteTarget(element, headings = new Map()) {
    const tag = element.localName
    let kind = tag === 'input' || tag === 'button' ? shortText(element.type, 64) : ''
    if (tag === 'a' && element.hasAttribute('href')) {
      try {
        const url = new URL(element.getAttribute('href'), element.ownerDocument.baseURI)
        kind = ['http:', 'https:'].includes(url.protocol) ? shortText(url.origin + url.pathname, 300) : url.protocol
      } catch {}
    }
    const role = shortText(element.getAttribute('role')?.trim().split(/\s+/u)[0], 64)
      || (tag === 'a' && kind ? 'link' : tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : tag)
    const formText = ['input', 'textarea', 'select'].includes(tag) || element.isContentEditable
    const buttonText = tag === 'input' && ['button', 'submit', 'reset'].includes(kind)
      ? element.getAttribute('value') : ''
    const label = ariaLabel(element)
      || shortText(Array.from(element.labels ?? [], label => label.textContent).join(' '))
      || shortText(element.getAttribute('alt'))
      || shortText(formText ? buttonText : element.innerText ?? element.textContent)
      || shortText(element.getAttribute('title')) || shortText(element.getAttribute('placeholder'))
    return {
      tag, role, label, heading: nearbyHeading(element, headings), elementId: shortText(element.getAttribute('id')),
      name: shortText(element.getAttribute('name')), kind,
    }
  }

  function elementAtXPath(doc, xpath) {
    const result = doc.evaluate(xpath, doc, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue
    return result?.nodeType === 1 && result.id !== 'dsh-note-picker-host' ? result : null
  }

  function notePath(xpath) {
    const segments = xpath.split(' >> ')
    const leaf = segments.pop()
    let doc = document
    try {
      for (const segment of segments) {
        const frame = elementAtXPath(doc, segment)
        // Resolve within the original frame path. An inaccessible frame cannot
        // supply a target, even if the same leaf XPath exists in the top page.
        if (!frame || !['iframe', 'frame'].includes(frame.localName) || !frame.contentDocument) return null
        doc = frame.contentDocument
      }
      return { doc, frames: segments, saved: elementAtXPath(doc, leaf) }
    } catch {
      return null
    }
  }

  function noteTarget(entry, cache, enabled = contextMatching) {
    const path = notePath(entry.xpath)
    if (!path) return { status: 'unavailable', element: null }
    const { doc, frames, saved } = path
    const anchor = entry.anchor
    if (!enabled || !anchor) return { status: 'saved_path', element: saved, doc }
    try {
      if (frames.length > 0 && (!anchor.frame || anchor.frame !== doc.location.origin + doc.location.pathname)) {
        return { status: 'unavailable', element: null, doc }
      }
      // A bounded search needs to see every candidate before claiming a match.
      const candidates = anchor.elementId
        ? doc.querySelectorAll('#' + CSS.escape(anchor.elementId)) : doc.getElementsByTagName(anchor.tag)
      if (candidates.length > 5_000) return { status: 'unavailable', element: null, doc }
      let match
      for (const candidate of candidates) {
        if (candidate.localName !== anchor.tag || candidate.id === 'dsh-note-picker-host') continue
        let description = cache.elements.get(candidate)
        if (!description) {
          description = describeNoteTarget(candidate, cache.headings)
          cache.elements.set(candidate, description)
        }
        if (anchorFields.some(key => description[key] !== anchor[key])) continue
        if (!candidate.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
        if (match) return { status: 'ambiguous', element: null, doc }
        match = candidate
      }
      if (!match) return { status: 'missing', element: null, doc }
      if (match === saved) return { status: 'matched', element: match, doc }
      return { status: 'suggested', element: match, doc, xpath: [...frames, absoluteXPath(match)].join(' >> ') }
    } catch {
      return { status: 'unavailable', element: null, doc }
    }
  }

  function noteTargetCache() {
    return { elements: new Map(), headings: new Map() }
  }

  if (mode === 'resolve') {
    const cache = noteTargetCache()
    return notes.map(note => {
      if (!note.onCurrentPage || !note.anchor) return null
      const target = noteTarget(note, cache, true)
      if (target.status === 'suggested') return { status: 'suggested', xpath: target.xpath }
      if (target.status !== 'matched') return { status: target.status }
      const rect = target.element.getBoundingClientRect()
      return { status: 'matched', x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })
  }

  globalThis.__dshStopNotePicker?.()
  const controller = new AbortController()
  const listen = { signal: controller.signal }
  const pageUrl = location.href
  const host = document.createElement('div')
  host.id = 'dsh-note-picker-host'
  for (const [name, value] of Object.entries({
    all: 'initial', position: 'fixed', inset: '0', 'z-index': '2147483647',
    'pointer-events': 'none', overflow: 'hidden',
  })) host.style.setProperty(name, value, 'important')
  const shadow = host.attachShadow({ mode: 'closed' })
  const toolbar = document.createElement('section')
  toolbar.setAttribute('aria-label', mode === 'pick' ? 'Note Mode' : 'Page Notes')
  Object.assign(toolbar.style, {
    position: 'absolute', maxWidth: 'calc(100% - 32px)',
    boxSizing: 'border-box', pointerEvents: 'auto', padding: '12px', borderRadius: '8px',
    background: '#172337', color: '#fff', boxShadow: '0 2px 12px rgba(0,0,0,.25)',
    font: '14px/1.4 system-ui, sans-serif',
  })
  const header = document.createElement('div')
  Object.assign(header.style, {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px',
  })
  const status = document.createElement('span')
  status.setAttribute('role', 'status')

  function makeButton(label) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = label
    Object.assign(button.style, {
      font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
      borderRadius: '4px', padding: '4px 8px', cursor: 'pointer',
    })
    return button
  }

  const position = document.createElement('select')
  position.setAttribute('aria-label', 'Panel position')
  Object.assign(position.style, {
    font: 'inherit', color: '#fff', background: '#293a54', border: '1px solid #73839e',
    borderRadius: '4px', padding: '4px',
  })
  for (const [value, label] of [
    ['top-left', 'Top left'], ['top-right', 'Top right'],
    ['bottom-left', 'Bottom left'], ['bottom-right', 'Bottom right'],
  ]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = label
    position.append(option)
  }
  function placeToolbar(value) {
    corner = value
    toolbar.style.top = corner.startsWith('top-') ? '16px' : 'auto'
    toolbar.style.bottom = corner.startsWith('bottom-') ? '16px' : 'auto'
    toolbar.style.left = corner.endsWith('-left') ? '16px' : 'auto'
    toolbar.style.right = corner.endsWith('-right') ? '16px' : 'auto'
  }
  position.value = corner
  placeToolbar(corner)
  position.addEventListener('change', event => {
    if (!event.isTrusted) return
    placeToolbar(position.value)
    position.blur()
  }, listen)
  const close = makeButton(reattaching ? 'Cancel' : mode === 'pick' ? 'Done' : 'Close')
  header.append(status, position, close)
  toolbar.append(header)

  let cleanup = () => {}
  function stop() {
    controller.abort()
    host.remove()
    clearTimeout(timer)
    cleanup()
    if (globalThis.__dshStopNotePicker === stop) delete globalThis.__dshStopNotePicker
  }

  const timer = setTimeout(stop, lifetimeMs)
  globalThis.__dshStopNotePicker = stop
  close.addEventListener('click', event => { if (event.isTrusted) stop() }, listen)
  window.addEventListener('hashchange', stop, listen)
  window.addEventListener('popstate', stop, listen)
  window.navigation?.addEventListener('currententrychange', () => { if (location.href !== pageUrl) stop() }, listen)

  function makeOutline() {
    const outline = document.createElement('div')
    Object.assign(outline.style, {
      position: 'absolute', boxSizing: 'border-box', border: '2px solid #60a5fa',
      background: 'rgba(96,165,250,.12)', pointerEvents: 'none', display: 'none',
    })
    return outline
  }

  function noteViewportRect(element) {
    if (!element?.isConnected) return null
    let { top, left, width, height } = element.getBoundingClientRect()
    let doc = element.ownerDocument
    while (doc !== document) {
      const frame = doc.defaultView?.frameElement
      if (!frame || !frame.isConnected) return null
      const outer = frame.getBoundingClientRect()
      const scaleX = frame.offsetWidth > 0 ? outer.width / frame.offsetWidth : 1
      const scaleY = frame.offsetHeight > 0 ? outer.height / frame.offsetHeight : 1
      left = outer.left + (frame.clientLeft + left) * scaleX
      top = outer.top + (frame.clientTop + top) * scaleY
      width *= scaleX
      height *= scaleY
      doc = frame.ownerDocument
    }
    return { top, left, width, height }
  }

  function drawOutline(outline, element, active = false) {
    const rect = noteViewportRect(element)
    const visible = rect !== null && rect.width > 0 && rect.height > 0
    outline.style.display = visible ? 'block' : 'none'
    if (visible) {
      Object.assign(outline.style, {
        left: rect.left + 'px', top: rect.top + 'px', width: rect.width + 'px', height: rect.height + 'px',
        borderColor: active ? '#fbbf24' : '#60a5fa',
      })
    }
    return visible
  }

  async function openEditor(type, details) {
    const result = await chrome.runtime.sendMessage({ type, token, corner, ...details })
    if (result?.ok !== true) throw new Error(result?.error ?? 'Could not open the note editor')
  }

  function showPicker() {
    const shield = document.createElement('div')
    Object.assign(shield.style, { position: 'absolute', inset: '0', pointerEvents: 'auto', cursor: 'crosshair' })
    const outline = makeOutline()
    shadow.append(shield, outline, toolbar)
    const captured = useContextTarget ? globalThis.__dshNoteContext : undefined
    delete globalThis.__dshNoteContext
    const age = captured === undefined ? Infinity : performance.now() - captured.time
    const target = captured?.url === pageUrl && age >= 0 && age <= 60_000 ? captured.element.deref() : undefined
    let hovered = target?.isConnected && target.ownerDocument === document ? target : null
    let selected = hovered
    let contextSelection = selected !== null
    const previousChildren = []
    let opening = false
    const useSelection = selected === null ? null : makeButton(reattaching ? 'Reattach here' : 'Add note')
    if (useSelection !== null) {
      header.insertBefore(useSelection, close)
      useSelection.addEventListener('click', event => {
        if (event.isTrusted) void openSelection()
      }, listen)
    }
    // Click-to-drill into a highlighted iframe (arrow keys can be swallowed by
    // apps like Excel Online, so the buttons are the reliable path). While
    // inside a frame only that frame's picker is active; Back returns up.
    const enterFrame = makeButton('Enter frame')
    header.insertBefore(enterFrame, close)
    enterFrame.addEventListener('click', event => {
      if (!event.isTrusted || selected === null) return
      if (selected.localName !== 'iframe' && selected.localName !== 'frame') return
      void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
        .then(result => {
          if (result?.ok === true) stop()
          else status.textContent = result?.error ?? 'Enter frame failed'
        }, error => {
          status.textContent = error instanceof Error ? error.message : String(error)
        })
    }, listen)
    const back = parentFrameId === null || parentFrameId === undefined ? null : makeButton('Back')
    if (back !== null) {
      header.insertBefore(back, close)
      back.addEventListener('click', event => {
        if (event.isTrusted) void chrome.runtime.sendMessage({ type: 'DSH_NOTE_LEAVE_FRAME', token })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Leave frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
      }, listen)
    }

    function renderSelection() {
      drawOutline(outline, selected)
      const target = selected === null ? 'an element' : '<' + selected.localName + '>'
      const isFrame = selected !== null && (selected.localName === 'iframe' || selected.localName === 'frame')
      const chainNote = frameStack.length > 0 ? 'In frame ' + frameStack[frameStack.length - 1] + '. ' : ''
      let hint = 'Up widens, Down narrows.'
      if (isFrame) hint = 'Use "Enter frame" (or Right) to go inside it. ' + hint
      if (back !== null) hint = 'Use "Back" (or Left) to go up a frame. ' + hint
      status.textContent = chainNote + (contextSelection && selected !== null
        ? 'Selected ' + target + '. ' + hint
        : (reattaching ? 'Click to reattach to ' : 'Click to select ') + target + '. ' + hint)
      if (useSelection !== null) useSelection.disabled = selected === null || opening
      enterFrame.disabled = selected === null || !isFrame || opening
    }

    function updateHover(event) {
      // Keep the right-click selection while the pointer travels to the toolbar.
      if (contextSelection && selected?.isConnected) return
      contextSelection = false
      shield.style.pointerEvents = 'none'
      let hit
      try { hit = document.elementFromPoint(event.clientX, event.clientY) }
      finally { shield.style.pointerEvents = 'auto' }
      if (hit === host) hit = null
      // Pointer over the picker UI (toolbar/dialog): keep the current selection
      // so toolbar buttons like "Enter frame" still see it.
      if (hit === null) return
      // Keep the keyboard choice until the pointer moves to another element.
      if (hit === hovered && selected?.isConnected !== false) return
      hovered = hit
      selected = hit
      previousChildren.length = 0
    }

    async function openSelection() {
      if (opening || selected === null || !selected.isConnected) return
      opening = true
      if (useSelection !== null) useSelection.disabled = true
      status.textContent = reattaching ? 'Reattaching note...' : 'Opening note editor...'
      try {
        // Capture the viewport point at which the user is placing the note, so
        // DSH can point the LLM at where to click (e.g. inside iframes such as
        // Excel Online where X,Y identifies the element in that frame).
        const rect = selected.getBoundingClientRect()
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        const anchor = contextMatching ? describeNoteTarget(selected) : undefined
        await openEditor('DSH_NOTE_SELECTED', { xpath: absoluteXPath(selected), x, y, anchor })
        stop()
      } catch (error) {
        status.textContent = error instanceof Error ? error.message : String(error)
        opening = false
        if (useSelection !== null) useSelection.disabled = false
      }
    }

    renderSelection()
    shield.addEventListener('pointermove', event => {
      if (opening) return
      updateHover(event)
      renderSelection()
    }, listen)
    shield.addEventListener('pointerleave', () => {
      if (!contextSelection) outline.style.display = 'none'
    }, listen)
    // Inline confirm when an iframe is clicked: "Go inside this frame?"
    function askEnterFrame() {
      if (opening || selected === null) return
      if (selected.localName !== 'iframe' && selected.localName !== 'frame') return
      const dialog = document.createElement('div')
      Object.assign(dialog.style, {
        position: 'absolute', left: '50%', top: '40%', transform: 'translate(-50%,-50%)',
        background: '#172337', color: '#fff', borderRadius: '8px', padding: '14px',
        boxShadow: '0 2px 12px rgba(0,0,0,.25)', font: '14px/1.4 system-ui, sans-serif',
        pointerEvents: 'auto', textAlign: 'center', zIndex: '1',
      })
      const label = document.createElement('div')
      label.textContent = 'Go inside this frame?'
      label.style.marginBottom = '10px'
      const row = document.createElement('div')
      row.style.display = 'flex'
      row.style.gap = '8px'
      row.style.justifyContent = 'center'
      const yes = makeButton('Enter frame')
      const no = makeButton('Stay')
      row.append(yes, no)
      dialog.append(label, row)
      shadow.appendChild(dialog)
      const dismiss = () => dialog.remove()
      no.addEventListener('click', event => { if (event.isTrusted) dismiss() }, listen)
      yes.addEventListener('click', event => {
        if (!event.isTrusted) return
        dismiss()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Enter frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
      }, listen)
    }

    shield.addEventListener('click', event => {
      event.preventDefault()
      event.stopPropagation()
      if (!event.isTrusted || opening) return
      updateHover(event)
      // Clicking an iframe asks whether to go inside instead of opening the
      // note editor for the frame element itself.
      if (selected !== null && (selected.localName === 'iframe' || selected.localName === 'frame')) {
        askEnterFrame()
        return
      }
      void openSelection()
    }, listen)
    window.addEventListener('keydown', event => {
      if (!event.isTrusted || event.target === host || opening) return
      if (event.key === 'ArrowRight' && selected !== null
        && (selected.localName === 'iframe' || selected.localName === 'frame')) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_ENTER_FRAME', token, xpath: absoluteXPath(selected) })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Enter frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
        return
      }
      if (event.key === 'ArrowLeft' && parentFrameId !== null && parentFrameId !== undefined) {
        event.preventDefault()
        event.stopImmediatePropagation()
        void chrome.runtime.sendMessage({ type: 'DSH_NOTE_LEAVE_FRAME', token })
          .then(result => {
            if (result?.ok === true) stop()
            else status.textContent = result?.error ?? 'Leave frame failed'
          }, error => {
            status.textContent = error instanceof Error ? error.message : String(error)
          })
        return
      }
      if (selected === null || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (event.key === 'ArrowUp') {
        const parent = selected.parentElement
        if (parent !== null) {
          previousChildren.push(selected)
          selected = parent
        }
      } else {
        const child = previousChildren.pop()
        if (child?.parentElement === selected) selected = child
        else {
          selected = Array.from(selected.children)
            .find(element => element !== host && element.getClientRects().length > 0) ?? selected
        }
      }
      renderSelection()
    }, { ...listen, capture: true })
    window.addEventListener('scroll', () => drawOutline(outline, selected), { ...listen, capture: true })
    window.addEventListener('resize', () => drawOutline(outline, selected), listen)
  }

  function showNotes() {
    const outlines = document.createElement('div')
    const list = document.createElement('div')
    toolbar.style.width = '340px'
    Object.assign(list.style, { maxHeight: '60vh', overflow: 'auto', marginTop: '8px' })
    toolbar.append(list)
    shadow.append(outlines, toolbar)
    let rows = []
    let activeNote
    let animationFrame
    let lookupTimer
    let needsLookup = false
    let opening = false

    function scheduleLookup() {
      if (!contextMatching) {
        scheduleDraw(true)
      } else if (lookupTimer === undefined) {
        lookupTimer = setTimeout(() => {
          lookupTimer = undefined
          scheduleDraw(true)
        }, 120)
      }
    }

    function draw(resolve) {
      animationFrame = undefined
      if (location.href !== pageUrl) {
        stop()
        return
      }
      const cache = resolve ? noteTargetCache() : undefined
      const documents = resolve ? new Set([document]) : undefined
      for (const row of rows) {
        if (!row.onCurrentPage) continue
        if (resolve) {
          const target = noteTarget(row, cache)
          row.element = target.element
          row.targetStatus = target.status
          if (target.doc) documents.add(target.doc)
        }
        const visible = drawOutline(row.outline, row.element, row.key === activeNote || row.targetStatus === 'suggested')
        row.locate.disabled = !visible
        const message = row.targetStatus === 'ambiguous' ? 'Multiple matches. Reattach this note.'
          : row.targetStatus === 'missing' ? 'Context changed. Reattach this note.'
          : row.targetStatus === 'unavailable' ? 'Target unavailable. Reattach this note.'
          : row.targetStatus === 'suggested' ? 'Suggested match. Reattach to confirm.'
          : !visible ? (row.element === null ? 'Element not found' : 'Element is hidden')
          : contextMatching && row.targetStatus === 'saved_path' ? 'Saved XPath. Reattach to capture context.' : ''
        row.unavailable.textContent = message
        row.unavailable.hidden = message === ''
      }
      if (documents) {
        observer.disconnect()
        for (const doc of documents) observer.observe(doc, observeOptions)
      }
    }

    function scheduleDraw(resolve = false) {
      needsLookup ||= resolve
      if (animationFrame !== undefined) return
      animationFrame = requestAnimationFrame(() => {
        const resolveNow = needsLookup
        needsLookup = false
        draw(resolveNow)
      })
    }

    function render(entries) {
      status.textContent = entries.length === 0 ? 'No notes for this site.' : 'Notes on this site'
      rows = entries.map(({ id, xpath, note, pageKey, pageUrl, canOpen, onCurrentPage, anchor }, index) => {
        const number = String(index + 1)
        const row = document.createElement('div')
        Object.assign(row.style, { borderTop: '1px solid #53627a', padding: '8px 0' })
        const source = document.createElement('div')
        Object.assign(source.style, { fontSize: '12px', color: '#c6d2e4', overflowWrap: 'anywhere' })
        if (onCurrentPage) {
          source.textContent = 'This page'
        } else if (canOpen) {
          const link = document.createElement('a')
          link.href = pageUrl
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.textContent = pageUrl
          link.style.color = '#bfdbfe'
          source.append(link)
        } else {
          source.textContent = pageUrl + ' (page variant)'
        }
        const description = document.createElement('div')
        description.textContent = number + '. ' + note
        Object.assign(description.style, { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', marginBottom: '6px' })
        const actions = document.createElement('div')
        Object.assign(actions.style, { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' })
        const locate = makeButton('Locate')
        locate.setAttribute('aria-label', 'Locate note ' + number)
        const reattach = makeButton('Reattach')
        reattach.setAttribute('aria-label', 'Reattach note ' + number)
        const edit = makeButton('Edit')
        edit.setAttribute('aria-label', 'Edit note ' + number)
        const remove = makeButton('Delete')
        remove.title = 'Double-click within 200 ms to delete'
        remove.setAttribute('aria-label', 'Delete note ' + number + ' with two clicks within 200 milliseconds')
        const unavailable = document.createElement('span')
        unavailable.hidden = true
        locate.disabled = true
        if (onCurrentPage) actions.append(locate, reattach)
        actions.append(edit, remove, unavailable)
        row.append(source, description, actions)

        const outline = makeOutline()
        const badge = document.createElement('span')
        badge.textContent = number
        Object.assign(badge.style, {
          position: 'absolute', top: '0', left: '0', background: '#172337', color: '#fff',
          padding: '1px 5px', borderRadius: '0 0 4px 0', font: '600 12px/1.5 system-ui, sans-serif',
        })
        outline.append(badge)
        const view = { key: id ?? xpath, xpath, anchor, onCurrentPage, row, outline, locate, unavailable, element: null }
        locate.addEventListener('click', event => {
          if (!event.isTrusted) return
          const target = noteTarget(view, noteTargetCache())
          target.element?.scrollIntoView({ block: 'center', inline: 'nearest' })
          activeNote = view.key
          scheduleDraw(true)
        })
        reattach.addEventListener('click', async event => {
          if (!event.isTrusted || opening) return
          opening = true
          reattach.disabled = true
          try {
            await openEditor('DSH_NOTE_REATTACH', { xpath, pageKey, id })
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            reattach.disabled = false
          }
        }, listen)
        edit.addEventListener('click', async event => {
          if (!event.isTrusted || opening) return
          opening = true
          edit.disabled = true
          try {
            await openEditor('DSH_NOTE_OPEN_SAVED', { xpath, pageKey, id })
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            edit.disabled = false
          }
        })
        let firstDeleteClick
        remove.addEventListener('click', async event => {
          if (!event.isTrusted || event.button !== 0 || event.detail === 0 || opening) return
          const elapsed = event.timeStamp - firstDeleteClick
          if (firstDeleteClick === undefined || elapsed < 0 || elapsed > 200) {
            firstDeleteClick = event.timeStamp
            return
          }
          firstDeleteClick = undefined
          opening = true
          remove.disabled = true
          try {
            const result = await chrome.runtime.sendMessage({ type: 'DSH_NOTE_DELETE_SAVED', token, xpath, pageKey, id })
            if (result?.ok !== true) throw new Error(result?.error ?? 'Could not delete the note')
            if (!controller.signal.aborted) render(result.notes)
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : String(error)
          } finally {
            opening = false
            remove.disabled = false
          }
        })
        return view
      })
      list.replaceChildren(...rows.map(row => row.row))
      outlines.replaceChildren(...rows.filter(row => row.onCurrentPage).map(row => row.outline))
      scheduleDraw(true)
    }

    function onNotesUpdated(message, sender) {
      if (sender.id !== chrome.runtime.id || message?.type !== 'DSH_NOTE_LIST_UPDATED'
        || message.token !== token || !Array.isArray(message.notes)) return
      contextMatching = message.contextMatching === true
      render(message.notes)
    }
    const observeOptions = { childList: true, subtree: true, attributes: true, characterData: true }
    const observer = new MutationObserver(scheduleLookup)
    observer.observe(document, observeOptions)
    chrome.runtime.onMessage.addListener(onNotesUpdated)
    window.addEventListener('scroll', () => scheduleDraw(), { ...listen, capture: true })
    window.addEventListener('resize', () => scheduleDraw(), listen)
    window.addEventListener('load', event => {
      if (['iframe', 'frame'].includes(event.target?.localName)) scheduleLookup()
    }, { ...listen, capture: true })
    cleanup = () => {
      clearTimeout(lookupTimer)
      observer.disconnect()
      chrome.runtime.onMessage.removeListener(onNotesUpdated)
      if (animationFrame !== undefined) cancelAnimationFrame(animationFrame)
    }
    render(notes)
  }

  function absoluteXPath(element) {
    const parts = []
    for (let node = element; node !== null; node = node.parentElement) {
      // Use positional wildcards for SVG and MathML to avoid namespace prefixes.
      const named = node.namespaceURI === 'http://www.w3.org/1999/xhtml'
        && /^[a-z][a-z0-9_-]*$/i.test(node.localName)
      let index = 1
      for (let sibling = node.previousElementSibling; sibling !== null; sibling = sibling.previousElementSibling) {
        if (!named || (sibling.namespaceURI === node.namespaceURI && sibling.localName === node.localName)) index++
      }
      parts.unshift((named ? node.localName : '*') + '[' + index + ']')
    }
    return '/' + parts.join('/')
  }

  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') {
      event.preventDefault()
      event.stopImmediatePropagation()
      stop()
    }
  }, { ...listen, capture: true })
  document.documentElement.append(host)
  if (mode === 'pick') showPicker()
  else showNotes()
  return true
}

/** Runs inside the target frame: snapshot payload plus a best-effort grid-cell dump. */
function frameSnapshotPayload(maxChars, maxLinks, includeLinks, maskRules, maskReplacement) {
  // Injected functions cannot import, so the caller passes the same token mask
  // rules dsh_browser_evaluate uses.
  const rules = Array.isArray(maskRules) ? maskRules : []
  const replacement = typeof maskReplacement === 'string' ? maskReplacement : '$1<redacted>'
  // Keep this function in sync with maskSensitiveQueryKeys in
  // evaluation-sanitize.js. The injected function cannot import it.
  const maskQueryKeys = value => {
    const benign = new Set([
      'keyword', 'keywords', 'monkey', 'hockey', 'author', 'authority', 'keynote',
      'passage', 'keyboard', 'keycap', 'keyframe', 'keyframes', 'page', 'q',
    ])
    const text = String(value)
    let output = ''
    let index = 0
    const isBoundary = char => char === '&' || char === '#' || char === '='
      || char === '?' || /\s/u.test(char) || char === '"' || char === "'" || char === '`'
    while (index < text.length) {
      const separator = text[index]
      if (separator !== '?' && separator !== '&') {
        output += separator
        index += 1
        continue
      }
      let keyEnd = index + 1
      while (keyEnd < text.length && !isBoundary(text[keyEnd])) keyEnd += 1
      if (text[keyEnd] !== '=') {
        output += separator
        index += 1
        continue
      }
      let valueEnd = keyEnd + 1
      while (valueEnd < text.length) {
        const char = text[valueEnd]
        if (char === '&' || char === '#' || char === '?' || /\s/u.test(char) || char === '"' || char === "'" || char === '`') break
        valueEnd += 1
      }
      const rawKey = text.slice(index + 1, keyEnd)
      const secret = text.slice(keyEnd + 1, valueEnd)
      let key = rawKey
      try {
        key = decodeURIComponent(rawKey)
      } catch {
        // Keep the raw key when percent decoding fails.
      }
      const normalized = key.toLowerCase()
      const sensitive = !benign.has(normalized)
        && /(?:token|secret|password|passwd|session|sessid|cookie|csrf|xsrf|signature|credential|expires|email|authorization|key|auth|sig|pwd|pass|oauth)/u.test(normalized)
      if (sensitive && secret !== '<redacted>') {
        output += separator + rawKey + '=<redacted>'
      } else {
        output += text.slice(index, valueEnd)
      }
      index = valueEnd
    }
    return output
  }
  const redact = value => {
    const masked = maskQueryKeys(String(value))
    return rules.reduce(
      (text, [source, flags]) => text.replace(new RegExp(source, flags), replacement),
      masked,
    )
  }
  // A masked URL is flagged, so the agent knows its destination changed.
  const maskUrl = (value, flag) => {
    const text = String(value)
    // Long data: URLs are elided by boundSnapshotLinks; masking their bytes
    // first would scan the whole payload for no useful result.
    if (/^data:/iu.test(text) && text.length > 256) return { url: text }
    const url = redact(text)
    return url === text ? { url } : { url, [flag]: true }
  }
  const bodyText = (document.body?.innerText ?? '').slice(0, maxChars + 2_048)
  const text = redact(bodyText).slice(0, maxChars)
  const limit = Number.isSafeInteger(maxLinks) ? Math.max(1, Math.min(100, maxLinks)) : 100
  const anchors = Array.from(document.querySelectorAll('a[href]'))
  const links = includeLinks === false ? [] : anchors.slice(0, limit).map(link => ({
    text: redact((link.innerText || link.getAttribute('aria-label') || '').slice(0, 1_024)).trim().slice(0, 120),
    ...maskUrl(link.href, 'urlMasked'),
  }))
  const cells = Array.from(document.querySelectorAll('[role="gridcell"],[role="rowheader"],[role="columnheader"],[aria-rowindex]'))
    .slice(0, 2000)
    .map(el => ({
      role: el.getAttribute('role') === null ? null : redact(el.getAttribute('role')),
      label: redact(el.getAttribute('aria-label') || '').slice(0, 200),
      text: redact(el.textContent || '').trim().slice(0, 200),
    }))
    .filter(cell => cell.label !== '' || cell.text !== '')
  const inputs = Array.from(document.querySelectorAll('input, [contenteditable="true"]'))
    .slice(0, 60)
    .map(el => {
      const raw = String(el.value ?? el.textContent ?? '')
      const isJsonState = /json|context/i.test(el.id ?? '')
      return {
        id: el.id ? redact(el.id) : null,
        cls: redact(el.className).slice(0, 80),
        label: redact(el.getAttribute('aria-label') || '').slice(0, 120),
        valueLength: raw.length,
        value: redact(raw).slice(0, isJsonState ? 60_000 : 200),
      }
    })
  let usedRange = null
  try {
    const ctx = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    if (ctx !== null) usedRange = JSON.parse(ctx.value)?.ActiveSheetProcessedDataResult?.UR ?? null
  } catch { usedRange = null }
  const rectOf = el => {
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  }
  const rects = {}
  for (const sel of [
    '#FormulaBar-NameBox-input',
    '#formulaBarTextDivId_textElement',
    '#m_excelWebRenderer_ewaCtl_okboxButton',
    '#m_excelWebRenderer_ewaCtl_cancelboxButton',
    '.ewr-grdcontarea-grid',
    '.ewr-sheettable',
  ]) {
    const el = document.querySelector(sel)
    if (el !== null) rects[sel] = rectOf(el)
  }
  const canvasRects = Array.from(document.querySelectorAll('canvas'))
    .slice(0, 8)
    .map(c => ({ cls: redact(c.className).slice(0, 60), ...rectOf(c) }))
  return {
    title: redact(document.title.slice(0, 4_096)),
    ...maskUrl(location.href, 'pageUrlMasked'),
    text,
    links,
    totalLinks: anchors.length,
    linksTruncated: includeLinks !== false && anchors.length > links.length,
    inputs,
    usedRange,
    rects,
    canvasRects,
    officeGlobals: Object.getOwnPropertyNames(window)
      .filter(k => /^(Office|Excel|_ExcelJs|Ewa|WAC)/i.test(k))
      .slice(0, 30),
    hasOffice: typeof Office !== 'undefined',
    hasExcel: typeof Excel !== 'undefined',
    grid: {
      cellCount: cells.length,
      cells,
      canvasCount: document.querySelectorAll('canvas').length,
      gridRoleCount: document.querySelectorAll('[role="grid"]').length,
    },
  }
}

/** Runs inside the target frame: outerHTML of the document or one CSS-selected element. */
function frameHtmlPayload(selector, maxChars) {
  let root = document.documentElement
  if (selector !== undefined && selector !== null) {
    const el = document.querySelector(selector)
    if (el === null) throw new Error('The CSS selector did not match an element')
    root = el
  }
  const html = root?.outerHTML ?? ''
  return { html: html.slice(0, maxChars), totalChars: html.length, truncated: html.length > maxChars }
}

/** Report API shapes only, without returning workbook values or credentials. */
async function frameWorkbookProbePayload() {
  const names = ['Ewa', '_Ewa', 'Excel', 'Office', '_ExcelJs', 'Wac']
  const identifier = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/u
  const safeKeys = value => {
    if (value === null || !['object', 'function'].includes(typeof value)) return { count: 0, names: [] }
    const keys = Object.keys(value)
      .filter(key => identifier.test(key))
    return { count: keys.length, names: keys.slice(0, 60) }
  }
  const shape = (value, includePrototype = true) => {
    const type = typeof value
    if (value === null) return { type: 'null' }
    if (!['object', 'function'].includes(type)) return { type }
    if (Array.isArray(value)) return { type: 'array', length: value.length }
    if (ArrayBuffer.isView(value)) return { type: 'typed-array', length: value.length ?? 0 }
    const names = Object.getOwnPropertyNames(value)
      .filter(name => identifier.test(name)
        && (type !== 'function' || !['length', 'name', 'arguments', 'caller', 'prototype'].includes(name)))
    const members = names.slice(0, 80).map(name => {
      const descriptor = Object.getOwnPropertyDescriptor(value, name)
      if (descriptor === undefined) return { name, type: 'unavailable' }
      if (!Object.hasOwn(descriptor, 'value')) return { name, type: 'accessor' }
      const member = descriptor.value
      return { name, type: member === null ? 'null' : typeof member,
        ...(typeof member === 'function' ? { arity: member.length } : {}) }
    })
    let prototype
    if (includePrototype) {
      const parent = Object.getPrototypeOf(value)
      if (parent !== null && parent !== Object.prototype && parent !== Function.prototype) {
        prototype = shape(parent, false)
      }
    }
    return {
      type,
      ...(type === 'function' ? { arity: value.length } : {}),
      memberCount: names.length,
      members,
      truncated: names.length > members.length,
      ...(prototype === undefined ? {} : { prototype }),
    }
  }
  const memberInfo = (owner, name) => {
    const descriptor = Object.getOwnPropertyDescriptor(owner, name)
    if (descriptor === undefined) return { name, type: 'unavailable' }
    if (!Object.hasOwn(descriptor, 'value')) return { name, type: 'accessor' }
    const value = descriptor.value
    return { name, type: value === null ? 'null' : typeof value,
      ...(typeof value === 'function' ? { arity: value.length } : {}) }
  }
  const gridDetails = grid => {
    if (grid === null || !['object', 'function'].includes(typeof grid)) return null
    const relevant = /range|values?|cell|sheet|model|workbook|data|get|a1/iu
    const prototype = Object.getPrototypeOf(grid)
    const prototypeNames = prototype === null ? [] : Object.getOwnPropertyNames(prototype)
      .filter(name => identifier.test(name))
    const ownNames = Object.getOwnPropertyNames(grid).filter(name => identifier.test(name))
    const objectMembers = []
    for (const name of ownNames) {
      const descriptor = Object.getOwnPropertyDescriptor(grid, name)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
      const value = descriptor.value
      if (value === null || typeof value !== 'object') continue
      try {
        const own = Object.getOwnPropertyNames(value).filter(key => identifier.test(key))
        const parent = Object.getPrototypeOf(value)
        const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
          .filter(key => identifier.test(key))
        objectMembers.push({
          name,
          result: {
            type: Array.isArray(value) ? 'array' : 'object',
            ...(Array.isArray(value) ? { length: value.length } : {}),
            ownMemberCount: own.length,
            ownMembers: own.slice(0, 32).map(key => memberInfo(value, key)),
            prototypeMemberCount: inherited.length,
            prototypeMembers: inherited.slice(0, 32).map(key => memberInfo(parent, key)),
          },
          relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(value, key)),
          relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(parent, key)),
        })
      } catch {
        objectMembers.push({ name, type: 'unreadable' })
      }
      if (objectMembers.length >= 32) break
    }
    return {
      ownMemberCount: ownNames.length,
      relevantOwn: ownNames.filter(name => relevant.test(name)).slice(0, 100)
        .map(name => memberInfo(grid, name)),
      prototypeMemberCount: prototypeNames.length,
      prototypeMembers: prototypeNames.slice(0, 500).map(name => memberInfo(prototype, name)),
      relevantPrototype: prototypeNames.filter(name => relevant.test(name)).slice(0, 100),
      objectMemberCount: objectMembers.length,
      objectMembers,
      truncated: prototypeNames.length > 500 || objectMembers.length >= 32,
    }
  }
  const settle = (value, timeoutMs) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeoutMs)
    Promise.resolve(value).then(
      result => { clearTimeout(timer); resolve(result) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
  const errorShape = error => ({ errorType: String(error?.name ?? 'Error').slice(0, 80),
    error: String(error?.message ?? error)
      .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=<redacted>')
      .slice(0, 240) })
  const globals = {}
  for (const name of names) {
    try {
      const value = globalThis[name]
      globals[name] = {
        type: typeof value,
        keys: safeKeys(value),
        ewaControlType: typeof value?.EwaControl,
        getInstancesType: typeof value?.EwaControl?.getInstances,
        ...(name === '_Ewa' ? { gimType: typeof value?.Gim, gimKeys: safeKeys(value?.Gim) } : {}),
      }
    } catch {
      globals[name] = { type: 'unreadable' }
    }
  }
  const matchingGlobalNames = Object.getOwnPropertyNames(globalThis)
    .filter(name => /ewa|excel|office|wac/iu.test(name)
      && identifier.test(name))
    .slice(0, 60)
  const internals = {}
  const paths = [
    ['_Ewa.Gim', ['_Ewa', 'Gim']],
    ['_Ewa.CrossFrameStaticMethods', ['_Ewa', 'CrossFrameStaticMethods']],
    ['ewamain', ['ewamain']],
    ['ewarender', ['ewarender']],
    ['excelOnline', ['excelOnline']],
    ['excelOnlineCalc', ['excelOnlineCalc']],
    ['_ewaPrefetchGetRanges', ['_ewaPrefetchGetRanges']],
    ['__SetupXviJsDefaultsFromEwa', ['__SetupXviJsDefaultsFromEwa']],
  ]
  for (const [name, parts] of paths) {
    try {
      let value = globalThis
      for (const part of parts) value = value?.[part]
      internals[name] = shape(value)
    } catch {
      internals[name] = { type: 'unreadable' }
    }
  }
  let crossFrameGetEwaControl
  try {
    crossFrameGetEwaControl = shape(globalThis._Ewa?.CrossFrameStaticMethods?.getEwaControl)
  } catch {
    crossFrameGetEwaControl = { type: 'unreadable' }
  }
  let crossFrameImports
  try {
    crossFrameImports = shape(globalThis._Ewa?.CrossFrameStaticMethods?.imports)
  } catch {
    crossFrameImports = { type: 'unreadable' }
  }
  let crossFrameControl
  try {
    const crossFrame = globalThis._Ewa?.CrossFrameStaticMethods
    const exported = crossFrame?.getEwaControl
    const returned = typeof exported === 'function' ? exported.call(crossFrame) : exported
    const thenable = returned !== null && returned !== undefined && typeof returned.then === 'function'
    const resolved = await settle(returned, 4_000)
    let wkb
    try {
      const workbook = resolved?.wkb
      wkb = { thenable: workbook !== null && workbook !== undefined && typeof workbook.then === 'function',
        result: shape(await settle(workbook, 3_000)) }
    } catch (error) {
      wkb = errorShape(error)
    }
    crossFrameControl = { thenable, result: shape(resolved), wkb }
  } catch (error) {
    crossFrameControl = errorShape(error)
  }
  let crossFrameGrid
  try {
    const imports = globalThis._Ewa?.CrossFrameStaticMethods?.imports
    const exported = imports?.grid
    const returned = typeof exported === 'function' ? exported.call(imports) : exported
    crossFrameGrid = {
      export: shape(exported),
      thenable: returned !== null && returned !== undefined && typeof returned.then === 'function',
      result: null,
    }
    const grid = await settle(returned, 3_000)
    crossFrameGrid.result = shape(grid)
    crossFrameGrid.details = gridDetails(grid)
    const leads = {}
    const relevant = /range|values?|cell|sheet|model|workbook|data|get|a1/iu
    for (const [name, read] of [
      ['usedRange', () => grid?.usedRange],
      ['mcSheets', () => grid?.mc?.sheets],
    ]) {
      try {
        const value = read()
        const resolved = await settle(value, 3_000)
        const own = resolved !== null && ['object', 'function'].includes(typeof resolved)
          ? Object.getOwnPropertyNames(resolved).filter(key => identifier.test(key)) : []
        const parent = resolved !== null && ['object', 'function'].includes(typeof resolved)
          ? Object.getPrototypeOf(resolved) : null
        const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
          .filter(key => identifier.test(key))
        leads[name] = { thenable: value !== null && value !== undefined && typeof value.then === 'function',
          result: shape(resolved),
          relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(resolved, key)),
          relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
            .map(key => memberInfo(parent, key)) }
      } catch (error) {
        leads[name] = errorShape(error)
      }
    }
    const sheetModels = []
    try {
      const modelMap = grid?.nGi
      if (modelMap !== null && ['object', 'function'].includes(typeof modelMap)) {
        const names = Object.getOwnPropertyNames(modelMap)
          .filter(name => /^Sheet/iu.test(name) && identifier.test(name)).slice(0, 10)
        for (const name of names) {
          const descriptor = Object.getOwnPropertyDescriptor(modelMap, name)
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
          const value = descriptor.value
          if (value === null || !['object', 'function'].includes(typeof value)) continue
          const own = Object.getOwnPropertyNames(value).filter(key => identifier.test(key))
          const parent = Object.getPrototypeOf(value)
          const inherited = parent === null ? [] : Object.getOwnPropertyNames(parent)
            .filter(key => identifier.test(key))
          sheetModels.push({ name, result: shape(value),
            relevantOwn: own.filter(key => relevant.test(key)).slice(0, 80)
              .map(key => memberInfo(value, key)),
            relevantPrototype: inherited.filter(key => relevant.test(key)).slice(0, 80)
              .map(key => memberInfo(parent, key)) })
        }
      }
    } catch (error) {
      leads.sheetModelsError = errorShape(error)
    }
    leads.sheetModels = sheetModels
    crossFrameGrid.leads = leads
  } catch (error) {
    crossFrameGrid = errorShape(error)
  }
  return {
    probeVersion: 7,
    readyState: document.readyState,
    hasWorkbookContext: document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson') !== null,
    matchingGlobalNames,
    globals,
    internals,
    crossFrameGetEwaControl,
    crossFrameImports,
    crossFrameControl,
    crossFrameGrid,
  }
}

/** Read one Excel sheet range through APIs already loaded in the app frame. */
const ELEMENT_WATCH_MAX_ENTRIES = 5_000
const ELEMENT_WATCH_MAX_VALUE_CHARS = 500
// NOTE: the frame-injected payload functions below must stay self-contained; they inline
// the 5000/500 limits as literals because module constants are not serialized into the frame.

/** Read workbook identity and the name-box state, or focus that box after preflight. */
/**
 * Inspect the Excel clipboard and dialog state from the editor frame. Only
 * format names and text lengths leave the page; clipboard content is never
 * returned by this payload.
 */
async function frameWorkbookClipboardPayload(action) {
  const isVisible = element => {
    if (element === null || element === undefined || element.isConnected === false || element.getClientRects().length === 0) return false
    const style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
  }
  if (action === 'clipboard-summary') {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined || typeof navigator.clipboard.read !== 'function') {
      return { available: false, error: 'the Async Clipboard API is unavailable in this frame' }
    }
    try {
      const items = await navigator.clipboard.read({ unsanitized: ['text/html'] })
      const formats = new Set()
      let textLength = 0
      let hasText = false
      for (const item of items) {
        let types = []
        try { types = Array.from(item.types ?? []) } catch {}
        for (const type of types) {
          if (typeof type !== 'string' || type === '') continue
          formats.add(type)
          if (type === 'text/plain') {
            try {
              const blob = await item.getType(type)
              const text = await blob.text()
              hasText = true
              textLength += text.length
            } catch {}
          }
        }
      }
      const formatList = [...formats].sort()
      return {
        available: true,
        formats: formatList,
        textLength,
        hasText,
        hasExcelFormats: formatList.some(type => type.includes('shadow-workbook') || type.includes('copy-context')
          || type === 'copyId' || type.startsWith('metadata/')),
      }
    } catch (error) {
      return { available: false, error: String(error?.name || 'clipboard-read-failed') }
    }
  }
  if (action === 'dialogs') {
    const selectors = ['[role="alertdialog"]', '.modal-dialog', '.ewa-dialog', '.ms-Dialog', '.fui-DialogSurface']
    const seen = new Set()
    const dialogs = []
    for (const selector of selectors) {
      for (const element of document.querySelectorAll(selector)) {
        if (seen.has(element) || !isVisible(element)) continue
        seen.add(element)
        const text = String(element.textContent ?? '').trim().replace(/\s+/gu, ' ').slice(0, 300)
        if (text !== '') dialogs.push(text)
      }
    }
    return { dialogs: dialogs.slice(0, 4) }
  }
  return { error: 'Unknown workbook clipboard inspection action' }
}

function frameWorkbookNavigationPayload(action, expectedSheetName, expectedAddress) {
  const googleSheets = window === window.top && location.origin === 'https://docs.google.com'
    && /^\/spreadsheets\/(?:u\/\d+\/)?d\/[A-Za-z0-9_-]+\/edit\/?$/u.test(location.pathname)
  const provider = googleSheets ? 'google-sheets' : 'excel-online'
  const nameBoxSelector = googleSheets ? '#t-name-box' : '#FormulaBar-NameBox-input'
  const readState = () => {
    const nameBox = document.querySelector(nameBoxSelector)
    const context = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    let activeSheetName = null
    if (googleSheets) {
      const activeTabs = document.querySelectorAll('.docs-sheet-active-tab .docs-sheet-tab-name')
      if (activeTabs.length === 1) activeSheetName = activeTabs[0].textContent.trim() || null
    } else {
      // Excel's workbookContext ActiveSheetName can stay on the previous sheet
      // after switching tabs. Prefer the selected worksheet tab, whose label is
      // live, and fall back to the workbook context when the tab is unavailable.
      const selectedTab = document.querySelector('[aria-label^="Worksheet "][aria-selected="true"]')
      if (selectedTab !== null) {
        const label = selectedTab.getAttribute('aria-label')
        if (typeof label === 'string' && label.startsWith('Worksheet ')) {
          const name = label.slice('Worksheet '.length).trim()
          if (name !== '') activeSheetName = name
        }
      }
      if (activeSheetName === null && context !== null) {
        try {
          const workbookContext = JSON.parse(context.value)
          if (typeof workbookContext?.ActiveSheetName === 'string' && workbookContext.ActiveSheetName !== '') {
            activeSheetName = workbookContext.ActiveSheetName
          }
        } catch {}
      }
    }
    const active = document.activeElement
    const documentFocused = document.hasFocus()
    const formulaEditor = document.querySelector('#formulaBarTextDivId_textElement')
    const formulaEditorFocused = formulaEditor !== null
      && (active === formulaEditor || formulaEditor.contains(active))
    let selectionStart = null
    let selectionEnd = null
    let selectionRangeAvailable = false
    if (nameBox instanceof HTMLInputElement) {
      try {
        selectionStart = nameBox.selectionStart
        selectionEnd = nameBox.selectionEnd
        selectionRangeAvailable = Number.isInteger(selectionStart) && Number.isInteger(selectionEnd)
      } catch {}
    }
    // Sheets focuses its zero-width editor for grid keyboard shortcuts even outside cell edit mode.
    const idleSheetsGrid = googleSheets && active?.id === 'waffle-rich-text-editor'
      && active.offsetWidth === 0 && active.textContent.trim() === ''
    const isVisible = element => {
      if (element === null || !element.isConnected || element.getClientRects().length === 0) return false
      const style = getComputedStyle(element)
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
    }
    // Excel dialogs, including Keyboard Shortcuts, are role="dialog" surfaces.
    // Guard querySelectorAll so lightweight state tests with partial DOM fakes
    // can still exercise the rest of this payload.
    const dialog = typeof document.querySelectorAll === 'function'
      ? [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], .fui-DialogSurface')]
        .filter(isVisible)[0] ?? null
      : null
    const dialogTitle = dialog === null ? null : (() => {
      const label = dialog.getAttribute?.('aria-label')
      if (typeof label === 'string' && label.trim() !== '') return label.trim().slice(0, 120)
      const heading = typeof dialog.querySelector === 'function'
        ? dialog.querySelector('h1, h2, h3, [role="heading"]')
        : null
      const text = heading?.textContent?.trim()
      return typeof text === 'string' && text !== '' ? text.slice(0, 120) : null
    })()
    const dialogText = dialog === null ? null : String(dialog.textContent ?? '').trim().slice(0, 300)
    const describeButton = selector => {
      const button = document.querySelector(selector)
      if (button === null) return null
      return {
        visible: isVisible(button),
        enabled: !button.matches(':disabled, [aria-disabled="true"]')
          && !button.classList.contains('button-disabled'),
      }
    }
    const editButtons = {
      ok: describeButton('#m_excelWebRenderer_ewaCtl_okboxButton'),
      cancel: describeButton('#m_excelWebRenderer_ewaCtl_cancelboxButton'),
    }
    const editModeActive = [editButtons.ok, editButtons.cancel]
      .some(button => button !== null && button.enabled === true)
    // Excel focuses this offscreen contenteditable as its keyboard sink even
    // when no cell is being edited. It is not an edit guard unless the OK or
    // Cancel edit controls are active.
    const idleGridKeyboard = active?.id === 'gridKeyboardContentEditable_textElement'
      && editModeActive !== true
    const genericFocusedEditor = active !== null && active !== nameBox && !idleSheetsGrid && (
      active instanceof HTMLTextAreaElement
      || (active instanceof HTMLInputElement && active.type !== 'hidden'
        && active.type !== 'button' && active.type !== 'checkbox' && active.type !== 'radio'
        && active.disabled !== true && active.readOnly !== true && active.getClientRects().length > 0)
      || active.isContentEditable === true
      || active.getAttribute?.('role') === 'textbox'
      || formulaEditorFocused
    )
    // In Excel, ribbon inputs such as the number-format box are ordinary
    // editable controls, not cell edits. Only the formula bar and the grid
    // editor (or active OK/Cancel edit controls) represent a cell edit.
    const excelCellEditor = active !== null && active !== nameBox && !idleGridKeyboard && (
      formulaEditorFocused
      || active.id === 'gridKeyboardContentEditable_textElement'
      || (active.isContentEditable === true
        && active.closest?.('.ewr-grdcontarea-grid, .ewr-sheettable') !== null)
    )
    const focusedEditor = googleSheets ? genericFocusedEditor : excelCellEditor
    const editing = focusedEditor === true || editModeActive === true
    const focusedControl = editing && active !== null ? {
      tag: active.localName,
      id: /^[A-Za-z_][A-Za-z0-9_:.-]{0,95}$/u.test(active.id) ? active.id : null,
      visible: isVisible(active),
      contentEditable: active.isContentEditable === true,
      textboxRole: active.getAttribute('role') === 'textbox',
    } : null
    const activeElementId = active !== null && typeof active.id === 'string'
      && /^[A-Za-z_][A-Za-z0-9_:.-]{0,95}$/u.test(active.id) ? active.id : null
    const activeElementTag = active !== null && typeof active.localName === 'string' ? active.localName : null
    const nameBoxAriaExpanded = nameBox instanceof HTMLInputElement ? nameBox.getAttribute('aria-expanded') : null
    return {
      provider,
      recognized: googleSheets ? nameBox instanceof HTMLInputElement && activeSheetName !== null : context !== null || nameBox !== null,
      hasWorkbookContext: context !== null,
      activeSheetName,
      address: nameBox instanceof HTMLInputElement ? nameBox.value : null,
      selectionStart,
      selectionEnd,
      selectionRangeAvailable,
      nameBoxAttached: nameBox instanceof HTMLInputElement && nameBox.isConnected,
      nameBoxReady: nameBox instanceof HTMLInputElement && isVisible(nameBox)
        && nameBox.disabled !== true && nameBox.readOnly !== true
        && nameBox.getAttribute('aria-disabled') !== 'true',
      documentFocused,
      focused: nameBox !== null && active === nameBox,
      activeElementId,
      activeElementTag,
      ariaExpanded: nameBoxAriaExpanded,
      editing,
      editGuard: editing ? (formulaEditorFocused ? 'formula-bar-focus' : 'editable-control-focus') : null,
      focusedControl,
      editButtons,
      formulaFocused: formulaEditorFocused,
      formulaText: formulaEditor === null ? null : formulaEditor.textContent,
      dialogVisible: dialog !== null,
      dialogTitle,
      dialogText,
    }
  }

  let state = readState()
  if (!['focus', 'locate', 'formula', 'clear-formula', 'blur', 'focus-grid'].includes(action)) return state
  if (state.recognized !== true) return { ...state, error: 'No workbook was found in this frame' }
  if (action === 'blur') {
    const nameBox = document.querySelector(nameBoxSelector)
    if (nameBox instanceof HTMLInputElement) nameBox.blur()
    return readState()
  }
  if (action === 'focus-grid') {
    // Area scans need keyboard events on the grid. Excel can retain Name Box
    // focus after a committed Go To (issue #51); move focus to its idle grid
    // keyboard sink without changing the selected range or cell content.
    if (state.editing === true) {
      return { ...state, error: 'The workbook grid cannot be focused while a cell edit is active (' + String(state.editGuard ?? 'edit guard') + ')' }
    }
    const nameBox = document.querySelector(nameBoxSelector)
    if (nameBox !== null && document.activeElement === nameBox && typeof nameBox.blur === 'function') {
      try { nameBox.blur() } catch {}
    }
    const grid = document.querySelector('#gridKeyboardContentEditable_textElement')
    if (grid === null || grid.isConnected === false || typeof grid.focus !== 'function') {
      return { ...readState(), error: 'The Excel grid keyboard focus target is unavailable' }
    }
    try { grid.focus() } catch (error) {
      return { ...readState(), error: 'The Excel grid keyboard focus could not be restored: ' + String(error?.message ?? error) }
    }
    const next = readState()
    if (next.editing === true) {
      return { ...next, error: 'The workbook grid cannot be focused while a cell edit is active (' + String(next.editGuard ?? 'edit guard') + ')' }
    }
    if (next.focused === true || next.activeElementId !== 'gridKeyboardContentEditable_textElement') {
      return { ...next, error: 'The Excel grid keyboard focus could not be restored' }
    }
    return next
  }
  if (action === 'clear-formula') {
    const editor = document.querySelector('#formulaBarTextDivId_textElement')
    if (!(editor instanceof HTMLElement) || !editor.isConnected || !editor.isContentEditable) {
      return { ...state, error: 'The Excel formula bar is unavailable' }
    }
    editor.focus()
    document.execCommand('selectAll', false, null)
    document.execCommand('delete', false, null)
    return readState()
  }
  if (state.editing === true) {
    return { ...state, error: 'Workbook navigation stopped because focus is in an editable control (' + state.editGuard + ')' }
  }
  if (state.nameBoxReady !== true) {
    return { ...state, error: 'The workbook name box is unavailable, hidden, disabled, or read-only' }
  }
  if (typeof state.activeSheetName !== 'string'
    || state.activeSheetName.toLowerCase() !== String(expectedSheetName).toLowerCase()) {
    return { ...state, error: 'The active sheet changed before the name box was focused' }
  }
  if (state.address !== expectedAddress) {
    return { ...state, error: 'The workbook selection changed before the name box was focused' }
  }
  if (action === 'formula') {
    const editor = document.querySelector('#formulaBarTextDivId_textElement')
    if (!(editor instanceof HTMLElement) || !editor.isConnected || !editor.isContentEditable) {
      return { ...state, error: 'The Excel formula bar is unavailable' }
    }
    editor.focus()
    // Replace the cell's existing content instead of appending to it. The
    // Quill editor ignores Input.insertText, and Range selection alone can be
    // collapsed by Excel before the first key event. execCommand('delete')
    // updates the edit buffer and leaves the caret in the empty editor.
    document.execCommand('selectAll', false, null)
    document.execCommand('delete', false, null)
    state = readState()
    if (state.formulaFocused !== true) {
      return { ...state, error: 'The Excel formula bar did not retain focus' }
    }
    return state
  }
  const nameBox = document.querySelector(nameBoxSelector)
  if (!(nameBox instanceof HTMLInputElement) || !nameBox.isConnected) {
    return { ...state, error: 'The workbook name box was detached before focus' }
  }
  if (action === 'locate') {
    if (!googleSheets) return { ...state, error: 'The Google Sheets editor is no longer available' }
    const bounds = nameBox.getBoundingClientRect()
    const x = bounds.left + bounds.width / 2
    const y = bounds.top + bounds.height / 2
    if (document.elementFromPoint(x, y) !== nameBox) {
      return { ...state, error: 'The Google Sheets name box is covered or outside the viewport' }
    }
    return { ...state, nameBoxPoint: { x, y } }
  }
  nameBox.focus()
  state = readState()
  if (state.focused !== true || state.nameBoxAttached !== true) {
    return { ...state, error: 'The workbook name box did not retain focus' }
  }
  return state
}

/** Run in the frame's isolated world. Every watch owns its observers and log. */
function frameElementWatchPayload({ action, watchId, selector, labelSelector, clear }) {
  try {
    let watches = globalThis.__dshElementWatches
    const named = watchId !== null
    const existing = watches?.get(watchId)
    existing?.checkAttached()

    if (action === 'read') {
      if (!existing && named) return { error: 'No such element watch in this frame document. Start it first.' }
      const entries = existing?.log ?? []
      if (clear && existing) existing.log = []
      return {
        running: existing?.active === true,
        count: entries.length,
        entries,
        ...(existing?.reason ? { reason: existing.reason } : {}),
      }
    }
    if (action === 'stop') {
      if (!existing && named) return { error: 'No such element watch in this frame document. Start it first.' }
      if (!existing?.active) {
        return {
          stopped: false,
          wasRunning: false,
          ...(existing?.reason ? { reason: existing.reason } : {}),
        }
      }
      existing.stop()
      return { stopped: true, wasRunning: true, logged: existing.log.length }
    }
    if (existing?.active) {
      if (existing.selector === selector && existing.labelSelector === labelSelector) {
        return { started: false, already: true, logged: existing.log.length }
      }
      if (named) return { error: 'This watchId is already running with different selectors. Stop it before reusing the ID.' }
    }

    const resolveElement = (css, role) => {
      if (!css) return null
      if (!named) return document.querySelector(css)
      const matches = document.querySelectorAll(css)
      if (matches.length !== 1) throw new Error('The ' + role + ' selector must match exactly one element')
      return matches[0]
    }
    const element = resolveElement(selector, 'watch')
    if (!element) return { error: 'No element matches selector: ' + selector.slice(0, 120) }
    const labelElement = resolveElement(labelSelector, 'label')

    if (!watches) {
      watches = globalThis.__dshElementWatches = new Map()
      window.addEventListener('pagehide', () => {
        for (const watch of watches.values()) watch.stop()
        watches.clear()
      })
    }
    const maxNamedWatches = 8
    let evictId
    if (named && !existing && watches.size - Number(watches.has(null)) >= maxNamedWatches) {
      let oldestStop = Infinity
      for (const [id, watch] of watches) {
        if (id === null) continue
        watch.checkAttached()
        if (watch.stoppedAt < oldestStop) {
          oldestStop = watch.stoppedAt
          evictId = id
        }
      }
      if (evictId === undefined) return { error: 'All eight named watches in this frame are running. Stop one first.' }
    }

    const watch = {
      selector, labelSelector, log: [], active: true, reason: null, stoppedAt: Infinity,
      stop, checkAttached,
    }
    const observer = new MutationObserver(() => record())
    const timeouts = new Set()
    let timer
    let lastValue
    let lastLabel
    const clickListener = () => {
      const timeout = setTimeout(() => {
        timeouts.delete(timeout)
        record()
      }, 60)
      timeouts.add(timeout)
    }

    function stop(reason = null) {
      if (!watch.active) return
      watch.active = false
      watch.reason = reason
      watch.stoppedAt = performance.now()
      observer.disconnect()
      element.removeEventListener('input', record)
      labelElement?.removeEventListener('input', record)
      document.removeEventListener('click', clickListener, true)
      clearInterval(timer)
      for (const timeout of timeouts) clearTimeout(timeout)
      timeouts.clear()
    }

    function checkAttached() {
      if (named && watch.active) {
        if (!element.isConnected || element.ownerDocument !== document) stop('target-detached')
        else if (labelElement && (!labelElement.isConnected || labelElement.ownerDocument !== document)) stop('label-detached')
      }
    }

    function record() {
      checkAttached()
      if (!watch.active) return
      const rawValue = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
        ? element.value : element.textContent
      const rawLabel = labelElement instanceof HTMLInputElement ? labelElement.value : labelElement?.textContent
      const value = String(rawValue ?? '').slice(0, 500)
      const label = String(rawLabel ?? '').slice(0, 200)
      if (value === lastValue && label === lastLabel) return
      lastValue = value
      lastLabel = label
      watch.log.push({ label, value, at: Date.now() })
      if (watch.log.length > 5_000) watch.log.shift()
    }

    try {
      const observerOptions = { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ['value'] }
      observer.observe(element, observerOptions)
      element.addEventListener('input', record)
      if (labelElement) {
        observer.observe(labelElement, observerOptions)
        labelElement.addEventListener('input', record)
      }
      document.addEventListener('click', clickListener, true)
      timer = setInterval(record, 250)
      record()
    } catch (error) {
      stop()
      throw error
    }

    existing?.stop()
    if (evictId !== undefined) watches.delete(evictId)
    watches.set(watchId, watch)
    return { started: true, logged: watch.log.length, selector }
  } catch (error) {
    return { error: 'element watch ' + action + ' failed: ' + String(error?.message ?? error).slice(0, 240) }
  }
}

async function frameWorkbookValuesPayload(maxCells, maxResultChars, requestedAddress, requestedSheetName) {
  const parseA1 = (value, allowAbsolute = false) => {
    if (typeof value !== 'string' || value.length > 24) throw new Error('address must be a bounded A1 cell or rectangle')
    const source = allowAbsolute ? value.replace(/\$/gu, '') : value
    const match = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})(?::([A-Za-z]{1,3})([1-9][0-9]{0,6}))?$/u.exec(source)
    if (match === null) throw new Error('address must be a single A1 cell or bounded A1 rectangle without a sheet prefix')
    const columnNumber = letters => {
      let number = 0
      for (const letter of letters.toUpperCase()) number = number * 26 + letter.charCodeAt(0) - 64
      if (number > 16_384) throw new Error('address column exceeds Excel bounds')
      return number
    }
    const startColumn = columnNumber(match[1])
    const startRow = Number(match[2])
    const endColumn = match[3] === undefined ? startColumn : columnNumber(match[3])
    const endRow = match[4] === undefined ? startRow : Number(match[4])
    if (startRow > 1_048_576 || endRow > 1_048_576) throw new Error('address row exceeds Excel bounds')
    if (endRow < startRow || endColumn < startColumn) throw new Error('address rectangle endpoints must be in ascending order')
    return { startRow, startColumn, endRow, endColumn }
  }
  const columnName = number => {
    let value = number
    let result = ''
    while (value > 0) {
      const remainder = (value - 1) % 26
      result = String.fromCharCode(65 + remainder) + result
      value = Math.floor((value - 1) / 26)
    }
    return result
  }
  const addressFor = rect => {
    const first = columnName(rect.startColumn) + String(rect.startRow)
    const last = columnName(rect.endColumn) + String(rect.endRow)
    return first === last ? first : first + ':' + last
  }
  const cellCount = rect => (rect.endRow - rect.startRow + 1) * (rect.endColumn - rect.startColumn + 1)
  const withinBudget = (rect, label) => {
    if (!Number.isSafeInteger(cellCount(rect)) || cellCount(rect) > maxCells) {
      throw new Error(label + ' exceeds the ' + String(maxCells) + '-cell read limit')
    }
  }
  let requestedRect = null
  try {
    if (requestedAddress !== null) {
      requestedRect = parseA1(requestedAddress)
      withinBudget(requestedRect, 'Requested address')
    }
  } catch (error) {
    return { error: String(error?.message ?? error) }
  }
  if (requestedSheetName !== null
    && (typeof requestedSheetName !== 'string' || requestedSheetName.length === 0 || requestedSheetName.length > 31)) {
    return { error: 'sheetName must be an Excel worksheet name of 1 to 31 characters' }
  }

  const input = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
  let workbookContext = null
  let contextError = null
  if (input === null) {
    contextError = 'No Excel workbook context was found in this frame'
  } else {
    try {
      workbookContext = JSON.parse(input.value)
    } catch {
      contextError = 'The Excel workbook context is not valid JSON'
    }
  }
  const activeSheetName = typeof workbookContext?.ActiveSheetName === 'string'
    && workbookContext.ActiveSheetName !== '' ? workbookContext.ActiveSheetName : null
  const sheetName = requestedSheetName ?? activeSheetName
  if (sheetName === null) {
    return { error: contextError ?? 'The active Excel sheet name is unavailable; provide sheetName to select a worksheet' }
  }
  const usedRange = workbookContext?.ActiveSheetProcessedDataResult?.UR
  const lastRow = Number(usedRange?.LastRow)
  const lastColumn = Number(usedRange?.LastColumn)
  const validBounds = Number.isSafeInteger(lastRow) && lastRow >= 0
    && Number.isSafeInteger(lastColumn) && lastColumn >= 0
  const failures = []
  const describe = error => String(error?.message ?? error)
    .replace(/access_token=[^&\s"'<>]+/gi, 'access_token=<redacted>')
    .slice(0, 240)
  const deadline = Date.now() + 24_000
  const timed = (operation, timeoutMs) => new Promise((resolve, reject) => {
    const remainingMs = Math.min(timeoutMs, Math.max(1, deadline - Date.now()))
    const timer = setTimeout(() => reject(new Error('timed out')), remainingMs)
    Promise.resolve().then(operation).then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
  const reportedSheet = address => {
    if (typeof address !== 'string') return null
    const bang = address.lastIndexOf('!')
    if (bang < 0) return null
    let name = address.slice(0, bang)
    if (name.startsWith("'") && name.endsWith("'")) name = name.slice(1, -1).replace(/''/gu, "'")
    const bookEnd = name.lastIndexOf(']')
    if (bookEnd >= 0) name = name.slice(bookEnd + 1)
    return name
  }
  const verifyReportedSheet = (address, requireQualified = false) => {
    const actual = reportedSheet(address)
    if (actual === null) {
      if (requireQualified) throw new Error('The grid range address does not identify its worksheet')
      return
    }
    if (actual !== sheetName) throw new Error('The workbook API returned a range for worksheet ' + actual)
  }
  const rectangleFromAddress = (address, requireQualified = false) => {
    verifyReportedSheet(address, requireQualified)
    const bang = typeof address === 'string' ? address.lastIndexOf('!') : -1
    const a1 = bang < 0 ? address : address.slice(bang + 1)
    return parseA1(a1, true)
  }
  const verifyAddressMatchesRect = (address, expected, requireQualified = false) => {
    const actual = rectangleFromAddress(address, requireQualified)
    if (actual.startRow !== expected.startRow || actual.startColumn !== expected.startColumn
      || actual.endRow !== expected.endRow || actual.endColumn !== expected.endColumn) {
      throw new Error('The workbook API returned address ' + String(address) + ' instead of ' + addressFor(expected))
    }
  }
  const verifyActiveSheetContext = () => {
    if (requestedSheetName !== null) return
    if (input === null) throw new Error('The active Excel sheet context is unavailable')
    let currentSheetName
    try {
      currentSheetName = JSON.parse(input.value)?.ActiveSheetName
    } catch {
      throw new Error('The active Excel sheet context is not valid JSON')
    }
    if (currentSheetName !== sheetName) throw new Error('The active Excel sheet changed during the workbook read')
  }
  const usedRangeRectangle = () => {
    if (sheetName !== activeSheetName || !validBounds) {
      throw new Error('EWA used-range bounds cannot verify the selected worksheet')
    }
    const rect = { startRow: 1, startColumn: 1, endRow: lastRow + 1, endColumn: lastColumn + 1 }
    withinBudget(rect, 'EWA used range')
    return rect
  }
  const packageValues = (api, address, values, displayedTextValues, formulaValues, expectedRect) => {
    if (!Array.isArray(values) || values.length === 0 || !Array.isArray(values[0])
      || values[0].length === 0 || values.some(row => !Array.isArray(row) || row.length !== values[0].length)) {
      throw new Error('The workbook API returned an invalid value matrix')
    }
    const rowCount = values.length
    const columnCount = values[0].length
    if (rowCount * columnCount > maxCells) throw new Error('The requested range exceeds the ' + String(maxCells) + '-cell read limit')
    if (expectedRect !== undefined
      && (rowCount !== expectedRect.endRow - expectedRect.startRow + 1
        || columnCount !== expectedRect.endColumn - expectedRect.startColumn + 1)) {
      throw new Error('The workbook API returned matrix dimensions that do not match the selected address')
    }
    const matrixMatches = matrix => Array.isArray(matrix) && matrix.length === rowCount
      && matrix.every(row => Array.isArray(row) && row.length === columnCount)
    const hasDisplayedText = matrixMatches(displayedTextValues)
    const hasFormulas = matrixMatches(formulaValues)
    if (displayedTextValues !== null && !hasDisplayedText) throw new Error('The workbook API returned an invalid displayed-text matrix')
    if (formulaValues !== null && !hasFormulas) throw new Error('The workbook API returned an invalid formula matrix')
    const displayedText = hasDisplayedText
      ? displayedTextValues.map(row => row.map(value => value === null || value === undefined ? '' : String(value)))
      : null
    const formulas = hasFormulas
      ? formulaValues.map(row => row.map(value => typeof value === 'string' && value.startsWith('=') ? value : null))
      : null
    const populated = values.map((row, rowIndex) => row.map((value, columnIndex) =>
      (value !== null && value !== undefined && value !== '')
      || (typeof formulas?.[rowIndex]?.[columnIndex] === 'string')))
    const result = {
      api,
      sheetName,
      address,
      rowCount,
      columnCount,
      values,
      populated,
      populationBasis: hasFormulas ? 'nonempty-value-or-formula' : 'nonempty-value',
      displayedText,
      formulas,
      fieldAvailability: { values: true, displayedText: hasDisplayedText, formulas: hasFormulas },
      provenance: {
        api,
        sheetSelection: requestedSheetName === null ? 'active-sheet-context' : 'named-worksheet-lookup',
        rangeSelection: requestedRect === null ? 'used-range' : 'requested-a1',
        values: api === 'office-js' ? 'Excel JavaScript Range.values' : 'EWA Range.getValuesAsync',
        displayedText: hasDisplayedText ? 'Excel JavaScript Range.text' : null,
        formulas: hasFormulas ? 'Excel JavaScript Range.formulas' : null,
      },
      blankSemantics: {
        emptyValue: 'null, undefined, and empty string are blank',
        populated: hasFormulas ? 'nonempty value or formula' : 'nonempty value',
        displayedText: hasDisplayedText ? 'empty string means no displayed text' : null,
      },
      limitations: hasFormulas && hasDisplayedText
        ? []
        : ['This API did not expose separate displayed text and formulas for the selected range.'],
    }
    if (JSON.stringify(result).length > maxResultChars) {
      throw new Error('The requested range exceeds the workbook response size limit')
    }
    return result
  }

  const selectedEwaRectangle = () => requestedRect ?? usedRangeRectangle()
  const readEwaRange = async (api, range, rect, address, directSheetLookup = false, knownRangeAddress = null) => {
    withinBudget(rect, 'Requested range')
    if (typeof range?.getValuesAsync !== 'function') throw new Error('EWA range has no getValuesAsync')
    let returnedAddress = knownRangeAddress
    const hasAddressMethod = typeof range.getAddressA1 === 'function'
    if (returnedAddress === null && hasAddressMethod) {
      returnedAddress = await timed(() => range.getAddressA1(), 4_000)
    }
    if (hasAddressMethod && typeof returnedAddress !== 'string') throw new Error('EWA range returned no A1 address')
    if (returnedAddress !== null) verifyAddressMatchesRect(returnedAddress, rect, !directSheetLookup)
    else if (!directSheetLookup) throw new Error('EWA range has no verifiable worksheet address')
    verifyActiveSheetContext()
    const values = await timed(() => new Promise((resolve, reject) => {
      range.getValuesAsync(0, result => {
        try {
          const code = result?.getCode?.()
          if (code === 0 || (code === undefined && result?.getSucceeded?.() === true)) {
            resolve(result.getReturnValue())
          } else reject(new Error(result?.getDescription?.() ?? 'EWA range read failed'))
        } catch (error) {
          reject(error)
        }
      }, null)
    }), 12_000)
    verifyActiveSheetContext()
    return packageValues(api, address, values, null, null, rect)
  }
  const readEwaSheets = async (api, sheets) => {
    if (typeof sheets?.getItemByName !== 'function') throw new Error('EWA sheets have no getItemByName')
    const rect = selectedEwaRectangle()
    verifyActiveSheetContext()
    const sheet = await timed(() => sheets.getItemByName(sheetName), 4_000)
    if (typeof sheet?.getRange !== 'function') throw new Error('EWA sheet has no getRange')
    verifyActiveSheetContext()
    const range = await timed(() => sheet.getRange(rect.startRow - 1, rect.startColumn - 1,
      rect.endRow - rect.startRow + 1, rect.endColumn - rect.startColumn + 1), 4_000)
    return readEwaRange(api, range, rect, addressFor(rect), true)
  }
  const readEwaWorkbook = async (api, workbook) => {
    if (typeof workbook?.getSheets !== 'function') {
      throw new Error('No EWA workbook with getSheets was returned (type '
        + (workbook === null ? 'null' : typeof workbook) + ')')
    }
    const sheets = await timed(() => workbook.getSheets(), 4_000)
    return readEwaSheets(api, sheets)
  }
  const readEwaControl = async (api, control) => {
    if (typeof control?.getActiveWorkbook !== 'function') {
      throw new Error('No EWA control with getActiveWorkbook was returned (type '
        + (control === null ? 'null' : typeof control) + ')')
    }
    const workbook = await timed(() => control.getActiveWorkbook(), 4_000)
    return readEwaWorkbook(api, workbook)
  }

  if (typeof globalThis.Excel?.run === 'function') {
    try {
      return await timed(() => globalThis.Excel.run(async context => {
        verifyActiveSheetContext()
        const sheet = context.workbook.worksheets.getItem(sheetName)
        const range = requestedRect === null
          ? sheet.getUsedRange(true)
          : sheet.getRange(addressFor(requestedRect))
        range.load('address,rowCount,columnCount')
        await context.sync()
        verifyActiveSheetContext()
        const rect = requestedRect ?? rectangleFromAddress(range.address)
        verifyAddressMatchesRect(range.address, rect)
        withinBudget(rect, requestedRect === null ? 'Office JavaScript used range' : 'Requested range')
        if (Number(range.rowCount) !== rect.endRow - rect.startRow + 1
          || Number(range.columnCount) !== rect.endColumn - rect.startColumn + 1) {
          throw new Error('Office JavaScript returned dimensions that do not match the selected range')
        }
        range.load('values,text,formulas')
        await context.sync()
        verifyActiveSheetContext()
        return packageValues('office-js', requestedRect === null ? range.address : addressFor(requestedRect),
          range.values, range.text, range.formulas, rect)
      }), 20_000)
    } catch (error) {
      failures.push('Office JavaScript read failed: ' + describe(error))
    }
  } else {
    failures.push('Office JavaScript Excel.run is unavailable in the workbook frame')
  }

  const seenEwa = new Set()
  for (const [api, ewa] of [['ewa', globalThis.Ewa], ['_ewa', globalThis._Ewa]]) {
    if (seenEwa.has(ewa) || typeof ewa?.EwaControl?.getInstances !== 'function') continue
    seenEwa.add(ewa)
    try {
      return await readEwaControl(api, ewa.EwaControl.getInstances().getItem(0))
    } catch (error) {
      failures.push(api + ' read failed: ' + describe(error))
    }
  }

  try {
    const crossFrame = globalThis._Ewa?.CrossFrameStaticMethods
    const exported = crossFrame?.getEwaControl
    if (exported !== undefined) {
      const returned = typeof exported === 'function' ? exported.call(crossFrame) : exported
      const resolved = await timed(() => Promise.resolve(returned), 8_000)
      if (typeof resolved?.getActiveWorkbook === 'function') {
        return await readEwaControl('ewa-cross-frame', resolved)
      }
      const workbook = await timed(() => Promise.resolve(resolved?.wkb), 4_000)
      if (typeof workbook?.getSheets === 'function') {
        return await readEwaWorkbook('ewa-cross-frame-wkb', workbook)
      }
      if (workbook !== undefined) {
        throw new Error('Cross-frame wkb has no getSheets (type '
          + (workbook === null ? 'null' : typeof workbook) + ')')
      }
      throw new Error('Cross-frame export did not return a verifiable EWA control or workbook')
    }
  } catch (error) {
    failures.push('ewa-cross-frame read failed: ' + describe(error))
  }

  try {
    const imports = globalThis._Ewa?.CrossFrameStaticMethods?.imports
    const exported = imports?.grid
    if (exported !== undefined) {
      const returned = typeof exported === 'function' ? exported.call(imports) : exported
      const grid = await timed(() => Promise.resolve(returned), 4_000)
      if (grid === null || !['object', 'function'].includes(typeof grid)) {
        throw new Error('Grid export did not return an object')
      }
      const directFailures = []
      if (requestedRect === null) {
        try {
          const usedRange = await timed(() => Promise.resolve(grid.usedRange), 4_000)
          if (typeof usedRange?.getValuesAsync === 'function') {
            if (typeof usedRange.getAddressA1 !== 'function') {
              throw new Error('Grid usedRange has no verifiable A1 address')
            }
            const address = await timed(() => usedRange.getAddressA1(), 4_000)
            const rect = rectangleFromAddress(address, true)
            withinBudget(rect, 'Grid used range')
            const result = await readEwaRange('ewa-cross-frame-grid-usedRange', usedRange, rect, address, false, address)
            return { ...result, gridMember: 'usedRange' }
          }
          directFailures.push('usedRange.getValuesAsync=' + typeof usedRange?.getValuesAsync)
        } catch (error) {
          directFailures.push('usedRange: ' + describe(error))
        }
      }
      try {
        const sheets = await timed(() => Promise.resolve(grid.mc?.sheets), 4_000)
        if (typeof sheets?.getItemByName === 'function') {
          const result = await readEwaSheets('ewa-cross-frame-grid-mc-sheets', sheets)
          return { ...result, gridMember: 'mc.sheets' }
        }
        directFailures.push('mc.sheets.getItemByName=' + typeof sheets?.getItemByName)
      } catch (error) {
        directFailures.push('mc.sheets: ' + describe(error))
      }
      throw new Error(directFailures.length > 0
        ? directFailures.join('; ') + '; no verified direct grid worksheet lookup'
        : 'Grid has no verified direct worksheet lookup')
    }
  } catch (error) {
    failures.push('ewa-cross-frame-grid read failed: ' + describe(error))
  }

  failures.push('EWA sheet-model getCell fallback skipped because its worksheet identity and address semantics are unverified')
  return { error: failures.length > 0 ? failures.join('; ')
    : 'No compatible EWA or Office JavaScript API is available in this frame; run dsh_browser_workbook_probe' }
}
/**
 * Runs inside an Office Online (WAC) frame: extract the WOPI source and access token from the
 * hidden workbook-context input. The result stays inside the extension process (service worker);
 * it is used only to fetch the file and is never forwarded to DSH or logged.
 */
function frameWopiContextPayload() {
  try {
    const el = document.querySelector('#m_excelWebRenderer_ewaCtl_m_workbookContextJson')
    if (el === null) return { error: 'No workbook context input found in this frame' }
    const ctx = JSON.parse(el.value)
    const params = new URLSearchParams(String(ctx.WorkbookUri ?? ''))
    const wopisrc = params.get('WOPIsrc')
    const token = params.get('access_token')
    if (wopisrc === null || token === null) return { error: 'The frame has no WOPI source or token' }
    return {
      wopisrc,
      token,
      sheetName: typeof ctx.ActiveSheetName === 'string' ? ctx.ActiveSheetName : 'Sheet1',
      restUrl: typeof ctx.FullDocumentInfo?.HostRestUrl === 'string' ? ctx.FullDocumentInfo.HostRestUrl : null,
      usid: new URL(location.href).searchParams.get('usid'),
    }
  } catch (error) {
    return { error: 'Failed to read the WOPI context: ' + String(error?.message ?? error) }
  }
}

/** Attach the result-size field every capture reply reports. */
function withCaptureResultChars(result) {
  result.resultChars = JSON.stringify(result).length
  return result
}

/** Enable the Network domain at the buffer sizes the capture history reads. */
async function enableNetworkCapture(target) {
  await debuggerCommand(target, 'Network.enable', {
    maxTotalBufferSize: 2 * 1024 * 1024,
    maxResourceBufferSize: 256 * 1024,
    maxPostDataSize: MAX_NETWORK_BODY_CHARS,
  })
}

/**
 * Record one debugger event into the tab's started capture buffers. The
 * listeners are global and cheap: a tab without a started capture returns
 * immediately. Recording is armed per capture kind, so stopping one never
 * affects the other.
 */
function recordCaptureEvent(source, method, eventParams = {}) {
  const tabId = source?.tabId
  if (!Number.isSafeInteger(tabId)) return
  const session = captureSessions.get(tabId)
  if (session === undefined) return
  if (session.network?.armed === true && isNetworkCaptureEvent(method)) {
    if (method === 'Network.requestWillBeSent') {
      if (typeof eventParams.requestId !== 'string') return
      const record = session.network.buffer.ensure(eventParams.requestId)
      applyNetworkEvent(record, method, eventParams, CAPTURE_BUFFER_EVENT_OPTIONS)
      boundNetworkRecord(record)
      return
    }
    const record = session.network.buffer.get(eventParams.requestId)
    if (record !== undefined) {
      applyNetworkEvent(record, method, eventParams, CAPTURE_BUFFER_EVENT_OPTIONS)
      boundNetworkRecord(record)
    }
  }
  if (session.console?.armed === true && isConsoleCaptureEvent(method)) {
    const entry = buildConsoleEntry(method, eventParams)
    if (entry !== undefined) session.console.buffer.append(entry)
  }
}

/** Fetch one buffered request's opted-in bodies for the get action. */
async function attachCaptureBodies(target, requestId, record, maxBodyChars) {
  if (record.hasPostData === true) {
    try {
      const body = await debuggerCommand(target, 'Network.getRequestPostData', { requestId })
      const text = String(body.postData ?? '')
      record.requestBody = text.slice(0, maxBodyChars)
      record.requestBodyTruncated = text.length > maxBodyChars
    } catch {
      record.requestBodyUnavailable = true
    }
  }
  if (record.finished === true && isTextNetworkMime(record.response?.mimeType)) {
    if (record.encodedDataLength > MAX_NETWORK_RESPONSE_BODY_BYTES) {
      record.responseBodySkippedLarge = true
      return
    }
    try {
      const body = await debuggerCommand(target, 'Network.getResponseBody', { requestId })
      const text = body.base64Encoded === true ? decodeBase64Utf8(body.body) : String(body.body ?? '')
      record.responseBody = text.slice(0, maxBodyChars)
      record.responseBodyTruncated = text.length > maxBodyChars
    } catch {
      record.responseBodyUnavailable = true
    }
  }
}

/** Validate the list limit for a capture read. */
function requireCaptureLimit(value, maximum) {
  const limit = value ?? maximum
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error('limit must be an integer between 1 and ' + String(maximum))
  }
  return limit
}

/** Validate the optional console level filter. */
function requireCaptureLevels(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new Error('levels must contain between 1 and 10 entries')
  }
  for (const level of value) {
    if (typeof level !== 'string' || level.length === 0 || level.length > 100) {
      throw new Error('Each levels entry must be a non-empty string of at most 100 characters')
    }
  }
  return value.map(level => level.toLowerCase())
}

/** Whether a started capture of one kind owns its debugger domains for a tab. */
function captureOwnsDomain(tabId, kind) {
  return captureSessions.get(tabId)?.[kind]?.armed === true
}

/**
 * The armed-domain side of one capture kind: which buffer it creates, and how
 * to enable and disable the debugger domains that feed it. start, stop, and
 * status are shared so the two kinds cannot drift apart.
 */
const CAPTURE_KINDS = {
  network: {
    createBuffer: () => new NetworkCaptureBuffer(MAX_CAPTURE_REQUESTS),
    enable: target => enableNetworkCapture(target),
    disable: async target => {
      await debuggerCommand(target, 'Network.disable').catch(() => {})
    },
  },
  console: {
    createBuffer: () => new ConsoleCaptureBuffer(MAX_CAPTURE_CONSOLE_ENTRIES),
    enable: async target => {
      await debuggerCommand(target, 'Runtime.enable')
      await debuggerCommand(target, 'Log.enable').catch(() => {})
    },
    disable: async (target, tabId) => {
      await debuggerCommand(target, 'Log.disable').catch(() => {})
      await debuggerCommand(target, 'Runtime.disable').catch(() => {})
      // Disabling Runtime drops the execution contexts the frame resolver
      // probes; forget the cached ones so the next frame operation replays.
      clearFrameTabContexts(tabId)
    },
  },
}

/**
 * Start or restart one capture kind. The new buffer is installed before the
 * domain is enabled, so a request the enable already replays is kept, and a
 * failure removes the half-started capture.
 */
async function startCapture(kind, params, signal) {
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  return withDebugger(tabId, async target => {
    signal?.throwIfAborted()
    const session = captureSessions.get(tabId) ?? {}
    captureSessions.set(tabId, session)
    const buffer = CAPTURE_KINDS[kind].createBuffer()
    session[kind] = { armed: true, buffer }
    try {
      await CAPTURE_KINDS[kind].enable(target)
    } catch (error) {
      session[kind] = undefined
      if (session.network === undefined && session.console === undefined) captureSessions.delete(tabId)
      throw error
    }
    return withCaptureResultChars({
      tabId,
      captureAction: 'start',
      capture: kind,
      captureActive: true,
      bufferAvailable: true,
      bufferId: buffer.id,
      ...(kind === 'network' ? { sensitiveDataIncluded: false } : {}),
      buffer: buffer.status(),
    })
  })
}

/** Stop recording one capture kind; its entries stay readable until the buffer is dropped. */
async function stopCapture(kind, params, signal) {
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  const capture = captureSessions.get(tabId)?.[kind]
  if (capture === undefined) {
    return withCaptureResultChars({
      tabId, captureAction: 'stop', capture: kind,
      captureActive: false, bufferAvailable: false, stopped: false, buffer: null, bufferId: null,
    })
  }
  const wasArmed = capture.armed === true
  capture.armed = false
  if (wasArmed) {
    try {
      await withDebugger(tabId, async target => {
        await CAPTURE_KINDS[kind].disable(target, tabId)
      })
    } catch (error) {
      // The debugger is gone and the session was already dropped; recording has
      // stopped either way. A cancellation still propagates.
      signal?.throwIfAborted()
    }
  }
  return withCaptureResultChars({
    tabId, captureAction: 'stop', capture: kind,
    captureActive: false, bufferAvailable: true, stopped: wasArmed,
    buffer: capture.buffer.status(), bufferId: capture.buffer.id,
  })
}

/** Report one capture kind's state for a tab without changing it. */
function captureStatus(kind, params) {
  const tabId = requireTabId(params.tabId)
  const capture = captureSessions.get(tabId)?.[kind]
  return withCaptureResultChars({
    tabId,
    captureAction: 'status',
    capture: kind,
    captureActive: capture?.armed === true,
    bufferAvailable: capture !== undefined,
    buffer: capture?.buffer.status() ?? null,
    bufferId: capture?.buffer.id ?? null,
  })
}

/**
 * Read the shared part of a capture list reply: range metadata, ids, and the
 * continuation index. `counts` carries the kind's count keys and payload field,
 * so the two kinds keep their own result keys without copying the continuation
 * arithmetic. A reset reply points the caller at the start of the current
 * buffer, not at its end, because the index it sent named a different buffer.
 */
function captureListReply({ tabId, kind, captureActive, bufferAvailable = true, read, matched, returned, counts }) {
  const last = returned[returned.length - 1]
  const reset = read.reset === true
  const result = {
    tabId,
    captureAction: 'list',
    capture: kind,
    captureActive,
    bufferAvailable,
    bufferReset: reset,
    bufferId: read.bufferId,
    bufferFirstIndex: read.firstIndex,
    bufferNextIndex: read.nextIndex,
    bufferDropped: read.dropped,
    ...counts,
    nextSinceIndex: reset ? 0 : last !== undefined ? last.index + 1 : read.nextIndex,
    hasMore: reset ? false : matched.length > returned.length,
  }
  if (read.skipped > 0) result.skipped = read.skipped
  return withCaptureResultChars(result)
}

/** The reply for a list read when the tab has no buffer of that kind. */
function emptyCaptureListReply(kind, tabId) {
  // Pass a synthetic empty read through the same builder, so the no-buffer
  // reply cannot drift from the normal one when a field is added.
  const read = {
    bufferId: null, firstIndex: 0, nextIndex: 0, dropped: 0, retainedCount: 0,
    entries: [], skipped: 0, reset: true,
  }
  const counts = kind === 'network'
    ? { requestCount: 0, bufferedRequestCount: 0, requests: [] }
    : { entryCount: 0, bufferedEntryCount: 0, entries: [] }
  return captureListReply({ tabId, kind, captureActive: false, bufferAvailable: false, read, matched: [], returned: [], counts })
}

/** Apply the list filters that are not URL or type filters. */
function filterBufferedRequests(requests, params) {
  let kept = requests
  if (params.method !== undefined) {
    const wanted = String(params.method).toUpperCase()
    kept = kept.filter(record => String(record.method ?? '').toUpperCase() === wanted)
  }
  if (params.failedOnly === true) kept = kept.filter(record => record.failed !== undefined)
  if (params.statusMin !== undefined || params.statusMax !== undefined) {
    kept = kept.filter(record => Number.isFinite(record.response?.status)
      && (params.statusMin === undefined || record.response.status >= params.statusMin)
      && (params.statusMax === undefined || record.response.status <= params.statusMax))
  }
  const filtered = filterNetworkRequests(kept, {
    urlIncludes: params.urlIncludes,
    resourceTypes: params.resourceTypes,
    omitHeaders: params.omitHeaders === true,
  })
  return { requests: filtered.requests, filteredOut: requests.length - filtered.requests.length }
}

/** Read the network capture history at or after sinceIndex. */
function listNetworkCapture(params, signal) {
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  const limit = requireCaptureLimit(params.limit, MAX_CAPTURE_REQUESTS)
  if (params.method !== undefined
    && (typeof params.method !== 'string' || params.method.trim() === '' || params.method.length > 100)) {
    throw new Error('method must be a non-empty HTTP method of at most 100 characters')
  }
  for (const [name, value] of [['statusMin', params.statusMin], ['statusMax', params.statusMax]]) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 100 || value > 599)) {
      throw new Error(name + ' must be an integer between 100 and 599')
    }
  }
  if (params.statusMin !== undefined && params.statusMax !== undefined && params.statusMin > params.statusMax) {
    throw new Error('statusMin must not be greater than statusMax')
  }
  if (typeof params.bufferId !== 'string' || params.bufferId.length < 1 || params.bufferId.length > 100) {
    throw new Error('list requires the bufferId the start or status result reported')
  }
  const network = captureSessions.get(tabId)?.network
  if (network === undefined) return emptyCaptureListReply('network', tabId)
  const read = network.buffer.read({ sinceIndex: params.sinceIndex, bufferId: params.bufferId })
  const filtered = filterBufferedRequests(read.entries, params)
  const returned = filtered.requests.slice(0, limit)
  return captureListReply({
    tabId,
    kind: 'network',
    captureActive: network.armed === true,
    read,
    matched: filtered.requests,
    returned,
    counts: {
      requestCount: returned.length,
      bufferedRequestCount: read.retainedCount,
      requests: returned,
      ...(filtered.filteredOut > 0 ? { requestsFilteredOut: filtered.filteredOut } : {}),
    },
  })
}

/** Read one network request, optionally fetching its bodies on explicit opt-in. */
async function getNetworkCapture(params, signal) {
  const tabId = requireTabId(params.tabId)
  const index = params.index
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('index must be a non-negative integer')
  if (typeof params.bufferId !== 'string' || params.bufferId.length < 1 || params.bufferId.length > 100) {
    throw new Error('get requires the bufferId the start or status result reported')
  }
  const maxBodyChars = params.maxBodyChars ?? 5_000
  if (!Number.isSafeInteger(maxBodyChars) || maxBodyChars < 1 || maxBodyChars > MAX_NETWORK_BODY_CHARS) {
    throw new Error('maxBodyChars must be an integer between 1 and ' + String(MAX_NETWORK_BODY_CHARS))
  }
  signal?.throwIfAborted()
  const network = captureSessions.get(tabId)?.network
  if (network === undefined) {
    return withCaptureResultChars({
      tabId, captureAction: 'get', capture: 'network',
      captureActive: false, bufferAvailable: false, bufferReset: true, bufferId: null,
      bufferFirstIndex: 0, bufferNextIndex: 0, index, found: false, evicted: false,
    })
  }
  const status = network.buffer.status()
  // The caller must name the buffer generation it read the index from. A
  // different id means a new start (or a lost buffer) replaced it, so that
  // index cannot address this buffer's record.
  if (params.bufferId !== status.bufferId) {
    return withCaptureResultChars({
      tabId, captureAction: 'get', capture: 'network',
      captureActive: network.armed === true,
      bufferAvailable: true,
      bufferReset: true,
      bufferId: status.bufferId,
      bufferFirstIndex: status.firstIndex,
      bufferNextIndex: status.nextIndex,
      index,
      found: false,
      evicted: false,
    })
  }
  const entry = network.buffer.getByIndex(index)
  if (entry === undefined) {
    // The two out-of-range sides are distinct: an index below the retained
    // range was evicted by the record cap, and one at or above nextIndex was
    // never assigned in this buffer (a stale index from a replaced buffer, or
    // a caller reading ahead of the capture).
    const evicted = index < status.firstIndex
    return withCaptureResultChars({
      tabId, captureAction: 'get', capture: 'network',
      captureActive: network.armed === true,
      bufferAvailable: true,
      bufferReset: index >= status.nextIndex,
      bufferId: status.bufferId,
      bufferFirstIndex: status.firstIndex,
      bufferNextIndex: status.nextIndex,
      index,
      found: false,
      evicted,
    })
  }
  if (params.includeBody === true) {
    await withDebugger(tabId, async target => {
      await attachCaptureBodies(target, entry.requestId, entry.record, maxBodyChars)
    })
  }
  return withCaptureResultChars({
    tabId,
    captureAction: 'get',
    capture: 'network',
    captureActive: network.armed === true,
    bufferAvailable: true,
    bufferReset: false,
    bufferId: status.bufferId,
    index,
    found: true,
    request: entry.record,
    bufferFirstIndex: status.firstIndex,
    bufferNextIndex: status.nextIndex,
  })
}

/** Read the console capture history at or after sinceIndex. */
function listConsoleCapture(params, signal) {
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  const limit = requireCaptureLimit(params.limit, MAX_CAPTURE_CONSOLE_ENTRIES)
  const levels = requireCaptureLevels(params.levels)
  if (typeof params.bufferId !== 'string' || params.bufferId.length < 1 || params.bufferId.length > 100) {
    throw new Error('list requires the bufferId the start or status result reported')
  }
  const consoleCapture = captureSessions.get(tabId)?.console
  if (consoleCapture === undefined) return emptyCaptureListReply('console', tabId)
  const read = consoleCapture.buffer.read({ sinceIndex: params.sinceIndex, bufferId: params.bufferId })
  const matched = levels === undefined
    ? read.entries
    : read.entries.filter(entry => levels.includes(String(entry.level ?? '').toLowerCase()))
  const returned = matched.slice(0, limit)
  return captureListReply({
    tabId,
    kind: 'console',
    captureActive: consoleCapture.armed === true,
    read,
    matched,
    returned,
    counts: {
      entryCount: returned.length,
      bufferedEntryCount: read.retainedCount,
      entries: returned,
      ...(matched.length !== read.entries.length ? { entriesFilteredOut: read.entries.length - matched.length } : {}),
    },
  })
}

/** Dispatch one dsh_browser_network call by its action. */
async function captureNetworkCommand(params, signal) {
  const action = params.action ?? 'window'
  if (action === 'window') return captureNetwork(params, signal)
  if (action === 'start') return startCapture('network', params, signal)
  if (action === 'stop') return stopCapture('network', params, signal)
  if (action === 'status') return captureStatus('network', params)
  if (action === 'list') return listNetworkCapture(params, signal)
  if (action === 'get') return getNetworkCapture(params, signal)
  throw new Error('The network capture action must be window, start, stop, status, list, or get')
}

/** Dispatch one dsh_browser_console call by its action. */
async function captureConsoleCommand(params, signal) {
  const action = params.action ?? 'window'
  if (action === 'window') return captureConsole(params, signal)
  if (action === 'start') return startCapture('console', params, signal)
  if (action === 'stop') return stopCapture('console', params, signal)
  if (action === 'status') return captureStatus('console', params)
  if (action === 'list') return listConsoleCapture(params, signal)
  throw new Error('The console capture action must be window, start, stop, status, or list')
}

async function captureNetwork(params, signal) {
  const tabId = requireTabId(params.tabId)
  signal?.throwIfAborted()
  const durationMs = params.durationMs ?? 3_000
  const includeResponseBodies = params.includeResponseBodies === true
  const includeSensitiveData = params.includeSensitiveData === true
  const maxBodyChars = params.maxBodyChars ?? 5_000
  const maxRequestBodyChars = params.maxRequestBodyChars ?? 5_000
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_NETWORK_CAPTURE_MS) {
    throw new Error('durationMs must be an integer between 0 and ' + String(MAX_NETWORK_CAPTURE_MS))
  }
  if (params.includeResponseBodies !== undefined && typeof params.includeResponseBodies !== 'boolean') {
    throw new Error('includeResponseBodies must be a boolean')
  }
  if (params.includeSensitiveData !== undefined && typeof params.includeSensitiveData !== 'boolean') {
    throw new Error('includeSensitiveData must be a boolean')
  }
  if (!Number.isSafeInteger(maxBodyChars) || maxBodyChars < 1 || maxBodyChars > MAX_NETWORK_BODY_CHARS) {
    throw new Error('maxBodyChars must be an integer between 1 and ' + String(MAX_NETWORK_BODY_CHARS))
  }
  if (!Number.isSafeInteger(maxRequestBodyChars) || maxRequestBodyChars < 1 || maxRequestBodyChars > MAX_NETWORK_BODY_CHARS) {
    throw new Error('maxRequestBodyChars must be an integer between 1 and ' + String(MAX_NETWORK_BODY_CHARS))
  }
  if (params.urlIncludes !== undefined) {
    if (!Array.isArray(params.urlIncludes) || params.urlIncludes.length < 1 || params.urlIncludes.length > 10) {
      throw new Error('urlIncludes must contain between 1 and 10 substrings')
    }
    for (const item of params.urlIncludes) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 1_000) {
        throw new Error('Each urlIncludes entry must be a non-empty string of at most 1000 characters')
      }
    }
  }
  if (params.resourceTypes !== undefined) {
    if (!Array.isArray(params.resourceTypes) || params.resourceTypes.length < 1 || params.resourceTypes.length > 20) {
      throw new Error('resourceTypes must contain between 1 and 20 resource types')
    }
    for (const item of params.resourceTypes) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 100) {
        throw new Error('Each resourceTypes entry must be a non-empty string of at most 100 characters')
      }
    }
  }
  if (params.omitHeaders !== undefined && typeof params.omitHeaders !== 'boolean') {
    throw new Error('omitHeaders must be a boolean')
  }

  let sequence
  if (params.steps !== undefined) {
    const settings = await getBehaviorSettings()
    sequence = normalizeSequenceCommand({
      tabId,
      steps: params.steps,
      interActionDelayMs: params.interActionDelayMs,
    }, settings.sequenceDelayMs)
  }

  const captureArmed = captureOwnsDomain(tabId, 'network')
  return withDebugger(tabId, async target => {
    const requests = new Map()
    let truncated = false
    let requestBodiesIncluded = 0
    let requestBodiesLimited = false
    const networkEventOptions = { includeSensitiveData, redactUrl: redactNetworkUrl, redactHeaders: redactNetworkHeaders }
    const onEvent = (source, method, eventParams = {}) => {
      if (source.tabId !== tabId) return
      if (method === 'Network.requestWillBeSent') {
        let request = requests.get(eventParams.requestId)
        if (request === undefined) {
          if (requests.size >= MAX_NETWORK_REQUESTS) {
            truncated = true
            return
          }
          request = createNetworkRecord()
          requests.set(eventParams.requestId, request)
        }
        applyNetworkEvent(request, method, eventParams, networkEventOptions)
        if (includeSensitiveData && typeof eventParams.request.postData === 'string') {
          if (requestBodiesIncluded < MAX_NETWORK_RESPONSE_BODIES) {
            request.requestBody = eventParams.request.postData.slice(0, maxRequestBodyChars)
            request.requestBodyTruncated = eventParams.request.postData.length > maxRequestBodyChars
            requestBodiesIncluded++
          } else {
            requestBodiesLimited = true
          }
        }
        return
      }
      const request = requests.get(eventParams.requestId)
      if (request === undefined) return
      applyNetworkEvent(request, method, eventParams, networkEventOptions)
    }

    chrome.debugger.onEvent.addListener(onEvent)
    try {
      // A started capture already owns the Network domain; disabling it in this
      // call's finally would silently end that capture.
      if (!captureArmed) await enableNetworkCapture(target)
      const captureStartedAt = Date.now()
      let sequenceResult
      if (sequence !== undefined) {
        sequenceResult = await executeBrowserOperationNow('page.sequence', {
          tabId,
          steps: sequence.steps,
          interActionDelayMs: sequence.interActionDelayMs,
        }, signal)
      }
      if (durationMs > 0) await delay(durationMs, signal ?? new AbortController().signal)

      const bodyRecords = includeResponseBodies
        ? [...requests.entries()].filter(([, item]) => item.finished
          && item.encodedDataLength <= MAX_NETWORK_RESPONSE_BODY_BYTES
          && isTextNetworkMime(item.response?.mimeType))
          .slice(0, MAX_NETWORK_RESPONSE_BODIES)
        : []
      const eligibleResponseBodyCount = includeResponseBodies
        ? [...requests.values()].filter(item => item.finished
          && isTextNetworkMime(item.response?.mimeType)).length
        : 0
      const largeResponseBodiesSkipped = includeResponseBodies
        ? [...requests.values()].filter(item => item.finished
          && item.encodedDataLength > MAX_NETWORK_RESPONSE_BODY_BYTES
          && isTextNetworkMime(item.response?.mimeType)).length
        : 0
      if (includeSensitiveData) {
        const eligibleRequestBodyRecords = [...requests.entries()].filter(([, item]) => item.hasPostData && item.requestBody === undefined)
        const remainingRequestBodySlots = Math.max(0, MAX_NETWORK_RESPONSE_BODIES - requestBodiesIncluded)
        if (eligibleRequestBodyRecords.length > remainingRequestBodySlots) requestBodiesLimited = true
        const requestBodyRecords = eligibleRequestBodyRecords.slice(0, remainingRequestBodySlots)
        for (const [requestId, request] of requestBodyRecords) {
          signal?.throwIfAborted()
          try {
            const body = await debuggerCommand(target, 'Network.getRequestPostData', { requestId })
            const text = String(body.postData ?? '')
            request.requestBody = text.slice(0, maxRequestBodyChars)
            request.requestBodyTruncated = text.length > maxRequestBodyChars
            requestBodiesIncluded++
          } catch {
            request.requestBodyUnavailable = true
          }
        }
      }
      for (const [requestId, request] of bodyRecords) {
        signal?.throwIfAborted()
        try {
          const body = await debuggerCommand(target, 'Network.getResponseBody', { requestId })
          const text = body.base64Encoded === true ? decodeBase64Utf8(body.body) : String(body.body ?? '')
          request.responseBody = text.slice(0, maxBodyChars)
          request.responseBodyTruncated = text.length > maxBodyChars
        } catch {
          request.responseBodyUnavailable = true
        }
      }

      let cookies
      let cookieCount
      if (includeSensitiveData) {
        const cookieUrls = [...new Set([...requests.values()].map(item => item.url)
          .filter(url => typeof url === 'string' && /^https?:/i.test(url)))].slice(0, 50)
        if (cookieUrls.length > 0) {
          try {
            const cookieResult = await debuggerCommand(target, 'Network.getCookies', { urls: cookieUrls })
            const allCookies = Array.isArray(cookieResult.cookies) ? cookieResult.cookies : []
            cookieCount = allCookies.length
            cookies = allCookies.slice(0, MAX_NETWORK_COOKIES).map(cookie => ({
              name: cookie.name,
              value: String(cookie.value ?? '').slice(0, 4_096),
              valueTruncated: String(cookie.value ?? '').length > 4_096,
              domain: cookie.domain,
              path: cookie.path,
              expires: cookie.expires,
              httpOnly: cookie.httpOnly,
              secure: cookie.secure,
              sameSite: cookie.sameSite,
              sourceScheme: cookie.sourceScheme,
              partitionKey: cookie.partitionKey,
            }))
          } catch {
            cookies = []
            cookieCount = 0
          }
        } else {
          cookies = []
          cookieCount = 0
        }
      }

      const capturedRequests = [...requests.values()].map(({ finished, ...request }) => request)
      const filtered = filterNetworkRequests(capturedRequests, {
        urlIncludes: params.urlIncludes,
        resourceTypes: params.resourceTypes,
        omitHeaders: params.omitHeaders === true,
      })
      const result = {
        tabId,
        captureAction: 'window',
        capturedMs: Date.now() - captureStartedAt,
        sensitiveDataIncluded: includeSensitiveData,
        requestCount: filtered.requests.length,
        totalRequestCount: capturedRequests.length,
        truncated,
        requests: filtered.requests,
      }
      if (filtered.filteredOut > 0) result.requestsFilteredOut = filtered.filteredOut
      if (cookies !== undefined) {
        result.cookies = cookies
        result.cookieCount = cookieCount
        if (cookieCount > cookies.length) result.cookiesTruncated = true
      }
      if (sequenceResult !== undefined) result.sequenceResult = sequenceResult
      if (eligibleResponseBodyCount > MAX_NETWORK_RESPONSE_BODIES) {
        result.responseBodiesLimited = MAX_NETWORK_RESPONSE_BODIES
      }
      if (largeResponseBodiesSkipped > 0) result.responseBodiesSkippedLarge = largeResponseBodiesSkipped
      if (requestBodiesLimited) result.requestBodiesLimited = MAX_NETWORK_RESPONSE_BODIES
      result.resultChars = JSON.stringify(result).length
      return result
    } finally {
      chrome.debugger.onEvent.removeListener(onEvent)
      // A started capture keeps the domain enabled so its buffer keeps recording.
      if (!captureArmed) await debuggerCommand(target, 'Network.disable').catch(() => {})
    }
  })
}

/**
 * Injected into the clicked tab's main world before the click: record the blob
 * URLs the page creates, the download links its own scripts click, and the
 * bodies of the files it fetches with fetch/XHR. State lives on a window global
 * so a later isolated-world call can read it; the originals are kept so the
 * finally can restore every wrapper. A page navigation discards the state and
 * the wrappers with the old document, which is why the tool reports
 * navigated: true and a second call is the retry.
 */
function installCaptureDownloadSpy(accept, rejectPolicy) {
  const KEY = '__dshCaptureDownloadSpy'
  const MAX_RECORDS = 20
  const MAX_RESPONSES = 8
  const MAX_RESPONSE_BYTES = 10 * 1024 * 1024
  // The debugger source budgets 20 MB for response bodies; keep the page copy
  // under the same budget so one click cannot pin 8 x 10 MB in the tab.
  const MAX_RECORDED_RESPONSE_BYTES = 20 * 1024 * 1024
  const acceptList = Array.isArray(accept) ? accept : []
  // A type the caller asked for explicitly is kept, as matchesAccept does.
  const acceptedByMime = mime => acceptList.some(entry => {
    const value = String(entry ?? '').trim().toLowerCase()
    if (!value.includes('/')) return false
    return mime !== '' && mime.startsWith(value.split(';')[0])
  })
  // The page world cannot import download-capture.js, so the shipped rejection
  // policy is injected as data instead of being copied here and drifting.
  const rejectedTypes = Array.isArray(rejectPolicy?.types) ? rejectPolicy.types : []
  const rejectedSuffixes = Array.isArray(rejectPolicy?.suffixes) ? rejectPolicy.suffixes : []
  const rejectedMime = mime => {
    if (mime === '' || acceptedByMime(mime)) return false
    return rejectedTypes.includes(mime) || rejectedSuffixes.some(suffix => mime.endsWith(suffix))
  }
  // A declared Content-Length, when the response names one.
  const declaredBytes = value => {
    if (typeof value !== 'string' || value.trim() === '') return undefined
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  const previous = globalThis[KEY]
  if (previous !== undefined && previous.active === true) {
    try { URL.createObjectURL = previous.originalCreateObjectURL } catch {}
    try { HTMLAnchorElement.prototype.click = previous.originalAnchorClick } catch {}
    try { globalThis.fetch = previous.originalFetch } catch {}
    try {
      if (globalThis.XMLHttpRequest !== undefined) globalThis.XMLHttpRequest.prototype.send = previous.originalXhrSend
    } catch {}
  }
  const state = {
    active: true,
    blobs: [],
    anchors: [],
    responses: [],
    recordedResponseBytes: 0,
    installedAt: Date.now(),
    originalCreateObjectURL: URL.createObjectURL,
    originalAnchorClick: HTMLAnchorElement.prototype.click,
    originalFetch: globalThis.fetch,
    originalXhrSend: globalThis.XMLHttpRequest?.prototype?.send,
  }
  // A response body the page fetched itself. The bytes stay in the page until
  // the extension asks for the one file it selected; only file-like types are
  // kept, so a page's JSON/XHR chatter never costs memory. The debugger's
  // Network source misses document-fetch responses in practice, so this page
  // path is what captures an invoice the page fetched with fetch/XHR.
  const recordResponse = (url, type, buffer) => {
    try {
      if (state.responses.length >= MAX_RESPONSES) return
      if (!(buffer instanceof ArrayBuffer)) return
      const size = buffer.byteLength
      if (size === 0 || size > MAX_RESPONSE_BYTES) return
      if (state.recordedResponseBytes + size > MAX_RECORDED_RESPONSE_BYTES) return
      const mime = String(type ?? '').split(';')[0].trim().toLowerCase()
      if (rejectedMime(mime)) return
      const text = String(url ?? '')
      if (text === '' || text.startsWith('blob:')) return
      state.responses.push({ url: text, type: String(type ?? ''), size, buffer, at: Date.now() })
      state.recordedResponseBytes += size
    } catch {
      // Recording is best-effort; the page's request still runs.
    }
  }
  URL.createObjectURL = function createObjectURL(object) {
    const url = state.originalCreateObjectURL.call(URL, object)
    try {
      if (object instanceof Blob && state.blobs.length < MAX_RECORDS) {
        state.blobs.push({
          url: String(url),
          type: String(object.type ?? ''),
          size: Number(object.size) || 0,
          at: Date.now(),
        })
      }
    } catch {
      // Recording is best-effort; the blob URL itself is still returned.
    }
    return url
  }
  HTMLAnchorElement.prototype.click = function click() {
    try {
      if (state.anchors.length < MAX_RECORDS && this.hasAttribute('download')) {
        state.anchors.push({
          href: String(this.href ?? ''),
          download: String(this.getAttribute('download') ?? ''),
          at: Date.now(),
        })
      }
    } catch {
      // Recording is best-effort; the page's click still runs.
    }
    return state.originalAnchorClick.call(this)
  }
  if (typeof state.originalFetch === 'function') {
    globalThis.fetch = function captureDownloadFetch(...args) {
      const result = state.originalFetch.apply(this, args)
      try {
        result.then(response => {
          try {
            if (!response || response.ok === false || response.type === 'opaque' || response.type === 'opaqueredirect') return
            const headers = response.headers
            const type = typeof headers?.get === 'function' ? headers.get('content-type') : ''
            // Decide from the declared length and the current budget before
            // cloning: a body that cannot be recorded must not be copied into
            // the page's heap first, and a request made once the budget is spent
            // must not cost a transient copy either.
            const declared = declaredBytes(typeof headers?.get === 'function' ? headers.get('content-length') : undefined)
            if (declared !== undefined && (declared === 0 || declared > MAX_RESPONSE_BYTES)) return
            if (state.responses.length >= MAX_RESPONSES) return
            if (state.recordedResponseBytes >= MAX_RECORDED_RESPONSE_BYTES) return
            if (declared !== undefined && state.recordedResponseBytes + declared > MAX_RECORDED_RESPONSE_BYTES) return
            response.clone().arrayBuffer()
              .then(buffer => recordResponse(response.url, type, buffer))
              .catch(() => {})
          } catch {
            // A streamed or opaque response cannot be cloned; the page still gets it.
          }
        }).catch(() => {})
      } catch {
        // The request still runs; only the recording is skipped.
      }
      return result
    }
  }
  if (typeof state.originalXhrSend === 'function') {
    globalThis.XMLHttpRequest.prototype.send = function captureDownloadXhrSend(...args) {
      try {
        this.addEventListener('load', () => {
          try {
            const url = this.responseURL
            const type = this.getResponseHeader('content-type') ?? ''
            // Skip an oversized or already-budgeted body before copying it.
            const declared = declaredBytes(this.getResponseHeader('content-length'))
            if (declared !== undefined && (declared === 0 || declared > MAX_RESPONSE_BYTES)) return
            if (state.responses.length >= MAX_RESPONSES || state.recordedResponseBytes >= MAX_RECORDED_RESPONSE_BYTES) return
            const response = this.response
            if (response instanceof Blob) {
              if (response.size === 0 || response.size > MAX_RESPONSE_BYTES) return
              response.arrayBuffer()
                .then(buffer => recordResponse(url, type || response.type, buffer))
                .catch(() => {})
            } else if (response instanceof ArrayBuffer) {
              if (response.byteLength === 0 || response.byteLength > MAX_RESPONSE_BYTES) return
              recordResponse(url, type, response.slice(0))
            } else if (typeof response === 'string') {
              const encoded = new TextEncoder().encode(response)
              if (encoded.byteLength === 0 || encoded.byteLength > MAX_RESPONSE_BYTES) return
              recordResponse(url, type, encoded.buffer)
            }
          } catch {
            // A response type we cannot read is skipped; the page still gets it.
          }
        }, { once: true })
      } catch {
        // The request still runs; only the recording is skipped.
      }
      return state.originalXhrSend.apply(this, args)
    }
  }
  globalThis[KEY] = state
  return { installed: true }
}

/** Injected into the clicked tab: read the capture spy's recorded blobs, anchors, and fetches. */
function readCaptureDownloadSpy() {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined || state.active !== true) return { active: false, blobs: [], anchors: [], responses: [] }
  return {
    active: true,
    blobs: state.blobs.map(record => ({ url: record.url, type: record.type, size: record.size, at: record.at })),
    anchors: state.anchors.map(record => ({ href: record.href, download: record.download, at: record.at })),
    responses: state.responses.map(record => ({ url: record.url, type: record.type, size: record.size, at: record.at })),
  }
}

/** Injected into the clicked tab: the bytes of one page-fetched response the capture accepted. */
function readCaptureDownloadResponseBytes(url) {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined || state.active !== true || typeof url !== 'string') return { error: 'unavailable' }
  const record = Array.isArray(state.responses) ? state.responses.find(item => item.url === url) : undefined
  if (record === undefined || !(record.buffer instanceof ArrayBuffer)) return { error: 'unavailable' }
  const bytes = new Uint8Array(record.buffer)
  // Injected page functions cannot call the service worker's encodeBase64Bytes,
  // so this encodes in place; keep the two loops in sync.
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return { base64: btoa(binary), bytes: bytes.length, contentType: typeof record.type === 'string' ? record.type : '' }
}

/** Injected into the clicked tab: restore every wrapper the spy replaced. */
function uninstallCaptureDownloadSpy() {
  const state = globalThis.__dshCaptureDownloadSpy
  if (state === undefined) return { removed: false }
  try { URL.createObjectURL = state.originalCreateObjectURL } catch {}
  try { HTMLAnchorElement.prototype.click = state.originalAnchorClick } catch {}
  try { if (typeof state.originalFetch === 'function') globalThis.fetch = state.originalFetch } catch {}
  try {
    if (typeof state.originalXhrSend === 'function') globalThis.XMLHttpRequest.prototype.send = state.originalXhrSend
  } catch {}
  state.active = false
  delete globalThis.__dshCaptureDownloadSpy
  return { removed: true }
}

/** Base64-encode bytes without spreading a large array into String.fromCharCode. */
function encodeBase64Bytes(bytes) {
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return btoa(binary)
}

/** Number of bytes a base64 string decodes to, without decoding it. */
function base64ByteLength(value) {
  const text = String(value ?? '').replace(/=+$/u, '')
  if (text === '') return 0
  return Math.floor(text.length * 3 / 4)
}

/** Validate an accept list sent by the plugin, defensively. */
function requireCaptureAccept(value) {
  if (value === undefined) return undefined
  return requireAcceptList(value)
}

/** A URL a capture may hand back: http(s), or a blob: URL minted by an http(s) page. */
function captureCandidateUrl(value) {
  if (typeof value !== 'string' || value === '') return undefined
  let url
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    if (url.username !== '' || url.password !== '') return undefined
    return url.href
  }
  if (url.protocol !== 'blob:') return undefined
  let inner
  try { inner = new URL(url.pathname) } catch { return undefined }
  if (inner.protocol !== 'http:' && inner.protocol !== 'https:') return undefined
  if (inner.username !== '' || inner.password !== '') return undefined
  return url.href
}

/** Origin of an http(s) or blob: URL, for the model; never the URL itself. */
function captureSourceOrigin(value) {
  if (typeof value !== 'string' || value === '') return ''
  try {
    const url = new URL(value)
    if (url.protocol === 'blob:') {
      try { return new URL(url.pathname).origin } catch { return '' }
    }
    return url.origin
  } catch {
    return ''
  }
}

/** The Content-Type a network response declared, from its headers or CDP's sniffed mimeType. */
function networkResponseContentType(response) {
  const headers = isRecord(response?.headers) ? response.headers : {}
  const header = headers['content-type'] ?? headers['Content-Type']
  if (typeof header === 'string' && header !== '') return header
  return String(response?.mimeType ?? '')
}

/** The Content-Disposition a network response declared, for the file name. */
function networkResponseDisposition(response) {
  const headers = isRecord(response?.headers) ? response.headers : {}
  const header = headers['content-disposition'] ?? headers['Content-Disposition']
  return typeof header === 'string' ? header : ''
}

/** The file name a Content-Disposition header proposes, if it names one. */
function captureDispositionFileName(value) {
  if (typeof value !== 'string' || value === '') return undefined
  // RFC 5987: filename*=charset'language'percent-encoded-name. The charset and
  // language may be empty, and the escapes must be decoded before use. A
  // filename* that yields nothing falls back to the plain filename parameter.
  const extended = /filename\*\s*=\s*([^;']*)'([^']*)'([^;\r\n]*)/iu.exec(value)
  if (extended !== null) {
    const charset = extended[1].trim().toLowerCase()
    let encoded = extended[3].trim()
    if (encoded.length >= 2 && ((encoded.startsWith('"') && encoded.endsWith('"'))
      || (encoded.startsWith("'") && encoded.endsWith("'")))) encoded = encoded.slice(1, -1)
    if (encoded !== '') {
      let decoded = encoded
      if (charset === '' || charset === 'utf-8' || charset === 'utf8' || charset === 'iso-8859-1') {
        try { decoded = decodeURIComponent(encoded) } catch { decoded = encoded }
      }
      const name = captureSuggestedFileName(decoded)
      if (name !== undefined) return name
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;\r\n]+))/iu.exec(value)
  const raw = (plain?.[1] ?? plain?.[2] ?? '').trim()
  return captureSuggestedFileName(raw)
}

/**
 * Whether a Chrome download is confirmed to come from this capture's click.
 * Chrome's DownloadItem has no originating tab, and a same-origin referrer can
 * belong to any tab on that site, so neither is used. The debugger session of
 * the clicked tab is the primary proof: Page.downloadWillBegin names the URL of
 * a download that tab started, and Page.windowOpen the URL of a popup it opened
 * (whose document may download itself). The other accepted proof is a download
 * that provably holds the saved file: a blob: URL named by the page spy's own
 * blob record at exactly that URL, whose bytes equal the chosen file, checked
 * after the file is chosen (see claimProvenPageBlobDownloads). A matching URL or
 * byte count alone is never proof, and everything else is left alone.
 */
function captureOwnsDownload(state, item) {
  // Chrome's DownloadItem has no tab, so even a download a confirmed popup
  // starts is matched through a URL claim: the clicked tab's own download
  // (downloadWillBegin), or the popup's document URL (windowOpen).
  return takeCaptureClaim(state.downloadClaims, [item?.url, item?.finalUrl])
    || takeCaptureClaim(state.windowOpenClaims, [item?.url, item?.finalUrl])
}

/**
 * Whether a tab is confirmed to be a popup this capture's click opened.
 *
 * `openerTabId` alone proves nothing: a Cmd/middle-click on a link, the
 * Downloads bubble, or another extension all open a tab with the clicked tab as
 * its opener without the page being asked. Only a Page.windowOpen URL the
 * clicked tab's own debugger session reported, and that the tab actually shows,
 * confirms a tab (that event also fires for noopener and target=_blank popups).
 * A blank tab is never confirmed on its opener or on arrival order: if the event
 * precedes the tab, its claim waits for the tab update that loads the URL.
 * A popup Chrome reports no URL for (window.open('') then navigating) is
 * therefore not followed: its download stays in Downloads, never a closed tab.
 * Takes that claim when matched.
 */
function captureOwnsTab(state, tab) {
  return takeCaptureClaim(state.windowOpenClaims, [tab?.pendingUrl, tab?.url])
}

/**
 * Whether one just-reported Page.windowOpen URL is the URL of an unconfirmed
 * tab. Only an exact URL match counts, so an unrelated tab that happens to have
 * the clicked tab as its opener can never consume the claim.
 */
function captureTabHasClaim(state, tab, url) {
  const key = captureClaimKey(url)
  if (key === undefined) return false
  if (![tab?.pendingUrl, tab?.url].some(value => captureClaimKey(value) === key)) return false
  return takeCaptureClaim(state.windowOpenClaims, [url])
}

/** The popup URL a window-open claim matched for this tab, if it was one. */
function capturePopupUrl(tab) {
  return [tab?.pendingUrl, tab?.url].find(value => {
    const key = captureClaimKey(value)
    // about:blank names no document, so it must not become a claim or candidate.
    return key !== undefined && !/^about:/iu.test(key)
  })
}

/** Whether an already-owned download of the chosen URL has the chosen byte count. */
function captureOwnsChosenBytes(state, chosen) {
  if (!Number.isSafeInteger(chosen?.bytes) || chosen.bytes <= 0) return false
  const key = captureClaimKey(chosen?.url)
  if (key === undefined) return false
  return [...state.ownedDownloads.values()]
    .some(entry => entry.bytes === chosen.bytes && entry.urls.includes(key))
}

/**
 * Consume one claim for any of `urls`. Each Page.downloadWillBegin or
 * Page.windowOpen event of the clicked tab is one claim, so it confirms one
 * download or tab: a second tab that downloads or opens the same URL at the
 * same time finds no claim left and is left alone.
 */
function takeCaptureClaim(claims, urls) {
  for (const value of urls) {
    const url = captureClaimKey(value)
    const count = url === undefined ? 0 : claims.get(url) ?? 0
    if (count <= 0) continue
    if (count === 1) claims.delete(url)
    else claims.set(url, count - 1)
    return true
  }
  return false
}

function addCaptureClaim(claims, value) {
  const url = captureClaimKey(value)
  if (url !== undefined) claims.set(url, (claims.get(url) ?? 0) + 1)
}

/** One normalized form for every URL the capture compares. */
function captureClaimKey(value) {
  if (typeof value !== 'string' || value === '') return undefined
  try { return new URL(value).href } catch { return undefined }
}

/** A file name Chrome proposed for a download, stripped to its last segment. */
function captureSuggestedFileName(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const base = value.split(/[\\/]/u).pop() ?? ''
  const name = base.trim().slice(0, 200).trim()
  return name === '' ? undefined : name
}

/**
 * Remove one Chrome download whose file the workspace already holds.
 *
 * A download still running is cancelled. One that already finished cannot be
 * cancelled: erasing its entry drops it from Chrome's list but leaves the file
 * in the Downloads folder, so its file is deleted instead. Returns true only
 * when the copy is gone; a locked or already-moved file keeps its entry, so the
 * caller counts it as left rather than reporting a cleanup that did not happen.
 */
async function discardChromeDownload(id) {
  let state
  try {
    const [item] = await chrome.downloads.search({ id })
    state = item?.state
  } catch {
    return false
  }
  // Removing the file (or cancelling the transfer) is what the workspace needs;
  // erasing the now-dead list entry is cosmetic, so a failed erase must not turn
  // a removed copy into a reported leftover.
  if (state === 'complete') {
    try { await chrome.downloads.removeFile(id) } catch { return false }
  } else {
    try { await chrome.downloads.cancel(id) } catch { return false }
  }
  try { await chrome.downloads.erase({ id }) } catch {}
  return true
}

/** Let Chrome finish a download the capture paused but did not replace. */
async function resumeChromeDownload(id) {
  try { await chrome.downloads.resume(id) } catch {}
}

/** Close one tab the captured click opened. */
async function closeCaptureDownloadTab(tabId) {
  try { await chrome.tabs.remove(tabId) } catch {}
}

/** Record one capture candidate, keeping the bounded list. */
function recordCaptureDownloadCandidate(state, candidate) {
  // One budget for every captured file, so a page that keeps building blobs
  // cannot pin an unbounded amount of memory in the service worker.
  const bytes = Number.isSafeInteger(candidate?.bytes) && candidate.bytes > 0 ? candidate.bytes : 0
  if (bytes > 0) {
    if (state.capturedBytes + bytes > MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES) return
    state.capturedBytes += bytes
  }
  if (state.candidates.length < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.candidates.push(candidate)
}

/**
 * Build the capture state and its four Chrome event listeners (downloads,
 * tab creation, tab updates, and the debugger's own events). Sources are armed
 * before the click: a download the clicked tab confirms it started is paused,
 * not cancelled, and settled only after the plugin reports the save; tabs the
 * click confirms are remembered so their URL can be read and the tab closed;
 * network responses with a file type are kept for a body read when they finish.
 */
function createCaptureDownloadState({ tabId, accept }) {
  const state = {
    captureId: crypto.randomUUID(),
    tabId,
    accept,
    candidates: [],
    navigated: false,
    spyInstalled: false,
    lastSpyReadAt: 0,
    seenUrls: new Set(),
    // Popups confirmed to be this click's, by the URL Page.windowOpen reported.
    openedTabs: new Map(),
    // Tabs created during the capture that are not confirmed yet: never read,
    // closed, or used for attribution unless a confirmation arrives.
    unconfirmedTabs: new Map(),
    // URLs the clicked tab's debugger session reported for its own downloads
    // and popups. Together with the identity proof in
    // claimProvenPageBlobDownloads, these are the only ownership proofs the
    // capture accepts; see captureOwnsDownload.
    downloadClaims: new Map(),
    windowOpenClaims: new Map(),
    // Downloads the accept list rejected: a file was produced and left to
    // Chrome, so a timeout can say so instead of claiming nothing appeared.
    rejectedDownloads: 0,
    // Downloads left to Chrome because the plugin would refuse the size.
    oversizedDownloads: 0,
    // Downloads created while armed, kept untouched until confirmed.
    unconfirmedDownloads: new Map(),
    // Confirmed blob: downloads whose Chrome naming failed the accept list, kept
    // for the post-choice identity proof: the copy may be the saved file itself.
    blobClaimCandidates: new Map(),
    // Confirmed downloads the capture paused: id -> { urls }. They are only
    // cancelled after the plugin confirms the workspace save.
    ownedDownloads: new Map(),
    pendingPauses: new Set(),
    // URLs of downloads the clicked tab itself started (as opposed to a popup).
    clickDownloadUrls: new Set(),
    // Document URLs of popups the click confirmed, whose download is the file.
    popupDownloadUrls: new Set(),
    responseRequests: new Map(),
    responseBodies: 0,
    networkBytes: 0,
    // Every captured candidate's bytes, whatever its source.
    capturedBytes: 0,
    pendingBodies: new Set(),
    target: undefined,
  }
  state.onDownloadCreated = item => {
    try {
      if (!isRecord(item) || !Number.isSafeInteger(item.id)) return
      if (captureOwnsDownload(state, item)) claimCaptureDownload(state, item)
      else if (state.unconfirmedDownloads.size < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.unconfirmedDownloads.set(item.id, item)
    } catch {
      // A malformed download item must not break the capture window.
    }
  }
  state.onTabCreated = tab => {
    try {
      if (!isRecord(tab) || !Number.isSafeInteger(tab.id) || tab.id === state.tabId) return
      if (captureOwnsTab(state, tab)) {
        // Keep the claim: the popup's own document may be downloaded after the
        // tab is confirmed, and confirmCaptureTab re-arms it for that download.
        confirmCaptureTab(state, tab.id, capturePopupUrl(tab))
        return
      }
      // No URL match: this is the user's tab (or a tab whose Page.windowOpen
      // claim has not arrived yet). It is never read or closed; a later tab
      // update that loads the claimed URL confirms it instead.
      if (state.unconfirmedTabs.size < MAX_CAPTURE_DOWNLOAD_CANDIDATES) state.unconfirmedTabs.set(tab.id, tab)
    } catch {
      // Ignore a tab event that cannot be read.
    }
  }
  // A popup can navigate and close faster than the poll loop; record its URL
  // from the tab update while the tab is still there.
  state.onTabUpdated = (updatedTabId, changeInfo, tab) => {
    try {
      if (!Number.isSafeInteger(updatedTabId) || updatedTabId === state.tabId) return
      if (state.unconfirmedTabs.has(updatedTabId)) {
        const candidate = { ...state.unconfirmedTabs.get(updatedTabId), ...tab, url: changeInfo?.url ?? tab?.url }
        if (!captureOwnsTab(state, candidate)) return
        confirmCaptureTab(state, updatedTabId, capturePopupUrl(candidate))
      }
      if (!state.openedTabs.has(updatedTabId) || state.openedTabs.get(updatedTabId) !== undefined) return
      const url = captureCandidateUrl(changeInfo?.url)
        ?? captureCandidateUrl(tab?.url)
        ?? captureCandidateUrl(tab?.pendingUrl)
      if (url === undefined) return
      state.openedTabs.set(updatedTabId, { url })
      recordCaptureDownloadCandidate(state, {
        source: 'url',
        via: 'window-open',
        url,
        contentType: '',
        observedAt: Date.now(),
      })
    } catch {
      // Ignore a tab update that cannot be read.
    }
  }
  state.onDebuggerEvent = (source, method, eventParams = {}) => {
    try {
      if (source?.tabId !== state.tabId || source.sessionId !== undefined) return
      if (method === 'Page.downloadWillBegin') {
        // The clicked tab itself started this download: confirm it, whether
        // Chrome's downloads.onCreated arrived before or after this event.
        if (typeof eventParams.url !== 'string' || eventParams.url === '') return
        addCaptureClaim(state.downloadClaims, eventParams.url)
        state.clickDownloadUrls.add(captureClaimKey(eventParams.url))
        confirmCaptureDownloads(state)
        return
      }
      if (method === 'Page.windowOpen') {
        if (typeof eventParams.url !== 'string' || eventParams.url === '') return
        addCaptureClaim(state.windowOpenClaims, eventParams.url)
        // The claim confirms one popup tab, or the download its document starts
        // when Chrome reports that first. Only this event confirms a tab: the
        // opener alone is what a user's Cmd/middle-click also produces.
        for (const [tabId, tab] of [...state.unconfirmedTabs]) {
          if (!captureTabHasClaim(state, tab, eventParams.url)) continue
          confirmCaptureTab(state, tabId, eventParams.url)
          return
        }
        // No tab shows this URL yet. The claim stays armed for the tab that
        // loads it (or for the document download at that URL); it is never
        // paired with a tab by opener or arrival order.
        confirmCaptureDownloads(state)
        return
      }
      if (method === 'Page.frameNavigated') {
        if (eventParams.frame?.parentId === undefined) state.navigated = true
        return
      }
      if (method === 'Page.loadEventFired') {
        state.navigated = true
        return
      }
      if (method === 'Network.responseReceived') {
        const requestId = eventParams.requestId
        if (typeof requestId !== 'string' || state.responseRequests.has(requestId)) return
        if (state.responseRequests.size >= MAX_CAPTURE_DOWNLOAD_CANDIDATES) return
        const response = isRecord(eventParams.response) ? eventParams.response : {}
        const url = captureCandidateUrl(response.url)
        if (url === undefined) return
        const contentType = networkResponseContentType(response)
        const contentDisposition = networkResponseDisposition(response)
        // An extension entry must be matched against the name the response
        // declares, since an endpoint URL often has none. The same name is kept
        // on the record: selection re-applies matchesAccept, so a response that
        // passed this gate without it could never be chosen and would only spend
        // the capture's body budget.
        const suggestedFileName = captureDispositionFileName(contentDisposition)
        if (!matchesAccept({
          contentType,
          url,
          ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
        }, state.accept)) return
        state.responseRequests.set(requestId, {
          requestId,
          url,
          status: Number(response.status) || 0,
          resourceType: String(eventParams.type ?? ''),
          contentType,
          contentDisposition,
          ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
          encodedDataLength: 0,
          observedAt: Date.now(),
        })
        return
      }
      if (method === 'Network.loadingFinished') {
        const record = state.responseRequests.get(eventParams.requestId)
        if (record === undefined) return
        record.encodedDataLength = Number(eventParams.encodedDataLength) || 0
        state.responseRequests.delete(record.requestId)
        const promise = loadCaptureDownloadResponseBody(state, record)
        state.pendingBodies.add(promise)
        void promise.finally(() => state.pendingBodies.delete(promise))
      }
    } catch {
      // Debugger events are best-effort; one malformed event must not break the capture.
    }
  }
  return state
}

/** Re-check the downloads seen so far against newly confirmed URLs. */
function confirmCaptureDownloads(state) {
  for (const [id, item] of [...state.unconfirmedDownloads]) {
    if (!captureOwnsDownload(state, item)) continue
    state.unconfirmedDownloads.delete(id)
    claimCaptureDownload(state, item)
  }
}

/** Whether one value is a blob: URL the page-blob proof could match. */
function isPageBlobKey(key) {
  return typeof key === 'string' && /^blob:/iu.test(key)
}

/** Every download still waiting for the page-blob identity proof. */
function pageBlobPendingItems(state) {
  return [
    ...[...state.unconfirmedDownloads].map(([id, item]) => ({ id, item, deferred: false })),
    ...[...state.blobClaimCandidates].map(([id, item]) => ({ id, item, deferred: true })),
  ]
}

/** Whether the post-choice proof can run and still has an item to check. */
function hasPendingPageBlob(state, chosen) {
  if (typeof chosen?.base64 !== 'string') return false
  return pageBlobPendingItems(state).some(({ item }) =>
    [item?.url, item?.finalUrl].map(captureClaimKey).some(isPageBlobKey))
}

/**
 * Own an unconfirmed download only when it provably holds the chosen file.
 *
 * Chrome does not always report Page.downloadWillBegin for a blob: download a
 * page starts from its own anchor, so the copy can stay untracked. Ownership is
 * proven by byte identity, never by URL similarity or byte count: the download
 * URL must be a blob: URL and the page blob record the spy saw at exactly that
 * URL must hold bytes equal to the chosen file. Only that page-blob record can
 * prove identity; a network response record at the same URL is not the page's
 * blob and never authorizes a claim. A blob URL's content is immutable, so the bytes the
 * page spy fetched from it are the bytes the download holds. A same-length
 * different file, an http: URL (a one-time URL can return other bytes), and a
 * download no page blob matches are all left untouched.
 *
 * The accept list chose which file to save, not which duplicate to clean: this
 * copy is the saved file itself, so it is owned even when Chrome names it with a
 * type or extension the accept list would reject. Otherwise a proven duplicate
 * would silently keep running and never be reported.
 */

function claimProvenPageBlobDownloads(state, chosen) {
  const items = pageBlobPendingItems(state)
  if (items.length === 0) return
  const chosenBytes = typeof chosen?.base64 === 'string' ? chosen.base64 : undefined
  if (chosenBytes === undefined) return
  for (const { id, item, deferred } of items) {
    const keys = [item.url, item.finalUrl].map(captureClaimKey).filter(isPageBlobKey)
    if (keys.length === 0) continue
    const proven = keys.some(key => state.candidates.some(candidate =>
      candidate.via === 'blob-anchor'
      && captureClaimKey(candidate?.url) === key
      && typeof candidate?.base64 === 'string'
      && candidate.base64 === chosenBytes))
    if (!proven) continue
    if (deferred) state.blobClaimCandidates.delete(id)
    else state.unconfirmedDownloads.delete(id)
    claimCaptureDownload(state, item, { candidate: false, enforceAccept: false })
    if (deferred && state.ownedDownloads.has(id)) {
      // The copy is no longer "left to Chrome": it is the saved file's duplicate.
      state.rejectedDownloads = Math.max(0, state.rejectedDownloads - 1)
    }
  }
}

/** Track a tab confirmed as this click's popup, so its URL is read and it is closed. */
function confirmCaptureTab(state, tabId, popupUrl) {
  state.unconfirmedTabs.delete(tabId)
  if (!state.openedTabs.has(tabId)) state.openedTabs.set(tabId, undefined)
  // A popup whose document is itself the file is downloaded at its own URL:
  // the window-open claim that confirmed the tab also covers that download.
  if (popupUrl !== undefined) {
    addCaptureClaim(state.windowOpenClaims, popupUrl)
    state.popupDownloadUrls.add(captureClaimKey(popupUrl))
  }
  confirmCaptureDownloads(state)
}

/**
 * Record a confirmed download as a candidate and pause it, so it neither lands
 * on disk nor is lost: it is cancelled only after the plugin reports that the
 * workspace save succeeded, and resumed otherwise. A download the capture
 * cannot fetch (data:, file:) or has not accepted is left running.
 *
 * `candidate: false` claims a copy only for cleanup. Such a claim runs after
 * the result is already fixed, so recording it could never be returned; keeping
 * it out of the candidate list means a later reordering cannot mislabel `via`
 * or select a blob duplicate over the real source.
 */
function claimCaptureDownload(state, item, { candidate = true, enforceAccept = true } = {}) {
  const url = captureCandidateUrl(item.finalUrl || item.url)
  const contentType = typeof item.mime === 'string' ? item.mime : ''
  const suggestedFileName = captureSuggestedFileName(item.filename)
  // Chrome names a blob: download from the anchor's download attribute and a
  // Content-Disposition download from its header, so an accept list of
  // extensions must be checked against that name, not the URL's last segment.
  if (url === undefined) return
  if (enforceAccept && !matchesAccept({ url, contentType, filename: suggestedFileName }, state.accept)) {
    state.rejectedDownloads += 1
    // Chrome can name the saved file's own blob: download with a type or
    // extension the accept list rejects. Keep it for the post-choice identity
    // proof instead of dropping the duplicate here, where it would never be
    // paused, erased, or reported.
    if (isPageBlobKey(captureClaimKey(url)) && state.blobClaimCandidates.size < MAX_CAPTURE_DOWNLOAD_CANDIDATES) {
      state.blobClaimCandidates.set(item.id, item)
    }
    return
  }
  // The plugin refuses to fetch a file this large, so this download could never
  // be saved from its URL: leave it to Chrome instead of pausing it for nothing.
  if (Number.isSafeInteger(item.fileSize) && item.fileSize > MAX_FETCH_FILE_BYTES) {
    state.oversizedDownloads += 1
    return
  }
  if (state.ownedDownloads.has(item.id)) return
  const fileSize = Number.isSafeInteger(item.fileSize) && item.fileSize > 0 ? item.fileSize : undefined
  const entry = {
    urls: [item.url, item.finalUrl].map(captureClaimKey).filter(value => value !== undefined),
    ...(fileSize === undefined ? {} : { bytes: fileSize }),
  }
  state.ownedDownloads.set(item.id, entry)
  // The record (and its alarm) exists before the pause can land, so a worker
  // restart or a closed browser never leaves a paused download unrecorded.
  const recorded = recordCaptureCleanup(state)
  // A page-built (blob:) or small file can finish before the pause lands.
  // A completed download stays tracked only so that, once the workspace holds
  // that same file, the duplicate can be removed from disk; it is never
  // resumed or otherwise touched.
  state.pendingPauses.add(recorded
    .then(() => chrome.downloads.pause(item.id))
    .then(() => {}, async () => {
      const [current] = await chrome.downloads.search({ id: item.id }).catch(() => [])
      if (current?.state === 'complete') {
        entry.completed = true
        // Completion is the one state a restarting worker must still know: a
        // completed download is never resumed and never erased unverified.
        await persistCaptureDownloadEntry(state, item.id, entry)
      } else {
        state.ownedDownloads.delete(item.id)
      }
    }))
  // A cleanup-only claim is not offered as the captured file; the caller
  // already has the real source (or will read it), and recording this blob
  // duplicate would mislabel via and could be chosen instead.
  if (!candidate) return
  const fromPopup = entry.urls.some(value => state.popupDownloadUrls.has(value))
    || !entry.urls.some(value => state.clickDownloadUrls.has(value))
  recordCaptureDownloadCandidate(state, {
    source: 'url',
    via: fromPopup ? 'window-open' : 'download',
    url,
    contentType,
    ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
    ...(fileSize === undefined ? {} : { bytes: fileSize }),
    observedAt: Date.now(),
  })
}

/**
 * Fetch one matching network response's body while the debugger still owns the
 * request, and record its bytes as a candidate. The body is decoded in the
 * extension only; the plugin receives base64, never a response URL with a token.
 */
async function loadCaptureDownloadResponseBody(state, record) {
  if (state.responseBodies >= MAX_CAPTURE_DOWNLOAD_RESPONSE_BODIES) return
  if (state.networkBytes >= MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES) return
  if (record.encodedDataLength > MAX_FETCH_FILE_BYTES) return
  state.responseBodies++
  try {
    const body = await debuggerCommand(state.target, 'Network.getResponseBody', { requestId: record.requestId })
    const encoded = typeof body?.body === 'string' ? body.body : ''
    const base64 = body?.base64Encoded === true ? encoded : encodeBase64Bytes(new TextEncoder().encode(encoded))
    const bytes = base64ByteLength(base64)
    if (bytes === 0 || bytes > MAX_FETCH_FILE_BYTES) return
    state.networkBytes += bytes
    recordCaptureDownloadCandidate(state, {
      source: 'bytes',
      via: 'response',
      url: record.url,
      contentType: record.contentType,
      contentDisposition: record.contentDisposition,
      ...(record.suggestedFileName === undefined ? {} : { suggestedFileName: record.suggestedFileName }),
      base64,
      bytes,
      observedAt: record.observedAt,
    })
  } catch {
    // Chrome evicted the body, or the page navigated away: another source may
    // still capture the file.
  }
}

/** Arm every capture source before the click, so nothing it starts is missed. */
async function armCaptureDownloadSources(state, target) {
  state.target = target
  chrome.downloads.onCreated.addListener(state.onDownloadCreated)
  chrome.tabs.onCreated?.addListener(state.onTabCreated)
  chrome.tabs.onUpdated?.addListener(state.onTabUpdated)
  chrome.debugger.onEvent.addListener(state.onDebuggerEvent)
  try {
    // The page world cannot import matchesAccept or isRejectedMimeType, so it
    // gets the validated accept list and the shipped rejection policy as data.
    await runInFrame(state.tabId, 0, installCaptureDownloadSpy, [state.accept ?? null, CAPTURE_MIME_POLICY], 'MAIN')
    state.spyInstalled = true
  } catch {
    // A page that cannot run injected scripts still has the download, tab, and
    // network sources.
  }
  // A started network capture owns the Network domain, so the disarm below
  // leaves it enabled. Keep the capture's maxPostDataSize in this enable so its
  // opted-in request bodies stay available during the click; the larger
  // download buffer budgets do not affect the metadata the capture records.
  const captureArmed = captureOwnsDomain(state.tabId, 'network')
  await debuggerCommand(target, 'Network.enable', {
    maxTotalBufferSize: MAX_CAPTURE_DOWNLOAD_NETWORK_BYTES,
    maxResourceBufferSize: MAX_FETCH_FILE_BYTES,
    ...(captureArmed ? { maxPostDataSize: MAX_NETWORK_BODY_CHARS } : {}),
  })
  await debuggerCommand(target, 'Page.enable')
  // WIP: this call cannot work from a chrome.debugger extension session.
  // Chrome refuses Page.setDownloadBehavior for an extension DevTools client
  // (such clients may not write local files) and requires downloadPath for
  // 'allow', so the command fails silently and Chrome's own "Ask where to save
  // each file" preference can still block the click. It is kept, behind the
  // catch, for the next attempt; the docs and tool description mark the
  // Save As suppression as WIP. Until a fetch-based capture fallback lands,
  // turn off Chrome's ask-where preference before using the capture tool.
  try {
    await debuggerCommand(target, 'Page.setDownloadBehavior', { behavior: 'allow' })
    state.downloadBehaviorArmed = true
  } catch {
    // Older or locked-down Chrome may not expose the deprecated Page method;
    // the capture still works when Chrome does not prompt.
  }
}

/**
 * Disarm every capture source. Only what the capture owns is touched: its own
 * Chrome listeners, the page spy, the Network domain it enabled when no
 * started capture owns it, and popups confirmed as this click's. The Page
 * domain stays enabled because the shared debugger attachment relies on it for
 * dialog events. Owned downloads are not settled here; see
 * settleCaptureDownloads.
 */
async function disarmCaptureDownloadSources(state) {
  chrome.downloads.onCreated.removeListener(state.onDownloadCreated)
  chrome.tabs.onCreated?.removeListener(state.onTabCreated)
  chrome.tabs.onUpdated?.removeListener(state.onTabUpdated)
  chrome.debugger.onEvent.removeListener(state.onDebuggerEvent)
  for (const openedTabId of [...state.openedTabs.keys()]) await closeCaptureDownloadTab(openedTabId)
  if (state.spyInstalled) {
    // Only the main world can restore the page's URL.createObjectURL and
    // anchor click wrappers; an isolated-world assignment would leave them in place.
    try { await runInFrame(state.tabId, 0, uninstallCaptureDownloadSpy, [], 'MAIN') } catch {}
  }
  if (state.pendingPauses.size > 0) await Promise.allSettled([...state.pendingPauses])
  if (state.downloadBehaviorArmed) {
    state.downloadBehaviorArmed = false
    try { await debuggerCommand(state.target, 'Page.setDownloadBehavior', { behavior: 'default' }) } catch {}
  }
  // A started network capture owns the domain now: disabling it here would
  // silently end that capture while its armed flag still reports it as active.
  if (!captureOwnsDomain(state.tabId, 'network')) {
    try { await debuggerCommand(state.target, 'Network.disable') } catch {}
  }
}

/**
 * Settle the downloads a capture paused. With `savedUrl`, the workspace holds
 * that file, so the download for it is cancelled and erased; every other owned
 * download is resumed, so Chrome finishes it as if the capture never ran.
 */
async function settleCaptureDownloads(owned, savedUrl, savedBytes) {
  const saved = captureClaimKey(savedUrl)
  const recorded = [...owned]
  owned.clear()
  // Without a save there is nothing to remove, so every recorded download that
  // is not known to be complete is resumed. With a save every recorded download
  // is a possible copy of the file, and the ones not removed are resumed. A
  // completed download is never resumed; in the no-save path it stays in
  // Downloads and is reported as left.
  const tracked = saved === undefined ? recorded.filter(([, entry]) => entry.completed !== true) : recorded
  // A completed download excluded above still sits in Downloads: count it as
  // left even though it is never resumed.
  let left = recorded.length - tracked.length
  // The saved file's own download is removed only when that can be verified:
  // its size, as Chrome reports it, equals the saved byte count, and it is the
  // only possible such download (at the saved URL if one matches the URL,
  // otherwise among all of them). A second fetch of a one-time URL can return
  // other bytes, and two invoices from one template can share a length, so
  // neither the URL alone nor the first same-size download proves "same file".
  // An entry whose size Chrome cannot report could be that same file, so it
  // also breaks uniqueness. When in doubt nothing is removed: a duplicate in
  // Downloads, never a loss.
  let match
  if (saved !== undefined && Number.isSafeInteger(savedBytes) && savedBytes > 0) {
    const sized = []
    let unverifiable = 0
    for (const candidate of tracked) {
      // An ambiguous entry may be another tab's copy of the same URL.
      if (candidate[1].ambiguous === true) { unverifiable++; continue }
      const bytes = await chromeDownloadBytes(candidate[0])
      if (bytes === undefined) { unverifiable++; continue }
      if (bytes === savedBytes) sized.push(candidate)
    }
    const atUrl = sized.filter(([, entry]) => entry.urls.includes(saved))
    const pool = atUrl.length > 0 ? atUrl : sized
    if (pool.length === 1 && unverifiable === 0) match = pool[0]
  }
  let removed = 0
  for (const [id, entry] of tracked) {
    if (match !== undefined && id === match[0]) {
      if (await discardChromeDownload(id)) {
        removed = 1
        continue
      }
      // The copy could not be removed: report it as left, never as cleaned up.
    }
    left++
    if (entry.completed !== true) await resumeChromeDownload(id)
  }
  return { removed, leftInDownloads: left }
}

/** The size Chrome reports for one download, when it knows it. */
async function chromeDownloadBytes(id) {
  try {
    const [item] = await chrome.downloads.search({ id })
    // DownloadItem.fileSize is what Chrome reports for the file on disk.
    // (Chromium currently fills it from the same total as totalBytes, so this
    // is a defensive preference, not a decoded-versus-wire guarantee.) A size
    // Chrome cannot report is unknown: removing bytes the workspace may not
    // hold is the one failure this cleanup must never make.
    if (Number.isSafeInteger(item?.fileSize) && item.fileSize > 0) return item.fileSize
  } catch {}
  return undefined
}

/**
 * Owned downloads waiting for the plugin to report the workspace save, keyed by
 * capture id. If no report arrives in time, they are resumed: a file is never
 * discarded before a confirmed save.
 */
const CAPTURE_CLEANUP_KEY = 'dsh-capture-download-cleanups'
const CAPTURE_CLEANUP_ALARM = 'dsh-capture-download-cleanup'

/**
 * Pending cleanups live in chrome.storage.local, not only in memory: a worker
 * that restarts while a download is paused must still resume it, and session
 * storage is cleared on a browser restart and when the extension is disabled,
 * reloaded, or updated, while Chrome can restore a paused download after a
 * restart. Each entry is { owned: [[id, { urls, completed?, ambiguous? }]],
 * selectedUrl, deadline }: only the fields settlement reads, and URLs reduced to
 * origin and path so a signed download URL's query never lands in the profile.
 * A record is written before the first download is paused, so a paused download
 * never exists without one; the alarm is re-armed from the store at startup
 * because an extension reload clears alarms.
 */
async function readCaptureCleanups() {
  // chrome.storage.local is content-script readable by default, and this store
  // can be written before any other settings read; restrict it first. A failure
  // here is not fatal to the capture (the stored URLs carry no query string),
  // but it must not make the settle path unusable.
  await ensureTrustedLocalStorage().catch(() => {})
  const stored = (await chrome.storage.local.get(CAPTURE_CLEANUP_KEY))[CAPTURE_CLEANUP_KEY]
  return isRecord(stored) ? stored : {}
}

async function writeCaptureCleanups(cleanups) {
  if (Object.keys(cleanups).length === 0) {
    await chrome.storage.local.remove(CAPTURE_CLEANUP_KEY)
    await chrome.alarms.clear(CAPTURE_CLEANUP_ALARM).catch(() => {})
    return
  }
  await chrome.storage.local.set({ [CAPTURE_CLEANUP_KEY]: cleanups })
  await armCaptureCleanupAlarm(cleanups)
}

/** Point the one cleanup alarm at the earliest deadline left in the store. */
async function armCaptureCleanupAlarm(cleanups) {
  const deadlines = Object.values(cleanups)
    .map(entry => entry?.deadline)
    .filter(value => Number.isFinite(value))
  if (deadlines.length === 0) {
    await chrome.alarms.clear(CAPTURE_CLEANUP_ALARM).catch(() => {})
    return
  }
  await chrome.alarms.create(CAPTURE_CLEANUP_ALARM, { when: Math.min(...deadlines) })
}

/** Re-arm the cleanup alarm after an extension reload cleared it. */
async function ensureCaptureCleanupAlarm() {
  await armCaptureCleanupAlarm(await readCaptureCleanups())
}

// Every read-modify-write of the store runs on this chain, so two captures in
// different tabs, a finish report, and the alarm cannot overwrite each other.
let captureCleanupChain = Promise.resolve()

function withCaptureCleanups(update) {
  const run = captureCleanupChain.then(async () => {
    const cleanups = await readCaptureCleanups()
    const outcome = await update(cleanups)
    await writeCaptureCleanups(cleanups)
    return outcome
  })
  captureCleanupChain = run.then(() => {}, () => {})
  return run
}

/** A cleanup-store form of a URL: no query, fragment, credentials, or token. */
function captureCleanupUrl(value) {
  const key = captureClaimKey(value)
  if (key === undefined) return undefined
  try {
    const url = new URL(key)
    // A blob: URL's path is the inner URL; rebuild it so the stored key stays a
    // stable URL that captureClaimKey parses back to the same string.
    if (url.protocol === 'blob:') {
      const inner = new URL(url.pathname)
      return 'blob:' + inner.origin + inner.pathname
    }
    return url.origin + url.pathname
  } catch {
    return undefined
  }
}

/** Write or refresh this capture's record, before any download it owns is paused. */
function recordCaptureCleanup(state, selectedUrl) {
  return withCaptureCleanups(cleanups => {
    // Persist only what settlement reads, with query-free URLs: the store is a
    // file in the profile and a download URL can carry a signed token.
    cleanups[state.captureId] = {
      owned: [...state.ownedDownloads].map(([id, entry]) => [id, {
        urls: entry.urls.map(captureCleanupUrl).filter(value => value !== undefined),
        ...(entry.completed === true ? { completed: true } : {}),
        ...(entry.ambiguous === true ? { ambiguous: true } : {}),
      }]),
      selectedUrl: captureCleanupUrl(selectedUrl) ?? cleanups[state.captureId]?.selectedUrl ?? '',
      deadline: Date.now() + CAPTURE_DOWNLOAD_CLEANUP_WAIT_MS,
    }
  })
}

/** Refresh one download's recorded state after its pause outcome is known. */
function persistCaptureDownloadEntry(state, id, entry) {
  const completed = entry?.completed === true
  return withCaptureCleanups(cleanups => {
    const record = cleanups[state.captureId]
    if (record === undefined) return
    record.owned = record.owned.map(([ownedId, owned]) => (ownedId === id
      ? [ownedId, { ...owned, ...(completed ? { completed: true } : {}) }]
      : [ownedId, owned]))
  }).catch(() => {})
}

/**
 * Settle one capture's downloads, then drop its record. The record goes only
 * after settling, so a worker that dies in between still finds it; settling
 * twice is harmless (cancel, resume, and erase are idempotent).
 */
async function settleCaptureCleanup(captureId, savedBytes, { saved }) {
  const entry = (await readCaptureCleanups())[captureId]
  if (entry === undefined) return undefined
  const outcome = await settleCaptureDownloads(new Map(entry.owned), saved ? entry.selectedUrl : undefined, savedBytes)
  await withCaptureCleanups(cleanups => { delete cleanups[captureId] })
  return outcome
}

/**
 * Chrome's DownloadItem names no tab, so two downloads of the same URL during
 * the capture cannot be told apart: the clicked tab's claim may have matched
 * the other tab's item. Such entries are never erased, only resumed.
 */
function markAmbiguousCaptureDownloads(state) {
  const unowned = new Set()
  for (const { item } of pageBlobPendingItems(state)) {
    for (const value of [item?.url, item?.finalUrl]) {
      const key = captureClaimKey(value)
      if (key !== undefined) unowned.add(key)
    }
  }
  for (const entry of state.ownedDownloads.values()) {
    if (entry.urls.some(url => unowned.has(url))) entry.ambiguous = true
  }
}

/**
 * Keep the capture's owned downloads for the plugin's save report. Returns the
 * capture id the report must quote, or undefined when nothing is held.
 */
async function holdCaptureDownloads(state, selectedUrl) {
  markAmbiguousCaptureDownloads(state)
  if (state.ownedDownloads.size === 0) {
    // A record may exist from a claim whose pause then failed: drop it.
    await withCaptureCleanups(cleanups => { delete cleanups[state.captureId] })
    return undefined
  }
  await recordCaptureCleanup(state, selectedUrl)
  return state.captureId
}

/** page.captureDownloadFinish: the plugin reports whether it saved the file. */
async function finishCaptureDownload(params) {
  if (typeof params?.captureId !== 'string') return { settled: false, reason: 'no capture id' }
  const saved = params.saved === true
  const outcome = await settleCaptureCleanup(params.captureId,
    saved && Number.isSafeInteger(params.bytes) ? params.bytes : undefined, { saved })
  if (outcome === undefined) {
    return { settled: false, reason: 'the capture was already settled, most likely after its wait expired' }
  }
  return { settled: true, saved, ...outcome }
}

/** Resume every paused download whose save report did not arrive in time. */
async function expireCaptureCleanups(now = Date.now()) {
  const expired = Object.entries(await readCaptureCleanups()).filter(([, entry]) => !(entry.deadline > now))
  for (const [captureId] of expired) await settleCaptureCleanup(captureId, undefined, { saved: false })
}

/** Read the page-created blob spy once and record any blob or download anchor it saw. */
async function collectCaptureDownloadBlobs(state, { blobsOnly = false, force = false } = {}) {
  if (!state.spyInstalled) return
  // The throttle keeps the poll from reading the page every tick; the final
  // proof pass before the capture ends forces one read so a record that
  // appeared inside the last window is still seen.
  if (!force && Date.now() - state.lastSpyReadAt < CAPTURE_DOWNLOAD_SPY_READ_MS) return
  state.lastSpyReadAt = Date.now()
  let snapshot
  try {
    // The wrappers live in the page's own world, so read the state there too.
    snapshot = await runInFrame(state.tabId, 0, readCaptureDownloadSpy, [], 'MAIN')
  } catch {
    return
  }
  if (!isRecord(snapshot) || snapshot.active !== true) return
  const anchors = Array.isArray(snapshot.anchors) ? snapshot.anchors : []
  for (const anchor of anchors) {
    const url = captureCandidateUrl(anchor?.href)
    if (url === undefined || state.seenUrls.has(url)) continue
    state.seenUrls.add(url)
    const suggestedFileName = captureSuggestedFileName(anchor?.download)
    if (/^blob:/iu.test(url)) {
      await collectCaptureDownloadBlob(state, url, suggestedFileName)
    } else {
      if (blobsOnly) continue
      recordCaptureDownloadCandidate(state, {
        source: 'url',
        via: 'anchor',
        url,
        contentType: '',
        ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
        observedAt: Number.isFinite(anchor?.at) ? anchor.at : Date.now(),
      })
    }
  }
  const blobs = Array.isArray(snapshot.blobs) ? snapshot.blobs : []
  for (const blob of blobs) {
    const url = captureCandidateUrl(blob?.url)
    if (url === undefined || !/^blob:/iu.test(url) || state.seenUrls.has(url)) continue
    const contentType = typeof blob?.type === 'string' ? blob.type : ''
    // Reading a large blob costs memory, so skip the ones this capture cannot
    // accept. The URL stays unseen so a later anchor that makes it acceptable is
    // still collected.
    if (!matchesAccept({ contentType, url }, state.accept)) continue
    state.seenUrls.add(url)
    await collectCaptureDownloadBlob(state, url)
  }
  // A file the page fetched with fetch/XHR: the bytes stay in the page until a
  // capture accepts this response. The post-choice tail only needs blob records.
  if (blobsOnly) return
  const responses = Array.isArray(snapshot.responses) ? snapshot.responses : []
  for (const response of responses) {
    const url = captureCandidateUrl(response?.url)
    if (url === undefined || state.seenUrls.has(url)) continue
    const contentType = typeof response?.type === 'string' ? response.type : ''
    // A rejected response URL also stays unseen: a later anchor or blob for it
    // may still be acceptable, and marking it seen would suppress that source.
    if (!matchesAccept({ contentType, url }, state.accept)) continue
    state.seenUrls.add(url)
    await collectCaptureDownloadResponse(state, { ...response, url })
  }
}

/** Read one page-created blob's bytes inside the page; the model never sees the blob URL. */
async function collectCaptureDownloadBlob(state, url, suggestedFileName) {
  let payload
  try {
    payload = await runInFrame(state.tabId, 0, fetchFileAsBase64, [url, MAX_FETCH_FILE_BYTES, 'page'])
  } catch {
    return
  }
  if (!isRecord(payload) || typeof payload.base64 !== 'string') return
  const bytes = base64ByteLength(payload.base64)
  if (bytes === 0) return
  recordCaptureDownloadCandidate(state, {
    source: 'bytes',
    via: 'blob-anchor',
    url,
    contentType: typeof payload.contentType === 'string' ? payload.contentType : '',
    contentDisposition: typeof payload.contentDisposition === 'string' ? payload.contentDisposition : '',
    ...(suggestedFileName === undefined ? {} : { suggestedFileName }),
    base64: payload.base64,
    bytes,
    observedAt: Date.now(),
  })
}

/** Read one page-fetched response's bytes from the page and record it as a candidate. */
async function collectCaptureDownloadResponse(state, response) {
  let payload
  try {
    payload = await runInFrame(state.tabId, 0, readCaptureDownloadResponseBytes, [response.url], 'MAIN')
  } catch {
    return
  }
  if (!isRecord(payload) || typeof payload.base64 !== 'string') return
  const bytes = base64ByteLength(payload.base64)
  if (bytes === 0 || bytes > MAX_FETCH_FILE_BYTES) return
  recordCaptureDownloadCandidate(state, {
    source: 'bytes',
    via: 'response',
    url: response.url,
    contentType: typeof payload.contentType === 'string' && payload.contentType !== ''
      ? payload.contentType
      : (typeof response.type === 'string' ? response.type : ''),
    base64: payload.base64,
    bytes,
    observedAt: Number.isFinite(response.at) ? response.at : Date.now(),
  })
}

/** Read the URL of every tab the click opened, then close that tab. */
async function collectCaptureDownloadTabs(state) {
  for (const [openedTabId, recorded] of [...state.openedTabs]) {
    if (recorded !== undefined) continue
    let tab
    try {
      tab = await chrome.tabs.get(openedTabId)
    } catch {
      state.openedTabs.delete(openedTabId)
      continue
    }
    const url = captureCandidateUrl(tab?.pendingUrl) ?? captureCandidateUrl(tab?.url)
    if (url === undefined) continue
    state.openedTabs.set(openedTabId, { url })
    recordCaptureDownloadCandidate(state, {
      source: 'url',
      via: 'window-open',
      url,
      contentType: '',
      observedAt: Date.now(),
    })
    // The URL has been read; the tab the click opened is no longer needed.
    await closeCaptureDownloadTab(openedTabId)
  }
}

/** Read every source once, including any response body still being fetched. */
async function collectCaptureDownloadCandidates(state) {
  await collectCaptureDownloadBlobs(state)
  await collectCaptureDownloadTabs(state)
  if (state.pendingBodies.size > 0) await Promise.allSettled([...state.pendingBodies])
}

/** Choose the first acceptable file, and describe the other acceptable files seen. */
function chooseCapturedDownload(state) {
  const choice = selectDownloadCandidate(state.candidates, {
    accept: state.accept,
    maxAlso: MAX_CAPTURE_DOWNLOAD_ALSO,
  })
  return choice.selected === undefined ? undefined : choice
}

/** Shape the extension result for the plugin: bytes or a URL, never both, never a page spy. */
function capturedDownloadResult(state, choice) {
  const { selected, also } = choice
  const result = {
    captured: true,
    source: selected.source === 'bytes' ? 'bytes' : 'url',
    via: selected.via,
    contentType: typeof selected.contentType === 'string' ? selected.contentType : '',
    ...(typeof selected.contentDisposition === 'string' && selected.contentDisposition !== ''
      ? { contentDisposition: selected.contentDisposition } : {}),
    ...(typeof selected.suggestedFileName === 'string' && selected.suggestedFileName !== ''
      ? { suggestedFileName: selected.suggestedFileName } : {}),
    ...(typeof selected.url === 'string' ? { url: selected.url } : {}),
    sourceOrigin: captureSourceOrigin(selected.url),
    navigated: state.navigated,
    also,
  }
  if (selected.source === 'bytes') {
    result.base64 = selected.base64
    result.bytes = selected.bytes
  }
  return result
}

/**
 * Click one element and capture the file the click produces.
 *
 * The four sources are armed before the click and disarmed in a finally:
 * Chrome downloads the clicked tab confirms it started (paused, then erased
 * only once the plugin reports the workspace save, else resumed), popups the
 * clicked tab confirms it opened (their URL read, then the tab closed),
 * page-created blobs recorded by a main-world spy (bytes read inside the page),
 * and network responses fetched with Network.getResponseBody. The first
 * acceptable file completes the capture and the others are reported as `also`.
 * Returns a URL for the plugin to fetch, or the bytes themselves; a page that
 * navigates during the capture is reported with navigated: true and a second
 * call is the expected retry.
 */
async function captureDownload(params, signal) {
  const tabId = requireTabId(params.tabId)
  const mode = requireClickTarget(params)
  const timeoutMs = params.timeoutMs ?? DEFAULT_CAPTURE_DOWNLOAD_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS) {
    throw new Error('timeoutMs must be an integer between 1 and ' + String(MAX_CAPTURE_DOWNLOAD_TIMEOUT_MS))
  }
  const accept = requireCaptureAccept(params.accept)
  signal?.throwIfAborted()
  await chrome.tabs.get(tabId)
  return withDebugger(tabId, async target => {
    // Resolve the target before arming: the pointer must land while the capture
    // is already listening, and resolving can scroll the page.
    const clickPoint = await resolveClickPoint(params, mode, target)
    const state = createCaptureDownloadState({ tabId, accept })
    let result
    let settled = false
    let unwinding = false
    try {
      await armCaptureDownloadSources(state, target)
      await dispatchClickAt(target, tabId, clickPoint.x, clickPoint.y, clickPoint.beforePress, clickPoint.beforePress)
      const deadline = Date.now() + timeoutMs
      let chosen
      let tailUntil = 0
      let ownedAtChoice = 0
      for (;;) {
        signal?.throwIfAborted()
        // Once a file is chosen, the sources that can still confirm the copy it
        // leaves behind are the download events and the page's own blob records:
        // a page that saved response bytes builds its blob and starts its
        // download only after that response was chosen. Tabs and bodies are not
        // worth re-reading at this point.
        if (chosen === undefined) {
          await collectCaptureDownloadCandidates(state)
          const choice = chooseCapturedDownload(state)
          if (choice !== undefined) {
            chosen = capturedDownloadResult(state, choice)
            ownedAtChoice = state.ownedDownloads.size
            // A file chosen from a Chrome download already has its copy claimed.
            // Only the other sources can be followed by a download of the same
            // bytes, which is what the tail exists to claim.
            if (choice.selected.via !== 'download') tailUntil = Date.now() + CAPTURE_DOWNLOAD_TAIL_MS
          }
        }
        if (chosen !== undefined) {
          result = chosen
          const claimed = state.ownedDownloads.size > ownedAtChoice || captureOwnsChosenBytes(state, chosen)
          if (!claimed && Date.now() < tailUntil) {
            await delay(CAPTURE_DOWNLOAD_POLL_MS, signal ?? new AbortController().signal)
            continue
          }
          // Leaving the capture: force one proof pass. A read inside the last
          // spy-read throttle window would otherwise miss a page-blob record
          // that appeared late, leaving a deferred duplicate unreported.
          if (hasPendingPageBlob(state, chosen)) {
            await collectCaptureDownloadBlobs(state, { blobsOnly: true, force: true })
            claimProvenPageBlobDownloads(state, chosen)
          }
          break
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          // Distinguish "nothing was offered" from a produced download the
          // accept list rejected and left to Chrome.
          const offered = state.candidates.length > 0 || state.rejectedDownloads > 0
          result = {
            captured: false,
            reason: offered
              ? 'no acceptable file within ' + String(timeoutMs) + ' ms'
              : state.oversizedDownloads > 0
                ? 'the produced file exceeds the 10 MiB save limit'
                : 'no file within ' + String(timeoutMs) + ' ms',
            navigated: state.navigated,
            clicked: true,
          }
          break
        }
        await delay(Math.min(CAPTURE_DOWNLOAD_POLL_MS, remaining), signal ?? new AbortController().signal)
      }
    } catch (error) {
      // An abort during the tail leaves `result` set to a file the caller will
      // never receive: without this the paused download would wait for the
      // cleanup alarm instead of the finally below.
      unwinding = true
      throw error
    } finally {
      await disarmCaptureDownloadSources(state)
      // Without a deliverable selected file there is nothing to save, so paused
      // downloads are resumed now; otherwise they wait for the plugin's report.
      if (result?.captured !== true || unwinding) {
        await settleCaptureDownloads(state.ownedDownloads, undefined)
        await withCaptureCleanups(cleanups => { delete cleanups[state.captureId] })
        settled = true
      }
    }
    const captureId = settled ? undefined : await holdCaptureDownloads(state, result.url)
    const captured = captureId === undefined ? result : { ...result, captureId }
    // Report the user's unsafe-downloads opt-in with the captured file, so the
    // plugin may fall back to an unconfined write only when no sandbox backend
    // is usable and the user allowed it, exactly as dsh_browser_save_file does.
    return withUnsafeDownloads(captured)
  })
}

function redactNetworkUrl(value, includeSensitiveData = false) {
  const text = String(value)
  // A data: URL carries file bytes; always replace it with the same compact
  // placeholder evaluation results use, even when sensitive data was asked for.
  if (/^data:/iu.test(text)) return elideDataUrl(text)
  try {
    const url = new URL(text)
    if (includeSensitiveData) return url.href.slice(0, 2_048)
    url.username = ''
    url.password = ''
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_PATTERN.test(key)) url.searchParams.set(key, '[REDACTED]')
    }
    if (url.hash) url.hash = '#[REDACTED]'
    return url.href.slice(0, 2_048)
  } catch {
    return String(value).slice(0, 2_048)
  }
}

function redactNetworkHeaders(headers, includeSensitiveData = false, baseUrl = undefined) {
  if (!isRecord(headers)) return {}
  return Object.fromEntries(Object.entries(headers).slice(0, 100).map(([name, value]) => {
    const normalizedName = String(name).toLowerCase()
    const text = String(value)
    let safeValue
    if (/^data:/iu.test(text)) safeValue = redactNetworkUrl(text)
    else if (includeSensitiveData) safeValue = text.slice(0, 1_000)
    else if (normalizedName === ':path') safeValue = redactNetworkPath(value, baseUrl)
    else if (SENSITIVE_HEADER_PATTERN.test(normalizedName)) {
      safeValue = '[REDACTED]'
    } else safeValue = text.slice(0, 1_000)
    return [String(name).slice(0, 200), safeValue]
  }))
}

function redactNetworkPath(value, baseUrl) {
  const text = String(value)
  if (/^data:/iu.test(text)) return redactNetworkUrl(text)
  try {
    const url = new URL(text, baseUrl)
    const safeUrl = new URL(redactNetworkUrl(url.href))
    return (safeUrl.pathname || '/') + safeUrl.search
  } catch {
    return text.slice(0, 1_000)
  }
}

/**
 * Narrow captured records for the caller. A request matches urlIncludes when
 * its request URL, any redirect URL, or its response URL contains one of the
 * substrings (case-insensitive). Filters combine, and omitHeaders drops the
 * header maps without touching cookies or opted-in bodies. Pure so tests can
 * extract it from this file, which the service worker cannot be imported from.
 */
function filterNetworkRequests(requests, options = {}) {
  const list = Array.isArray(requests) ? requests : []
  const includes = Array.isArray(options.urlIncludes) ? options.urlIncludes : []
  const types = Array.isArray(options.resourceTypes) ? options.resourceTypes : []
  const needles = includes.map(item => String(item).toLowerCase()).filter(item => item !== '')
  const keep = list.filter(record => {
    if (types.length > 0 && !types.includes(String(record?.resourceType ?? ''))) return false
    if (needles.length === 0) return true
    const urls = [record?.url, record?.response?.url]
    if (Array.isArray(record?.redirects)) {
      for (const redirect of record.redirects) urls.push(redirect?.url)
    }
    return urls.some(url => typeof url === 'string' && needles.some(needle => url.toLowerCase().includes(needle)))
  })
  const filteredOut = list.length - keep.length
  if (options.omitHeaders !== true) return { requests: keep, filteredOut }
  const stripped = keep.map(record => {
    const copy = { ...record }
    delete copy.requestHeaders
    delete copy.pendingResponseExtraHeaders
    if (copy.response !== null && typeof copy.response === 'object' && !Array.isArray(copy.response)) {
      const response = { ...copy.response }
      delete response.headers
      delete response.extraHeaders
      copy.response = response
    }
    return copy
  })
  return { requests: stripped, filteredOut }
}

function isTextNetworkMime(mimeType) {
  return typeof mimeType === 'string'
    && (/^(text\/|application\/(json|[^;]+\+json|xml|[^;]+\+xml|javascript|x-www-form-urlencoded))/i.test(mimeType))
}

async function captureConsole(params, signal) {
  const tabId = requireTabId(params.tabId)
  const durationMs = params.durationMs ?? 3_000
  if (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > MAX_NETWORK_CAPTURE_MS) {
    throw new Error('durationMs must be an integer between 0 and ' + String(MAX_NETWORK_CAPTURE_MS))
  }
  let sequence
  if (params.steps !== undefined) {
    const settings = await getBehaviorSettings()
    sequence = normalizeSequenceCommand({
      tabId,
      steps: params.steps,
      interActionDelayMs: params.interActionDelayMs,
    }, settings.sequenceDelayMs)
  }
  signal?.throwIfAborted()
  const captureArmed = captureOwnsDomain(tabId, 'console')
  return withDebugger(tabId, async target => {
    const entries = []
    let truncated = false
    const append = entry => {
      if (entries.length >= MAX_CONSOLE_ENTRIES) {
        truncated = true
        return
      }
      entries.push(entry)
    }
    const onEvent = (source, method, eventParams = {}) => {
      if (source.tabId !== tabId) return
      const entry = buildConsoleEntry(method, eventParams)
      if (entry !== undefined) append(entry)
    }

    chrome.debugger.onEvent.addListener(onEvent)
    try {
      // A started capture already owns Runtime and Log; disabling them here
      // would silently end that capture.
      if (!captureArmed) {
        await debuggerCommand(target, 'Runtime.enable')
        await debuggerCommand(target, 'Log.enable').catch(() => {})
      }
      const captureStartedAt = Date.now()
      let sequenceResult
      if (sequence !== undefined) {
        sequenceResult = await executeBrowserOperationNow('page.sequence', {
          tabId,
          steps: sequence.steps,
          interActionDelayMs: sequence.interActionDelayMs,
        }, signal)
      }
      if (durationMs > 0) await delay(durationMs, signal ?? new AbortController().signal)
      return {
        tabId,
        captureAction: 'window',
        capturedMs: Date.now() - captureStartedAt,
        entryCount: entries.length,
        truncated,
        entries,
        ...(sequenceResult === undefined ? {} : { sequenceResult }),
      }
    } finally {
      chrome.debugger.onEvent.removeListener(onEvent)
      if (!captureArmed) {
        await debuggerCommand(target, 'Log.disable').catch(() => {})
        await debuggerCommand(target, 'Runtime.disable').catch(() => {})
        // The frame resolver caches contexts only while Runtime is enabled.
        clearFrameTabContexts(tabId)
      }
    }
  })
}

/** Reads one bounded, rectangular table and its explicitly selected pagination control. */
function readPaginationPage(tableSelector, nextSelector, origin, limits, activation) {
  if (location.origin !== origin) return { state: 'origin_changed' }
  if (document.readyState === 'loading') return { state: 'table_loading' }
  let tables
  let controls
  try {
    tables = document.querySelectorAll(tableSelector)
    controls = document.querySelectorAll(nextSelector)
  } catch {
    return { state: 'invalid_selector' }
  }
  if (tables.length === 0) return { state: 'table_missing' }
  if (tables.length > 1) return { state: 'table_ambiguous' }
  const table = tables[0]
  if (!(table instanceof HTMLTableElement)) return { state: 'unsupported_table' }
  const visible = element => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  if (!visible(table) || table.closest('[aria-busy="true"]')) return { state: 'table_loading' }

  const body = []
  const headingRows = []
  for (const row of table.rows) {
    if (row.parentElement?.tagName === 'TFOOT' || !visible(row)) continue
    if (row.parentElement?.tagName === 'THEAD') headingRows.push(row)
    else body.push(row)
    if (headingRows.length > 1) return { state: 'unsupported_table' }
    // In a table without a thead the first body row can be the heading.
    if (body.length > limits.maxRows + 1) return { state: 'row_limit' }
  }
  const firstCells = body[0]?.cells
  const header = headingRows[0] ?? (firstCells?.length && [...firstCells].every(cell => cell.tagName === 'TH')
    ? body.shift() : undefined)
  if (body.length > limits.maxRows) return { state: 'row_limit' }
  let width
  let size = 0
  const matrix = []
  for (const row of header ? [header, ...body] : body) {
    const cells = [...row.cells].filter(visible)
    if (cells.length > limits.maxColumns || cells.some(cell => cell.colSpan !== 1 || cell.rowSpan !== 1)) {
      return { state: 'unsupported_table' }
    }
    width ??= cells.length
    if (cells.length === 0 || cells.length !== width) return { state: 'unsupported_table' }
    const values = cells.map(cell => (cell.innerText ?? cell.textContent ?? '').trim())
    size += JSON.stringify(values).length + 1
    if (size > limits.maxPageChars) return { state: 'output_limit' }
    matrix.push(values)
  }

  const control = controls[0]
  let next = 'ready'
  if (controls.length > 1) next = 'next_ambiguous'
  else if (control === undefined) next = 'next_missing'
  else if (control.matches(':disabled') || control.disabled === true
    || control.closest('[aria-disabled="true" i]')) next = 'next_disabled'
  else if (!visible(control) || control.closest('[inert], [aria-hidden="true"]')) next = 'next_unavailable'
  else {
    const link = control.closest('a[href]')
    if (link !== null) {
      const target = (link.getAttribute('target') ?? document.querySelector('base[target]')?.target ?? '').toLowerCase()
      let destination
      try { destination = new URL(link.getAttribute('href'), document.baseURI) } catch {}
      if (link.hasAttribute('download') || !['', '_self', '_parent', '_top'].includes(target)
        || destination?.origin !== origin || !['http:', 'https:'].includes(destination?.protocol)) {
        next = 'next_outside_scope'
      }
    }
  }
  const headers = header ? matrix.shift() : []
  const pushButton = (control instanceof HTMLButtonElement || control instanceof HTMLInputElement)
    && control.type === 'button'
  const page = {
    state: 'ready', url: location.href, width: width ?? 0, headers, rows: matrix, next,
    matchesNext: control === this, activation: pushButton ? 'button' : 'pointer',
  }
  if (activation === undefined) return page

  // Recheck and activate a native button in the same document task.
  const currentKey = JSON.stringify([page.url, page.headers, page.rows, page.next, page.activation])
  if (!pushButton || next !== 'ready' || !page.matchesNext || currentKey !== activation.pageKey) return false
  const hit = document.elementFromPoint(activation.x, activation.y)
  if (!control.contains(hit)) return false
  HTMLElement.prototype.click.call(control)
  return true
}

function paginationPageKey(page) {
  return JSON.stringify([page.url, page.headers, page.rows, page.next, page.activation])
}

async function waitForPaginationPage(read, previous, signal) {
  const deadline = Date.now() + PAGINATION_PAGE_WAIT_MS
  const waitSignal = signal ?? new AbortController().signal
  const previousRows = previous === undefined ? undefined : JSON.stringify(previous.rows)
  const previousHeaders = previous === undefined ? undefined : JSON.stringify(previous.headers)
  let latest
  let candidate
  while (true) {
    waitSignal.throwIfAborted()
    try { latest = await read() } catch { latest = { state: 'table_unavailable' } }
    waitSignal.throwIfAborted()
    if (['origin_changed', 'invalid_selector', 'row_limit', 'output_limit'].includes(latest.state)) return latest
    if (latest.state === 'ready' && latest.rows.length > 0
      && (JSON.stringify(latest.rows) !== previousRows || JSON.stringify(latest.headers) !== previousHeaders)) {
      const key = paginationPageKey(latest)
      if (candidate === key) return latest
      candidate = key
    } else {
      candidate = undefined
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await delay(Math.min(remaining, DEFAULT_ELEMENT_WAIT_POLL_INTERVAL_MS), waitSignal)
  }
  if (latest.state !== 'ready') return latest
  if (latest.rows.length === 0) return previous === undefined ? latest : { state: 'no_row_change' }
  if (JSON.stringify(latest.rows) === previousRows) {
    return { state: latest.url === previous.url ? 'no_row_change' : 'repeated_page' }
  }
  return { state: 'table_unstable' }
}

function paginationCsv(headers, rows) {
  const csvCell = value => {
    // Keep simple signed amounts numeric and protect formula-like text on import.
    const formulaLike = /^[=+@-]/u.test(value.normalize('NFKC')) && !/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value)
    const cell = formulaLike ? "'" + value : value
    return /[",\r\n]/u.test(cell) ? '"' + cell.replaceAll('"', '""') + '"' : cell
  }
  return (headers.length > 0 ? [headers, ...rows] : rows)
    .map(row => row.map(csvCell).join(',')).join('\r\n')
}

async function extractPaginatedTable({ tabId, tableSelector, nextSelector, maxPages = 5, columns, format = 'json' }, signal, policy) {
  requireTabId(tabId)
  requireCssSelector(tableSelector, 'The table selector')
  requireCssSelector(nextSelector, 'The Next selector')
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 20) throw new Error('maxPages must be between 1 and 20')
  if (!['json', 'csv'].includes(format)) throw new Error('format must be json or csv')
  if (columns !== undefined && (!Array.isArray(columns) || columns.length < 1 || columns.length > PAGINATION_LIMITS.maxColumns
    || columns.some(name => typeof name !== 'string' || name.trim() === '' || name.length > 1_000))) {
    throw new Error('columns must contain 1 to 30 non-empty heading strings')
  }
  const requestedColumns = columns?.map(name => name.trim())
  if (requestedColumns && new Set(requestedColumns).size !== requestedColumns.length) throw new Error('Column headings must be unique')

  const tab = await chrome.tabs.get(tabId)
  requireTabDomainAccess(policy, tab)
  const origin = new URL(httpUrl(tab.url)).origin
  const args = [tableSelector, nextSelector, origin, PAGINATION_LIMITS]
  const declaration = readPaginationPage.toString()
  const expression = '(' + declaration + ')(' + args.map(value => JSON.stringify(value)).join(',') + ')'

  return withDebugger(tabId, async target => {
    const read = async () => {
      const response = await debuggerCommand(target, 'Runtime.evaluate', { expression, returnByValue: true })
      const value = response.result?.value
      if (response.exceptionDetails !== undefined || !isRecord(value)) throw new Error('The table could not be read')
      return value
    }

    const seen = new Set()
    let rows = []
    let headers = []
    let structure
    let indices
    const data = (heading, entries) => format === 'csv' ? { csv: paginationCsv(heading, entries) } : { rows: entries }
    const finish = stopReason => ({
      tabId, format, pagesRead: seen.size, rowCount: rows.length, headers,
      stopReason, reachedEnd: stopReason === 'next_disabled', ...data(headers, rows),
    })

    let page = await waitForPaginationPage(read, undefined, signal)
    while (page.state === 'ready') {
      if (page.rows.length === 0) return finish('no_rows')
      const shape = JSON.stringify([page.width, page.headers])
      if (structure === undefined) {
        structure = shape
        indices = requestedColumns?.map(name => {
          const first = page.headers.indexOf(name)
          if (first === -1 || first !== page.headers.lastIndexOf(name)) {
            throw new Error('Requested column heading is missing or ambiguous: ' + name)
          }
          return first
        })
      } else if (shape !== structure) return finish('table_structure_changed')

      const rowKey = JSON.stringify(page.rows)
      if (seen.has(rowKey)) return finish('repeated_page')
      if (rows.length + page.rows.length > PAGINATION_LIMITS.maxRows) return finish('row_limit')
      const nextHeaders = requestedColumns ?? page.headers
      const nextRows = rows.concat(indices ? page.rows.map(row => indices.map(index => row[index])) : page.rows)
      if (JSON.stringify({ headers: nextHeaders, ...data(nextHeaders, nextRows) }).length > PAGINATION_LIMITS.maxResultChars) {
        return finish('output_limit')
      }
      headers = nextHeaders
      rows = nextRows
      seen.add(rowKey)

      if (page.next !== 'ready') return finish(page.next)
      if (seen.size >= maxPages) return finish('page_limit')

      const pageKey = paginationPageKey(page)
      const useButton = page.activation === 'button'
      let attempted = false
      const tabReady = async () => {
        const currentTab = await chrome.tabs.get(tabId)
        requireTabDomainAccess(await getDomainFilter(), currentTab)
        signal?.throwIfAborted()
        return !currentTab.pendingUrl
      }
      try {
        const live = await read()
        signal?.throwIfAborted()
        if (live.state === 'origin_changed') return finish('origin_changed')
        if (live.state !== 'ready' || paginationPageKey(live) !== pageKey) return finish('next_changed')
        const nodeId = await querySelectorNode(target, nextSelector)
        const { x, y } = await resolveNodeClickPoint(target, nodeId)
        if (useButton) {
          if (!await tabReady()) return finish('next_changed')
          attempted = true
          const activated = await callNodeFunction(target, nodeId, declaration, [...args, { pageKey, x, y }])
          if (activated !== true) return finish('next_changed')
        } else {
          await dispatchClickAt(target, tabId, x, y, async () => {
            if (!await tabReady()) return false
            const fresh = await callNodeFunction(target, nodeId, declaration, args)
            if (fresh?.state !== 'ready' || fresh.matchesNext !== true || paginationPageKey(fresh) !== pageKey) return false
            if (await callNodeFunction(target, nodeId, CLICK_HIT_TEST_FUNCTION, [x, y]) !== true) return false
            attempted = true
            return true
          })
        }
      } catch {
        signal?.throwIfAborted()
        return finish(attempted ? 'next_click_unverified' : 'next_unavailable')
      }
      if (!attempted) return finish('next_changed')
      page = await waitForPaginationPage(read, page, signal)
      if (!useButton && page.state === 'no_row_change') return finish('next_click_unverified')
    }
    return finish(page.state)
  })
}

function extractPage(params) {
  const tabId = requireTabId(params.tabId)
  const kind = params.kind
  if (!['tables', 'links', 'lists'].includes(kind)) throw new Error('kind must be tables, links, or lists')
  const selector = params.selector === undefined ? undefined : requireCssSelector(params.selector)
  const maxItems = params.maxItems ?? 50
  const maxChars = params.maxChars ?? 20_000
  if (!Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > MAX_EXTRACT_ITEMS) {
    throw new Error('maxItems must be an integer between 1 and ' + String(MAX_EXTRACT_ITEMS))
  }
  if (!Number.isSafeInteger(maxChars) || maxChars < 100 || maxChars > MAX_EXTRACT_CHARS) {
    throw new Error('maxChars must be an integer between 100 and ' + String(MAX_EXTRACT_CHARS))
  }
  const expression = `(() => {
    const kind = ${JSON.stringify(kind)}
    const selector = ${JSON.stringify(selector ?? null)}
    const maxItems = ${maxItems}
    const maxChars = ${maxChars}
    const scope = selector === null ? document : document.querySelector(selector)
    if (!scope) throw new Error('The extraction selector did not match an element')
    const ownMatch = query => scope.nodeType === 1 && scope.matches(query) ? [scope] : []
    const nodes = query => [...ownMatch(query), ...scope.querySelectorAll(query)]
    const text = element => (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500)
    let items
    let totalFound
    if (kind === 'tables') {
      const rows = nodes('table').flatMap((table, tableIndex) => Array.from(table.rows, (row, rowIndex) => ({
        tableIndex,
        rowIndex,
        cells: Array.from(row.cells).slice(0, 30).map(cell => text(cell).slice(0, 300)),
      })))
      totalFound = rows.length
      items = rows.slice(0, maxItems)
    } else if (kind === 'links') {
      const links = nodes('a[href]').map(link => ({ text: text(link), href: link.href.slice(0, 2_048), title: (link.title || '').slice(0, 300) }))
      totalFound = links.length
      items = links.slice(0, maxItems)
    } else {
      const listItems = nodes('li').map((item, index) => ({
        index,
        depth: (() => { let depth = 0; let parent = item.parentElement?.closest('li'); while (parent) { depth++; parent = parent.parentElement?.closest('li') } return depth })(),
        text: text(item),
      }))
      totalFound = listItems.length
      items = listItems.slice(0, maxItems)
    }
    const result = { kind, selector, totalFound, items, truncated: totalFound > items.length }
    while (JSON.stringify(result).length > maxChars && result.items.length > 0) {
      result.items.pop()
      result.truncated = true
    }
    return result
  })()`
  return withDebugger(tabId, async target => {
    const response = await debuggerCommand(target, 'Runtime.evaluate', {
      expression,
      returnByValue: true,
    })
    if (response.exceptionDetails !== undefined) {
      const detail = response.exceptionDetails.exception?.description
        ?? response.exceptionDetails.text ?? 'Page extraction failed'
      throw new Error(PAGE_ERROR_PREFIX + String(detail))
    }
    const result = response.result?.value
    if (!isRecord(result)) throw new Error('Chrome returned no structured extraction result')
    return { tabId, ...result }
  })
}

/**
 * Fetch one URL with a tab frame's session and return the bytes as base64.
 * The request runs inside the frame so it carries that page's cookies, origin,
 * and network path, and follows redirects under the page's own CORS rules.
 * When the page received a response it may not read (a cross-origin URL
 * without CORS), nothing more is fetched here: the result asks DSH for user
 * approval and carries a one-time token bound to this tab and URL, which
 * page.fetchFileRetry requires.
 */
async function fetchFileWithTabSession(params) {
  const tabId = requireTabId(params.tabId)
  const frameId = params.frameId === undefined ? 0 : requireFrameId(params.frameId)
  const url = fileSourceUrl(params.url)
  const payload = await runInFrame(tabId, frameId, fetchFileAsBase64, [url, MAX_FETCH_FILE_BYTES, 'page'])
  if (!isRecord(payload)) throw new Error('The tab returned no download result')
  if (payload.blockedByCors === true) {
    // Backstop: fetchFileAsBase64 never reports a blob: URL as CORS-blocked. The service worker cannot read a page's blob: URL, so it is never retried there.
    if (url.startsWith('blob:')) throw new Error('The blob: URL could not be read from this tab. It may have been revoked, or it was created in a frame this tab cannot read (a cross-origin iframe): pass the tabId and frameId of the creating frame, and save before the page revokes it.')
    return { tabId, frameId, needsApproval: 'cors-retry', url, retryToken: issueFetchRetryToken(tabId, url) }
  }
  if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
  return { tabId, frameId, ...payload }
}

/**
 * Run one user-approved credentialed fetch from the service worker. The token
 * must match the tab and the exact URL it was issued for, and is consumed
 * whatever happens. Redirects are not followed: a redirect returns its target
 * with a fresh token, so DSH can ask the user about that hop too.
 */
async function fetchFileApprovedRetry(params) {
  const tabId = requireTabId(params.tabId)
  const url = downloadUrl(params.url)
  consumeFetchRetryToken(params.retryToken, tabId, url)
  const redirects = []
  const requested = new URL(url).href
  const onBeforeRedirect = details => {
    if (details.tabId === -1 && details.initiator === self.location.origin) redirects.push(details)
  }
  const webRequest = chrome.webRequest
  webRequest?.onBeforeRedirect.addListener(onBeforeRedirect, { urls: ['http://*/*', 'https://*/*'], tabId: -1 })
  const findHop = () => redirects.findLast(details => details.url === requested)
  let payload
  try {
    payload = await fetchFileAsBase64(url, MAX_FETCH_FILE_BYTES, 'extension', 'manual')
    // The webRequest event can be dispatched after fetch() resolves.
    for (let waited = 0; payload?.redirected === true && findHop() === undefined && waited < 2_000; waited += 50) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } finally {
    webRequest?.onBeforeRedirect.removeListener(onBeforeRedirect)
  }
  if (!isRecord(payload)) throw new Error('The extension returned no download result')
  if (payload.redirected === true) {
    const hop = findHop()
    if (hop === undefined || typeof hop.redirectUrl !== 'string') {
      throw new Error('The server redirected the download, but the extension could not read the redirect target. Reload the unpacked extension so it has the webRequest permission.')
    }
    let location
    try {
      location = downloadUrl(hop.redirectUrl)
    } catch (error) {
      throw new Error('The server redirected the download to an unsupported URL: ' + String(error?.message ?? error))
    }
    return { tabId, needsApproval: 'redirect', url, status: hop.statusCode, location, retryToken: issueFetchRetryToken(tabId, location) }
  }
  if (typeof payload.error === 'string') throw new Error(PAGE_ERROR_PREFIX + payload.error)
  return { tabId, frameId: 0, ...payload }
}

/** An HTTP(S) download URL without embedded credentials, normalized. */
function downloadUrl(value) {
  const url = httpUrl(value)
  const parsedUrl = new URL(url)
  if (parsedUrl.username || parsedUrl.password) throw new Error('Download URLs cannot contain embedded credentials')
  return parsedUrl.href
}

/**
 * A URL dsh_browser_save_file may have a tab fetch: an HTTP(S) download URL, or
 * a blob: URL minted by a page (blob:https://host/uuid). A blob: URL is only
 * ever read from inside a page, never by the service worker, so only the
 * page path (fetchFileWithTabSession) uses this; retries keep using downloadUrl.
 */
function fileSourceUrl(value) {
  let url
  try {
    url = new URL(value)
  } catch {
    return downloadUrl(value)
  }
  if (url.protocol === 'data:') {
    throw new Error('data: URLs are not supported. Decode it into a Blob with dsh_browser_evaluate on the top-level page (no frameId), call URL.createObjectURL on it, then pass that blob: URL. The chrome-browser skill has the recipe.')
  }
  if (url.protocol !== 'blob:') return downloadUrl(value)
  // A blob: URL's origin is the inner URL's origin when that is HTTP(S), else "null".
  if (url.origin === 'null') throw new Error('Only blob: URLs created by an HTTP or HTTPS page can be saved')
  let inner
  try {
    inner = new URL(url.pathname)
  } catch {
    throw new Error('The blob: URL is invalid')
  }
  if (inner.username || inner.password) throw new Error('Download URLs cannot contain embedded credentials')
  return url.href
}

function issueFetchRetryToken(tabId, url) {
  const now = Date.now()
  for (const [token, entry] of fetchRetryTokens) {
    if (entry.expiresAt <= now) fetchRetryTokens.delete(token)
  }
  while (fetchRetryTokens.size >= MAX_FETCH_RETRY_TOKENS) {
    fetchRetryTokens.delete(fetchRetryTokens.keys().next().value)
  }
  const token = crypto.randomUUID()
  fetchRetryTokens.set(token, { tabId, url, expiresAt: now + FETCH_RETRY_TOKEN_TTL_MS })
  return token
}

function consumeFetchRetryToken(token, tabId, url) {
  const entry = typeof token === 'string' ? fetchRetryTokens.get(token) : undefined
  if (entry !== undefined) fetchRetryTokens.delete(token)
  if (entry === undefined || entry.expiresAt <= Date.now() || entry.tabId !== tabId || entry.url !== url) {
    throw new Error('This download retry was not offered by the extension for this tab and URL, or it expired. Run dsh_browser_save_file again.')
  }
}

/**
 * Fetch one URL and encode its body. Self-contained: it runs inside the tab
 * frame (via) 'page', and in the service worker as via 'extension'.
 * A page fetch that fails before any response is reported as CORS-blocked
 * only when a no-cors probe shows the server answered, so plain network
 * failures are reported instead of retried. With redirect 'manual', a
 * redirect answer is reported as { redirected: true } and not followed.
 */
async function fetchFileAsBase64(url, maxBytes, via, redirect = 'follow') {
  const requester = via === 'page' ? 'The page' : 'The extension'
  // A blob: URL lives in the storage key that created it: a cross-origin frame's blob needs that
  // frame, and the service worker can never read one. Never probe a blob: URL with no-cors, and
  // never report it as CORS-blocked (which would invite a retry).
  const isBlob = url.startsWith('blob:')
  const blobError = { error: 'The blob: URL could not be read from this tab. It may have been revoked, or it was created in a frame this tab cannot read (a cross-origin iframe): pass the tabId and frameId of the creating frame, and save before the page revokes it.' }
  let response
  try {
    response = await fetch(url, { credentials: 'include', cache: 'no-store', redirect })
  } catch (error) {
    if (isBlob) return blobError
    if (via === 'page') {
      try {
        await fetch(url, { mode: 'no-cors', credentials: 'include', cache: 'no-store', redirect: 'follow' })
        return { blockedByCors: true }
      } catch {}
    }
    return { error: requester + ' could not fetch the URL: ' + String(error?.message ?? error) }
  }
  if (redirect === 'manual' && response.type === 'opaqueredirect') return { redirected: true }
  if (response.type === 'opaque' || response.type === 'opaqueredirect') {
    if (isBlob) return blobError
    return via === 'page' ? { blockedByCors: true } : { error: requester + ' cannot read the response' }
  }
  if (!response.ok) return { error: requester + ' request failed with HTTP status ' + String(response.status) }
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { error: 'The file is larger than the ' + String(maxBytes) + '-byte limit' }
  }
  const blob = await response.blob()
  if (blob.size > maxBytes) return { error: 'The file is larger than the ' + String(maxBytes) + '-byte limit' }
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000))
  }
  return {
    via,
    finalUrl: response.url || url,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    contentDisposition: response.headers.get('content-disposition') ?? '',
    bytes: bytes.length,
    base64: btoa(binary),
  }
}

/**
 * Whether Chrome should skip its Save As dialog for a download. On by default:
 * downloads land in Chrome's download folder without a prompt. The extension
 * Settings Downloads panel can turn it off, and an explicit saveAs on one call
 * still wins over this setting.
 */
async function skipDownloadSaveDialog() {
  // The shared reader decides the unreadable-storage fallback once, for both the
  // worker and the Settings page.
  return readSkipSaveDialogEnabled(chrome.storage)
}

async function startDownload(params) {
  const url = httpUrl(params.url)
  const parsedUrl = new URL(url)
  if (parsedUrl.username || parsedUrl.password) throw new Error('Download URLs cannot contain embedded credentials')
  if (params.saveAs !== undefined && typeof params.saveAs !== 'boolean') throw new Error('saveAs must be a boolean')
  // An explicit saveAs wins; otherwise the Downloads setting decides, and it
  // skips the dialog by default.
  const skipSaveDialog = await skipDownloadSaveDialog()
  const saveAs = params.saveAs === true ? true : params.saveAs === false ? false : !skipSaveDialog
  const options = { url, saveAs }
  if (params.filename !== undefined) {
    if (typeof params.filename !== 'string' || params.filename.trim() === ''
      || params.filename.length > 255 || /[\\/:*?"<>|]/u.test(params.filename)
      || params.filename === '.' || params.filename === '..') {
      throw new Error('filename must be a simple file name without path separators')
    }
    options.filename = params.filename
  }
  const downloadId = await chrome.downloads.download(options)
  return getDownloadStatus(downloadId)
}

async function getDownloadStatus(downloadId) {
  if (!Number.isSafeInteger(downloadId) || downloadId < 0) throw new Error('downloadId must be a non-negative integer')
  const matches = await chrome.downloads.search({ id: downloadId })
  const item = matches[0]
  if (!item) throw new Error('No Chrome download matches that id')
  let filename = String(item.filename ?? '').split(/[\\/]/u).pop() ?? ''
  try { filename = decodeURIComponent(filename) } catch {}
  let origin = ''
  try { origin = new URL(item.url).origin } catch {}
  return {
    downloadId: item.id,
    state: item.state,
    filename,
    origin,
    bytesReceived: item.bytesReceived,
    totalBytes: item.totalBytes,
    paused: item.paused === true,
    canResume: item.canResume === true,
    danger: item.danger,
    error: item.error ?? item.interruptReason,
  }
}

async function debuggerCommand(target, method, params = {}, timeoutMs = DEBUGGER_COMMAND_TIMEOUT_MS) {
  const traceId = dragTraceByTab.get(target.tabId)
  const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function'
  const startedAt = hasPerf ? performance.now() : Date.now()
  if (traceId !== undefined) logDragTrace(traceId, 'cdp-command-start', { method })
  let timer
  let timedOut = false
  try {
    const sendPromise = chrome.debugger.sendCommand(target, method, params)
    let result
    if (isReliabilityTimerAvailable() && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      result = await new Promise((resolve, reject) => {
        timer = startReliabilityTimer(() => {
          timedOut = true
          reject(debuggerCommandTimeoutError(method, timeoutMs))
        }, timeoutMs)
        Promise.resolve(sendPromise).then(
          value => { stopReliabilityTimer(timer); timer = undefined; resolve(value) },
          error => { stopReliabilityTimer(timer); timer = undefined; reject(error) },
        )
      })
    } else {
      result = await sendPromise
    }
    if (traceId !== undefined) {
      logDragTrace(traceId, 'cdp-command-finished', {
        method,
        elapsedMs: Math.round((hasPerf ? performance.now() : Date.now()) - startedAt),
      })
    }
    return result
  } catch (error) {
    if (timedOut && method === 'Runtime.evaluate') {
      // The expression outlived its budget; ask Chrome to stop running it.
      try {
        const cleanup = chrome.debugger.sendCommand(target, 'Runtime.terminateExecution', {})
        Promise.resolve(cleanup).catch(() => {})
      } catch {}
    }
    if (traceId !== undefined) {
      logDragTrace(traceId, 'cdp-command-error', {
        method,
        elapsedMs: Math.round((hasPerf ? performance.now() : Date.now()) - startedAt),
        error: String(error instanceof Error ? error.message : error).slice(0, 200),
      })
    }
    throw error
  } finally {
    if (timer !== undefined) { stopReliabilityTimer(timer); timer = undefined }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  startConfiguredConnection()
  chrome.contextMenus.remove(ELEMENT_NOTE_MENU_ID, () => {
    void chrome.runtime.lastError
    chrome.contextMenus.create({
      id: ELEMENT_NOTE_MENU_ID,
      title: 'DSH Note Mode',
      contexts: ['all'],
      documentUrlPatterns: ['http://*/*', 'https://*/*'],
    }, () => {
      if (chrome.runtime.lastError) console.warn('Could not register DSH Note Mode menu')
    })
  })
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== ELEMENT_NOTE_MENU_ID || tab === undefined) return
  // Open the picker in the frame the menu was invoked on, so note mode works
  // inside iframes; the captured context target is validated per frame below.
  const frameId = info.frameId ?? 0
  void (async () => {
    const tabId = requireTabId(tab.id)
    const stack = await frameChainSegments(tabId, frameId)
    const parent = frameId === 0 ? null
      : (await chrome.webNavigation.getFrame({ tabId, frameId }).catch(() => undefined))?.parentFrameId ?? null
    await openElementNoteView(tab, 'pick', true, frameId, stack, parent)
  })().catch(() => {
    console.warn('Could not open DSH Note Mode on this page')
  })
})

function startConfiguredConnection() {
  // Chrome startup and extension load events can overlap. Run one startup check.
  startupConnectionTask ??= (async () => {
    await restoreSession()
    if (activeSession !== undefined) return
    const settings = await readConnectionSettings()
    if (!settings.autoConnect || !PAIRING_CODE_PATTERN.test(settings.pairingCode)) return
    await scheduleReconnect()
    await attemptAutoReconnect()
  })().catch(() => {})
}

chrome.runtime.onStartup.addListener(startConfiguredConnection)
// A worker that restarted (or a browser that reopened) resumes any download
// whose save report is overdue, then re-arms the alarm an extension reload
// cleared; the records themselves are in storage.local and survive both.
void (async () => {
  // Settle overdue records and re-arm the alarm independently: a transient
  // storage failure while expiring must not leave the alarm missing.
  await expireCaptureCleanups().catch(() => {})
  await ensureCaptureCleanupAlarm().catch(() => {})
  await ensureIdleWatchdogAlarm().catch(() => {})
})()
// On Chrome versions that expose this event, it also covers re-enabling an extension.
chrome.runtime.onExtensionLoaded?.addListener(startConfiguredConnection)

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === CAPTURE_CLEANUP_ALARM) {
    void expireCaptureCleanups().catch(() => {})
    return
  }
  if (alarm.name === OUTBOX_ALARM) {
    void kickOutbox({ reason: 'alarm', onlyDue: true }).catch(() => {})
    return
  }
  if (alarm.name === RECONNECT_ALARM) {
    void restoreSession().then(() => attemptAutoReconnect()).catch(() => {})
    return
  }
  if (alarm.name === IDLE_WATCHDOG_ALARM) {
    void checkIdleWatchdog().catch(() => {})
    return
  }
  if (alarm.name !== KEEPALIVE_ALARM) return
  // Fires even when the service worker was suspended; resume polling if still paired.
  void restoreSession()
})

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'DSH_TYPING_PREVIEW') {
    const optionsUrl = chrome.runtime.getURL('options.html')
    if (sender.id !== chrome.runtime.id || sender.url?.split(/[?#]/u, 1)[0] !== optionsUrl) return false
    sendResponse(message.example === undefined
      ? { steps: typingPreviewSteps(message.settings) }
      : { plans: typingExamplePlans(message.example, message.settings) })
    return false
  }
  if (['DSH_POI_MODE', 'DSH_POI_LIST', 'DSH_POI_ALL', 'DSH_POI_SELECTED',
    'DSH_POI_OPEN_SAVED', 'DSH_POI_DELETE_SAVED', 'DSH_POI_EDITOR',
    'DSH_POI_ENTER_FRAME', 'DSH_POI_LEAVE_FRAME'].includes(message?.type)) {
    void handlePoiMessage(message, sender).then(sendResponse, error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (['DSH_NOTE_MODE', 'DSH_NOTE_LIST', 'DSH_NOTE_ALL', 'DSH_NOTE_SELECTED',
    'DSH_NOTE_OPEN_SAVED', 'DSH_NOTE_DELETE_SAVED', 'DSH_NOTE_REATTACH', 'DSH_NOTE_EDITOR',
    'DSH_NOTE_ENTER_FRAME', 'DSH_NOTE_LEAVE_FRAME'].includes(message?.type)) {
    void handleElementNoteMessage(message, sender).then(sendResponse, error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (message?.type === 'status') {
    void (async () => {
      try {
        await restoreSession()
        let operations = { active: 0, pendingDelivery: 0, total: 0 }
        try {
          operations = (await operationStatusSummary()).operations
        } catch (error) {
          recordDiagnostic('status-error', { detail: safeErrorText(error) })
        }
        sendResponse({
          connected: activeSession !== undefined,
          origin: activeSession?.origin,
          transport: transportName(),
          operations,
        })
      } catch (error) {
        sendResponse({
          connected: activeSession !== undefined,
          origin: activeSession?.origin,
          transport: transportName(),
          operations: { active: 0, pendingDelivery: 0, total: 0 },
          error: error instanceof Error ? error.message : String(error),
        })
      }
    })()
    return true
  }
  if (message?.type === 'DSH_RECOVERY_STATE') {
    void (async () => {
      try {
        await restoreSession().catch(() => {})
        sendResponse(await recoveryStateSnapshot())
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return true
  }
  if (message?.type === 'DSH_RECOVERY_RETRY') {
    void (async () => {
      try {
        const pending = await kickOutbox({ reason: 'manual', immediate: true })
        sendResponse({ ok: true, pending })
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return true
  }
  if (message?.type === 'DSH_RECOVERY_RESET_TAB') {
    void (async () => {
      try {
        if (!Number.isSafeInteger(message.tabId) || message.tabId < 0) {
          throw new Error('A valid Chrome tabId is required')
        }
        const result = await resetTab(message.tabId)
        sendResponse({ ok: true, ...result })
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return true
  }
  if (message?.type === 'disconnect') {
    stopReconnect()
    void disconnect().then(() => sendResponse({ ok: true }), error => sendResponse({
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }))
    return true
  }
  if (message?.type === 'pairAuto') {
    void (async () => {
      try {
        await restoreSession()
        if (activeSession === undefined) {
          const settings = await readConnectionSettings()
          if (!PAIRING_CODE_PATTERN.test(settings.pairingCode)) {
            throw new Error('Save the pairing code from DSH Web in extension Settings')
          }
          reconnectWanted = true
          if (settings.autoConnect) await scheduleReconnect()
          try { await attemptAutoReconnect() } finally {
            if (!settings.autoConnect) stopReconnect()
          }
        }
        sendResponse({ ok: activeSession !== undefined, origin: activeSession?.origin })
      } catch (error) {
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    })()
    return true
  }
  return false
})

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'DSH_CURSOR_ARRIVED' && Number.isInteger(message.moveSequence)) {
    const finish = cursorArrivals.get(message.moveSequence)
    if (finish !== undefined) finish()
  }
  return false
})

chrome.webRequest.onBeforeRedirect.addListener(details => {
  void rememberNoteRedirect(details)?.catch(() => {})
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] })

chrome.tabs.onRemoved.addListener(tabId => {
  releaseTabOperationEntries(
    tabId,
    operationInterruptedError(TAB_CLOSED_INTERRUPTED_MESSAGE),
    { preserveActiveMethod: 'tabs.close', event: 'tab-close', detail: 'tab ' + tabId },
  )
  recordDiagnostic('tab-close', { detail: 'tab ' + tabId })
  void chrome.storage.session.remove([noteDraftKey(tabId), noteViewKey(tabId)]).catch(() => {})
  void clearNoteRedirectOnNavigation(tabId).catch(() => {})
  overlayTabs.delete(tabId)
  activeDebuggerTargets.delete(tabId)
  browserDialogs.delete(tabId)
  captureSessions.delete(tabId)
  clearTabFrameState(tabId)
})
chrome.debugger.onEvent.addListener(onBrowserDialogEvent)
chrome.debugger.onEvent.addListener(recordCaptureEvent)
chrome.debugger.onEvent.addListener(recordFrameChildEvent)
chrome.debugger.onDetach.addListener(source => {
  if (Number.isInteger(source.tabId)) {
    const tabId = source.tabId
    const tracked = activeDebuggerTargets.get(tabId)
    if (tracked !== undefined) {
      activeDebuggerTargets.delete(tabId)
      releaseTabOperationEntries(
        tabId,
        operationInterruptedError(DEBUGGER_DETACHED_INTERRUPTED_MESSAGE),
        { preserveActiveMethod: 'tabs.close', event: 'tab-detach', detail: 'tab ' + tabId },
      )
      recordDiagnostic('tab-detach', {
        detail: 'tab ' + tabId + (source.reason ? ' (' + safeErrorText(source.reason) + ')' : ''),
      })
    }
    browserDialogs.delete(source.tabId)
    captureSessions.delete(source.tabId)
    clearTabFrameState(source.tabId)
  }
})
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, documentLifecycle, url }) => {
  if (frameId !== 0 || (documentLifecycle && documentLifecycle !== 'active')) return
  browserDialogs.delete(tabId)
  void clearNoteRedirectOnNavigation(tabId, url).catch(() => {})
})
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || changeInfo.url !== undefined) overlayTabs.delete(tabId)
})

void initializeReliability()
