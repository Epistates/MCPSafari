# Development

[Back to README](../README.md) · [Setup](setup.md)

## Build and test

Source builds require macOS 15+, Safari 18+, Swift 6.3+, and Xcode 26.6 or later. Releases are built with Xcode 27.1, and CI builds and tests with both Xcode 27.1 and Xcode 26.6. The tests need Node 24 or later (CI uses Node 26), and the type check below needs [Bun](https://bun.sh).

Clone the repository, then build from its root. The parentheses keep each command group in its own directory.

```sh
git clone https://github.com/Epistates/MCPSafari.git
cd MCPSafari

(cd MCPServer && swift build && swift test)
node --test Tests/*.mjs

.github/scripts/build_app.sh DerivedData/local Debug \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO

swift test --package-path MCPSafari/TokenReader
```

Xcode can register a second copy of the extension alongside your installed app. Safari may run both, which can change tab handles between calls. Avoid local builds during automation. The wrapper resolves relative paths from your working directory and tries to unregister the build even when compilation fails. If cleanup fails, check the reported path and keep Safari automation paused until the duplicate is gone. To unregister a build manually, use the path of the generated app.

```sh
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u <path to the built MCPSafari.app>
```

`mcp-safari doctor` warns when more than one copy is registered. To install a development build, open `MCPSafari/MCPSafari.xcodeproj` in Xcode, configure signing for your team, and build and run the app. Enable its extension in Safari settings.

Point your MCP client at `MCPServer/.build/debug/MCPSafari` using an absolute path. Add `--verbose` to its arguments for debug logs. For a release server binary:

```sh
(cd MCPServer && swift build -c release)
```

The binary is `MCPServer/.build/release/MCPSafari`. Run both MCP handshakes and the simulated profile checks against it with these commands.

```sh
python3 .github/scripts/smoke_mcp.py MCPServer/.build/release/MCPSafari
node .github/scripts/benchmark_mcp.mjs
```

When using a separate SwiftPM scratch directory, set `MCPSAFARI_TEST_BINARY` to the absolute path of the CLI for the benchmark and the Node result tests. Pass the same path directly to the smoke test.

### Build a local app with the CLI

An ordinary Xcode build contains the host and Safari extension. To also package a matching server, configure Apple Development signing in Xcode, pause browser automation and run the wrapper from the repository root with a fresh output directory.

```sh
mkdir -p DerivedData
candidate=$(mktemp -d "$PWD/DerivedData/candidate.XXXXXXXX")
.github/scripts/build_app.sh "$candidate" Release --with-cli
"$candidate/Build/Products/Release/MCPSafari.app/Contents/Helpers/mcp-safari" --version
```

The wrapper builds for the current Mac, isolates the server build from running MCP clients, checks all four versions and signs the helper and host using Xcode's selected development certificate. It verifies the completed bundle and leaves the installed app untouched. Only install a candidate after the wrapper succeeds.

After installing the candidate in `/Applications`, point the MCP client at `/Applications/MCPSafari.app/Contents/Helpers/mcp-safari` and restart the client. A bare `mcp-safari` command may still launch an older Homebrew binary. Local development bundles are not Developer ID signed or notarized.

### Tests that start the server

Anything that runs the real `mcp-safari` binary must keep its token files out of `~/Library/Application Support/MCPSafari/tokens/`. A Safari extension running on the same machine finds servers by the files there, so it would dial the test server, and a test that clicks or navigates could drive your actual browser. Set `MCP_SAFARI_TOKEN_ROOT` to a temporary directory in the server's environment; the token files then go to `<that directory>/tokens/` and the protected-path checks follow it. The variable is for tests only. `status` reports it as `tokenRootOverride` and `mcp-safari doctor` warns about it, because the extension reads only the standard location and cannot see a server started with it set. The MCP harness (`.github/scripts/test_mcp_results.mjs`) and the smoke test (`.github/scripts/smoke_mcp.py`) both do this.

Swift tests that bind ports take them from the system (`port: 0`) or look for a free run at run time (`holdFreePorts`), never a fixed number, so two copies of the suite or a developer's own server cannot collide with them.

`Tests/bridge-constants.test.mjs` reads the numbers the server and the extension must agree on (the protocol version, the most ports a server may try, the lowest port, the message size limit) out of the Swift sources and compares them with the JavaScript constants. Change one side and it fails until the other follows.

## CI

[ci.yml](../.github/workflows/ci.yml) builds and tests the Swift server, runs the Node extension tests, type-checks the extension scripts, checks the MCP handshake, and builds the Safari extension in Debug and Release. It runs once per toolchain, Xcode 27.1 and Xcode 26.6. Its path filters skip Markdown-only changes. The release workflow runs the same file as its test gate before anything is signed. Security scans have [separate workflows](../.github/workflows).

The type check exists because the extension scripts share globals across files with no imports, so a misspelled name is a `ReferenceError` that only surfaces when that code path runs. Every diagnostic fails CI. Run the same check locally with Bun.

```sh
bunx --package typescript@7.0.2 tsc -p tsconfig.json
```

Where JavaScript can't say a type, give it one in JSDoc. A new global that Safari provides, as `browser` is, or one an interceptor puts on the page's `window`, is declared in `extension-globals.d.ts`, along with the tool-error fields set on `Error`. Keep the version here in step with the one in `ci.yml`.

Pull request runs for CI and the security scans are cancelled when a newer push supersedes them. Runs on `main`, scheduled runs and releases never are.

## Architecture

### MCP server (`MCPServer/`)

A Swift executable using the official [modelcontextprotocol/swift-sdk](https://github.com/modelcontextprotocol/swift-sdk). Communicates with MCP clients via **stdio** or the opt-in [HTTP daemon](deployment.md#shared-http-daemon) and with the Safari extension via a **WebSocket** bridge using `Network.framework`.

- `HTTPDaemon.swift` — SwiftNIO loopback listener, SDK transports and per-session bridge lifecycle
- `main.swift` — Entry point, parses CLI flags, starts the server
- `SafariMCPServer.swift` — The actor itself: tool dispatch, profile routing, and the tool handlers
- `WebSocketBridge.swift` — WebSocket server with request/response correlation (actor). Most of this actor is one state machine running from listener to connection to handshake to authenticated send, and it stays in one file for that reason: the steps share mutable bookkeeping and are far easier to follow together. What sits beside it is the part that holds no state: `BridgeHandshake.swift` (the challenge-response exchange: the two proofs, and how a frame is judged the next valid step), `BridgeStatus.swift` (the `Codable` shapes `status` and `doctor` report), `BridgeListenerAttempt.swift` (which listener states settle a bind attempt, and the deadline for one that never does), `BridgeError.swift` (every failure and the message it gives the MCP client), `BridgeOwnerRecord.swift` (the `<port>.pid` file and the lock a live server holds on it), and `BridgeLogThrottle.swift` (lets a warning that can repeat without bound through once per interval)
- `BridgeMessage.swift` — Wire protocol types and `AnyCodable` serialization
- `Diagnostics.swift` — CLI flag parsing and the `doctor` checks
- `TabHandle.swift` / `FileAttachment.swift` — Profile-qualified tab handles, and loading local files for upload
- `RunStepsPlan.swift` — Validates a whole `run_steps` batch before any of it runs
- `ProtectedPaths.swift` — The token directories, and whether a caller-named path or `file:` URL reaches into them
- `AsyncFIFOLock.swift` — The in-process lock that serialises every tool that is not read-only, held across `await`
- `NativeInputLock.swift` — The `flock` that keeps two server processes from posting native input at once

Six `extension SafariMCPServer` files carry the parts that need no actor state, so the actor file stays about dispatch and handlers:

- `ToolCatalog.swift` — Every advertised `inputSchema` and the fragments they are built from
- `ToolArguments.swift` — Reading optional arguments so a wrong type is refused rather than read as absent
- `ToolParameters.swift` — What each tool sends the extension, validated, shared by the handlers and `preflight`
- `NativeInput.swift` — Real keyboard and mouse events for the `native: true` paths (Carbon, `CGEvent`)
- `ScreenshotCapture.swift` — Writing, clipping, scaling and describing a capture
- `ResultFormatting.swift` — Turning a bridge response or an error into a `CallTool.Result`

In those files, an `internal` member is one the handlers call; everything else is `private`. Swift scopes `private` to the file, so the access level marks the seam between a subsystem and the rest of the server.

### Safari extension (`MCPSafari/`)

A Manifest V3 Safari Web Extension with:

- The background, split across ten files of its own and one vendored library that the manifest loads in order. These are classic scripts sharing one global, so a function in any of them may call a function in any other without imports. Order matters only at load time: a statement that runs while the page is loading can see only what the files before it declared, which is why `background.js` is last. The background is deliberately **not** declared `"type": "module"`, because that would give each file its own scope and break every cross-file reference:
  - `background-config.js` — the cap on discovered ports, timeouts, and the deadline helper the others measure against
  - `background-state.js` — connection, profile and tab state, and the website-access checks that read it
  - `background-bridge.js` — the WebSocket client: connecting, its half of the handshake, reconnecting, reporting each port
  - `background-router.js` — `handleRequest`, one bridge request in and one response out
  - `background-tabs.js` — tab and window tools, and the native-input handlers that foreground a tab
  - `background-navigation.js` — `navigate`, and waiting for the load it starts
  - `background-page.js` — screenshots, page JavaScript execution, window resizing
  - `background-frames.js` — talking to content scripts, and routing across a page's frames
  - `vendor/tldts.umd.min.js` — [tldts](https://github.com/remusao/tldts), the Public Suffix List, loaded just before the one file that uses it. It's pinned in the repository's top-level `vendor/package.json`; after changing the pin, `node .github/scripts/vendor_tldts.mjs` copies that release in, with characters past ASCII written as `\u` escapes because Safari doesn't read background scripts as UTF-8, and records its checksums, and the tests fail until it has
  - `background-cookies.js` — `clear_cookies`, removing one domain's cookies from the profile's store
  - `background.js` — event listeners, the keepalive, token loading, and startup
- The content script, split across eight files that the manifest injects in order. Each is its own IIFE and they share one namespace on the isolated world, `window.__mcpSafari`, because the background script re-injects them by name and top-level declarations would collide on the second pass. A file reads only what the ones before it published, so the load order below is also the dependency order:
  - `content-core.js` — the namespace, element uid bookkeeping, tool errors, event primitives, the bridge to the MAIN-world interceptors
  - `content-snapshot.js` — page text, shadow-DOM traversal, the accessibility snapshot with its roles, names and redaction
  - `content-target.js` — turning a uid, selector or text into one element, and whether a real pointer could reach it
  - `content-input.js` — clicks, React-compatible value setting, typing, form fills, select options
  - `content-gesture.js` — scrolling, key presses, hover, drag, native-pointer measurement
  - `dialog-interceptor.js` — the page world's dialog interceptor, loaded here too, for the dialogs that `javascript_tool` code opens in this world when a page's Content Security Policy forbids eval
  - `content-io.js` — file attachment, element measurement, waiting, interceptor delegates
  - `content.js` — loaded last, routes one bridge action to the handler that owns it
- `trace-interceptor.js` — Captures action-window URL, history, console, network, and DOM mutation events
- `dialog-interceptor.js` — Patches `window.alert/confirm/prompt` before page scripts run. It runs in the isolated world too (above), and a dialog answered in either world uses up the arm in both
- `console-interceptor.js` — Captures console messages for `read_console`
- `network-interceptor.js` — Captures XHR/fetch requests for `read_network`
- `file-drop.js` — Dispatches `drop_file`'s drag events from the page's own world, so page listeners see files they can read
- `popup.html/js/css` — Extension popup showing connection status

### macOS host app

A minimal macOS app (`AppDelegate.swift`, `ViewController.swift`) that registers the Safari extension, and the extension's native messaging handler (`SafariWebExtensionHandler.swift`) that serves the auth tokens. The extension compiles `TokenReader/Sources/TokenReader/TokenStore.swift` directly. The standalone `MCPSafari/TokenReader` package tests the same source with `swift test` without building the app. Xcode registers every app it builds, and a registered build beside the installed app lets Safari run a second copy of the extension. The two `.entitlements` files are the only source of the sandbox grants; keep build settings from adding to them.

## Releasing

CI drives a simulated extension, so it can't exercise Safari's own permission
prompts, profiles or native input. Check those in Safari itself, on the draft's files, before publishing.

A release is built once and published as built:

1. Dispatch the Release workflow from `main` with the version (`v1.2.3`) and `draft` checked. It checks that the version is unused and that the CLI, extension manifest, Xcode project and a dated changelog entry all carry it, then requires a passing CI run on `main` for that commit and runs the dependency audit. Dispatch once CI has passed on the commit. Only then does it build both architectures unsigned, import the signing certificate, sign, notarize and staple the app, notarize the CLI binaries (including the universal one), re-verify the app extracted from each shipped archive (signature, stapled ticket, Gatekeeper, team, hardened runtime, architecture and entitlements), attest build provenance, and create a **draft** release with the files, their checksums and the changelog entry as its notes.
2. Test the draft's files: `gh run download <run id> -n final-release` downloads exactly what the draft holds.
3. Publish the draft with `gh release edit v1.2.3 --draft=false`. Publishing creates the tag, at the commit the files were built from. Don't edit the draft in GitHub's release editor, which can reset its target to a branch. Until then nothing is public and no version number is used up: if the run fails or the files fail testing, delete the draft and dispatch again.
4. Publishing starts the Published release workflow. It checks every published file against `SHA256SUMS`, its build attestation and Apple's notarization.
5. Once it passes, update the Homebrew tap. Download the release's checksums with `gh release download v1.2.3 -p SHA256SUMS`, run `python3 .github/scripts/bump_tap.py <checkout of Epistates/homebrew-tap> v1.2.3 SHA256SUMS`, and open a pull request on the tap with the result. The script changes only the version and checksums, and fails rather than half-updating a cask or formula in an unexpected shape.

Without `draft`, the Release workflow builds and packages unsigned and creates nothing. Pull requests that touch the release workflow or its scripts run it that way, so a packaging step that only a release exercises fails in review.

### Repository settings

The release workflow assumes three settings that live in GitHub, not in the repository. Without them the checks above are advisory, because anyone who can push a branch can edit a workflow.

- **A `release` environment** (Settings, Environments) that holds the signing secrets: `APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_DEVELOPER_ID`, `APPLE_TEAM_ID`, `APPLE_ID` and `APPLE_ID_PASSWORD`. Remove any repository-level copies, since those stay readable to every run. Turn on required reviewers, and under deployment branches and tags allow only `main`. The workflow requests this environment only for a `draft` run; an unsigned run asks for nothing. The signing jobs (one per architecture, plus the draft job) wait for approval.
- **A tag ruleset** (Settings, Rules) for `v*` that restricts creation, update and deletion to the maintainers. Publishing a draft creates its tag, so the maintainer who publishes is the one the ruleset checks, and a moved tag would change what a published release points at.
- **Immutable releases** (Settings, General, Releases), so a published release's assets and tag cannot be altered or replaced after the fact.

The checks that read `origin` (an unused version, a release commit on `main`) do so without credentials, which works while the repository is public.

## Compare MCP servers

The [comparison harness](../.github/scripts/compare_safari.py) starts a fresh stdio process for each sample. Build the release CLI first. Point the harness at a trusted safari-mcp checkout with its runtime dependencies installed. The default run uses temporary homes, distinct loopback ports and no browser tool calls.

```sh
python3 .github/scripts/compare_safari.py ../reference/safari-mcp --runs 20
```

Use `--binary PATH` for a different release executable. Add `--tokens` with `tiktoken` installed to count the compact JSON encoding of the tools array using `o200k_base`. Client prompts, framing, caching and tokenizers can change actual usage. The JSON report includes individual observations, medians and nearest-rank p95 values.

### Local measurements

On December 19, 2026, a 20-run comparison used arm64 macOS 27.2.1, Swift 6.4.2 in release configuration and Node 24.22.1. The reference was safari-mcp 2.25.0 at `6e0d379`, launched through its local `index.js`. The harness rotated launch order with warm filesystem caches. Readiness measures elapsed time from process launch through initialization and the first tool listing. CPU and peak resident memory cover the server process through shutdown. The table excludes Safari, the model, network navigation and the time to perform any browser action.

| Server and catalog | Tools | Catalog tokens | Median ready | p95 ready | Median CPU | Median peak memory |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MCPSafari full | 28 | 11,952 | 18.4 ms | 19.5 ms | 20.9 ms | 18.4 MiB |
| MCPSafari compact | 21 | 10,872 | 18.4 ms | 19.1 ms | 20.9 ms | 18.5 MiB |
| MCPSafari core | 17 | 7,267 | 15.6 ms | 16.2 ms | 18.4 ms | 18.1 MiB |
| safari-mcp | 98 | 14,556 | 118.9 ms | 122.9 ms | 153.6 ms | 99.3 MiB |

Catalogs differ in scope. Core intentionally omits tools. Full and compact share underlying operations. None of these numbers measures task success.

### Live form check

`--live --runs 1` starts a temporary HTTP fixture on 127.0.0.1 and opens real Safari tabs. Use a disposable browser environment. MCPSafari needs its matching extension and site access. It runs with an owned-tab policy restricted to the fixture. The reference uses a temporary home and separate bridge ports, so its AppleScript path requires Automation and JavaScript from Apple Events. The harness checks the snapshot for a closed component, fills a field, clicks once and verifies a page-generated confirmation. It asks each server to close its test tab. A failed open or lost connection may require manual cleanup. A failed workflow exits nonzero and its elapsed time includes the failure.
