# Saved launch profiles

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| What you want to reuse | Where it lives | How to select it |
| --- | --- | --- |
| Website sign-ins | Safari browser profile | Choose a [profile-qualified tab](tools.md#safari-profiles). |
| A configuration to copy | Companion app | Open **Profiles** and select a saved setup. |
| A policy shared by local clients | CLI launch profile | Pass `--profile NAME` to each server process. |

Use `--name` to label an individual run. Two runs using the same saved configuration still have separate run identities.

Save a named set of restrictions once and reuse it from different MCP clients. A launch profile configures a server. Use a [Safari profile alias](setup.md#safari-profiles) to route tabs. Safari manages each profile’s website permissions and cookies. MCPSafari saves no account data, tab handles, workspace identities or server tokens in a launch profile.

## Create a setup in the companion app

Open **MCPSafari → Profiles**. Enter a short name and up to 100 exact HTTP or HTTPS origins (4,096 characters total). Separate entries with commas or new lines. **Use whole origins** removes duplicates, paths and query strings and puts each origin on its own line. Review the result before saving. Access applies to every path on each listed origin. The preview exports a comma-separated `MCP_SAFARI_ORIGINS` value. Leave off the trailing slash and any default port. Choose how the client may interact with those sites.

| Access | Effect |
| --- | --- |
| Background reader | Uses existing listeners without a permission probe. This is the default for new setups. |
| Read only | Allows page reads that may trigger a Safari permission prompt. |
| Agent tabs | Allows interaction in tabs belonging to this server run or workspace. |
| [Development](qa.md#development-mode) | Owned tabs with page JavaScript, temporary fixtures, layout probes and automatic audit notices. Choose only trusted test sites. |
| Approved tabs | Also permits adopting an existing tab after local confirmation. |

**Save setup** stores the name, mode and origins in the app’s local preferences. Select a saved setup to update it or change its name to save a copy. The app can keep up to 50 setups. Deleting one removes the local copy only.

Choose **MCP server entry** and copy the preview into the server section of your MCP client. Restart the client after changing the configuration. The entry uses the bundled helper when available and otherwise uses `mcp-safari` from the client’s PATH. If you move the app, copy the entry again.

For a named CLI profile, choose **CLI save command**, review the command and run it in Terminal. Then use `--profile NAME` as described below. The app never runs the command or edits an existing CLI profile. Local setups, CLI files and client configurations are independent copies. None selects a Safari browser profile or changes Safari permissions.

## Save and inspect

Start with exact origins and a managed mode. For example, save a background reader for two sites.

```sh
MCP_SAFARI_MODE=read-only \
MCP_SAFARI_ORIGINS=https://docs.example,https://qa.example \
MCP_SAFARI_BACKGROUND_ONLY=1 \
mcp-safari profile save review

mcp-safari profile list
mcp-safari profile show review
```

Use 1–48 lowercase ASCII letters, digits, hyphens or underscores. Start with a letter or digit. Saving an existing name fails to protect its settings. The `show` command prints the saved origins, so review its output before sharing it.

## Use from an MCP client

Choose the profile explicitly at every launch. For example, use this entry in a client's server configuration.

```json
{
  "command": "mcp-safari",
  "args": ["--profile", "review", "--name", "Docs reader"]
}
```

The server loads settings once before starting the bridge. Missing or invalid profiles and conflicting environment values stop startup. The launcher can supply additional settings, subject to normal [policy validation](deployment.md). Omitting `--profile` uses the usual environment and defaults, including personal mode if no mode is specified. Use `--name` independently for the label shown in Safari's toolbar.

## Saved settings

- `MCP_SAFARI_MODE` must be `read-only`, `owned` or `adopted`. `MCP_SAFARI_ORIGINS` must contain exact HTTP or HTTPS origins without paths, wildcards or trailing slashes.
- Optional controls include `MCP_SAFARI_BACKGROUND_ONLY`, `MCP_SAFARI_INACTIVE`, `MCP_SAFARI_CONFIRM_ADOPTION`, `MCP_SAFARI_TOOLS`, `MCP_SAFARI_CATALOG`, `MCP_SAFARI_AUDIT`, `MCP_SAFARI_READ_RESULTS` and `MCP_SAFARI_OUTPUT_SCHEMAS`.
- The save command ignores the server name, log level, port range, token root and environment variables outside the `MCP_SAFARI_` namespace. Other `MCP_SAFARI_` settings make the save fail. Supply paths, workspace IDs and QA settings separately when launching.

## Upgrades and removal

Files live under `~/Library/Application Support/MCPSafari/profiles/` outside the app bundle. Replacing the app leaves them in place. After upgrading, run `mcp-safari profile show review` to verify that the new binary accepts the settings. Check Safari website permissions separately.

To revise a policy, save under a new name, inspect it and switch your client arguments. Remove a retired profile's own JSON file in Finder once no clients depend on it. Running servers keep their loaded policy until restarted. Keep the profiles directory private (0700) and files private (0600). The server rejects symlinked profiles, files with multiple hard links, and files over 64 KiB.

## Site preferences

There are three separate decisions. A launch profile restricts one MCP server. **Block automation** in the toolbar restricts direct MCPSafari requests in the extension. Safari's website permission determines whether the extension itself can access the site.

For example, a profile listing `https://shop.example:8443` permits that origin only. A toolbar block for `shop.example` prevents direct automation there on every port, even when Safari allows the extension. Removing the block leaves both the launch policy and Safari permissions in place.

1. Visit a website in a regular window and open MCPSafari's toolbar button.
2. Check the host and choose **Block automation**. The popup checks status passively. **Check access** can trigger a Safari permission prompt. Check for **Automation blocked**. The block covers that exact hostname on every HTTP and HTTPS port. Subdomains have separate entries.
3. To block a site without visiting it, expand **Blocked sites**, enter an exact hostname like `shop.example` and choose **Block**. Leave out the scheme, port and path.
4. To find an existing rule, type part of the hostname in the same field. Choose **Unblock** beside the matching host. Safari's own permissions still apply.

To deny the extension itself, open **Safari → Settings → Extensions → MCPSafari Extension → Edit Websites** and choose **Deny** for the website. Check each Safari profile you use. See [Apple's extension settings guide](https://support.apple.com/en-us/102343).

### Scope and limits

- A blocked tab disappears from new tab listings. The extension refuses direct commands targeting the host, explicit navigation to it and cookie deletion for overlapping domains. Normal page inspection also refuses a tab if frame enumeration finds a blocked host or cannot confirm its frames. When any block is saved, passive reads are limited to the top frame to avoid probing other frames.
- A block cannot stop browser navigation, network requests, a redirect, work already in flight, or an independent Apple developer session. It cannot retract earlier results. Safari can still inject the extension wherever its own permissions allow. Use Safari's Deny setting and separate profiles for sensitive sites.
- The extension saves up to 512 hostnames in local extension storage. These entries are separate from manual ports and the bounded history of previously granted origins. History is a hint for listings. It grants no access. A storage read error or invalid list prevents direct automation until preferences can be verified. After a failed read, wait five seconds and check the popup again. A malformed list keeps automation disabled. If the problem persists, check Safari's permissions and extension installation before continuing.
- Private windows cannot save or manage blocks. Blocking a hostname in a regular window records the hostname locally. Only the extension popup manages this list. No MCP tool exposes it.

### Upgrade check

After replacing the app, restart MCP clients and reload the pages you plan to automate. Check the popup in each Safari profile. Verify the block list, manual ports and Safari's website decisions separately. Extension settings are designed to survive a normal update retaining the extension's storage. Clearing that storage, removing the extension or changing its identity can lose those settings. Temporary website grants can expire. Tab selections and ownership are session state.

A **Protocol mismatch** message identifies the affected port and the reported protocol versions. Update the app and CLI together, then restart the client running the older server. Changing website permissions cannot repair a protocol mismatch.
