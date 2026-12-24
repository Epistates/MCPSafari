<div align="center">
  <img src="MCPSafari/MCPSafari/Resources/Icon.png" width="96" height="96" alt="">
  <h1>MCPSafari</h1>
  <p><strong>Give your AI agent a tab in the Safari you already use.</strong></p>
  <p>
    <a href="https://github.com/Epistates/MCPSafari/actions/workflows/ci.yml"><img src="https://github.com/Epistates/MCPSafari/actions/workflows/ci.yml/badge.svg?branch=main" alt="Build and test"></a>
    <a href="https://github.com/Epistates/MCPSafari/releases"><img src="https://img.shields.io/github/v/release/Epistates/MCPSafari?label=release" alt="Latest release"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  </p>
  <p><a href="#quick-start">Quick start</a> · <a href="docs/workflows.md">Workflows</a> · <a href="docs/tools.md">Tools</a> · <a href="docs/README.md">Documentation</a> · <a href="SECURITY.md">Security</a></p>
</div>

MCPSafari is a native Swift Model Context Protocol (MCP) server and Safari extension for macOS. Your agent can work on sites where you’re already signed in, use the Safari profile you choose, and check what changed after each action.

<div align="center">
  <video src="https://github.com/user-attachments/assets/96566f48-a7b7-468b-bf96-8ca5c5c86da7" muted autoplay loop playsinline width="100%"></video>
</div>

## Why choose MCPSafari?

**Start with a real session.** Open a staging dashboard in your work profile and ask your agent to reproduce a bug. The extension works in that profile’s tabs with its existing sign-in. A handle like `p0t5` keeps the target explicit even when you switch windows.

**Decide how much access the task needs.** A [background reader](docs/profiles.md) can inspect a page through an existing listener. An [owned-tab session](docs/deployment.md#launch-policies) can run a workflow on specific sites while leaving your existing tabs outside its control. Personal mode can work in a tab you already have open.

**Check the outcome.** Ask the agent to locate the one *Save* button in the billing form, click it once, then check for a confirmation. MCPSafari can [verify a visible change](docs/assertions.md), [observe a matching response](docs/events.md), or report that the outcome is uncertain so the agent can inspect before trying again.

**Keep long sessions focused.** Read just the form controls, a table or a section of the page. [Snapshot revisions](docs/tools.md#scoped-reads-and-revisions) let the agent request changes since its previous read. Save a [full-page capture](docs/full-page.md) to a file when you need a visual record.

## Quick start

### 1. Install the app and server

```sh
brew install --cask mcpsafari
open -a MCPSafari
```

Prefer a single download? The [release app](https://github.com/Epistates/MCPSafari/releases/latest) includes the matching server. [Manual installation and upgrades](docs/setup.md#installation) cover Apple silicon and Intel Macs.

If you installed manually, open **MCPSafari** once. In **Safari → Settings → Extensions**, enable **MCPSafari Extension** for the profile you want to use. Open [example.com](https://example.com) in that profile and open the extension’s toolbar menu. Choose **Check access** if offered and allow that site in Safari.

If Safari does not list the extension, see [Repair missing registration](docs/setup.md#repair-missing-registration).

### 2. Connect an MCP client

For a ready-to-copy personal session, open **MCPSafari → Setup** and choose JSON, Claude Code or Codex CLI. Choose **Homebrew or PATH** if the client can find `mcp-safari`. The bundled option works without a shell path.

For a restricted first run, limit the agent to tabs it creates on `https://example.com`. Add this entry to a client that reads `mcpServers`, then restart the client. If you installed the app archive, use `/Applications/MCPSafari.app/Contents/Helpers/mcp-safari` as the command.

```json
{
  "mcpServers": {
    "mcp-safari": {
      "command": "mcp-safari",
      "env": {
        "MCP_SAFARI_MODE": "owned",
        "MCP_SAFARI_ORIGINS": "https://example.com",
        "MCP_SAFARI_CATALOG": "core"
      }
    }
  }
}
```

[Codex CLI](docs/setup.md#codex-cli) · [Claude Code](docs/setup.md#claude-code) · [Claude Desktop](docs/setup.md#claude-desktop) · [Other clients](docs/setup.md#other-clients)

### 3. Try a round trip

> Open https://example.com in a new Safari tab. Tell me the page title and first heading. Close only the tab you created.

If the agent can’t reach the page, run `mcp-safari doctor` and ask it to call `status`. [Troubleshoot the connection](docs/setup.md#troubleshooting).

> [!IMPORTANT]
> Owned tabs share the Safari profile’s cookies and site data. For account separation, use a dedicated Safari profile. Page content and tool results go to your MCP client and may reach its model provider. [Review browser access and data handling](SECURITY.md#browser-access-and-data).
>
> The quick start excludes client-supplied JavaScript. The default personal session with the full catalog enables `javascript_tool`. When Safari permits it, that code can overwrite your clipboard without an MCPSafari prompt, even with the [clipboard tool](docs/deployment.md#local-clipboard-approval) disabled.

## What would you like to do?

| Task | Start here |
| --- | --- |
| Give an agent read access to an existing page | [Create a background reader](docs/profiles.md#create-a-setup-in-the-companion-app) |
| Reproduce a form bug or test a rich editor | [Find a unique control](docs/locators.md) · [Verify the edit](docs/assertions.md) |
| Debug a Safari layout or export a page | [Viewport sizing](docs/viewport.md) · [Screenshots and PDFs](docs/full-page.md) |
| Inspect layout and test markers on strict CSP pages | [Development mode](docs/qa.md#development-mode) |
| Test a slow API, offline behavior or disposable data | [Single-site QA](docs/qa.md) |
| Run multiple agents side by side | [Tab ownership and profile selection](docs/tools.md#several-agents-at-once) |
| Use a separate developer session alongside signed-in tabs | [Optional Apple integration](docs/apple-session.md) |

Most page actions use DOM events and can run in the background. Some sites require real keyboard or pointer input. [Native input](docs/native.md) needs Accessibility permission and can affect focus. The restricted configuration above disables it.

## Releases and source builds

The [release archive](https://github.com/Epistates/MCPSafari/releases) and [Homebrew packages](docs/setup.md#homebrew-recommended) follow published versions. This repository documents `main`.

| Build | macOS target | Setup |
| --- | --- | --- |
| [v0.5.0](https://github.com/Epistates/MCPSafari/tree/v0.5.0) | 14 or later | Upgrade to macOS 15 and MCPSafari 0.6.0 or later for the security fixes. |
| [v0.6.0](https://github.com/Epistates/MCPSafari/releases/tag/v0.6.0) | 15 or later | Generate an entry with `mcp-safari setup https://example.com`. |
| 0.7.0 · [Build from source](docs/development.md#build-and-test) | 15 or later | [Name Safari profiles](docs/setup.md#safari-profiles) and choose one for a server or new tab. |

Since 0.6.0, clients can also [share an authenticated local HTTP listener](docs/deployment.md#shared-http-daemon), [discover enabled operations](docs/tools.md#diagnostics), and [target closed shadow roots](docs/tools.md#shadow-dom) when Safari exposes them. See the [changelog](CHANGELOG.md) for release boundaries.

## Acknowledgments

Special thanks to [@dergachoff](https://github.com/dergachoff) for bringing MCPSafari to [Homebrew’s official cask collection](https://github.com/Homebrew/homebrew-cask/pull/312735) and for making it possible to [capture a single page element in a screenshot](https://github.com/Epistates/MCPSafari/pull/77).

## Project

[Documentation](docs/README.md) · [Architecture](docs/development.md#architecture) · [Reproduce the benchmarks](docs/development.md#compare-mcp-servers) · [Contributing](CONTRIBUTING.md) · [Report a security issue privately](SECURITY.md#reporting-a-vulnerability) · [MIT license](LICENSE)
