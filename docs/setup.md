# Setup and troubleshooting

[Back to README](../README.md) · [Tool reference](tools.md)

These instructions describe `main`. For an installed release, use the documentation at its tag in [Releases](https://github.com/Epistates/MCPSafari/releases).

## Installation

### Homebrew (recommended)

Installs the MCP server binary and the Safari extension app to `/Applications`.

```bash
brew trust --formula epistates/tap/mcp-safari-server
brew install --cask epistates/tap/mcp-safari
```

The `brew trust` line is needed once. Since Homebrew 6, Homebrew loads packages from a third-party tap only once you trust them, and installing a cask by its full name trusts the cask itself, but not the `mcp-safari-server` formula it depends on. Without it the install stops at `Refusing to load formula epistates/tap/mcp-safari-server from untrusted tap`. `brew trust epistates/tap` also works, but it trusts everything in the tap, now and later.

Upgrading, both parts together, by their full names and server first. Naming them also trusts them, which an install from before Homebrew 6 needs; a plain `brew upgrade` may keep the version you have.

```bash
brew upgrade epistates/tap/mcp-safari-server
brew upgrade --cask epistates/tap/mcp-safari
```

After upgrading, reload the Safari tabs you want agents to use. Safari keeps the previous version attached to pages that were open, and calls on them fail with `page_needs_reload` until they load again.

Homebrew checks that the server formula is installed. Its version can lag behind the cask. A protocol mismatch prevents connection, and `mcp-safari doctor` reports product version differences. Clients using the embedded server path below get the matching server with each app update.

Open MCPSafari.app once so Safari picks up the extension, then enable it in **Safari > Settings > Extensions > MCPSafari Extension**.

### From release

Choose the app archive for your Mac on [GitHub Releases](https://github.com/Epistates/MCPSafari/releases). New archives include the matching MCP server. Releases through v0.4.3 and local Xcode builds require the separate CLI.

| Asset | Contents |
|-|-|
| `MCPSafari-Extension-arm64.tar.gz` | Apple Silicon app, extension and server |
| `MCPSafari-Extension-x86_64.tar.gz` | Intel app, extension and server |
| `MCPSafari-Server-arm64-apple-darwin` | Standalone Apple Silicon server |
| `MCPSafari-Server-x86_64-apple-darwin` | Standalone Intel server |
| `MCPSafari-Server-universal-apple-darwin` | Standalone universal server |

#### Checking what you downloaded

Starting with v0.4.2, each app archive and standalone server has a provenance attestation. Check the downloaded archive with the GitHub CLI before extracting it. On Intel, substitute `x86_64` for `arm64`.

```bash
gh attestation verify MCPSafari-Extension-arm64.tar.gz --repo Epistates/MCPSafari
```

Use an empty staging folder. Move the verified app to `/Applications` and open it once. For upgrades, quit Safari and MCP clients first, then replace the previous app in place. Keep only one registered copy. Retain the previous archive for rollback. Enable the extension in **Safari > Settings > Extensions > MCPSafari Extension**, restart clients and reload any open pages.

For the single-install path, use the full command below in place of `mcp-safari` in the client examples. The release workflow includes the signed server inside the app before signing and notarizing the bundle. Your MCP client launches it over stdio.

```text
/Applications/MCPSafari.app/Contents/Helpers/mcp-safari
```

Run `/Applications/MCPSafari.app/Contents/Helpers/mcp-safari doctor` to check that installation. To use a standalone server, verify its release asset the same way, mark it executable, and configure its absolute path. Use the same release for both parts.

### From source

See [development](development.md) for build requirements and commands.

## Configuration

The examples below assume personal access. For delegated sessions, add launch settings to the client's server configuration. Replace the site with the exact test origin and start in a dedicated profile. A client supporting environment variables can use the following settings on the 0.5.0 candidate.

```json
{
  "MCP_SAFARI_MODE": "owned",
  "MCP_SAFARI_ORIGINS": "https://qa.example",
  "MCP_SAFARI_CATALOG": "compact"
}
```

Start with `status` and `tools/list`, then open an owned tab using `tabs` with `action: "create"` and the approved URL. Owned mode shares session state with the selected profile. See [launch policies](deployment.md#launch-policies), [Apple developer automation](apple-session.md) and [QA fixtures](qa.md) before enabling additional access.

For a combined extension and developer setup, see [Apple session configuration](apple-session.md). For passive reads, smaller catalogs or managed origins, see [launch policies](deployment.md#launch-policies).

### Codex CLI

Register the server with Codex CLI:

```bash
codex mcp add mcp-safari -- mcp-safari
```

If `mcp-safari` is not in your `$PATH`, use the full path to the server binary:

```bash
codex mcp add mcp-safari -- /usr/local/bin/mcp-safari
```

Verify the registration:

```bash
codex mcp list
codex mcp get mcp-safari
```

Start a new Codex CLI session after registering the server. MCPSafari uses the MCP stdio transport, so use `--` before the command; `--url` is only for streamable HTTP MCP servers.

### Claude Code

Register the server with the Claude Code CLI (user scope, available in every project):

```bash
claude mcp add --scope user mcp-safari mcp-safari
```

Or, to scope it to a single repo, create `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "mcp-safari": {
      "command": "mcp-safari"
    }
  }
}
```

Verify with `claude mcp list` — you should see `mcp-safari — ✓ Connected`.

Claude Code does not read `mcpServers` from `~/.claude/settings.json`. Use `claude mcp add` or `.mcp.json`; otherwise, the client will not start the server.

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "mcp-safari": {
      "command": "mcp-safari"
    }
  }
}
```

### Cursor / Windsurf / other MCP clients

Any client that supports the MCP stdio transport can connect. Point it at `mcp-safari` (or the full path if not in `$PATH`).

### Multiple MCP clients

Each MCP client starts its own server. A server takes `8089` if it is free and otherwise the next free port, and the extension connects to each one wherever it landed. The clients share Safari profiles and cookies. Tabs created with `tabs_create` are reserved for the server run that created them. See [deployment controls](deployment.md) for client scope.

The MCPSafari toolbar popup names each connection, so you can tell the sessions apart: by the name you gave its server with `--name` (or `MCP_SAFARI_NAME`), or else by the last part of the folder the server was started in, with that folder on a line below. Two sessions started in the same folder show the same name, so give one of them a `--name`. See [Several agents at once](tools.md#several-agents-at-once).

### Ports

A server tries `8089` and then the ports after it, ten in all by default: `8089` and the next nine, up to `8098`. `--port` moves where it starts and `--port-range` changes how many ports it tries, from 1 to 64:

```json
{
  "mcpServers": {
    "mcp-safari": {
      "command": "mcp-safari",
      "args": ["--port", "9090", "--port-range", "20"]
    }
  }
}
```

A client that can set environment variables but not arguments can use `MCP_SAFARI_PORT_RANGE=20` instead. The flag wins when both are set. A value outside 1 to 64, or a range that would run past port 65535, stops the server with a message saying which. So does a `--port` from 1 to 1023: the extension does not dial those, so a server there would run and never be found. `--port 0` takes any free port, so `--port-range` does not apply to it, and `mcp-safari doctor --port 0` looks for a token at any port.

Nothing needs to be set in the extension, and there is no matching setting to keep in step. Each server writes a token file for the port it actually bound, and the extension connects to every port that has one. Any `--port` and `--port-range` are therefore found without further setup, and a port drops out of the popup when its server stops and removes its token. A port that keeps refusing the extension is paused and tried again about every 15 seconds for as long as its token file exists, so a server that was slow to start, or briefly crowded out, is picked up without reopening Safari. The extension manages up to 64 such ports at a time. Ports added by hand in the popup are kept until you remove them and do not count toward that limit.

`status` reports the range as `requestedPort` through `lastPort`, and `mcp-safari doctor` looks for a token anywhere in it.

### Safari profiles

Safari runs a separate instance of the extension in every profile it is enabled for, each with its own background page and its own tabs. All of them connect to the same server. The server keeps one connection per profile and lists them under `profiles` in `status`.

Every connected profile is drivable. `tabs_context` lists the tabs of all of them together, and each tab is named by a handle such as `p0t5` that says which profile it is in; pass that handle back as `tabId`. Before a selection, a call without a tab targets the default profile when available, then the first connected profile. After `select_tab`, the choice persists across disconnects. Use another explicit selection to change it. Safari exposes no profile *name* to extensions, so `status` identifies profiles by the opaque UUID Safari assigns them alongside the short `p0` handle. See [Tools](tools.md#safari-profiles) for the details.

### CLI options

| Flag | Description |
|-|-|
| `--port <n>` / `-p <n>` | WebSocket port to try first, 1024 to 65535, or `0` for any free port (default: `8089`) |
| `--port-range <n>` | How many consecutive ports to try from `--port`, 1 to 64 (default: `10`). Also `MCP_SAFARI_PORT_RANGE`. See [Ports](#ports) |
| `--log-level <level>` | `trace`, `debug`, `info`, `notice`, `warning`, `error`, or `critical` (default: `notice`) |
| `--verbose` | Shorthand for `--log-level debug` |
| `--name <name>` | What the MCPSafari toolbar popup calls this server, up to 64 characters with no control characters (default: the last part of the folder the server was started in). Also `MCP_SAFARI_NAME`. See [Multiple MCP clients](#multiple-mcp-clients) |
| `--help` / `-h` | Print usage and exit |
| `--version` / `-V` | Print the version and exit |

Logs go to stderr. The default level is `notice`; use `--log-level info` for startup and connection messages, or `--verbose` for debug logs. Clients that pass environment variables but not arguments can set `MCP_SAFARI_LOG_LEVEL`. An explicit flag takes precedence. A value that is not one of the levels stops the server with a message saying so, as it does for the flag.

Diagnose an installation without starting the MCP server:

```bash
mcp-safari doctor
mcp-safari doctor --json
```

The doctor checks the server executable, app and extension bundles, unapproved quarantine flags, PlugInKit registration, matching versions, and the token files in the port range. It takes `--port` and `--port-range` as the server does, so pass the same values. It never returns token contents and does not change system state.

## Troubleshooting

### Extension shows "Disconnected"

1. Run `mcp-safari doctor` and address any failed checks. If your version has no `doctor` command, continue with the steps below.
2. Check your MCP client logs to confirm it started the server.
3. Enable the extension in Safari settings, then click "Reconnect" in its popup.
4. Start the server through your client with `--verbose` to see connection logs.

### Extension does not appear in Safari Settings

If **MCPSafari Extension** is missing from **Safari > Settings > Extensions** even after opening `/Applications/MCPSafari.app`, check `mcp-safari doctor`. When `mcp-safari` runs from inside `MCPSafari.app/Contents/Helpers` before the app is first opened (common after a Homebrew Cask install), macOS can leave `com.apple.quarantine` without its user-approval bit (`0x0040`, e.g. `0181` instead of `01c1`). Launch Services then keeps registering `MCPSafari.app` as `launch-disabled`, skips its embedded `.appex`, and unregisters any copy added manually with `pluginkit -a` the next time the app opens.

Clear the quarantine attribute recursively, open the app once, and reopen Safari:

```bash
xattr -dr com.apple.quarantine /Applications/MCPSafari.app
open /Applications/MCPSafari.app
```

### "Could not establish connection" errors

The content scripts may not be injected yet. The extension auto-injects on first interaction, but you can also reload the page.

### Safari permission prompts

Safari asks for website access the first time the extension touches a site, and it asks with a modal dialog that **can open behind another window**. While it is unanswered, every extension call for that tab is blocked, so a tool that needs the page fails with `permission_required` rather than waiting for it.

Click the MCPSafari toolbar button to see where you stand: the popup names the current site and whether MCPSafari can reach it, and opening it is also what prompts Safari to ask if it has not already. That is on purpose, since a question about MCPSafari is easiest to answer while you are looking at MCPSafari.

To stop being asked per site, click "Always Allow on Every Website" in Safari > Settings > Extensions > MCPSafari Extension. That is also the only way to reach cross-origin iframes, because Safari's per-site grant covers the top-level page only. MCPSafari runs locally, but tool results are sent to your MCP client and may be processed by its model provider. Grant only the sites you intend that client to access.

### Port already in use

The server tries the next ports automatically, ten by default. If they are all taken, the tools report `bridge_unavailable` and the server keeps retrying. Widen the search with `--port-range`, or start it on a free range with `--port`. See [Ports](#ports).
