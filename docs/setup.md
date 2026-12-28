# Install MCPSafari and connect a client

[Documentation](README.md) · [Installation](#installation) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

MCPSafari has two parts. The app contains the Safari extension. The MCP client launches the `mcp-safari` executable, which connects to that extension on this Mac. Install both from the same build.

## Installation

### Homebrew (recommended)

```sh
brew install --cask mcpsafari
open -a MCPSafari
```

The cask installs the app and server together. From v0.7.0, Homebrew links `mcp-safari` outside the app bundle. Both copies come from the same signed build. Open MCPSafari once before starting your client so macOS can verify the app and Safari can register its extension.

### From release

Download the [release](https://github.com/Epistates/MCPSafari/releases) for your Mac. The app archives since v0.5.0 include the matching CLI. A standalone server still needs the extension.

| Asset | Contents |
| --- | --- |
| `MCPSafari-Extension-arm64.tar.gz` | App, extension and CLI for Apple silicon |
| `MCPSafari-Extension-x86_64.tar.gz` | App, extension and CLI for Intel |
| `MCPSafari-Server-arm64-apple-darwin` | Apple silicon CLI |
| `MCPSafari-Server-x86_64-apple-darwin` | Intel CLI |
| `MCPSafari-Server-universal-apple-darwin` | Universal CLI |

#### Checking what you downloaded

The [release workflow](../.github/workflows/release.yml) produces checksums and provenance attestations. For an Apple silicon archive, use the following command before extracting it. Substitute the Intel filename when appropriate.

```sh
gh attestation verify MCPSafari-Extension-arm64.tar.gz --repo Epistates/MCPSafari
```

Extract the archive in an empty directory. Move `MCPSafari.app` to `/Applications`. Keep one registered copy. The separate `mcp-safari` beside the app in v0.7.0 archives is for standalone use and Homebrew. For a manual install you can move the app alone and use its bundled CLI. To do so, replace the bare command in the examples below with this absolute path.

```text
/Applications/MCPSafari.app/Contents/Helpers/mcp-safari
```

On macOS 15, use an app archive that includes `libswiftCompatibilitySpan.dylib`. The bare server downloads lack this library. If you move the separate `mcp-safari` from the archive, keep the matching library beside it.

For a standalone server, verify its asset, mark the downloaded binary executable and use its absolute path in the client.

### From source

See [build and test](development.md#build-and-test). The macOS deployment target is 15 on `main` and 14 at [v0.5.0](https://github.com/Epistates/MCPSafari/blob/v0.5.0/MCPServer/Package.swift). For a development app with an embedded CLI, use the [local build wrapper](development.md#build-a-local-app-with-the-cli).

### Enable the extension

1. Open **MCPSafari**. Use **Safari Settings…** to enable **MCPSafari Extension**. Check each Safari profile you plan to use.
2. Open the intended site. In the toolbar popup, choose **Check access** if offered. This can trigger a Safari permission prompt. Opening the popup alone checks existing state.
3. Grant website access in Safari. A host listed under **Blocked sites** also needs to be unblocked before direct automation can run.
4. Run `mcp-safari doctor`. If you installed only the app archive, use `/Applications/MCPSafari.app/Contents/Helpers/mcp-safari doctor`.

### Repair missing registration

If **MCPSafari Extension** is absent from Safari Settings after opening the app, check `mcp-safari doctor`. When `extension_registered` reports a missing registration and the installed app and extension match the server, use the 0.6.0 repair command in Terminal as your normal macOS user.

```sh
mcp-safari repair-extension
mcp-safari doctor
```

For the bundled server, open **MCPSafari → Setup → Extension missing from Safari Settings?** and choose **Copy command**. Run the copied command in Terminal.

The command checks PlugInKit, registers the embedded extension in `/Applications/MCPSafari.app` only if absent, and queries PlugInKit again to verify the path. It leaves other copies and Safari preferences alone. Quit and reopen Safari, then enable the extension in **Settings → Extensions**. If the extension is already listed but disabled, enable it there directly.

If the app or extension is missing or mismatched, reinstall matching versions. For duplicate copies, inspect the paths in `doctor` before changing anything. If the problem returns after a restart, include the macOS and Safari versions and the affected diagnostic check in your report.

### Upgrade both parts

Quit MCPSafari and your MCP clients. If you still have the separate server formula from v0.4.3 or earlier, run `brew upgrade epistates/tap/mcp-safari-server` first to free the command name.

Run `brew update` to pick up the move from `epistates/tap/mcp-safari` to the [official cask](https://formulae.brew.sh/cask/mcpsafari). Check `brew list --cask --versions`. If it still lists `mcp-safari` instead of `mcpsafari`, run `brew uninstall --cask mcp-safari` without `--zap` to keep your settings, then `brew install --cask mcpsafari`. The server command remains `mcp-safari`.

For an existing `mcpsafari` installation, upgrade the app and server together.

```sh
brew upgrade --cask mcpsafari
```

For a manual upgrade, quit Safari and the MCP clients, verify the replacement archive and replace the installed app in place. Restart clients, reload pages that were open during the upgrade and [check site preferences](profiles.md#upgrade-check). If the popup reports a protocol mismatch, check which executable the client launches.

## Configuration

Pick the access level before connecting. A bare `mcp-safari` command uses **personal** mode, which can act on existing tabs. The examples below use **owned** mode limited to one origin. Replace `https://example.com` with your exact origin, including the scheme and any nondefault port. Omit paths and trailing slashes.

For several sites, use a comma-separated `MCP_SAFARI_ORIGINS` value. An origin restriction applies to direct tool targets. A page can still make requests to other sites. The agent shares the Safari profile’s sign-in and site storage.

### Generate an entry

In **MCPSafari → Setup**, choose the server for both Setup and Profiles. **Included in this app** uses the bundled executable by absolute path. **Homebrew or PATH** uses `mcp-safari` and follows Homebrew upgrades. Choose the bundled option if a desktop client cannot find the command. Select JSON, Claude Code or Codex CLI and copy the entry. This changes the preview only. It does not edit existing client settings.

On builds with `setup` in `mcp-safari --help`, run the following command.

```sh
mcp-safari setup https://example.com
```

The CLI checks the installation, writes the diagnostic report to stderr and prints a complete `mcpServers` object to stdout. An error in the report can produce a nonzero exit even when the CLI prints JSON. Resolve the reported problem before connecting.

The generated entry uses the running executable’s absolute path, owned tabs, the core catalog and structured reads. It does not edit your client files. If you already have a server list, merge the entry under `mcpServers`. The [Profiles tab](profiles.md) also exports an individual server entry on v0.5.0 and later.

### Codex CLI

```sh
codex mcp add mcp-safari --env MCP_SAFARI_MODE=owned --env MCP_SAFARI_ORIGINS=https://example.com --env MCP_SAFARI_CATALOG=core -- mcp-safari
codex mcp get mcp-safari
```

The command after `--` is the server executable. Start a new session after registering it.

### Claude Code

```sh
claude mcp add mcp-safari -e MCP_SAFARI_MODE=owned -e MCP_SAFARI_ORIGINS=https://example.com -e MCP_SAFARI_CATALOG=core -- mcp-safari
claude mcp list
```

For project configuration, use the JSON entry below in the project’s `.mcp.json`.

### Claude Desktop

Merge the server into `~/Library/Application Support/Claude/claude_desktop_config.json` and restart the client. This example uses the CLI bundled in the installed app.

```json
{
  "mcpServers": {
    "mcp-safari": {
      "command": "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari",
      "env": {
        "MCP_SAFARI_MODE": "owned",
        "MCP_SAFARI_ORIGINS": "https://example.com",
        "MCP_SAFARI_CATALOG": "core"
      }
    }
  }
}
```

### Other clients

For a stdio client such as Cursor or Windsurf, enter the executable as the command and add the three environment settings above. A client that expects a single server definition takes just the object under `mcp-safari`. Desktop clients may need the absolute path even if your shell finds the command.

For Streamable HTTP clients with session support, see the [shared HTTP daemon](deployment.md#shared-http-daemon). The WebSocket bridge port is internal to the extension.

### Verify the connection

Ask the agent to call `status`. Check that the listener is running and the expected Safari profile is connected. Then ask it to [open, read and close a test tab](workflows.md#read-a-page-and-clean-up). Successful tool discovery alone does not exercise the extension.

### Multiple MCP clients

Each stdio client launches its own server. Use `--name` or `MCP_SAFARI_NAME` to distinguish them in Safari’s popup. Without a name, the server can report its launch folder. Each server maintains its own selected tab and profile. Pass a tab handle on every call when multiple agents share Safari.

### Ports

| Setting | Effect |
| --- | --- |
| Default | Try up to ten loopback ports from 8089 through 8098. |
| `--port 9090 --port-range 20` | Try 9090 through 9109. The range accepts 1–64 ports. |
| `--port 0` | Request an available port. The range does not apply. |
| `MCP_SAFARI_PORT_RANGE` | Set the range when the client cannot supply flags. An explicit flag takes precedence. |

The extension discovers ports through local token files. It manages up to 64 discovered ports. Manual entries in the popup stay until removed. Check `requestedPort`, `lastPort` and `port` in the status result. Use the same range with `doctor` or pass `doctor --port 0` to check any port.

### Safari profiles

Each enabled Safari profile connects independently. Read the profile handles from `status` and tab handles from `tabs_context`. In `p0t5`, `p0` identifies a profile in this server and `t5` identifies a tab within it. A saved [launch profile](profiles.md) supplies server settings. It does not select a Safari account. See [profile routing](tools.md#safari-profiles).

Handles follow connection order, so `p0` can be a different profile after a restart. To tell profiles apart by name, copy an `id` from `status` and name it once. Quote back whichever id `status` gives, including `default`.

```sh
mcp-safari safari-profile alias 55ED91AD-6A89-43C6-8995-F1A8DA7B7B91 work
mcp-safari safari-profile list
mcp-safari safari-profile remove work
```

To find out which id is which, open a window in one profile and see which handle gains a tab in `tabs_context`. Names are saved in `~/Library/Application Support/MCPSafari/safari-profiles.json` and apply without restarting the server. They are unrelated to the [launch profiles](profiles.md) that `--profile` selects. To keep a server to one profile, see [optional restrictions](deployment.md#optional-restrictions).

### CLI options

| Option | Purpose |
| --- | --- |
| `--profile NAME` | Load a saved launch profile. Conflicting settings fail at startup. |
| `--name NAME` | Identify the server in the toolbar popup. Maximum 64 characters. |
| `--port N` or `-p N` | Choose the first bridge port, 1024–65535 or 0. |
| `--port-range N` | Set the [search range](#ports). |
| `--log-level LEVEL` | Choose `trace`, `debug`, `info`, `notice`, `warning`, `error` or `critical`. Default is `notice`. |
| `--verbose` | Enable debug logging on stderr. |
| `--help` or `-h` | Show commands available in this build. |
| `--version` or `-V` | Print the server version. |

The launcher can set `MCP_SAFARI_LOG_LEVEL` and `MCP_SAFARI_NAME`. The corresponding flags override them. Use `mcp-safari doctor --json` for machine-readable diagnostics. The report checks paths, component versions, registration and token files without printing the tokens.

## Troubleshooting

| What you see | What to check first |
| --- | --- |
| Server command missing | Run the bundled helper by absolute path and check the command saved in the client. |
| No tools in the client | Confirm the client started the process. Check stderr for launch policy or argument errors. |
| Tools listed, no Safari profiles | [Check the extension and bridge](#extension-shows-disconnected). |
| `permission_required` or `not_granted` | [Check site access](#safari-permission-prompts) in the intended profile. |
| `page_needs_reload` | Reload the target tab after an extension update or restart. |
| `page_hidden` | Inspect the recovery action. Restore the window or select the intended tab when appropriate. |
| `policy_denied` | Compare the requested action with the [launch mode, origins and tool allowlist](deployment.md#launch-policies). |
| `outcome_unknown` | Inspect the page and [operation receipt](tools.md#failures) before considering another action. |

### Extension shows "Disconnected"

Call `status` to make sure the client started the server. Run `doctor` using that same executable. Check the extension in Safari Settings and look for duplicate app registrations or a protocol mismatch. In the toolbar popup, reconnect the affected port. If necessary, launch the server with `--verbose` and inspect the client logs.

### Extension does not appear in Safari Settings

When PlugInKit reports a missing registration, `mcp-safari doctor` also checks for quarantine metadata. The flags alone cannot establish why registration failed. If it reports `app_quarantine`, open MCPSafari.app in Finder and follow the macOS verification prompts. If verification fails, reinstall from a trusted source. Keep Gatekeeper enabled. After successful verification, reopen Safari and check registration again.

### "Could not establish connection" errors

Reload the target page, check the grant in its Safari profile and retry a read. A visible window and a responsive page help distinguish a suspended tab from a permission problem.

### Safari permission prompts

A Safari prompt can be behind another window. Check the toolbar popup on the target page. **Check access** can request a permission check. **Block automation** controls direct automation of the exact host across ports. To revoke extension access itself, use Safari’s website settings. [Review the distinction](profiles.md#site-preferences).

### Port already in use

The bridge tries the next port in its range. If the range is exhausted it reports `bridge_unavailable` and retries. Choose a different range or use `--port 0`.
