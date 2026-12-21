# Chrome Controller for DeepSeek Harness

https://github.com/user-attachments/assets/ce72343e-1abb-431f-9be5-6c90a1bb6c60

Put your DeepSeek Harness agent to work in the Chrome window you already use. Watch it fill a form, check a worksheet, or trace a broken request in the tabs and apps where you're signed in.

[Get started](#get-started) | [What you can do](#what-you-can-do) | [Release downloads](https://github.com/cyberofficial/dsh-plugin-chrome-controller/releases) | [Browser skill](skills/chrome-browser/SKILL.md)

## How it works

- The **Chrome extension** pairs your Chrome profile to DSH Web and carries out actions through Chrome's debugger API. You can see the virtual cursor sweep between controls along a Bézier arc and watch text appear keystroke by keystroke. The virtual cursor hides itself after 5 seconds without movement; an explicit hide lasts until the next movement or show.
- The **DSH plugin** adds the browser tools, pairing settings, and the `/chrome-browser` skill to DeepSeek Harness. Actions on a tab run in order, and work on different tabs can run in parallel. DSH sessions share the paired browser.

## What you can do

| Workflow | What it looks like |
| --- | --- |
| **Forms and review** | Fill drafts and choose options in searchable dropdowns across tabs. Stage up to four Save or Submit clicks for review in DSH Web. Choose **Approve once**, **Skip**, or **Needs changes** for each tab. |
| **Paginated tables** | Follow a table's Next control and collect the rows as JSON or CSV. Choose the columns you need and check why the tool stopped. |
| **Browser dialogs** | When a JavaScript confirmation or prompt interrupts a tab, review the dialog in DSH Web and choose how Chrome should respond. |
| **Workbooks** | Check the active sheet and select cells or ranges in Excel Online and Google Sheets. Workbook tools activate their target tab automatically (waiting about 1.5 seconds when switching tabs so Excel focus settles). In Excel Online, edit one cell through the formula bar and read the selection back, read ranges when the editor exposes a compatible API, or scan an area with the name box for a Markdown table (the cell limit and large-scan opt-in are in Chrome Controller settings (Spreadsheet Settings tab, Excel Online section); default 100 cells, maximum 1020 x 1020 cells, large scans over 100 x 100 cells are disabled by default, and the settings page shows a rough time estimate). For Google Sheets, use the dedicated `dsh_browser_google_sheets` tool for status, navigation, edits, range reads (displayed values via clipboard), copy/cut/paste/cancel through Google Sheets' native clipboard commands, area tables, probing, and CSV export; The cell limit and large-read opt-in are in Chrome Controller settings (Spreadsheet Settings tab, Google Sheets section); default 10,000 cells, maximum 1020 x 1020 cells, large reads over 100 x 100 cells are disabled by default. Clipboard access must be enabled for range reads and for copy/cut/paste; copy/cut overwrite the clipboard. For Excel Online copy, cut, paste, and pending-copy cancellation, use `dsh_browser_workbook_clipboard` (Clipboard access must be enabled; copy/cut overwrite the clipboard, and paste accepts external TSV/HTML placed with `dsh_browser_clipboard_write`). For column-width or row-height resizing, use `dsh_browser_workbook_resize` with `provider` set to `google-sheets` or `excel-online`, `axis` set to `column` or `row`, a 1-based `index`, and either a signed `deltaPx` drag or `action: "autofit"`; it drags or double-clicks the visible header boundary, verifies before/after positions, and supports visible top-left boundaries in LTR layouts; pass `sheetName` to target a visible sheet tab, otherwise the active sheet is used. To resize several columns or rows together, highlight whole columns or rows and pass the last highlighted column/row as `index`; the trailing boundary is dragged and the whole highlighted group resizes. For extending formulas or series and fill-down, use `dsh_browser_workbook_fill` with `provider`, `source`, and either `destination` or `action: "fill_down"`; Google Sheets has no fill-options popup, while Excel drags can choose `seriesMode` copy or series from Auto Fill Options, and Clipboard access must be enabled for read-back verification. When using keyboard copy or paste chords in Excel Online or Google Sheets, click inside the grid first: some browsers require an actual click in the spreadsheet before the clipboard shortcuts work. |
| **Notes and click targets** | Attach instructions to an element with **Note Mode**, or mark a place for the agent to click with **Points of Interest**. Opt in to context matching to find possible note targets after layout changes. |
| **Embedded apps and live updates** | Inspect and scroll inside accessible frames, including cross-origin frames. Evaluate JavaScript or attach a file inside a frame, including an out-of-process cross-origin frame. Watch several elements in one iframe, or arm a main-page wait before triggering a change. |
| **Automation and debugging** | Run a sequence of clicks, typing, scrolling, and waits. Take screenshots, inspect page content, or capture console errors and network activity during a reproduction. Start a persistent capture to record across several calls and read it incrementally, or fetch one buffered request with its opted-in bodies. |
| **Element diagnostics and edits** | Ask why one element looks or behaves as it does: read its tag, DOM path, box model, computed styles, inline style, matched stylesheet rules, and attributes with read-only `dsh_browser_inspect`. Change its inline style or a matching rule with `dsh_browser_style`, or set and remove attributes with `dsh_browser_set_attribute`, in the main document or any frame from `dsh_browser_frames`. Both capabilities are off by default in **Developer tools**. |
| **Signed-in downloads** | Save supported files of up to 10 MiB from a signed-in tab to your DSH session workspace. A credentialed cross-origin retry requires approval. Regular Chrome downloads go to the browser's computer. |

Form review covers the staged click on a standard HTML form in the main document. The extension rechecks the form and button before clicking. Some sites autosave during entry. Recognized sensitive values are masked in the review, and other previewed values may appear in the DSH session transcript.

## Get started

You'll need **Chrome 125 or later** and **DeepSeek Harness Web**. [DeepSeek Harness setup](https://github.com/deepseek-ai/deepseek-harness#run)

1. **Install the DSH plugin.** Clone or download this repository on the machine running DSH. Replace the example path with the full path to your checkout.

   ```sh
   dsh plugin --profile web add "link:C:/path/to/dsh-plugin-chrome-controller"
   ```

   Restart DSH Web and reload its page.
2. **Load the Chrome extension.** On the computer running Chrome, open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** to select the repository's `extension` folder.
3. **Copy the pairing details.** In signed-in DSH Web, open **Settings** > **Chrome browser** and copy the **DSH Web origin** and **Pairing code**. You can also open `/api/dsh-browser-extension/pairing` on the DSH Web origin.
4. **Connect from Chrome.** Open **Settings** in the extension popup, enter the origin and code in **Connection**, and click **Save connection**. Return to the popup and click **Connect to DSH Web**. The popup shows **Connected to DSH Web** when pairing succeeds, and the connection runs in the background.

After updating the plugin or extension, reload both: restart DSH Web and refresh its page, then reload the unpacked extension from `chrome://extensions`. Extension changes, such as the download Save As default, only take effect after that reload.

### Remote DSH Web

The default local origin is `http://127.0.0.1:3080`. For remote DSH Web, use an HTTPS origin reachable from Chrome. DSH must trust that host, which you can configure with `--trusted-host <host>`. If you use a reverse proxy, preserve the original `Host` header and forward both `/api/dsh-browser-extension/` and `/dsh-browser-extension/` on that origin to DSH. [DSH deployment guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/public-deployments.md)

## Try it in DSH Web

Ask the agent to use `/chrome-browser`. Give it the tab titles and the details to enter, then set a review checkpoint.

> Use my open request tabs. Read my saved page notes, then fill the forms with the details below. Show me the pending Save clicks in DSH Web so I can review each tab. After I decide, verify the outcome for each form I approved.

The included skill has examples for choosing the right tab and frame, watching changes, working in spreadsheets, and verifying what a site did after an action. [Read the browser skill](skills/chrome-browser/SKILL.md)

## Extension settings

- In **Connection**, turn on **Connect automatically** to pair at Chrome startup or extension reload and retry after interruptions. To replace a pairing code, rotate it in DSH Web, then save the new one in the extension.
- In **Site access**, set a **Whitelist** or **Blacklist** for main tab URLs. The filter is off by default. `http://127.0.0.1:3080/` matches just that URL. `http://127.0.0.1:3080/*` covers all paths, queries, and fragments on that origin. A bare domain like `example.com` covers the domain and its subdomains on any port.
- In **Note Mode**, turn on **Match saved notes by page context** to suggest matches after a layout change. Use **Reattach** in Page Notes to confirm or replace a target. The setting is off by default.
- In **Developer tools**, enable **Allow DevTools-style element inspection** to let `dsh_browser_inspect` read one element's box, computed styles, inline style, matched stylesheet rules, and attributes in the main document. Enable **Allow DevTools-style element editing** to let `dsh_browser_style` change an element's inline style or a matching stylesheet rule and `dsh_browser_set_attribute` set or remove attributes, in the main document and in any frame selected with `frameId` (including nested cross-origin frames). Both settings are off by default. Inspection is read-only. Edits are visible to the page's user: an inline edit reverts on reload, while a rule edit mutates the page's stylesheet and lasts until that sheet is replaced or the page reloads.
- System **Clipboard** access is off by default. Acknowledge and enable it to let DSH read or replace the clipboard and paste with Ctrl+V. The paste tool can fall back to fast typing when clipboard access is off or the paste fails.
- **Downloads** skips Chrome's Save As dialog by default, so `dsh_browser_download` saves straight to Chrome's download folder. Clear **Save downloads without asking where to put them** in the **Downloads** tab to have Chrome ask for every `dsh_browser_download` call, or pass `saveAs: true` for one call. The setting only governs `dsh_browser_download`. WIP (may or may not work depending on the browser settings): the capture tool tries to suppress Chrome's Save As dialog for a page download, but Chrome does not allow the extension's debugger session to change download behavior, so the suppression may fail. Turn off Chrome's own "Ask where to save each file before downloading" preference before using `dsh_browser_capture_download`, or use `dsh_browser_save_file` when the file has a usable URL. Chrome's own "Ask where to save each file before downloading" preference can still show the dialog for other downloads.
- **Unsafe downloads** is off by default. Acknowledge the risk and turn it on to let `dsh_browser_save_file` write without sandbox confinement when the DSH host has no usable sandbox backend. A working sandbox is always used when one is available.
- In **Interaction timing**, adjust typing pauses, cursor movement, drag duration, and the spacing between sequence steps. Play previews to see how your settings feel before saving. **Allow dsh_browser_type_fast** governs `dsh_browser_type_fast` and `type_fast` sequence steps only; it is off by default. While it is off, those requests silently use human keystroke timing, accept at most 2,000 characters, and may need a raised `operationTimeoutMs` because they type at human pace. The paste tool's own fast fallback still types at zero delay while this is off, including when clipboard access is on but the paste does not verify, and `dsh_browser_type_human` with `delayMs: 0` is separate. This setting is a default-off consent gate, not an enforced zero-delay lock.

For long typing tasks, raise `operationTimeoutMs` in the DSH plugin configuration. Standard browser operations default to 30 seconds. For example, `300000` sets a five-minute bridge timeout. Change waits have a separate 10-minute default. A shorter DSH execution deadline can end either kind of operation.

## License

Released under the MIT License.
