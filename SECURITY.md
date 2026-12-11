[Under Draft Revisions]

# Security Policy

## What this project is

Chrome Controller is an automation I/O surface for a DeepSeek Harness agent. Work comes in (a form that needs the same entry, a spreadsheet that needs checking, a request that needs filing, a file that needs saving), the agent performs it through the user's existing Chrome session, and a verified result comes back out. It is not a general browser automation framework and it is not a replacement for Puppeteer or Playwright. The extension and the plugin are still being shaped around that workflow, and their behavior will keep changing.

## Reporting a vulnerability

Please do not open a public issue, pull request, or discussion for a security problem.

Report it privately through GitHub's **Report a vulnerability** form:

https://github.com/cyberofficial/dsh-plugin-chrome-controller/security/advisories/new

That form creates a private advisory visible only to the maintainer. Include:

- the version (from `package.json`, or the extension version in `chrome://extensions`), and whether the plugin, the Chrome extension, or both are affected;
- the exact tool call, parameters, and page state needed to trigger it;
- what an attacker gains: data read, action taken, or privilege crossed;
- the browser, operating system, and DSH version used, and whether it reproduces in a real Chrome;
- any mitigation you already know of.

If the form is unavailable to you, open a public issue that asks only for a private contact channel and disclose no details there.

You can expect an initial response within 7 days. If the report is accepted, you will get an assessment, a fix timeline, and credit in the release notes unless you ask to stay anonymous. If it is declined, you will get the reasoning.

## Evidence standard

A report has to demonstrate an actual threat, or a demonstrated possibility of one, against a supported release in a real Chrome browser. A reproduction through mocked Chrome APIs, a mocked bridge, or a unit test harness shows what the code does; it does not show reachability or impact. Reports that stop at mocked behavior are treated as hardening input, not as vulnerability reports.

For a report to be accepted, expect to show one of:

- an end-to-end reproduction in real Chrome with a concrete gain, such as data the user did not ask for entering the transcript, a credential captured, a file exfiltrated, or DSH control reached;
- or a specific attack chain whose real-browser preconditions were tested rather than assumed.

## Supported versions

Security fixes land on `dev` and reach `master` with the release that ships them. Only the latest published release is supported. `dev` is the experimental branch where changes are tried; it is not a supported security surface.

| Version | Supported |
| ------- | --------- |
| Latest published release | :white_check_mark: |
| Older releases | :x: |
| `dev`, unreleased branches, forks, and local builds | :x: |

The plugin and the Chrome extension are versioned together. Run matching versions; a stale extension is not a supported configuration.

## Security model

- **The user is the authority, not the page.** Page text, HTML, console output, network bodies, screenshots, and saved page metadata are untrusted. The plugin marks page-authored results with a nonce fence and the skill tells the model to treat them as data. The fence is a provenance hint, not an authorization control.
- **The product does not ask for approval.** It is unattended automation: tools run under the user's instruction and do not prompt per action, and security fixes are not designed around per-call approval. The Settings opt-ins (Site access, clipboard, Unsafe downloads) are user configuration, not a prompt.
- **The extension has broad reach by design.** `debugger`, `tabs`, `downloads`, `webNavigation`, `webRequest`, `scripting`, clipboard, and `<all_urls>` host permissions are required for browser automation. Site access can narrow where the extension acts; it is not a sandbox for the extension process.
- **Downloads and saves fail closed by default.** Workspace writes run under the DSH sandbox. An unconfined write happens only when the host reports no usable sandbox backend and the user enabled **Unsafe downloads** behind a risk acknowledgement. That path is documented as unsafe; it is not a vulnerability.
- **The extension only touches what the clicked tab itself reports.** Downloads and popups it did not observe starting are left alone, even on the same site, because it cannot prove ownership.
- **Only local code ships.** There is no remote script, no `eval` of remote content, and the extension is installed unpacked from this repository.
- **Capture history is bounded and metadata-only by design.** A persistent network or console capture keeps at most 200 redacted network records or 200 console entries in service-worker memory. Stored network records are bounded per record: header count and value length, redirect count, and a hard serialized-size cap that trims an oversized record in place. Console entries are stored as the captured bounded text (up to 1,000 characters per argument and 2,000 per message) and can contain private page data; only network metadata passes through the redactors. The buffer never stores a request or response body: a `dsh_browser_network` get call with `includeBody` reads one body from Chrome for that reply only, and the buffer does not retain it. The buffer is dropped when the debugger detaches, the tab closes, the session disconnects, or the extension restarts. Recording starts only when a capture start call asks for it; an attached tab with no started capture records nothing.

## Scope

In scope:

- **Page-to-extension privilege boundaries.** Anything that lets page script make the extension do something it was not asked to do, read data it should not, or influence a decision the extension is supposed to make on its own side. The extension deliberately runs target resolution, viewport reads, and hit tests in isolated worlds and holds selected elements as CDP nodes rather than re-resolving them by position; bypasses of those are security issues.
- **The provenance fence.** A way for page text to escape an `<UNTRUSTED_PAGE_CONTENT nonce=...>` block, forge a marker with a matching nonce, or otherwise reach the model outside the boundary the plugin claims.
- **Pairing and authentication.** Weaknesses in the pairing code, the pair and session tokens, origin checks, or the Host fence that would let another origin or process drive the extension, or let the extension be driven by a page the user did not pair with. A way for a page or another origin to obtain the pairing code or a session token is in scope; the agent reading pages the user's own Chrome session can open is not.
- **Sandbox and workspace writes.** Anything that escapes the `.tmp/downloads/` write path, bypasses `ctx.sandbox` confinement, or makes an unconfined write happen without the **Unsafe downloads** opt-in. A `confined: false` result is expected only on that opt-in path.
- **Site access on main tab URLs.** A path where the filter acts on a main tab URL in a way that ignores a whitelist or blacklist rule (navigate, tab open, history back and forward, note and point lookups).
- **Frame-scoped evaluate and upload authorization.** A path where `dsh_browser_evaluate` or `dsh_browser_upload` with `frameId` runs without checking the frame document's effective origin (its own URL, a blob origin, or the nearest ancestor URL for a document without a URL of its own) against Site access, or acts on a frame document that navigated after the check. The check is repeated on the exact frame record the action resolves and runs in. Frame reads stay governed by the main tab URL, as documented.
- **Downloads the capture proves it owns.** A way to cancel or erase a download that the capture did not observe through the clicked tab.
- **Clipboard gate.** Reading or writing the clipboard without the user's clipboard acknowledgement and enablement in Settings.
- **Capture buffer boundaries.** A way to make a persistent capture store a request or response body, an unredacted sensitive value, or records for a tab whose capture was not started. A finding that depends on reading a capture buffer after a debugger detach, a tab close, a disconnect, or an extension restart is out of scope, because the buffer is gone by design.
- **Remote code and injection.** Remote script loading, `eval`, injected-string execution that is not a local literal, or anything that would violate Manifest V3's CSP.

Out of scope, as documented design:

- **Page content steering the model.** A malicious page convincing the model to take an action the user did not ask for is the model-following problem the fence and the skill address. Report a fence bypass, not a jailbreak.
- **No approval prompts, by design.** Findings whose remedy is a per-call approval prompt, or a new Settings acknowledgement for ordinary automation actions, are outside the threat model. The product is unattended work in and work out.
- **Site access outside main tab URLs, except the frame action check.** The filter is a best-effort convenience for main tab URLs, off by default. Frame-scoped evaluate and upload check the frame's effective origin as described in scope; all other child-frame traffic, service-worker fetches, download URLs, capture sources, and network records are not filtered, and an allowed tab may contain a cross-origin iframe. Bypassing the filter through those other routes is not treated as a vulnerability.
- **Same-origin identical-URL frame identity.** The frame stamp is matched in an isolated world and bound by URL, so two same-origin documents with the identical URL cannot be told apart at the DOM level. A frame action never leaves the origin checked for the requested frame, so this residual stays within that origin.
- **Model access to the user's own pages.** The browser tools can read what the user's Chrome session can read, including loopback pages such as the paired DSH Web UI. That is the automation surface, not a privilege boundary by itself.
- **Sensitive data by design.** `dsh_browser_network` with `includeSensitiveData`, `dsh_browser_workbook_file`, `dsh_browser_evaluate`, and `dsh_browser_save_file` return page and session data because that is their purpose. The tool descriptions warn about it.
- **Download ids.** `dsh_browser_download` status and cancel act on Chrome download ids, not an ownership boundary.
- **Broad browser permissions.** The permissions listed under the security model are required for the product and are not minimized.
- **Missing hardening with no demonstrated impact.** The absence of a control that no reachable path violates is not a vulnerability.
- **Mocked, harnessed, or otherwise unreal evidence.** Code-shape demonstrations and unit tests do not establish reachability or impact, and are treated as hardening input.
- **Unsupported builds.** Reports against `dev`, forks, or local builds are out of scope unless the behavior is also demonstrated on the latest published release.
- **Attacks that require control of the browser profile, the extension's storage, the machine, or the pairing code.**
- **Bugs in Chrome, DevTools, or DeepSeek Harness that reproduce without this plugin.** Report those upstream.

## Hardening notes for deployers

- Pair only over loopback or HTTPS, and only on networks you trust. The pairing code authenticates the extension routes.
- Enable **Site access** with a whitelist if the browser profile holds sessions you do not want an agent to reach.
- Leave **Unsafe downloads** off unless the host genuinely has no sandbox backend, and understand that a symlink or directory swapped during such a save can redirect the write.
- Leave **Clipboard access** off unless the task needs it.
- Keep the extension and the plugin at the same version, and reload both after an update.

## Disclosure

This project follows coordinated disclosure. Please give a reasonable window to fix and release before publishing details. There is no paid bounty.
