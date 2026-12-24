<div align="center">
  <img src="MCPSafari/MCPSafari/Resources/Icon.png" width="96" height="96" alt="">
  <h1>MCPSafari</h1>
  <p><strong>Give your agent a Safari tab. Keep control of the rest.</strong></p>
  <p>
    <a href="https://github.com/Epistates/MCPSafari/actions/workflows/ci.yml"><img src="https://github.com/Epistates/MCPSafari/actions/workflows/ci.yml/badge.svg?branch=main" alt="Build and test"></a>
    <a href="https://github.com/Epistates/MCPSafari/releases"><img src="https://img.shields.io/github/v/release/Epistates/MCPSafari?label=release" alt="Latest release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>
  <p><a href="#quick-start">Quick start</a> · <a href="#why-choose-mcpsafari">Why MCPSafari?</a> · <a href="#what-can-my-agent-do">Features</a> · <a href="#choose-your-access-level">Access controls</a> · <a href="docs/workflows.md">Examples</a> · <a href="docs/README.md">Docs</a> · <a href="SECURITY.md">Security</a></p>
</div>

**MCPSafari is a native Swift MCP server and Safari extension for macOS.** Connect Codex, Claude Code, Claude Desktop or another Model Context Protocol client to the sites where you’re already signed in. Let it read a dashboard in the background, work in its own tabs or test a site in a dedicated Safari profile.

[![MCPSafari launch trailer. Connect your agent to Safari, follow one changed row, verify a save, test a layout, simulate an outage and run multiple agents side by side.](docs/showcase/preview.webp)](docs/showcase/trailer.mp4)

<p align="center"><a href="docs/showcase/trailer.mp4"><strong>▶ Watch with sound · 35s</strong></a> &nbsp; · &nbsp; <a href="docs/showcase/demo.mp4">Task walkthrough · 38s</a> &nbsp; · &nbsp; <a href="docs/showcase/features.mp4">Feature tour · 90s</a> &nbsp; · &nbsp; <a href="docs/showcase/README.md">Video guide</a></p>

**One Homebrew cask** installs the app, server and extension. The Safari connection works without Node.js, a separate browser or Safari’s *Allow JavaScript from Apple Events* setting.

## Why choose MCPSafari?

**Cover more tasks per tool.** One `read_page` tool can extract tables, links, images and metadata. In [compact mode](docs/deployment.md#compact-tool-discovery), 21 names expose the same operations as the 28 default tools. Agents can [look up enabled actions and formats](docs/tools.md#diagnostics) with `status` and `{"capabilities": true}`.

**Spend less context on repeated reads.** Read a table, a form or just the interactive controls. After the first snapshot, [ask for changes](docs/tools.md#scoped-reads-and-revisions). In our 2,000-node test, one order changed from pending to shipped. The update took **about 164 bytes** of snapshot JSON versus **118 KB** for a fresh snapshot.

**Keep working while your agent reads.** A [background reader](docs/deployment.md#background-only-reads) can summarize a dashboard without switching tabs. If the page lacks an existing connection or site grant, it stops. It can’t activate the tab, inject a new listener or edit the page.

**Run multiple agents in one Safari.** Have agents extract prices, test checkout and summarize orders in parallel. Give each its [own tabs or window](docs/tools.md#several-agents-at-once), [pin it to Work](docs/setup.md#safari-profiles) and restrict it to [approved sites and tabs it creates](docs/deployment.md#launch-policies). Native input shares the Mac’s keyboard and pointer.

**Catch mistakes before a workflow starts.** [Batch up to ten steps](docs/tools.md#bounded-action-batches) in one call. If the last step names a missing upload file, MCPSafari rejects the batch before the first click. A failure during execution stops the remaining steps without undoing earlier actions.

**Get a verifiable answer to “Did it save?”** Ask the agent to find the one Save button in a particular form. MCPSafari can start watching for the response before dispatching the click and [report what it observed](docs/events.md). The agent can then check the page for confirmation before it considers a retry.

<details>
<summary><strong>See how one click works</strong> · Example tool arguments</summary>

With network access enabled in the full or compact catalog, the agent can pass these arguments to `click`. The tab handle and selectors come from the current session.

```json
{
  "tabId": "p0t5",
  "scope": "#delivery-form",
  "role": "button",
  "name": "Save",
  "actionTimeout": 3,
  "expectResponsePattern": "/api/orders/1841",
  "expectResponseStatus": 200,
  "expectTimeout": 8
}
```

The [target checks](docs/locators.md) require one stable, reachable match. A matching response is evidence of network activity. [Verify the visible result](docs/assertions.md) separately. If the request times out after dispatch, inspect the order before clicking again.

</details>

### Comparing Safari MCP servers

[safari-mcp 2.25.0](https://github.com/achiya-automation/safari-mcp/blob/6e0d379b18b8b519c913622c4d22ed8f05f5566e/README.md#tools-98) advertises **98 tool names**. MCPSafari groups related tasks under one name and lets the agent choose an action or format. Here are **18 tasks covered by five MCPSafari tools** in the compact catalog.

| Tasks | safari-mcp names | MCPSafari compact tool |
| --- | ---: | --- |
| Open a URL, go back, go forward, reload | 4 | [`navigate`](docs/tools.md#navigation) |
| Extract tables, metadata, images, links | 4 | [`read_page`](docs/inspection.md) |
| List, create, select, close tabs | 4 | [`tabs`](docs/deployment.md#compact-tool-discovery) |
| Scroll by distance, to a position, to an element | 3 | [`scroll`](docs/tools.md#interaction) |
| Capture a page, crop to an element, export a PDF | 3 | [`screenshot`](docs/full-page.md) |

These examples compare task coverage. Details vary by implementation. For example, MCPSafari captures a visible Safari page and exports a visual PDF. The [other project’s capture path](https://github.com/achiya-automation/safari-mcp/blob/6e0d379b18b8b519c913622c4d22ed8f05f5566e/README.md#screenshots--pdf-3) can render a page on a locked Mac.

**Control how much the agent receives.** Switching MCPSafari from full to compact cuts the number of advertised names by **25%** and the serialized catalog by **10.2%**. Choose `core` for routine tasks or `inspect` for reads. Clients that consume structured results can [skip duplicate text](docs/deployment.md#catalog-and-result-options). [Measurements](docs/development.md#measure-context-size) compare MCPSafari configurations. Actual token usage depends on the client and model.

**Choose the connection that fits your Mac.** MCPSafari bundles a Swift server with a required Safari extension. Grant access by site and leave JavaScript from Apple Events off. The [safari-mcp quick start](https://github.com/achiya-automation/safari-mcp/blob/6e0d379b18b8b519c913622c4d22ed8f05f5566e/README.md#quick-start) uses Node.js and AppleScript with JavaScript from Apple Events enabled. Its [extension is optional](https://github.com/achiya-automation/safari-mcp/blob/6e0d379b18b8b519c913622c4d22ed8f05f5566e/README.md#safari-extension-optional).

**How quickly is MCPSafari ready?** About **20 ms** from process launch through the first full tool listing in local median measurements on an M4 Max. This measures server startup only. [See both runs, sample timings and reproduction steps](docs/development.md#compare-mcp-servers).

## Quick start

### 1. Install on macOS 15 or later

```sh
brew install --cask mcpsafari
open -a MCPSafari
```

The cask includes the app, extension and Swift server. You can also [download the release](https://github.com/Epistates/MCPSafari/releases/latest) or [build from source](docs/development.md#build-and-test).

In **Safari → Settings → Extensions**, enable **MCPSafari Extension** for the profile you want to use. Visit [example.com](https://example.com) and open the extension’s toolbar menu. Choose **Check access** if offered and allow that site.

### 2. Connect one client

These examples restrict the agent to tabs it creates on `https://example.com` and use the core tools. Choose one option, then start a new client session.

<details>
<summary><strong>Codex CLI</strong></summary>

```sh
codex mcp add mcp-safari --env MCP_SAFARI_MODE=owned --env MCP_SAFARI_ORIGINS=https://example.com --env MCP_SAFARI_CATALOG=core -- mcp-safari
```

</details>

<details>
<summary><strong>Claude Code</strong></summary>

```sh
claude mcp add mcp-safari -e MCP_SAFARI_MODE=owned -e MCP_SAFARI_ORIGINS=https://example.com -e MCP_SAFARI_CATALOG=core -- mcp-safari
```

</details>

<details>
<summary><strong>Claude Desktop and other JSON clients</strong></summary>

Run the setup command and merge its output into your client’s configuration under `mcpServers`. The command checks the installation and prints JSON. It leaves your configuration files untouched.

```sh
mcp-safari setup https://example.com
```

For a [manual installation](docs/setup.md#from-release), use `/Applications/MCPSafari.app/Contents/Helpers/mcp-safari` in place of `mcp-safari`.

[Claude Desktop configuration](docs/setup.md#claude-desktop) · [Other clients](docs/setup.md#other-clients)

</details>

### 3. Try it

> Open https://example.com in a new Safari tab. Read the main heading and list the links. Close only the tab you created.

Look for **Example Domain** in the answer and check that your original tab is still open. [See the exact tool calls](docs/workflows.md#read-a-page-and-clean-up).

If the agent can’t connect, run `mcp-safari doctor` and ask the agent to call `status`. [Troubleshoot setup](docs/setup.md#troubleshooting) · [Repair extension registration](docs/setup.md#repair-missing-registration)

## What can my agent do?

[Watch the 90-second tour](docs/showcase/features.mp4) or jump into the guides below. The quick start uses a smaller set of tools. Ask for `status` with `{"capabilities": true}` to see what your session enables.

| Task | What to try | Reference |
| --- | --- | --- |
| Extract structured data | Read tables, links, images, forms, metadata and JSON-LD with `read_page`. | [Page reports](docs/inspection.md) |
| Navigate complex pages | Find controls inside frames and shadow roots, including closed roots when Safari exposes them. | [Targeting](docs/tools.md#shadow-dom) |
| Edit and submit | Fill forms, select options, verify rich text edits, drag items and handle dialogs. | [Interactions](docs/tools.md#interaction) |
| Attach files | Upload to a file input or drop zone and check the preview. Transfers support up to 512 MB per call. | [File transfers](docs/tools.md#file-upload-and-drop) |
| Debug slow pages | Inspect console errors, fetch and XHR activity, navigation timing and resource counts. | [Events](docs/events.md) · [Performance](docs/inspection.md#performance) |
| Reproduce a layout bug | Measure the viewport, set a target size and inspect computed styles with opt-in development tools. | [Viewport](docs/viewport.md) · [Development](docs/qa.md#development-mode) |
| Test an outage | Mock a matching API response, delay a fetch or simulate an offline request on a test site. | [Opt-in fixtures](docs/qa.md#temporary-page-overrides) |
| Set up test data | Manage allowed localStorage, sessionStorage and IndexedDB keys, synthetic cookies and downloaded artifacts. | [Single-site QA](docs/qa.md) |
| Capture evidence | Crop a screenshot to an element or export a visible tab’s full page as PNG or visual PDF. | [Capture guide](docs/full-page.md) |
| Automate a sequence | Run up to ten steps with `run_steps`, stopping on the first failure. | [Batches](docs/tools.md#bounded-action-batches) |
| Run multiple agents | Give each agent its own window or share an authenticated local HTTP listener. | [Tab ownership](docs/tools.md#several-agents-at-once) · [HTTP](docs/deployment.md#shared-http-daemon) |
| Resume a job | Reclaim owned tabs after a server restart while the extension still holds the lease. | [Workspaces](docs/deployment.md#resume-owned-tabs-after-a-restart) |
| Verify a test download | Check the expected SHA-256 before saving a same-origin file under a new name. | [QA downloads](docs/qa.md#save-a-test-artifact) |
| Compare sessions | Keep signed-in tabs available while opening a separate developer window through Apple’s `safaridriver --mcp`. | [Experimental Apple session](docs/apple-session.md) |

[Browse all tools and arguments](docs/tools.md) · [Follow a worked example](docs/workflows.md)

## Choose your access level

Open **MCPSafari → Profiles** to save a [launch configuration](docs/profiles.md) and copy it into your client. A launch configuration controls what the agent can do. A [Safari profile](docs/setup.md#safari-profiles) determines which account and cookies it uses.

| I want the agent to… | Choose |
| --- | --- |
| Inspect a page quietly using an existing extension connection | [Background reader](docs/deployment.md#background-only-reads) |
| Read pages that may need a Safari permission prompt | Read only |
| Work on allowed sites in tabs it creates | Agent tabs (owned mode) |
| Take over an existing tab with my local confirmation | [Approved tabs](docs/deployment.md#independent-adoption-approval) |
| Inspect layout, run page JavaScript and test failures on trusted sites | [Development](docs/qa.md#development-mode) |

Most DOM actions can run in the background. Safari may throttle hidden tabs. Screenshots need a visible page, and [native keyboard and pointer input](docs/native.md) requires Accessibility permission and can affect focus.

> [!IMPORTANT]
> Owned tabs share the Safari profile’s cookies and site data. Use a dedicated Safari profile for account separation. Page content and tool results go to your MCP client and may reach its model provider.
>
> The quick start excludes client-supplied JavaScript. The default personal session with the full catalog enables `javascript_tool`. When Safari permits it, that code can overwrite your clipboard without an MCPSafari prompt, even with the [clipboard tool](docs/deployment.md#local-clipboard-approval) disabled. [Review browser access and data handling](SECURITY.md#browser-access-and-data).

## Releases and source builds

This README follows `main`. [Version 0.7.0](https://github.com/Epistates/MCPSafari/releases/tag/v0.7.0) added named Safari profiles and server restrictions by profile. Version 0.6.0 raised the minimum to macOS 15. If you’re on 0.5.0, upgrade macOS and [update the app, extension and server together](docs/setup.md#upgrade-both-parts) for security fixes.

[Changelog](CHANGELOG.md) · [Latest release](https://github.com/Epistates/MCPSafari/releases/latest) · [Build and test](docs/development.md#build-and-test)

## Acknowledgments

Special thanks to [@dergachoff](https://github.com/dergachoff) for bringing MCPSafari to [Homebrew’s official cask collection](https://github.com/Homebrew/homebrew-cask/pull/312735) and for their many improvements across the project.

## Project

[Documentation](docs/README.md) · [Architecture](docs/development.md#architecture) · [Reproduce the benchmarks](docs/development.md#compare-mcp-servers) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md#reporting-a-vulnerability) · [MIT license](LICENSE)
