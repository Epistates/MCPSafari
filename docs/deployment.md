# Deployment and support boundaries

[Documentation](README.md) · [Tool reference](tools.md) · [Saved profiles](profiles.md)

[Launch policies](#launch-policies) · [Approvals](#independent-adoption-approval) · [Audit records](#local-audit-retention) · [Restrictions](#optional-restrictions) · [Catalogs](#catalog-and-result-options) · [HTTP](#shared-http-daemon)

## Choose a deployment

| Need | Start with | Verify |
| --- | --- | --- |
| Inspect existing pages quietly | [Background reader](profiles.md) | Confirm an existing listener can answer `read_page`. |
| Let an agent work in new tabs | [Owned quick start](../README.md#quick-start) | Check `status` and open a tab on the allowed origin. |
| Hand over a specific existing tab | Adopted mode with [approval](#independent-adoption-approval) | Confirm the tab before granting control. |
| Test a site with synthetic data | [Owned QA](qa.md) in a dedicated Safari profile | Check the exact origin and storage grants. |
| Share a listener between local clients | [HTTP daemon](#shared-http-daemon) | Initialize each client separately and keep its session ID. |

## Installation boundaries

Deploy matching app and CLI builds. Source builds target macOS 15 or later. Check the [installation guide](setup.md) for release requirements and the [development guide](development.md) for CI coverage. Test website grants, profile selection and dialogs in the actual Safari environment.

Review the MCP client’s model-provider, retention and approval settings before using a signed-in account. Page results, traces, logs and screenshots may contain private information. Treat page-generated network and console records as untrusted. Review [browser access and data](../SECURITY.md#browser-access-and-data) and [site preferences](profiles.md#site-preferences).

Configure restrictions in the trusted launcher. Each process enforces its own settings. A saved profile does not enforce an organization-wide policy. Check the effective policy with `status` and the local installation with `mcp-safari doctor`.

## Launch policies

Configure the environment of the MCP server in the trusted client or launcher.
Restart the server after a change. Bridge protocol 3 requires matching app and CLI
builds. Reload open pages after updating. The bundled command in new releases is
`/Applications/MCPSafari.app/Contents/Helpers/mcp-safari`.

| `MCP_SAFARI_MODE` | Scope |
| --- | --- |
| `personal` (default) | Standard tools, including access to unleased user tabs and profile-wide operations. |
| `read-only` | `status`, `tabs_context`, `snapshot`, `find`, `read_page` and `wait`. Reading a page can still trigger a Safari access prompt. |
| `owned` | Work in tabs created by this server run or its configured workspace. |
| `adopted` | Also allow the client to lease a tab through `select_tab` with an explicit handle and `adopt: true`. The client chooses the tab. Enable [independent approval](#independent-adoption-approval) for a local confirmation. |

Managed modes disable native input and tracing. Owned and adopted modes also
exclude window resize, cookie clearing, screenshots, file uploads and drops.
JavaScript evaluation is disabled in both by default. [Development mode](qa.md#development-mode)
can enable it in owned tabs on up to 100 exact test origins. Managed and private tab listings withhold titles and
URLs and return `access: "unknown"`. Creating a managed or private tab reports
the URL requested by the caller and withholds redirect metadata. The personal listing can use historical
site access information. See [permission caching](../SECURITY.md#tabs-on-sites-you-have-not-granted).

Tab leases apply across server runs in a Safari profile. The extension records
the authenticated run fingerprint in Safari session storage when available.
A lease can survive a worker restart and a CLI disconnect. Release it before
exiting with `select_tab` and `release: true`. This leaves the tab selected and
revokes close permission. Closing the tab or ending the Safari session clears
the lease. Adoption never grants permission to close a user's tab. After a loss
of session storage, prior close rights cannot be recovered.

### Resume owned tabs after a restart

For sequential jobs under a trusted supervisor, generate a private UUID once
with `uuidgen` and pass it as `MCP_SAFARI_WORKSPACE` in owned mode. Store it
with that job's launcher settings. Keep the same dedicated profile and origin
policy. Never derive it from a project name, client request or tab number.
Anyone who controls the local launch environment can reuse the authority.

Stop the old process first. A local file lock rejects concurrent use of the
same UUID. It cannot cancel an operation the extension already dispatched.
After restarting, use `tabs_context` to rediscover handles, verify the intended
page and check the previous outcome before continuing. The workspace restores
ownership, including close rights, only while the extension still holds the
lease. Profile numbers, pins, result receipts and trace handles are run-specific.
Releasing a tab relinquishes that lease. Without this setting every run
gets independent ownership.

### Independent adoption approval

Set `MCP_SAFARI_MODE=adopted` and `MCP_SAFARI_CONFIRM_ADOPTION=1` to require
local approval for each explicit adoption request. Approval is off by default.
Enabling it in another mode prevents launch. The macOS alert defaults to Deny
and expires after 30 seconds. It requires the server account to have an active
local console session. A missing session, failed alert, cancellation or timeout
leaves the request unapproved.

Check the profile-qualified handle, window number, one-based tab position
and focus request before choosing Allow. Deny if unsure. The alert excludes
page titles and client-supplied text. The server checks the handle and position
again before sending the request. Approval covers the tab across navigation.
Use origin restrictions to narrow access within the lease. Ordinary commands
on a leased tab receive no additional approval prompt.

### Operator maintenance

Use `MCP_SAFARI_MAINTENANCE=1` only in a dedicated personal-mode launch.
The server exposes exactly `status` and `reload_extension`. Leave
`MCP_SAFARI_TOOLS` unset or list exactly these two names. Maintenance
excludes background-only, clipboard and Apple access. The flag is off by
default. Require operator approval in your client. The confirmation field
records caller intent and cannot establish who requested the operation.

1. Release all tab leases, stop traces and finish other work. Stop other MCP
   hosts. Reloading the extension can discard worker and session state.
2. Allow 25 seconds from listener startup for profile discovery. Check
   `status` for exactly one connected profile and copy its handle.
3. Only on explicit operator request, call
   `reload_extension({"profile":"p0","confirm":true})` with that handle.

The authenticated worker checks for a single host, available session
storage, no leases, traces or concurrent bridge requests, and runtime
support for reloading. It acknowledges before attempting one reload.
The server waits up to 20 seconds for a newly authenticated connection
on the same profile and a different random worker identifier. A socket
reconnect alone cannot establish success. These checks cover visible state
and cannot detect dormant profiles or eliminate races with other hosts.

After an accepted or uncertain attempt the host refuses another reload in
the same run. On `outcome_unknown`, inspect Safari and `status` manually.
Never retry automatically. This tool cannot enable a disabled extension,
repair a disconnected worker or change Safari settings.

### Local clipboard approval

Set `MCP_SAFARI_CLIPBOARD=1` only in an interactive personal session with
`full` or `compact` discovery. The tool is disabled by default and incompatible
with background-only operation. To allow only this tool, also set
`MCP_SAFARI_TOOLS=clipboard`. The allowlist alone cannot enable it.

This flag controls the MCPSafari tool only. Safari controls the web Clipboard API.
Page JavaScript may overwrite the clipboard without an MCPSafari prompt even
when the tool is off. To exclude client-supplied JavaScript, set
`MCP_SAFARI_CATALOG=core` or use an `MCP_SAFARI_TOOLS` allowlist that omits
`javascript_tool`. These settings leave the site's own scripts running.

Every `clipboard` call requires a separate macOS confirmation, with Deny as the default
and a 30-second timeout. The alert omits clipboard contents and caller text.
Only approve a requested operation when you trust the client and its data
handling. The system clipboard can contain credentials or personal information.

- `clipboard({"operation":"read"})` sends plain text to the client. The server
  rejects missing, invalid or oversized UTF-8 data. AppKit can load the entire
  representation before the server checks the 16 KiB limit.
- `clipboard({"operation":"write","text":"example"})` replaces all clipboard
  formats with at most 16 KiB of UTF-8 plain text. The response reports the
  byte count. There is no readback, automatic paste or restoration.

The server checks the clipboard change count before proceeding and after
reading. AppKit provides no atomic conditional replacement. A concurrent
change or write failure can leave the clipboard empty or changed. Inspect
the clipboard before retrying an uncertain write. This tool is unavailable
inside `run_steps`. Site permissions, native keyboard shortcuts and scripted
file paste events remain separate.

### Local audit retention

Set `MCP_SAFARI_AUDIT_DIR` to an absolute path to a dedicated, existing local
directory owned by the server account with mode `0700`. Start with an empty
directory outside upload and artifact roots. This optional sink works
independently of `MCP_SAFARI_AUDIT=1` on stderr. Unsafe settings prevent launch.
The server includes this directory in its protected paths for file uploads,
capture destinations and file URL checks.

Each completed tool call adds a JSON line to `mcpsafari.jsonl` with a schema
version, Unix timestamp in milliseconds, run and action UUIDs, mode, catalog
tool name or generic label, outcome and elapsed milliseconds. Arguments, page
content and error details are omitted. Files have mode `0600` and rotate at
1 MiB each. The three retained archives are `mcpsafari.1.jsonl` through
`mcpsafari.3.jsonl`, newest first. Local runs coordinate with a directory lock.

Protect and monitor this directory. The account owner can change these records.
Crashes, lock contention or storage errors can leave gaps. A write failure logs
an error on stderr and preserves the original tool result. The `status` fields
`fileAuditConfigured` and `confirmAdoption` describe launch settings only.

### Optional restrictions

- Set `MCP_SAFARI_TOOLS` to comma-separated tool names to narrow discovery and execution. Unknown modes and tool names fail at launch. Restrictions apply inside batches and to options such as `includeSnapshot`. Keep `status` enabled to inspect `structuredContent.policy`.
- In read-only, owned or adopted mode set `MCP_SAFARI_ORIGINS` to exact comma-separated HTTP(S) origins such as `https://docs.example.org,https://test.example.org:8443`. Use canonical origins with no paths, trailing slashes or wildcards. The receiving content script checks its document origin. Reads target the top document by default. Supply `frameId` for an individual frame. URL and new-tab waits are unavailable. In owned and adopted modes, `tabs_create` and `navigate` require an explicit URL on an allowed origin. History traversal, reload and dialog policy are disabled and `select_tab` requires `bringToFront: false`. These controls restrict the document where a command executes. Page scripts, requests, redirects, links and resulting side effects can still cross origins. Network records from an allowed document can describe other origins.
- Set `MCP_SAFARI_UPLOAD_ROOT` and `MCP_SAFARI_ARTIFACT_ROOT` independently to existing absolute directories other than the filesystem root. The server checks canonical paths and open descriptors, rejects multiply linked uploads under a configured root and anchors screenshot writes to the opened directory. Either setting disables file URL navigation.
- Set `MCP_SAFARI_BROWSER_PROFILE` to the alias or ID of one Safari profile to leave the others alone. The setting is resolved to an ID once at launch, and an unknown name stops the launch. Other profiles still connect but are absent from `status` and `tabs_context`, and no call can reach them. `status` reports the ID as `restrictedToProfile`. An ID of `default` stands for any profile Safari sends no ID for. The setting does not cover the separate Apple developer session. See [Safari profiles](setup.md#safari-profiles).
- Set `MCP_SAFARI_AUDIT=1` to emit a notice on stderr per MCP tool call. The record contains a schema version, run and action IDs, mode, tool, generic outcome and elapsed milliseconds. Use notice level or more verbose. Configure local retention and protect the rest of stderr separately. The audit record omits arguments and page content.

These controls assume a trusted launcher. Processes running as the same macOS
user can start another server with different settings. Tabs in a profile share
cookies and storage. Page scripts, browser-wide actions and arbitrary JavaScript
can affect other tabs. Use a dedicated profile and macOS account for sensitive
workloads and test them before rollout.

### Background-only reads

Set `MCP_SAFARI_BACKGROUND_ONLY=1` in personal or read-only mode to limit the client to passive reads. In personal mode this also permits console and network reads without clearing and `select_tab` with `bringToFront: false` and no lease changes. Use DOM waits or duration waits. Event and URL waits are disabled.

DOM reads require a known grant and an existing, responsive content script in one frame, defaulting to frame zero. A missing grant or listener fails closed. There is no fallback to injection or activation. Safari may still throttle hidden tabs and the page may observe instrumentation requests. The mode disables mutations. Foreground-only native typing and screenshots remain separate.

### Inactive tabs

Use `MCP_SAFARI_INACTIVE=1` with `MCP_SAFARI_MODE=owned` and explicit
`MCP_SAFARI_ORIGINS`. Open a URL using `tabs_create` with `background: true`.
Use explicit handles. A background request cannot also open a new window.
If Safari opens a foreground tab or the result cannot be confirmed, inspect the
returned handle before trying again. Closing through this mode requires an
inactive owned tab.

In addition to reads, use synthetic `click`, `type_text` and `select_option`
on a UID in an inactive granted document with an existing listener. Typing
uses an input or textarea value setter and checks readback. Interactive
locators, forced actions, native events, context and double clicks, key
submission, ARIA menus and navigation settling are unavailable here.
Use a separate read to verify the outcome. Calls can be batched subject to
the same restrictions. Page scripts or Safari can still activate windows,
move focus, navigate or disrupt work between checks. Test with a dedicated
profile before relying on this mode.

### Approved scripts and test fixtures

`MCP_SAFARI_SCRIPTS` is a JSON object such as
`{"heading":"/Users/tester/scripts/heading.js"}`. The server loads up to 16
explicit UTF-8 files of 1 through 262,144 bytes each at startup. Treat every
file as code and as data the client can expose to a website. Use only
operator-controlled paths containing no secrets. Where `javascript_tool` is
allowed, pass `script: "heading"` instead of inline `code`. The script must
follow the same return conventions as inline JavaScript. Restart after edits.
This adds convenience and leaves arbitrary inline JavaScript enabled.

For individually selected files, set `MCP_SAFARI_SCRIPT_ROOT` to an existing
absolute directory dedicated to reviewed scripts. Pass `filePath` with one
nonhidden `.js` filename. A name is at most 100 ASCII letters, digits,
periods, underscores or hyphens. Directory paths, links and files over
262,144 bytes are rejected. Each call reads the script once during preflight.
Changes take effect on the next call. This directory is independent of the
upload root. Do not share it with writable uploads or downloaded artifacts.

For owned sessions restricted to one test site, see [QA configuration](qa.md)
for temporary page fixtures, explicit storage keys and bounded downloads.
[Disposable Web Storage](qa.md#disposable-web-storage) grants every key on one test origin.
Use `MCP_SAFARI_CONFIRMED_STORAGE` for HTTPS with approval on every call or
`MCP_SAFARI_FIXTURE_STORAGE` for a disposable loopback site. Leave both unset
for ordinary use.

### Catalog and result options

- `MCP_SAFARI_CATALOG=core` selects routine navigation, tab management, reading, form and batch tools. `inspect` selects read-only tools. The default is `full`. Mode and allowlist restrictions narrow these sets further. Catalog selection alone does not constrain native options within enabled tools.
- `MCP_SAFARI_READ_RESULTS=structured` replaces the duplicate text block for successful direct `snapshot` and `read_page` calls with a short pointer to the structured payload. Use only if the client consumes structured content. The default is `both`.
- `MCP_SAFARI_OUTPUT_SCHEMAS=1` advertises version 1 result envelopes for the extension tools. They describe required success keys and the shared error fields. Page-supplied values can be arbitrary JSON. The default omits output schemas to reduce catalog size.
- See [Apple session configuration](apple-session.md) for the separate opt-in developer tool catalog.

### Compact tool discovery

Set `MCP_SAFARI_CATALOG=compact` to group related operations in `tools/list`
while keeping the full set eligible under the launch policy. In a default
personal session this exposes 21 names instead of 28. Additional Apple tools
keep their original `apple_` names. Use clients that support JSON Schema
`oneOf` for the operation-specific fields.

| Advertised tool | Required selector | Values | Canonical tools in the same order |
| --- | --- | --- | --- |
| `tabs` | `action` | `list`, `create`, `select`, `close` | `tabs_context`, `tabs_create`, `select_tab`, `close_tab` |
| `logs` | `source` | `console`, `network` | `read_console`, `read_network` |
| `pointer` | `action` | `click`, `hover`, `drag` | `click`, `hover`, `drag` |
| `attach_file` | `method` | `upload`, `drop` | `upload_file`, `drop_file` |

Supply the other arguments alongside the selector, for example
`pointer({"action":"click","uid":"f0e7"})`. The server lists only allowed
operations, combines annotations conservatively and returns the canonical
result shape. Direct calls by canonical name still work. Use canonical names
in `MCP_SAFARI_TOOLS` and `run_steps`. A client approving a whole family can
authorize several actions, so restrict the launch allowlist for finer control.

Every catalog filters the batch step list and input options before grouping.
For example, a client without `read_network` sees no response or network idle
conditions on `wait`. Managed sessions omit native action flags. The server
still checks authorization on every call, including calls from clients using
cached definitions.

## Shared HTTP daemon

Run one listener for trusted local MCP clients that support Streamable HTTP and the `initialize` handshake. For example, configure a random token in a trusted launcher and the same bearer token in your clients.

```sh
export MCP_SAFARI_HTTP_TOKEN="$(openssl rand -hex 32)"
mcp-safari daemon 9123 https://example.com
```

Use `http://127.0.0.1:9123/mcp`. Send `Authorization: Bearer <token>` on every request. A client that supports reading bearer tokens from the environment can use `MCP_SAFARI_HTTP_TOKEN` in the same environment. Keep the token out of command arguments and source control. Changing it requires restarting the daemon. Port 0 selects an available port. The daemon prints the URL on stderr.

Each successful initialization returns an `Mcp-Session-Id`. Send that header on subsequent requests, including DELETE to release the session. POST returns an event stream for requests. Standalone GET streams are unavailable. Stateless clients should use stdio. Clients that probe the newer protocol receive the supported handshake versions.

The daemon uses owned tabs, the core catalog, structured reads and the origins supplied on the command line. It does not import a saved launch profile or use `MCP_SAFARI_MODE`, `MCP_SAFARI_CATALOG` or `MCP_SAFARI_ORIGINS` to change those defaults. Each session has its own bridge and tab leases. Closing a session releases its bridge. Close any tabs you want removed before ending the session.

Set `MCP_SAFARI_BROWSER_PROFILE` to a Safari profile ID or alias to restrict **every session**. The daemon resolves an alias once before listening. An empty value or unknown alias stops startup. An explicit UUID can refer to a disconnected profile. The daemon waits for that profile without switching to another. Restart the daemon to pick up a changed alias. Check `restrictedToProfile` in `status` when the tool is enabled.

The daemon also accepts `MCP_SAFARI_TOOLS` to narrow the catalog, `MCP_SAFARI_INACTIVE` to restrict tab activity, and `MCP_SAFARI_AUDIT` and `MCP_SAFARI_AUDIT_DIR` for logging. Background-only mode is incompatible with owned tabs and prevents startup. All clients share the same bearer token, restrictions and underlying Safari profile data. Use separate processes and Safari profiles for separate trust domains.

The endpoint accepts up to eight sessions, 16 outstanding requests per session and 4 MiB per request. Idle sessions expire after ten minutes, checked every 30 seconds. Browser requests with an Origin header are refused. Keep the listener local and use one daemon per trust domain.
