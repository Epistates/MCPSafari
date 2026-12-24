# Development

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

[Build and test](#build-and-test) · [CI](#ci) · [Architecture](#architecture) · [Releasing](#releasing) · [Compare servers](#compare-mcp-servers)

Use a standalone server build to check MCP schemas and protocol behavior. Build the app when a change crosses into Safari, the native extension handler or the setup UI. For a local client test, keep the server and extension at the same revision.

## Build and test

The app and CLI target macOS 15 or later. The server package uses Swift tools 6.3. CI tests Xcode 26.6 and 27.1 with Node 26. Use Bun for the TypeScript check and Python 3 for the packaging and smoke tests.

Clone the repository, then build from its root. The parentheses keep each command group in its own directory.

```sh
git clone https://github.com/Epistates/MCPSafari.git
cd MCPSafari

(cd MCPServer && swift build --force-resolved-versions && swift test --force-resolved-versions)
node --test --test-timeout=60000 Tests/*.mjs
python3 -m unittest discover -s .github/scripts -p 'test_*.py'

.github/scripts/build_app.sh DerivedData/local Debug \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO

swift test --package-path MCPSafari/TokenReader
```

Xcode can register a second copy of the extension alongside your installed app. Safari may run both, which can change tab handles between calls. Avoid local builds during automation. The wrapper resolves relative paths from your working directory and tries to unregister the build even when compilation fails. If cleanup fails, check the reported path and keep Safari automation paused until the duplicate is gone. To unregister a build manually, use the path of the generated app.

```sh
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "DerivedData/local/Build/Products/Debug/MCPSafari.app"
```

`mcp-safari doctor` warns when more than one copy is registered. To install a development build, open `MCPSafari/MCPSafari.xcodeproj` in Xcode, configure signing for your team, and build and run the app. Enable its extension in Safari settings.

Point your MCP client at `MCPServer/.build/debug/MCPSafari` using an absolute path. Add `--verbose` to its arguments for debug logs. For a release server binary:

```sh
(cd MCPServer && swift build -c release --force-resolved-versions)
```

The binary is `MCPServer/.build/release/MCPSafari`. Run both MCP handshakes and the simulated profile checks against it with these commands.

```sh
python3 .github/scripts/smoke_mcp.py MCPServer/.build/release/MCPSafari
node --test .github/scripts/test_mcp_results.mjs
node .github/scripts/benchmark_mcp.mjs
```

When using a separate SwiftPM scratch directory, set `MCPSAFARI_TEST_BINARY` to the absolute path of the CLI for the benchmark and the Node result tests. Pass the same path directly to the smoke test.

### Build a local app with the CLI

An ordinary Xcode build contains the host and Safari extension. To include the server, select the **MCPSafari** scheme and choose **Product → Archive**. The app target builds the locked Swift package for the archive architectures, checks the CLI version and embeds it at `Contents/Helpers/mcp-safari` before signing the app. The first archive needs access to the package repositories. The Release app target disables Xcode’s user script sandbox for this build step. The app and extension entitlements are unchanged.

For private distribution outside the Mac App Store, use Organizer to distribute with Developer ID and complete notarization. Verify the exported app and its embedded helper before sharing it.

For local testing without Organizer, configure Apple Development signing in Xcode, pause browser automation and run the wrapper from the repository root with a fresh output directory.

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

## Compare paged reads in Safari

Run `node .github/scripts/compare_reads.mjs ../reference/safari-mcp` with a trusted checkout of safari-mcp. Open the printed loopback URL in Safari at normal zoom. The fixture runs automatically. Stop the server with Control-C. No peer installation or connection to a signed-in page is needed.

The fixture checks pixels and dimensions for a scrolled viewport, one element and the full document. Then it compares two consecutive 4,000-character reads over the same synthetic ASCII text. Both paths must reproduce the first 8,000 characters exactly. MCPSafari runs its content scripts. The peer path mirrors the extension’s body extraction and JSON serialization, then runs the checkout’s `pageTextWindow` helper in the same browser. It alternates the order, warms up four batches and times 31 batches of ten pairs per reader.

Safari 27.2, hidden tab, safari-mcp revision `6e0d379`. Times are per pair of reads in milliseconds. Bytes count the two serialized results, including each reader’s metadata.

| Characters | Reader | Median | p95 | Bytes |
| ---: | --- | ---: | ---: | ---: |
| 50,000 | MCPSafari | 0.1 | 0.1 | 8,181 |
| 50,000 | safari-mcp | 0.1 | 0.1 | 8,265 |
| 500,000 | MCPSafari | 0.6 | 0.7 | 8,183 |
| 500,000 | safari-mcp | 0.7 | 0.9 | 8,267 |

The timing resolution here is 0.1 ms per pair. These small differences cover only the page-reading code. Real pages have more complex layout and shadow trees. The fixture excludes extension messaging, MCP transport, server launch and model latency. Result bytes can vary with the URL.

## CI

[ci.yml](../.github/workflows/ci.yml) builds and tests the Swift server, runs the Node extension tests, type-checks the extension scripts, checks the MCP handshake, and builds the Safari extension in Debug and Release. It runs once per toolchain, Xcode 27.1 and Xcode 26.6. Its path filters skip Markdown-only changes. The release workflow runs the same file as its test gate before anything is signed. Security scans have [separate workflows](../.github/workflows).

The type check exists because the extension scripts share globals across files with no imports, so a misspelled name is a `ReferenceError` that only surfaces when that code path runs. Every diagnostic fails CI. Run the same check locally with Bun.

```sh
bunx --package typescript@7.0.2 tsc -p tsconfig.json
```

Where JavaScript can't say a type, give it one in JSDoc. A new global that Safari provides, as `browser` is, or one an interceptor puts on the page's `window`, is declared in `extension-globals.d.ts`, along with the tool-error fields set on `Error`. Keep the version here in step with the one in `ci.yml`.

Pull request runs for CI and the security scans are cancelled when a newer push supersedes them. Runs on `main`, scheduled runs and releases never are.

## Architecture

Follow a `click` from the MCP client to Safari. The server checks its arguments and policy, resolves the tab handle and sends a request to the extension in the chosen profile. The background scripts route it to the right frame. A content script locates the target and dispatches the event. The response travels back through the bridge for formatting.

### MCP server (`MCPServer/`)

| Stage | Where to start |
| --- | --- |
| Launch | [main.swift](../MCPServer/Sources/mcp-safari/main.swift) starts the executable. [Diagnostics](../MCPServer/Sources/mcp-safari/Diagnostics.swift) covers CLI options and installation checks. [HTTPDaemon](../MCPServer/Sources/mcp-safari/HTTPDaemon.swift) manages the optional loopback listener. |
| Discover | [ToolCatalog](../MCPServer/Sources/mcp-safari/ToolCatalog.swift) defines extension tools. [CompactCatalog](../MCPServer/Sources/mcp-safari/CompactCatalog.swift) adapts discovery to the configuration. [AppleSafariSession](../MCPServer/Sources/mcp-safari/AppleSafariSession.swift) discovers the separate driver catalog. |
| Validate | Check [ClientPolicy](../MCPServer/Sources/mcp-safari/ClientPolicy.swift), [ToolParameters](../MCPServer/Sources/mcp-safari/ToolParameters.swift) and [RunStepsPlan](../MCPServer/Sources/mcp-safari/RunStepsPlan.swift) together. Batch steps must pass preflight before execution. |
| Route | [SafariMCPServer](../MCPServer/Sources/mcp-safari/SafariMCPServer.swift) dispatches calls. [WebSocketBridge](../MCPServer/Sources/mcp-safari/WebSocketBridge.swift) connects the authenticated extension and correlates replies. |
| Return | [ResultFormatting](../MCPServer/Sources/mcp-safari/ResultFormatting.swift) builds MCP results. [OutputContracts](../MCPServer/Sources/mcp-safari/OutputContracts.swift) describes output schemas. |

### Safari extension (`MCPSafari/`)

The [Manifest V3 script lists](../MCPSafari/MCPSafari%20Extension/Resources/manifest.json) determine load order, execution world and frame coverage. The scripts in each group share globals. Check the manifest and [global declarations](../extension-globals.d.ts) when moving code.

- **Background** — `background-bridge.js` manages connections, `background-router.js` dispatches requests and `background-frames.js` delivers page operations. Check `background-state.js` and `background-sites.js` for access decisions. `background-tabs.js` handles tab operations and `background-developer.js` supports QA workflows.
- **Isolated scripts** — `content.js` routes actions. `content-snapshot.js` traverses the DOM, `content-target.js` resolves elements, `content-input.js` handles controls and `content-gesture.js` handles gestures. `content-io.js` includes file operations and waits.
- **Top-level page scripts** — the trace, dialog, console and network interceptors and `file-drop.js` run in the page world on permitted pages. Treat the evidence they return as page-controlled. The dialog interceptor also loads in the isolated world.
- **Toolbar** — `popup.html` and `popup.js` show connection status and site controls.

### macOS host app

The [companion app](../MCPSafari/MCPSafari) includes [SetupBridge](../MCPSafari/MCPSafari/SetupBridge.swift) for locally saved setups. The extension’s native messaging handler reads server tokens using [TokenStore](../MCPSafari/TokenReader/Sources/TokenReader/TokenStore.swift). Run the standalone TokenReader tests to exercise that source without registering another app build.

## Releasing

CI drives a simulated extension, so it can't exercise Safari's own permission
prompts, profiles or native input. Check those in Safari itself, on the draft's files, before publishing.

1. Check the version in the CLI, manifest, Xcode project and dated changelog entry. Dispatch [Release](../.github/workflows/release.yml) on `main` with an unused version such as `v1.2.3` and `draft` checked.
2. Preflight checks CI and audits pinned Swift dependencies. If there is no run for the commit, the workflow can accept an earlier passing ancestor when only Markdown files, `LICENSE` or `.gitignore` changed. A run on the commit itself must pass.
3. The workflow builds both architectures, signs and notarizes the products, verifies the packaged app and creates a draft with artifacts, checksums, provenance attestations and release notes. Download the exact files with `gh run download RUN_ID -n final-release`.
4. Test those files before publishing. Each app archive contains a regular executable named `mcp-safari` beside the app. The cask links this file. Verify that it matches the app’s embedded helper and the standalone asset for that architecture. Test fresh installs with both CLI-first and app-first launches, leaving Gatekeeper enabled. Keep the draft’s target commit intact. Publish a verified draft with `gh release edit v1.2.3 --draft=false`. Publication creates the tag and triggers verification of the published assets.
5. After verification, check the [official Homebrew cask](https://github.com/Homebrew/homebrew-cask/blob/HEAD/Casks/m/mcpsafari.rb). Homebrew tracks GitHub releases. Once updated, compare both architecture checksums with `gh release download v1.2.3 -p SHA256SUMS`. If the update stalls, check for an existing Homebrew PR before submitting a bump.

Without `draft`, the Release workflow builds and packages unsigned and creates nothing. Pull requests that touch the release workflow or its scripts run it that way, so a packaging step that only a release exercises fails in review.

### Repository settings

The release workflow assumes three settings that live in GitHub, not in the repository. Without them the checks above are advisory, because anyone who can push a branch can edit a workflow.

- **A `release` environment** (Settings, Environments) that holds the signing secrets: `APPLE_CERTIFICATE_BASE64`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_DEVELOPER_ID`, `APPLE_TEAM_ID`, `APPLE_ID` and `APPLE_ID_PASSWORD`. Remove any repository-level copies, since those stay readable to every run. Turn on required reviewers, and under deployment branches and tags allow only `main`. The workflow requests this environment only for a `draft` run; an unsigned run asks for nothing. The signing jobs (one per architecture, plus the draft job) wait for approval.
- **A tag ruleset** (Settings, Rules) for `v*` that restricts creation, update and deletion to the maintainers. Publishing a draft creates its tag, so the maintainer who publishes is the one the ruleset checks, and a moved tag would change what a published release points at.
- **Immutable releases** (Settings, General, Releases), so a published release's assets and tag cannot be altered or replaced after the fact.

The checks that read `origin` (an unused version, a release commit on `main`) do so without credentials, which works while the repository is public.

## Measure context size

The [startup samples](benchmarks/repeat.json) include the UTF-8 byte length of the compact JSON encoding of the MCP `tools/list` array. Switching from full to compact preserved the available operations and reduced the tool names from 28 to 21 and the JSON from 54,990 to 49,389 bytes. Core used 33,602 bytes for a smaller set of 17 tools. These are MCPSafari configurations. The figures exclude client framing, caching and model-specific tokenization.

For a separate measure of repeated page reads, run this [extension test](../Tests/background-frame-routing.test.mjs) from the repository root.

```sh
node --test --test-name-pattern="one changed row" Tests/background-frame-routing.test.mjs
```

The test builds a synthetic root with 1,999 order rows, takes a baseline, changes order 1250 to shipped and compares two ways of returning the updated state. In a sample run the new full snapshot used 117,802 bytes and the single update used 164 bytes, about 99.9% less. The diagnostic measures the extension’s snapshot JSON only. Revision IDs vary in length. The initial snapshot is still required, and [a reset can return another full tree](tools.md#scoped-reads-and-revisions). Pages with many changes can see smaller savings.

### How we counted the 18 tasks

The [README example](../README.md#18-tasks-five-tool-names) counts four navigation actions, four extraction formats, four tab operations, three scroll targets and three capture options. Each corresponds to a separate name in the [safari-mcp 2.25.0 catalog](https://github.com/achiya-automation/safari-mcp/blob/6e0d379b18b8b519c913622c4d22ed8f05f5566e/README.md#tools-98). We excluded waiting for a new tab from the tab group. This comparison covers those 18 tasks only. It does not establish identical behavior, overall feature parity or relative token costs.

## Compare MCP servers

The [comparison harness](../.github/scripts/compare_safari.py) starts a fresh stdio process for each sample. To measure MCPSafari alone, run these commands from the repository root. No other MCP server or Safari session is needed.

```sh
swift build --package-path MCPServer -c release
python3 .github/scripts/compare_safari.py --runs 20
```

On an Apple M4 Max running macOS 27.2.1 with Swift 6.4.2, release build `f35a38d` returned these times from launch through the first tool listing. Each run rotated the order of the catalogs and used 20 processes per catalog. The [first run](benchmarks/first.json) used a local copy of the harness with the reference command removed. The [repeat](benchmarks/repeat.json) used the optional-reference version above.

| Catalog | Tools | First median / p95 | Repeat median / p95 |
| --- | ---: | ---: | ---: |
| Full | 28 | 20.6 / 22.1 ms | 19.2 / 19.8 ms |
| Compact | 21 | 20.1 / 22.2 ms | 19.1 / 19.7 ms |
| Core | 17 | 17.2 / 19.2 ms | 16.4 / 17.0 ms |

The first full launch took 312.6 ms and is included in the samples. Fresh processes can still benefit from OS caches. These numbers describe this machine and exclude browser work. No other server was measured.

For a side-by-side run, supply a trusted safari-mcp checkout with its runtime dependencies installed. The default run uses temporary homes, distinct loopback ports and no browser tool calls. It still starts each server and its startup helpers.

```sh
python3 .github/scripts/compare_safari.py ../reference/safari-mcp --runs 20
```

Use `--binary PATH` for a different release executable. Add `--tokens` with `tiktoken` installed to count the compact JSON encoding of the tools array using `o200k_base`. Client prompts, framing, caching and tokenizers can change actual usage. The JSON report includes individual observations, medians and nearest-rank p95 values.

### Interpret the report

Readiness covers process launch, MCP initialization and the first tool listing. Compare the same build configuration, machine and run count. Report the executable revisions and catalog choices alongside medians and p95 values.

Full and compact expose the same underlying extension operations. Core omits tools, so compare its smaller catalog only for tasks it can complete. Startup timing excludes navigation, model latency and browser actions. Use the live check for a separate measure of workflow success.

### Live form check

`--live --runs 1` starts a temporary HTTP fixture on 127.0.0.1 and opens real Safari tabs. Use a disposable browser environment. MCPSafari needs its matching extension and site access. It runs with an owned-tab policy restricted to the fixture. The reference uses a temporary home and separate bridge ports, so its AppleScript path requires Automation and JavaScript from Apple Events. The harness checks the snapshot for a closed component, fills a field, clicks once and verifies a page-generated confirmation. It asks each server to close its test tab. A failed open or lost connection may require manual cleanup. A failed workflow exits nonzero and its elapsed time includes the failure.
