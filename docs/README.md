# MCPSafari documentation

[Project home](../README.md) · [Installation](setup.md) · [Tool reference](tools.md) · [Troubleshooting](setup.md#troubleshooting)

Start with the browser task. The right configuration depends on which tabs your agent needs, what it may change, and which Safari profile holds the account.

## Choose a starting point

| I want to… | Use | First check |
| --- | --- | --- |
| Connect an agent for the first time | [Install and configure](setup.md) | Run `mcp-safari doctor`, then call `status` from the client. |
| Read an open page without editing it | [Background reader](profiles.md#create-a-setup-in-the-companion-app) | The site needs a grant and an existing page listener. |
| Delegate a task to a separate tab | [Owned tabs](deployment.md#launch-policies) | Open an allowed URL and keep the returned tab handle. |
| Run more than one agent | [Multiple clients](setup.md#multiple-mcp-clients) | Give each run a name. Decide whether they can share account data. |
| Debug a clean developer page | [Apple integration](apple-session.md) | Check `tools/list` for the names that start with `apple_`. |
| Check a browser workflow end to end | [Worked examples](workflows.md) | Choose an example that fits the launch policy. |

## Read, act and verify

| Guide | What you’ll learn |
| --- | --- |
| [Tool reference](tools.md) | Tab handles, element IDs, frames, tool arguments, results and failures |
| [Inspect a page](inspection.md) | Read forms, tables, styles, frames, performance and compatibility reports |
| [Find one target](locators.md) | Disambiguate repeated labels, constrain a search to a form and detect stale elements |
| [Verify a page change](assertions.md) | Check typed values, editor models, menu choices, file previews and submission |
| [Observe events](events.md) | Watch for a response or popup and keep a cursor across calls |
| [Size and scroll a window](viewport.md) | Measure layout dimensions, restore window size and search a virtual list |
| [Capture a page](full-page.md) | Save a full-page PNG or visual PDF and interpret incomplete captures |
| [Direct Accessibility actions](native.md) | Press controls or edit eligible fields in a selected tab behind another app |
| [Keyboard edits](ax-keys.md) | Verify a selection before changing text through Accessibility |

## Manage access and test data

- [Launch profiles](profiles.md) explains what the app saves, what the CLI saves and how to block automation on a host.
- [Deployment](deployment.md) covers launch policies, tool allowlists, approvals, audit records, compact discovery and the shared HTTP daemon.
- [Development mode](qa.md#development-mode) explains how to inspect layout and test state on a strict CSP page.
- [Site QA](qa.md) covers temporary page behavior, Web Storage, IndexedDB, synthetic state and downloads.
- [QA cookies](qa-cookies.md) covers approved test keys. [Cookie deletion](clear-cookies.md) covers personal-mode operations that can affect other tabs.
- [Security policy](../SECURITY.md) describes website access, data handling and private reporting.

## Build and contribute

[Development and testing](development.md) · [Architecture](development.md#architecture) · [Comparative benchmarks](development.md#compare-mcp-servers) · [Contributing](../CONTRIBUTING.md) · [Changelog](../CHANGELOG.md)

These pages describe the code at the revision you are viewing. For an installed release, use the matching [release tag](https://github.com/Epistates/MCPSafari/tags). The `setup` and `daemon` commands, `status` capability index and closed-root traversal were added after `v0.5.0`.
