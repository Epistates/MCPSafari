# Security Policy

[Report privately](#reporting-a-vulnerability) · [Threat model](#threat-model) · [Browser access and data](#browser-access-and-data) · [Permissions](#permissions) · [Launch policies](docs/deployment.md#launch-policies)

## Supported Versions

Security support is provided for the latest released version on `main`.

## Reporting a Vulnerability

Please do **not** open public issues for suspected vulnerabilities.

Instead, email [support@epistates.com](mailto:support@epistates.com) privately with:
- A clear description of the issue
- Reproduction steps / proof of concept
- Potential impact
- Suggested remediation (if known)

We will acknowledge receipt as soon as possible and work on a fix before public disclosure.

## Threat model

What we consider a vulnerability:

- A web page, a remote host, or a local process getting MCPSafari to act, or to return page data, without a grant the user made.
- Anything that leaks the bridge token, or that authenticates to the bridge without it.
- Reaching a tab or an origin the user has not allowed, or otherwise getting around Safari's per-site access grants.
- A sensitive value reaching a tool result outside the redaction limits described below.
- A tool accepting input that escapes its documented validation, such as a path outside the caller-provided set or a regex outside the accepted subset.

What is outside it:

- An attacker already running code as your macOS user. They can read the token file, drive Safari themselves, and open the same pages, so the bridge is not a boundary against them.
- Instructions embedded in page content steering the model. Page text is untrusted data by design, which the browser access section below says in full; your MCP client decides what to do with it.
- Tool results reaching the model provider your MCP client is configured to use. That is what the tools are for, and that client's retention policy governs it.
- A site misbehaving after you have granted it access.

## Security Controls in this Repository

This repository includes automated security scanning via GitHub Actions:
- **CodeQL** for static analysis of the Swift server and the extension JavaScript
- **Gitleaks** for accidental secret detection
- **OSV.dev API audit** of the pinned SwiftPM dependencies

These checks run on pull requests, pushes to the default branch, and on a weekly schedule.

From v0.4.2 onward, the five release artifacts (the three `mcp-safari` binaries and the two app
archives) carry a signed SLSA build provenance attestation, minted by the release workflow through
Sigstore. The checksum files are not attested; the attestation already records each artifact's digest. `gh attestation verify <file> --repo Epistates/MCPSafari` ties a
downloaded file back to the workflow run and commit that produced it, which a checksum cannot do.
Every workflow action is pinned by commit SHA, and dependency resolution is locked to
`Package.resolved`.

The extension carries one piece of third-party code: [tldts](https://github.com/remusao/tldts),
the Public Suffix List that `clear_cookies` checks a domain against, in
`MCPSafari/MCPSafari Extension/Resources/vendor/`. Its version is pinned in
the repository's top-level `vendor/package.json`, and Dependabot proposes each new release once it has been public
for three days. `.github/scripts/vendor_tldts.mjs` copies a release in only after checking it
against the integrity npm publishes, and the tests fail if the copy and the pin disagree. Safari
doesn't read the extension's background scripts as UTF-8, so the script writes each character past
ASCII as a `\u` escape, and the shipped file differs from npm's only in those escapes. A
release ships the list as it stood at that version, so a suffix added to the list later is
refused once a release carries the newer copy.

A release is built only from a commit that is on `main` and has passed the test suites and the
dependency audit. Both products are built before the signing certificate is imported, so build-time
code never runs with the key present. Each shipped archive is then unpacked and its signature,
notarization ticket, team, hardened runtime and entitlements are checked again. The signing secrets
sit in a protected `release` environment that needs a reviewer's approval; see
[Repository settings](docs/development.md#repository-settings).

## Browser access and data

The optional [Apple developer session](docs/apple-session.md) launches a separate driver process. Its tools have independent permissions and can return unredacted developer data to the MCP client. Review the Apple tool allowlist and client retention settings before enabling it.

Review [launch policies](docs/deployment.md#launch-policies) for read-only
access, origin and tool restrictions, tab leases and file roots. The trusted
launcher selects these settings. Managed and private tab listings suppress
titles and URLs and report unknown access. The historical grant behavior
described below applies to ordinary personal listings. A tab lease protects
tab-targeted tool calls. Shared browser state, arbitrary scripts, and processes
running under the same macOS account remain in the trust boundary.

MCPSafari runs locally, but your MCP client receives tool results and may send them to its model provider. The extension can read and act on sites where you grant it access, using your existing Safari session.

These controls describe `main`. Check the [matching tag](https://github.com/Epistates/MCPSafari/tags) for an installed release.

### Optional access and shared state

Protect the optional [workspace UUID](docs/deployment.md#resume-owned-tabs-after-a-restart) as a credential. Reuse transfers ownership of the workspace’s still-leased tabs to the next server process, including permission to close them.

The [QA tools](docs/qa.md) act in owned tabs on a single configured test origin. Storage can span tabs and a test cookie can span ports. An approved IndexedDB store grants access to multiple records. Clearing and importing can change every approved key in an area. Never approve keys holding credentials. A download can make an authenticated request and persist untrusted content. Page fixtures can change application behavior and are observable by the page. Keep QA data and artifact directories separate from personal accounts and production files.

The [clipboard tool](docs/deployment.md#local-clipboard-approval) needs local approval per operation. Native `press_key` refuses Command+C, Command+V and Command+X even with extra modifiers.

Safari controls clipboard access from page JavaScript separately. Even with the clipboard tool disabled, code run through `javascript_tool` can replace the system clipboard without a click or an MCPSafari prompt when Safari permits it. Safari may prompt separately for reads. Treat page JavaScript as a trusted capability. Use `MCP_SAFARI_CATALOG=core` to keep common interactions while excluding client-supplied JavaScript. Sites can still run their own scripts.

[Development mode](docs/qa.md#development-mode) explicitly enables page JavaScript, temporary fixtures and a fixed DOM probe in owned tabs on up to 100 listed origins. Each call stays bound to the origin selected before Safari checks access. A redirect to another listed origin requires a fresh call. Use only with trusted clients and disposable test data. Page JavaScript can read and modify application state independently of QA storage grants. Limit `MCP_SAFARI_TOOLS` to the operations you need. Development mode enables audit notices even when ordinary logging is quieter.

`javascript_tool` evaluates client code only in the page world. If page policy refuses evaluation, the operation fails. Extension APIs and storage belong to the extension's own scripts.

[Approved scripts](docs/deployment.md#approved-scripts-and-test-fixtures) can be selected individually or from a configured directory. Review the code and control the source paths. Clients with both batch and JavaScript privileges can run scripts in `run_steps`. Never treat a client-side batch approval as read-only. The compact catalog groups actions, so a client-level grant of one tool can cover several operations. Use the canonical launch allowlist to restrict them separately.

[Worker maintenance](docs/deployment.md#operator-maintenance) can disrupt sessions and invalidate state. Its confirmation argument records caller intent. Restrict this launch mode to trusted operators. Avoid concurrent clients.

### WebSocket authentication

The optional [HTTP daemon](docs/deployment.md#shared-http-daemon) accepts local clients with a shared bearer token. Every client with this token can create owned sessions for the configured origins. Set `MCP_SAFARI_BROWSER_PROFILE` before starting the daemon to bind all sessions to one Safari profile. With this setting omitted, multiple Safari profiles can connect. Keep session IDs private and use separate daemons for separate trust domains. Session tab ownership does not isolate cookies, site data or the person's Safari account. The bearer token is independent of the extension bridge.

Each bridge generates a random UUID token at startup and writes it to `~/Library/Application Support/MCPSafari/tokens/<port>` (mode `0600`). The extension reads the per-port token map via native messaging from the host app, so multiple server instances can authenticate independently. The token never crosses the WebSocket. Each side proves it holds the token by returning an HMAC-SHA256 over both sides' fresh nonces, keyed with the token, and the extension checks the server's proof before it sends its own:

1. The extension sends `hello` with a random 32-byte `clientNonce`, its version, the bridge protocol version and its Safari profile id.
2. The server answers with a `challenge`: a random 32-byte `serverNonce` and `serverProof`, the HMAC of `mcpsafari-v<N>-server|<port>|<clientNonce>|<serverNonce>`.
3. The extension verifies `serverProof` with WebCrypto, which compares in constant time. If it does not verify, the extension closes the connection, sends nothing further, and acts on no frame from that peer.
4. Otherwise it sends `clientProof`, the HMAC of `mcpsafari-v<N>-client|<port>|<serverNonce>|<clientNonce>`.
5. The server checks `clientProof` in constant time and answers `auth: ok`, or `auth: error` with `token_mismatch` and closes.

The two proofs carry different labels and take the nonces in opposite orders, so neither can be reflected back as the other. Each includes the port and fresh nonces from both sides, so a captured exchange cannot be replayed on another connection or against another server. Any frame other than the expected next step closes the connection, and the mid-handshake slot cap and deadline below cover the whole exchange, not just the first frame. A peer that merely listens on a port, or one that dials the extension, learns nothing from the exchange that lets it impersonate either side: before this protocol, the extension sent the token in its first frame and treated any `auth: ok` as proof of the server, so a process that had taken a port the extension was configured for received the token and could then be driven as if it were the server. That cannot happen now.

The proofs authenticate the handshake, not the stream that follows: later frames are neither signed nor encrypted. The listener is loopback-only, and a process that can sit between the two ends of a loopback connection is a process running as the user or as root, which the threat model above treats as out of scope.

Bridge protocol 3 requires a matching server and extension. Earlier versions fail the handshake. Install the CLI and app together and reload previously opened tabs.

The extension is sandboxed, and its only file grant is read access to that `tokens/` directory. It passes a file on to the background script only if the file is a regular file of at most 256 bytes holding a UUID, opened without following a symlink, and only if its name is a canonical port number. Anything else in the directory is skipped. The host app holds no file grants at all. An unknown native message gets a fixed error rather than an echo, and a missing token is reported as a code with no paths in it.

The token file is removed when the server stops, including on SIGTERM, SIGINT and SIGHUP. A server that is killed outright cannot remove it, so each token file has a `<port>.pid` file beside it naming the owning process, and a starting server deletes the token files whose recorded owner is no longer running. A token with no owner record is left alone, since nothing proves its server is gone. A running server also holds an exclusive lock on its owner record, and the sweep deletes a dead server's files only while it holds that lock itself, so a server that claims the port between the sweep reading a pid and deleting cannot lose its files. A record whose pid has been reused by an unrelated live process is still treated as live. A server that has been stopped does not start again, so the file cleanup on exit cannot be followed by a late write of a new token.

The listener binds to the loopback address, so only processes on this machine can reach it, and a connection is never given MCP traffic before its handshake succeeds.

The server refuses a WebSocket upgrade whose `Origin` header is present and is not a `safari-web-extension://` one. Browsers do not apply same-origin to WebSockets, so a page in any browser can open a connection to a loopback port, and Safari sends `Origin: safari-web-extension://<per-profile UUID>` for the extension, as measured on a real run. The host part is a UUID that changes when the extension is reinstalled, so only the scheme is checked. A request with no `Origin` is admitted, since that is a client with no browser behind it, such as a test harness. A refused page is told so at the upgrade and holds no handshake slot afterwards. This is not what authenticates: a page that could somehow present the right origin still cannot complete the handshake without the token, which is a random UUID in a `0600` file it has no way to read, and a page can still learn that something is listening on a port by the refusal, which is a fingerprinting surface. At most eight connections may wait mid-handshake and a ninth is refused, so a flood of them cannot evict a real Safari profile that is partway through its handshake. A connection that has not authenticated within two seconds is closed, which frees its slot; the extension sends its handshake within milliseconds of opening. The first frame of an unauthenticated connection is also capped at 4 KiB and is closed without being decoded if it is larger. The listener's own message limit is far higher because tool responses need it, and it cannot differ per connection. That is a known limit: Network.framework buffers a whole inbound message up to the 32 MiB limit before the server can look at it, so a local process that has not authenticated can make the server hold up to 32 MiB per connection, 256 MiB across the eight handshake slots, until the two second deadline closes them. It costs memory for that long and gains no access, and it needs code running as your user, which is outside the bridge's threat model above. It is accepted rather than fixed, since the framework offers no per-connection cap. Log lines about refused connections are rate limited to one every 30 seconds for a refused origin and one for a full set of handshake slots, and the read error that ends a connection that never authenticated is logged only at debug level, so a flood cannot also flood the MCP client's stderr.

A reply the extension sends is checked against that limit first. One over 31 MiB is replaced with a `response_too_large` error for the same request, so a single oversized result fails that request alone and does not drop the connection and every other request on it. The text of a reply is made well formed before it is sent, so a string cut through a character cannot produce a reply the server refuses to read; if one is unreadable anyway, the request fails at once with `malformed_response` instead of waiting out its timeout.

Tokens are written only under `~/Library/Application Support/MCPSafari/`. Earlier releases also wrote `~/.config/mcp-safari/tokens/<port>` and a single shared `token` file, so that extension builds predating per-port tokens could still authenticate. Both are gone: those builds cannot speak the current bridge protocol, and a second copy of the secret in a shared, replaceable file was a cost without a user. Application Support is used because the Safari extension is sandboxed: its read access is granted on a literal home-relative path, which the sandbox checks against the *resolved* path. A directory under `~/.config` that is symlinked into a dotfiles repo puts the token outside the granted path, and the extension silently never connects. `mcp-safari doctor` reports a symlinked token directory as a `token_path` warning.

The one exception is `MCP_SAFARI_TOKEN_ROOT`, an absolute path that replaces `~/Library/Application Support/MCPSafari/` for a server started with it. It exists so tests that run the real server do not publish tokens where a running Safari extension would find them. The extension reads only the standard location, so it cannot see such a server, and `status` (`tokenRootOverride`) and `mcp-safari doctor` (`token_root_override`) say so. The protected-path checks above follow the override.

### Input validation

- URL schemes restricted to `http`, `https`, `about`, and `file`, judged after the normalization the browser applies (leading and trailing control characters and spaces dropped, tabs and newlines removed), and the normalized URL is what is sent
- Navigation actions validated against an allowlist
- Optional arguments of the wrong type rejected with `invalid_input`, never read as absent, so a mistyped filter cannot return unfiltered data and a mistyped flag cannot fall back to its default
- Regex patterns held to the bounded subset (at most 200 UTF-16 code units, no repetition, groups, or backreferences) and validated by the server before forwarding, so the check does not depend on the page-world filter, which a page can rewrite
- Wait durations capped at 300 seconds
- File reads limited to explicit caller-provided paths, with directories rejected and 10 files / 512 MB capped per call. Each file is read from the descriptor that was checked, and one that changes while it is being sent is refused. Its pieces wait in the content script's isolated world until the call hands the finished files to the page, so a page sees no part of a file before then, and nothing of one whose call failed
- `upload_file` and `drop_file` refuse any file inside the bridge token directories (`~/Library/Application Support/MCPSafari/` and `~/.config/mcp-safari/`). The check is made on the open descriptor's resolved path, so symlinks, including a symlinked `~/.config`, and different spellings of the same path, including the `/System/Volumes/Data` mount point, do not get around it. A file with more than one hard link is also compared by device and inode with the files in those directories, so a hard link made elsewhere is refused as the token it is. `navigate` and `tabs_create` apply the same rule to `file:` URLs, including the hard link test for a file that exists. They accept only the absolute forms `file:///path` and `file://localhost/path`, refuse a path that holds a backslash, literal or as `%5C`, and send the checked path written out again, without dot segments, rather than the caller's text, because Safari and the server parse other forms differently and the path checked would not be the path opened. So Safari cannot be pointed at the token and `read_page` cannot return it
- `screenshot` `filePath` must end in `.png`; an existing target must be a regular file that already begins with the PNG signature (symlinks and other files are refused, so it cannot overwrite `~/.zshrc` or a key), the token directories are refused, new files are created `0600`, and the write is a rename of a finished temporary file
- `find` returns at most 50 matches per call
- Every string a `snapshot` node or a `find` match carries comes from the page and is capped (500 characters, 2,048 for a URL), and a snapshot as a whole stops at 2,000,000 characters and marks itself `truncated`, so a page cannot inflate a reply by pointing thousands of nodes at one very long attribute. Cuts fall on a whole character, never inside an emoji
- `maxChars`, `maxNodes` and `maxResults` clamped to documented maxima, so a caller cannot ask for unbounded output

### Snapshot redaction

`snapshot` reports that a sensitive field has a value without reporting the value itself. An `<input>` or `<textarea>` comes back as `"value": "[redacted]"` when any of these holds:

- Its type is `password`, in any letter case.
- Its `autocomplete` carries `current-password`, `new-password`, `one-time-code`, `cc-number`, `cc-csc`, `cc-exp`, `cc-exp-month`, or `cc-exp-year`, alone or among other tokens such as `section-x cc-csc`.
- It was a password field at any point while the page has been open. A show-password toggle flips the field to `type="text"`, so the extension watches `type` changes from page load and remembers the field.
- Its `name`, `id`, `aria-label`, `inputmode`, `autocomplete`, `placeholder`, `title`, or the text of its `<label>` names a secret: a word such as `pass`, `pwd`, `pin`, `otp`, `cvv`, `cvc`, `ssn`, `iban`, `secret`, `token`, or `2fa`, or a longer run containing `password`, `passcode`, `secret`, `token`, `one-time`, `card number`, `credit card`, `api key`, `private key`, or `social security`, however it is spelled (`card_number`, `cardNumber`, `x-api-key`). Whole words are matched for the short ones, so `shipping` and `passenger` stay readable, and `card` on its own is not enough, so `scorecard_title` and a field labelled "Card name" stay readable. Only the first 256 characters of a hint are read. Checkboxes, radio buttons, and buttons are exempt from this name test because their value is a fixed label rather than something typed.

A sensitive `<textarea>` also loses its default text from the snapshot and from what `find` and `click` say about it, which would otherwise repeat what the value redaction withholds.

The name test is a heuristic, so a secret under a name nobody has thought of is reported verbatim, and a field that was toggled out of password type inside a shadow root before the first snapshot reached that root is caught only by its name. Other field values are reported verbatim. This redaction does not cover every place a page may display a secret, or other outputs such as screenshots, HTML, and JavaScript results.

### Tabs on sites you have not granted

Safari can disclose tab metadata to the extension through the `tabs` permission. MCPSafari limits what reaches the client. In a personal listing an unknown site can appear with a handle, window and state while `access: "not_granted"` replaces its URL and title. Launch policies can further limit which tabs and fields appear.

The same rule covers where a tab lands. `navigate` (including `reload`, which needs no access to the page), `back` and `forward`, and the "Page navigated to" note after a click that loads a page name only the origin, with a note that the URL and title are withheld, when the page it landed on is not a granted site. That includes a redirect or a history entry nobody named. A `tabs_create` with no URL, which opens the browser's own homepage, is described the same way. A URL the caller passed to `tabs_create` is reported back as given, and when the tab loaded a different page, its `navigatedTo` names that page by the same rule: the URL, redacted, on a granted site, and otherwise the origin only.

The extension learns an origin when a page loads its scripts or a probe reaches the page. A listing avoids probing each tab. Private-window observations stay in memory. The extension can remember up to 500 origins in local storage. A new grant may appear unknown until the page loads or a call succeeds. Revoked access can still appear granted until Safari refuses a call.

Opening the toolbar menu and choosing **Check access** are separate actions. The latter can trigger a Safari permission prompt. See [website access](docs/tools.md#website-access) for recovery and [site preferences](docs/profiles.md#site-preferences) for local automation blocks.

### Tab URL redaction

A URL is reported by `tabs_context`, `tabs_create`, `select_tab`, and `navigate`, and also appears in `read_network` records, trace events, and the `href` of links in a `snapshot`. An OAuth callback or a presigned download carries its credential in the query or fragment, and a URL can carry one in its userinfo. All of those places use one redaction, applied in the extension before a result leaves it:

- A query or fragment value comes back as `[redacted]` when its parameter name contains a secret word: `token`, `secret`, `key`, `sig`, `signature`, `password`, `passwd`, `pwd`, `passcode`, `pass`, `auth`, `authorization`, `session`, `sid`, `jwt`, `otp`, `ticket`, `verifier`, `credential`, `assertion`, or `bearer`. Names are split into words on separators and camelCase and percent-decoded first, so `auth_token`, `oauth_verifier`, `csrf_token`, `accessToken`, `client_assertion`, `X-Goog-Signature`, `#access-token=`, and `%74oken` are all covered. A name run together as one word is covered when it ends in `token`, `secret`, `password`, `signature`, `apikey`, `sessionid`, `sessid`, or `samlresponse`, which takes `PHPSESSID` and `SAMLResponse`.
- Pairs are found after `?`, `&`, `#`, and `;`, and after the percent-encoded forms of those characters, so a token inside another URL that was passed as a parameter value (`?next=https%3A%2F%2Fa.example%2F%3Ftoken%3DX`) is redacted where it sits. Text encoded twice is not decoded.
- A path parameter such as `;jsessionid=` is redacted by the same name rule.
- `code` is redacted when `state` sits alongside it, since `code` on its own is more often a SKU than an OAuth code.
- Userinfo is replaced: `https://user:pw@host/` is reported as `https://[redacted]@host/`, and so are the protocol-relative `//user:pw@host/` and the backslash spelling `https:\\user:pw@host`.
- The old and new `value` of a DOM mutation in a trace are redacted when the attribute holds a URL (`href`, `src`, `action`, and the like) or the value is itself an absolute URL.

A name whose last word only describes a secret stays readable, so `token_type=bearer`, `password_hint`, and `token_expires` are reported as they are, as is a name that merely contains a secret word as part of another, such as `design`, `monkey`, or `bypass`. One limit remains: the rule is a heuristic, so a credential under a name with none of those words, or in a path segment that is not a `;name=value` parameter, is reported verbatim. Page text, HTML, and console messages are not URL-redacted.

`read_network` applies its `urlPattern` to the URLs after this redaction, in the extension. A filter run against the captured URL would let a caller recover a redacted value one character at a time from which entries came back.

### Permissions

The extension requests these permissions in `manifest.json`:

| Permission | Purpose |
|-|-|
| `tabs` | List, open, close and switch tabs, and read a granted tab's URL and title |
| `activeTab` | Access to the page in front when the user invokes the extension; standing access still comes from Safari's per-site grants |
| `scripting` | Inject content scripts and run `javascript_tool` |
| `webNavigation` | List a page's frames, so tools can reach into iframes |
| `nativeMessaging` | Read the per-port token files through the extension's own native handler (`TokenStore.swift`); the host app never handles a token |
| `alarms` | Keepalive that rereads token files and redials servers |
| `storage` | Session storage can hold tab selections and leases. Local storage includes known origins, blocked hosts and manually added ports. |
| `cookies` | [Cookie deletion](docs/clear-cookies.md) supports a specific cookie, host or domain. Host access and public suffix checks constrain deletion. Review [QA cookie access](docs/qa-cookies.md) separately for approved test data. |

| Host access / injection | Purpose and scope |
|-|-|
| `host_permissions: ["<all_urls>"]` | Requests access across supported sites, including signed-in pages. Safari's per-site grants still determine where access is allowed; this is currently required host access, not optional host permissions. |
| Five `MAIN` world scripts at `document_start` | `trace-interceptor.js`, `dialog-interceptor.js`, `console-interceptor.js`, `network-interceptor.js`, and `file-drop.js` run in the top-level page's own JavaScript world on permitted matching pages. They instrument page APIs and implement tracing, dialog policy, console/network capture, and file drops. |
| `content.js` at `document_start`, `all_frames: true` | Runs in the extension's isolated world in permitted matching frames for DOM reading and interaction. Cross-origin frames require their own site access. |

The page-world scripts load on permitted pages even when no MCP client is connected.
Dialog APIs remain native until `handle_dialog` explicitly arms a one-dialog policy.
The dialog policy covers the page and extension worlds.
It expires after 30 seconds or the next dialog in either world, whichever comes
first; navigation also restores native APIs. A dialog answered in the isolated
world stays there: the page can learn only that a dialog was answered, and by
saying so itself it can only return dialogs to native. A disconnect does not
retract an already armed policy, but cannot extend its lifetime. Captured text
is capped at 4,096 UTF-16 code units per field and reports truncation. Console
and network capture still run on permitted pages without an MCP client.

Page-world instrumentation is not a trusted audit log: a page can inspect, alter,
or spoof the page-side APIs and messages. Because a page can also answer the
extension's requests itself, everything that comes back from the page world is
checked again in the extension's isolated world before it is used: it must be
plain data of the expected shape, lists are cut to 1,000 console messages, 500
network records, or 1,001 trace events, each string to its documented cap, and the
whole reply to a fixed total size, so a hostile page cannot inflate a result past
the bridge's frame limit. Treat page text and captured events as
untrusted data, including instructions embedded in them. Tool output may include
signed-in content and is shared with the MCP client, whose model provider and
retention policies are separate from this local extension.
