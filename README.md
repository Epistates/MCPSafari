# MCPSafari: Your favorite browser, ready for agents

A native Safari MCP server for your real, logged-in Safari on macOS. Works with any MCP-compatible client, including Claude Code, Codex, Cursor, OpenCode, and oh-my-pi.

<div align="center">
  <video src="https://github.com/user-attachments/assets/96566f48-a7b7-468b-bf96-8ca5c5c86da7" muted autoplay loop playsinline width="100%"></video>
</div>

Your agent starts with your existing logins, cookies, and history. Open a signed-in page and get to work.

- Test your site in Safari. Let your agent check forms, menus, and drag-and-drop in the browser your Safari users will see.
- Target elements by UID (from a snapshot), CSS, text, or coordinates. Fill React forms with setters that update application state.
- Check what happened. Read console and network activity, and save screenshots to disk for review without filling the agent's context with image data.
- Run DOM tasks in the background. [Direct Accessibility actions](docs/native.md) can activate a control by UID or viewport point and [edit a verified selection](docs/ax-keys.md) without raising Safari. Real keyboard and pointer events require foreground Safari. All native actions require Accessibility permission and an idle keyboard and mouse.
- Run several agents at once. Each MCP client starts its own server, and they share your Safari: they take turns at the keyboard and pointer, and each can work in a window of its own.
- [Build a client setup](docs/profiles.md#create-a-setup-in-the-companion-app) in MCPSafari → Profiles. Save it locally, copy an MCP server entry or prepare a CLI profile. Use **Block automation** in the toolbar to exclude a host from direct MCP requests.
- Use every Safari profile. Tabs are named by handles such as `p0t5`, which say which profile a tab is in, so an agent can work in another profile while you keep using yours.
- Use [`clear_cookies`](docs/clear-cookies.md) to expire one cookie, clear host-only cookies or clear a domain and its subdomains in one profile.
- Read results as data. By default, extension tool results carry structured content alongside their text, so an agent doesn't have to parse prose.

QA on real sites has shaped the tools, including fixes for [menus that ignored clicks](https://github.com/Epistates/MCPSafari/pull/74) and [drop zones that missed files](https://github.com/Epistates/MCPSafari/pull/75).

Built with Swift and a Manifest V3 Safari extension. Requires macOS 15+ and Safari 18+. Xcode is only needed to build from source.

### Changes on main

MCPSafari 0.5.0 uses bridge protocol 3. Install the app and CLI from the same build and reload open pages. Existing releases use their own [versioned instructions](https://github.com/Epistates/MCPSafari/releases).

- [Scoped snapshots and revisions](docs/tools.md#scoped-reads-and-revisions) track moved and changed elements across calls.
- [Response and popup waits](docs/events.md) and [full-page screenshots and visual PDFs](docs/full-page.md) help verify the outcome of an action.
- [Launch policies](docs/deployment.md#launch-policies) control tool access, tab ownership and local files.

For delegated work, start with `MCP_SAFARI_MODE=owned` and an explicit origin list. The default personal mode can operate on existing tabs. Set [`MCP_SAFARI_CATALOG=compact`](docs/deployment.md#compact-tool-discovery) to expose the same standard actions through 21 names. For example, `tabs` takes a list, create, select or close action. Existing names remain callable.

- [Assertions and editors](docs/assertions.md) cover state checks, model updates and open ARIA menus.
- [Inactive tabs](docs/deployment.md#inactive-tabs), [measured viewport sizing](docs/viewport.md) and [test fixtures](docs/qa.md) support dedicated test runs.

A trusted launcher can [resume owned tabs](docs/deployment.md#resume-owned-tabs-after-a-restart) after a server restart in the same Safari session. Use [preflighted batches](docs/tools.md#bounded-action-batches) to create a tab, inspect a page and close the tab in one request. See [direct presses and text replacement](docs/native.md) for the requirements and limits of direct Accessibility actions.

## Use both Safari sessions from one client

Set `MCP_SAFARI_APPLE=1` to opt into experimental [Apple developer tools](docs/apple-session.md) alongside MCPSafari. Existing tools stay in your signed-in profiles. Names beginning with `apple_` use a separate Safari developer session. The host keeps their credentials and actions separate.

- [Strict locators](docs/locators.md) check a unique target before dispatch. [Action expectations](docs/events.md) observe a popup or response in the same call.
- [Passive inspection](docs/inspection.md) reports storage counts, CSS support and bounded markup checks.
- [Background-only mode](docs/deployment.md#background-only-reads) limits the server to passive tools and selection without activation.

### Choosing a session

Use MCPSafari when you want your agent to work in the Safari you already use. It runs as an extension in your own windows and profiles, on the sites you're signed in to, and only on sites you've allowed. Its native keystrokes and clicks wait while you're using the keyboard or mouse, and native typing stops if you touch the mouse partway through. Several agents can share Safari at once, taking turns with native input.

Use Safari's built-in MCP server when you're building a website and want your agent to check how it renders. It ships with Safari 27 as `safaridriver --mcp`, and Apple describes it as giving your agent "the ability to know how your code actually renders in the browser." Its tools open and navigate tabs, interact with the page, run JavaScript, read console messages and network requests, take screenshots, and emulate viewport sizes and media. Setup is in Apple's [introduction](https://webkit.org/blog/18136/introducing-the-safari-mcp-server-for-web-developers/).

## Quick start

### 1. Install

```sh
brew trust --formula epistates/tap/mcp-safari-server
brew install --cask epistates/tap/mcp-safari
```

Since Homebrew 6, Homebrew loads packages from a third-party tap only once you trust them. Installing the cask by its full name trusts the cask, but not the `mcp-safari-server` formula it depends on, so the first line trusts that one formula. Without it the install stops at `Refusing to load formula epistates/tap/mcp-safari-server from untrusted tap`. `brew trust epistates/tap` would also work, but it trusts everything in the tap, now and later.

To upgrade, name both parts in full, server first. Upgrade both: an app and a server from different releases may not be able to talk to each other. Naming them trusts them too, which an install from before Homebrew 6 needs: a plain `brew upgrade` may keep the version you have.

```sh
brew upgrade epistates/tap/mcp-safari-server
brew upgrade --cask epistates/tap/mcp-safari
```

After upgrading, restart MCP clients and [verify site preferences](docs/profiles.md#upgrade-check). Reload the Safari tabs you want agents to use. Safari keeps the previous version attached to pages that were open, and calls on them fail with `page_needs_reload` until they load again.

Open MCPSafari.app once so Safari picks up the extension, then enable **MCPSafari Extension** in Safari → Settings → Extensions. The app doesn't need to stay open after that: Safari runs the extension, and each MCP client starts its own `mcp-safari` server.

Grant access to the sites you want your agent to use. When an agent needs a site you haven't allowed, MCPSafari's toolbar button shows a "!": click it on that site and choose **Always Allow on This Website**. **Allow for One Day** lasts only 24 hours, after which the agent is refused on that site again, so agents working unattended need **Always Allow**.

Homebrew installs the published release. This README and the [tool reference](docs/tools.md) describe `main`, which may include unreleased features. Check [Releases](https://github.com/Epistates/MCPSafari/releases) for your version.

### 2. Connect your client

For an agent working on a particular site, generate an **owned-tab** entry with the current build. Replace the example origin with your site. Pass more origins as separate arguments if needed.

```sh
mcp-safari setup https://example.com
```

Copy the JSON into your client's server configuration. Diagnostics go to stderr. The entry uses the core catalog and limits the agent to tabs it creates for the listed origins. It leaves existing tabs alone. Clients that share a local HTTP endpoint can use the [session daemon](docs/deployment.md#shared-http-daemon).

For personal access to existing tabs, use the commands below.

For Claude Code:

```sh
claude mcp add --scope user mcp-safari mcp-safari
```

For Codex CLI:

```sh
codex mcp add mcp-safari -- mcp-safari
```

Start a new client session after adding the server. For Claude Desktop, Cursor, and other clients, see [client configuration](docs/setup.md#configuration). Several sessions can use Safari at the same time; see [several agents at once](docs/tools.md#several-agents-at-once) for how to keep them out of each other's way.

### 3. Try it

Ask your agent:

> Open example.com in a new Safari tab, read the page heading, and close the tab you created.

The heading should be “Example Domain”. If the connection fails, see [troubleshooting](docs/setup.md#troubleshooting). `mcp-safari doctor` checks the installation without changing it.

## Before you use it

Your agent acts in your existing browser session. It can access signed-in pages where you allow the extension, and tabs on sites it hasn't confirmed access to are listed without their address or title. Tool results go to your MCP client and may be sent to its model provider; see [browser access and data](SECURITY.md#browser-access-and-data).

Background DOM tasks do not need native input. For hover styling, real keyboard events, and native clicks and drags, Safari must be in front. Native input waits until you've left the keyboard and mouse alone for 5 seconds, and native typing stops if you touch the mouse, so it doesn't fight you for them. It's refused while your screen is locked. Native click, hover and drag move your pointer. See [synthetic and native input](docs/tools.md#synthetic-and-native-input).

Console and network capture have limits. Pages can alter the captured data, and resource timings do not include HTTP status or headers. See [debugging](docs/tools.md#debugging).

## Known caveats

For [exact cookie deletion](docs/clear-cookies.md), grant access to the target site first. For bulk deletion, `clear_cookies` removes only the cookies Safari lets the extension see, and Safari shows it a cookie only when the cookie's own domain is granted. With **Always Allow on Every Website** it works as expected. With per-site grants, a cookie set for a parent domain (`.example.com` from `login.example.com`) or for a domain you never stopped on is invisible: the call succeeds, reports what it did remove, and leaves that cookie in place. A sign-in that redirects through an identity provider is the usual case, since you never land on its domains long enough to grant them from the toolbar button. To switch accounts reliably, use a dedicated Safari profile and grant MCPSafari every website there; website access is per profile, so your own profile keeps its per-site grants. See [cookies](docs/tools.md#cookies).

## Documentation

- [Setup and troubleshooting](docs/setup.md): manual installation, client configuration, ports, and diagnostics.
- [Tools and usage](docs/tools.md): tool list, targeting, forms, uploads, waits, and batches.
- [Development](docs/development.md): source builds, tests, and architecture.
- [Contributing](CONTRIBUTING.md): what a change needs before it can be merged.
- [Security](SECURITY.md): permissions, redaction, threat model, and vulnerability reporting.
- [Changelog](CHANGELOG.md) and [releases](https://github.com/Epistates/MCPSafari/releases).

## License

MIT, see [LICENSE](LICENSE).
