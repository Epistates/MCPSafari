# Tools and usage

[Back to README](../README.md) · [Setup](setup.md)

This reference describes `main`, which may include tools and options not yet in a published release. See [Releases](https://github.com/Epistates/MCPSafari/releases) for the documentation at your installed version.

## Standard tools

The default personal catalog has 28 names. [Compact discovery](deployment.md#compact-tool-discovery) exposes 21 names for the same underlying operations. This reference uses canonical names. Launch policies can narrow both discovery and execution.

Additional tools are opt-in. [Single-origin QA](qa.md) offers `page_fixture`, `site_storage` and `download`. Separate policies enable [clipboard access](deployment.md#local-clipboard-approval), [maintenance](deployment.md#operator-maintenance) or [Apple developer tools](apple-session.md).

### Diagnostics

| Tool | Description |
|-|-|
| `status` | Report listener, the port it bound and the range it was allowed to try (`requestedPort` through `lastPort`), authenticated bridge, version, token health, and connected Safari profiles without requiring a Safari connection. Pass `capabilities: true` for the enabled extension tools and their operation and format choices. |

### Tab management

| Tool | Description |
|-|-|
| `tabs_context` | List open tabs across every connected Safari profile, with handles, state, and for sites MCPSafari has reached, URLs and titles (see [Website access](#website-access)) |
| `tabs_create` | Open a new tab, optionally with a URL, in the window of `tabId`, else of the tab pinned with `select_tab`, else in the window in front. With a URL it answers once the page has loaded, as `navigate` does. With `newWindow: true` the tab opens in a new window of its own, offset from the window in front |
| `close_tab` | Close a tab opened by this server run or its [workspace](deployment.md#resume-owned-tabs-after-a-restart) with `tabs_create`. Adopted tabs and popup tabs stay open. |
| `select_tab` | Pin a tab, and its Safari profile, as the default context for future calls. With `bringToFront`, the default, it also shows the tab in its window and focuses that window within Safari; it doesn't bring Safari in front of another app |

Use `tabs_create` with `background: true` to request an inactive tab. Check `tab.background` in the result. See [inactive tabs](deployment.md#inactive-tabs) for restricted operation and failure handling.

### Navigation

| Tool | Description |
|-|-|
| `navigate` | Open a URL, go back or forward, or reload. On reload, `bypassCache: true` requests a cache bypass from Safari. |

### Page reading

| Tool | Description |
|-|-|
| `read_page` | Read text, HTML, a snapshot or a [structured report](#scoped-reads-and-revisions). |
| `snapshot` | Accessibility tree with element UIDs for interaction |
| `find` | Find elements by CSS selector, visible text or accessible name, or ARIA role (up to 50 matches) |

### Interaction

| Tool | Description |
|-|-|
| `click` | Click by UID, CSS selector, text or coordinates. Native mode moves the pointer unless you choose a [direct Accessibility press](native.md). |
| `type_text` | Type into a control or [verify and replace editor text](assertions.md). Use `perKey` for synthetic key sequences, `native` for macOS key events or `native` with [`axSetValue`](native.md#replace-or-append-plain-text) for replacement, append or a verified selection edit. |
| `form_input` | Fill fields by CSS selector and optionally submit the verified form. |
| `select_option` | Select a dropdown option by value or label. Use [`reactSelect`](assertions.md#react-select-model-access) for v5, or `aria` and `open` to inspect or choose rendered options. |
| `scroll` | Scroll by direction and amount, to `x` and `y`, into view, or through a list. Check [measured results](viewport.md). |
| `press_key` | Press key combinations (e.g., `Enter`, `Meta+a`, `Control+c`, or `Meta++` for Command and the `+` key). Use `native: true` for foreground key events or add [`axSetValue`](ax-keys.md) for guarded background text edits. |
| `hover` | Hover to trigger tooltips, menus, or hover handlers (pointer + mouse events); `native: true` moves the real OS pointer for true `:hover` |
| `drag` | Drag between elements or viewport points. Native mode performs a real macOS mouse drag. |
| `upload_file` | Attach local files to an `<input type="file">` and [verify previews](assertions.md) with `verifyPreview` or `previewSelector`. Use [`userPicker`](assertions.md#assisted-file-selection) for manual selection or [`nativePicker`](assertions.md#experimental-native-file-selection) for experimental unattended selection. |
| `drop_file` | Drop local files onto an element |

### Synthetic and native input

By default, interaction tools send synthetic DOM events. These reach page event handlers, but they do not trigger browser shortcuts, clipboard actions, or CSS `:hover`. Text entry uses setters and editing events that update application state.

See [assertions and editors](assertions.md) for verified editor replacement, visible ARIA menus, synthetic context clicks and file paste.

A selected tab supports [direct Accessibility actions](native.md) with `native: true`. Use `click` with `axPress: true` on a visible button, checkbox, radio or eligible same-origin HTTPS link. Identify it by top-frame UID, unique CSS selector or viewport point. For a visible plain text field on HTTPS, use `type_text` with `axSetValue: true` and `clearFirst: true` for replacement. To append, set `clearFirst: false` and supply `axExpectedValue`. These actions have their own checks and never fall back to ordinary pointer or keyboard input. The following requirements apply to ordinary native input.

Use `native: true` with `click`, `type_text`, `press_key`, `hover`, or `drag` when the page needs real macOS input. Safari must already be in front, and the app running the server needs Accessibility permission. While the screen is locked, native input is refused with the retryable `native_input_focus_lost` and nothing sent, because its events could go to the lock screen instead of the page. Native input takes over your keyboard and mouse, so tool descriptions and errors tell agents to ask you before bringing Safari to the front. If you want agents to do that on their own, say so in your agent instructions. Native input checks that the page itself holds focus first, since the keys or pointer would otherwise go to whatever does. Safari's own controls often keep the keyboard while its window is in front, the address bar especially after a new window or a navigation, and nothing a page does can take it back. So when the extension finds the page without focus, the server checks through Accessibility that the window in front is the one holding the agent's tab: the same size, and the title and page address of that tab, which must be the one showing. In a Safari profile other than the default one, the window's title starts with the profile's name, which is allowed for. The window's position isn't compared, because Safari measures it from the top of the window's own display, which on a second display doesn't match the rest of the screen. Then it moves the keyboard into its page the way Tab or VoiceOver does, with no mouse or page events. If the window in front is another one, or another window matches just as well, such as a second maximized window on the same page, it moves nothing and fails. The address goes from the extension to the server only as a SHA-256 digest. A native `click` goes ahead in the agent's window even if the keyboard didn't move, because clicking the page is how a person gives it the keyboard; to type into a particular field, click it with `native: true` first. When the keyboard can't be moved, the retryable `native_input_focus_failed` says where it is (the address bar, the find bar, another Safari window or another application) so the user can be asked to click in the page. Native `type_text` types one character at a time and is not paste, so it is for short input: text over 1,000 characters is refused with `invalid_input`, and `type_text` without `native` is the tool for anything longer. Two checks guard this, and they report differently. The extension's check, made while it prepares the input, is the `native_input_focus_failed` above. The server then checks for itself, before the extension is asked to focus anything and again before typing or pressing a key: that Safari is the frontmost application, and, through Accessibility, that the element holding keyboard focus is inside the page rather than in the address bar or find bar. Either failing is `native_input_focus_lost`, retryable with nothing sent. A native `press_key` asks where the keyboard is only before its key, because a key such as Tab or Command+L can move it out of the page on purpose. Both are checked again before each character, between Select All and Delete, before a submit key, and after the last character. If focus is lost partway, for instance by Command+L, the call stops and the error says how many characters were delivered, and it is not retryable. Until the submit key, the keyboard must also stay in the page where the typing began. A click in another tab or window mid-text moves it into that page, and the call stops at the next check in the same way. The page after a submit key isn't compared, because a submitted form can load a new one. Native keys require verified page focus. Typing also requires a stable page identity and refuses fields identified as sensitive. Use synthetic input in those fields. A cancelled call stops typing too, and a cancelled drag still releases the mouse button. None of the native tools stalls the server while it waits between events, so calls that are not queued behind it, the read-only ones, are answered in the meantime.

Native `press_key` refuses shortcuts that quit, close, hide, or leave Safari, that switch windows or Spaces, go full screen or show the desktop, that take a screenshot or open a file or print sheet or Settings, that move the keyboard into the menus, the toolbar or another window, that turn Dock hiding, full keyboard access, VoiceOver or Zoom on or off or change how Tab moves focus, or that lock, log out, or empty the Trash, with `invalid_input` and nothing sent. A real key event cannot be told apart from yours, so there is no page to contain it. A combination is refused when it holds Command plus Q, W, H, M, O, S, P, Tab, Space, `` ` `` or a comma; Command plus F5; Control plus Space, an arrow key, F1, F2, F4, F5, F6, F7, or F8; Command and Option plus Escape, D or 8; Control and Command plus F; Command and Shift plus Delete, Backspace, 3, 4, 5, or /; or the F3 or F11 key. Extra modifiers do not get around it, so Command+Shift+Q and Control+Command+Q are refused too. The check is made twice, on the key you named and on the key that will be posted. A Command shortcut is read from the ASCII-capable keyboard layout, as macOS does, so `Meta+c` is Copy on a Russian layout; it is the key that layout calls `c` that is posted, and the refusal list applies to what that key means. Use `close_tab` to close a tab, or omit `native` to send the key to the page only. Native click, hover and drag move your real pointer. The server places each point from where Accessibility shows the agent's page, scaled by the zoom Safari shows that page at, so it lands where it aims on every display and at any page zoom. Safari's own idea of a window's position is measured from the top of the display the window is on, which is wrong for a second display that isn't level with the main one. A window Safari has just opened can take a moment to show up in Accessibility with its page, so when the server can't find the agent's window or its page there, or the window in front isn't the agent's yet, it looks again for about a second before refusing. It doesn't wait when another window matches the agent's just as well. Before the first pointer event, the server finds the topmost window at each target point, including the Dock and the menu bar, and refuses with `native_input_focus_lost` and nothing sent unless it's the window holding the agent's tab, so neither another app's window nor another Safari window over the page can receive the click. A native `click` moves the pointer to the target the way native hover does, checks the point again, then presses and releases the left button there (twice, numbered as one double click, with `doubleClick`). Running JavaScript does not make an event trusted.

Every tool that is not read-only runs one at a time, in the order the calls arrive: that is all of them except `status`, `tabs_context`, `snapshot`, `read_page`, `find` and `wait`. The extension focuses a tab or element and the server then acts on it, and a parallel call that moved focus in between would send the keystrokes or the click somewhere else. `tabs_create` activates the new tab, `close_tab` hands focus to another, and a click can raise a window, so the rule is the tool's annotation rather than a list of the ones known to matter. `read_console` and `read_network` are in it too, because `clear` empties what they read. The read-only tools run alongside everything. A `run_steps` batch holds its place once for all its steps, so another call waits for the whole batch rather than slipping in between two steps.

A server run accepts up to 64 queued calls behind its active action. Excess actions return retryable `server_busy` before dispatch. The `run_steps` timeout includes queue time. A retryable `batch_timeout` while waiting means no step was sent. After dispatch, inspect completed steps before deciding how to recover.

Native input also waits for you. A native call made within 5 seconds of your last key press, click, pointer move or scroll fails with the retryable `native_input_user_active` and sends nothing, because it would bring Safari to the front and mix its keys with yours. Events the servers posted themselves don't count, so an agent can click a field and type into it straight after. Native typing also stops if you move the mouse, click or scroll partway through, before your click can move the keyboard, and the error, which isn't retryable, says how many characters went out. Your key presses during the typing can't be told apart from the agent's, so it's the pointer that stops it.

All servers share the keyboard and pointer. Native input takes an exclusive lock. Other calls that can change a page, window or focus take a shared lock. A busy lock can result in `native_input_busy` before dispatch. Reads can continue. A batch locks each native step separately. Avoid concurrent writes to the same user tab.

### Dialogs

| Tool | Description |
|-|-|
| `handle_dialog` | Arm the next dialog with `action` (30-second expiry), or read its captured result or what is armed |

### Screenshots

| Tool | Description |
|-|-|
| `screenshot` | Capture the viewport, crop to a `uid` or `selector` with optional CSS pixel `padding`, or request `fullPage`. Use `scale` to reduce resolution. PNG is the default and accepts an optional `.png` file path. [Visual PDF](full-page.md#save-a-visual-pdf) requires `format: "pdf"` and a new `.pdf` file path. |

A PNG saved with `filePath` is written to a temporary file beside the destination and renamed into place, so a failure leaves the previous file untouched. A new file is created readable by its owner only (`0600`), and an existing PNG keeps its mode. A destination that exists and is not a regular file that begins with the PNG signature, such as `~/.zshrc` renamed to end in `.png` or a symlink, is refused rather than replaced, as is anything inside MCPSafari's token directories.

### JavaScript

| Tool | Description |
|-|-|
| `javascript_tool` | Execute arbitrary JS in the page context and return expression results; multi-statement code must end in an explicit `return` to produce a value |

If a site's Content Security Policy blocks string evaluation, the tool runs the code in the extension's isolated world instead and reports that in the result. It can still access the DOM there, but cannot read the page's JavaScript globals, such as framework instances on `window`. An alert, confirm or prompt the code opens there is covered by `handle_dialog` as one the page opens would be. Which world the code runs in is settled before any of it runs, by compiling it without running it, and the code then runs exactly once; nothing it returns or throws can move it to the other world.

### Debugging

| Tool | Description |
|-|-|
| `read_console` | Read console messages with level and regex filtering |
| `read_network` | Read captured XHR/fetch requests or resource timings. Use [header checks and cursors](events.md) for detail. |

Console and network capture run in the page's JavaScript context. Pages can observe or change this data, so it is not an independent record of browser activity.

`read_network` with `type: "resource"` reports PerformanceObserver timings. Entries have no HTTP status or request/response headers. Capture does not include WebSocket traffic or redirect chains. For cross-origin resources without `Timing-Allow-Origin`, byte counts and connection timings are zeroed and marked `timingRestricted: true`; `startTime` and `duration` remain available.

For approved JavaScript files, configure [the script library](deployment.md#approved-scripts-and-test-fixtures) and pass a startup script name or a permitted filename to `javascript_tool`.

### Window

| Tool | Description |
|-|-|
| `resize_window` | Request outer dimensions, target a [measured viewport](viewport.md), restore a previous size or measure safe-area insets. |

### Cookies

| Tool | Description |
|-|-|
| `clear_cookies` | [Expire one confirmed target, clear host-only cookies or clear a domain and its subdomains](clear-cookies.md) in one profile, including HttpOnly and Secure cookies. |

`clear_cookies` is for switching accounts on a site or identity provider that remembers the last one in a cookie page JavaScript cannot delete. For bulk deletion, the top-level `domain` must be a bare hostname such as `idp.example.com`: no scheme, port, path, wildcard or leading dot, and a single label other than `localhost` is refused, so there is no way to clear every site. A public suffix is refused too, such as `co.uk` or `github.io`, because unrelated sites share it; the check uses the Public Suffix List, private section included, which the extension carries. A cookie set for a parent domain (`.example.com` when asked for `idp.example.com`) is left alone. It uses the WebExtension `cookies` API, so it clears the cookie store of the Safari profile it runs in and no other; a `tabId` picks that profile, as it does for `tabs_create`, and otherwise the selected profile is cleared. No tab is touched, so it works with no tab open on the site. Safari's default cookie store is not the profile's, so the cookies are read from and removed in the store that holds the profile's tabs; a profile with no tab open fails with `no_cookie_store`. Only the count comes back; cookie names and values never leave the extension.

For bulk deletion the `cookies` API reaches only sites the extension has host access to, and asking about one without it is not an error: it finds nothing. Safari judges that by the cookie's own domain, not by the sites it is sent to: with only `en.wikipedia.org` granted, the host-only cookies of `en.wikipedia.org` are removed but one set for `.wikipedia.org` is not seen, although the page still receives it. An identity provider that sets its session for a parent domain therefore needs that domain granted too, or **Always Allow on Every Website**. So a result for a domain MCPSafari has not reached in this profile, at that domain or a parent of it, also carries `"access": "not_granted"` and an `accessHint`, as `tabs_context` does, whatever the count: the cookies removed may be a reached subdomain's, with the domain's own still in place. A site reached at `idp.example.com` covers `login.idp.example.com`, because Safari grants a site with its subdomains, but not the other way round. If Safari doesn't answer the cookie lookup within 10 seconds, the call fails with `cookies_not_responding` before anything is removed, and can be retried. A cookie Safari refuses to remove is counted in `failed` beside `removed`; when none could be removed, Safari's reason is the error.

### Utility

| Tool | Description |
|-|-|
| `run_steps` | Run up to ten allowed steps in order, stopping on the first failure. |
| `wait` | Check a [selector assertion](assertions.md), wait for a duration, state, text, URL change, matching response, network inactivity or new tab. |

## Usage

### Basic workflow

1. Call `tabs_context` to see open tabs, or `tabs_create` to open a URL in a new tab.
2. Call `snapshot` to get the accessibility tree and element UIDs.
3. Use those UIDs with `click`, `type_text`, or `hover`.
4. Check the result with `includeSnapshot: true` on the action, or take a `screenshot`.

### Reading a snapshot node

Each node has a `uid`, `tag`, and `role`, and may carry `name`, `text`, `value`, `href`, states, and `children`.

`text` is the element's own text: the text nodes directly inside it, which for a leaf is all of its text, since the children report their own. `<p>Hello <b>world</b></p>` is `text: "Hello"` with a child `b` holding `"world"`. A child that doesn't show takes its text with it, so `<button>Cancel<span hidden>Delete account</span></button>` is `text: "Cancel"`. Text is not rebuilt from the children because that would repeat every word at each level of the tree.

`name` is what the page calls the element. It comes from `aria-label`, `aria-labelledby`, a `<label>`, `alt`, `title` or `placeholder`. A source that is only whitespace is skipped for the next, whitespace in a name is collapsed to single spaces, a control with several labels takes all of them in order, and `aria-labelledby` looks its ids up in the control's own shadow root before the document. Roles named by their content (link, button, heading, tab, menu item, option, tree item, switch, checkbox, radio, tooltip) take the element's whole text in reading order, whitespace collapsed, ahead of `title`, which is a tooltip and only names such an element when its content is empty. So `<a>Human <b>Brain</b> Organoids</a>` has `name: "Human Brain Organoids"` while its `text` is `"Human  Organoids"` and its `b` child keeps its own uid to click.

A node leaves `name` out when it would only repeat `text` (compared with whitespace collapsed), so a plain `<a>Home</a>` reports `text: "Home"` and nothing more. `name` appears when it adds something: inline markup, an `aria-label`, an image `alt`, a label from elsewhere, or content that sits in children. When a link, button or heading has a `name`, that is its label; otherwise its `text` is. `find` always reports the name, and `text` targeting does not depend on whether the tree shows it.

A name is built from what the snapshot shows. Content that is hidden (`aria-hidden`, `display: none`) is left out, a nested `aria-label` or image `alt` stands in for what it wraps, block-level children are separated by a space, and form controls contribute nothing, so a field's value, redacted or not, never appears in a name. Names, text and field values are cut to 500 characters, ending in `...`, and a link's `href` and an iframe's `frameSrc` to 2,048. `find` cuts the strings it describes the same way.

Beyond the per-string caps a snapshot has a budget of 2,000,000 characters in all, counted across every string it carries. A page at the default node limit does not come near it; it is there for a request for many nodes on a page whose nodes each carry long strings. A snapshot that reaches it stops there and marks the root `truncated: true`, and the node whose later children were dropped carries `childrenTruncated: true`, the same as when it stops at `maxNodes`.

On a page with iframes the budget and `maxNodes` cover the whole tab, not each frame. Frames are read in order, top frame first and each frame after the page that holds it, each with what the ones before it left, and a frame that comes after either runs out is not read. The root is marked `truncated: true`, and such a frame is not listed in `unreachableFrames`, which is for frames that would not answer.

A snapshot also stops 30 levels below the page's `<body>`, and marks that cut the same way: the node at the limit carries `childrenTruncated: true` and reports only its own text, and the root `truncated: true`. Raising `maxNodes` does not reach further down; `find` does, and the UIDs it returns work like any other.

### Tab handles

Tabs created by this build have a per-run lease. Other server runs cannot select, act on or close a leased tab through tab-targeted tools. `select_tab` with `release: true` removes the lease and close permission, leaving the tab open. In adopted mode, call `select_tab` with `adopt: true` on an existing tab before using it. [Launch policies](deployment.md#launch-policies) describe the boundaries. Managed and private listings withhold titles and URLs and report `access: "unknown"`. Personal listings may show historical grant evidence.


`tabId` is a handle such as `p0t5`, meaning tab 5 of profile 0. Read handles out of `tabs_context` rather than composing them.

Safari runs a separate, complete instance of the extension in every profile, and each instance numbers its own tabs, so tab 5 names a different page in each one. The handle carries the profile the way an element UID carries its frame. Omit `tabId` to act on the selected tab of the selected profile.

A call that names no tab acts on the selected tab, and its follow-ups stay on that same tab: the extension reports which tab it resolved, and the post-action wait, the `includeSnapshot` snapshot and the end of a trace are sent to it, so switching tabs while a call runs does not split it across two pages. A `run_steps` batch that names no tab does the same, taking the first step's tab for every later step and for its final snapshot and trace. (An older extension reports no tab, and then each request picks the selected tab itself.)

The tab `select_tab` pins belongs to the MCP client that pinned it. When two clients run two servers at once, each has its own pin, and one client's `select_tab` does not change where the other's calls with no `tabId` land. A pin also ends with the server that made it: a server started later on the same port begins with none, rather than inheriting the last one's tab.

`close_tab` closes only a tab this server run or its configured workspace opened with `tabs_create`. A tab that a page opens, such as a sign-in popup or a link with `target="_blank"`, stays under user control even when the opener is verified. Any other tab may be the user's and hold something they typed and haven't saved, so it is left open and the call fails with `tab_not_owned` and `ask_user`, which is not retryable: ask the user to close it. When `tabs_create` with `newWindow: true` fails because it couldn't tell which tab is in the window it opened, that tab counts as an agent's only if Safari named the new window and reports the tab within a few seconds, so `close_tab` may refuse it: ask the user to close the window. `select_tab` and `navigate` don't make a tab an agent's. MCPSafari keeps this record until Safari quits or MCPSafari is updated or switched off, so tabs opened before this version, or before Safari last restarted, count as the user's. A `close_tab` on a tab that has already closed fails with `tab_closed`.

Naming a profile that is not connected fails with `profile_not_connected` rather than falling back to another one, because answering from a different browser window is worse than refusing.

`tabs_context`, `tabs_create` and `select_tab` mark each tab `access: "granted"` or `"not_granted"`. `not_granted` means MCPSafari hasn't confirmed access to the site, which is also true of a site the user allowed until a page there has loaded or a call has run there (see [Website access](#website-access)). Such a tab carries an `accessHint` saying so and pointing at the toolbar button. `select_tab` on it still succeeds and pins the tab's profile. The result also says in prose, once for a whole listing, that a call on those tabs works if the user has allowed the site and otherwise fails with `permission_required`.

### Several agents at once

Several MCP clients can drive Safari at the same time, each through its own server. Their calls don't wait for each other, except around native input: there is one keyboard and one pointer, so native input runs one call at a time across every server, and another server's `tabs_create`, `select_tab`, `close_tab` and `screenshot` wait until it's done. What the agents do share is Safari's windows: which window is in front, and which tab is showing in each one. To keep them out of each other's way:

- Have each agent pass `tabId`, or pin its tab with `select_tab`. A call that names no tab, from an agent with no pin, acts on the tab in front, which another agent may have just changed.
- Keep each agent's tabs in a window of its own: `tabs_create` with `newWindow: true` opens one, the same size as the window in front and 40 points down and to the right of it, so a strip of each stays visible. Open it once, then add tabs to it with `tabs_create` and the `tabId` of a tab in it, or pin a tab there with `select_tab`, and new tabs join that window. With neither, a new tab opens in the window in front, which may be the user's. A window shows one tab at a time, so in a shared window one agent's `select_tab` hides the other's tab, and two screenshots at once make one fail with the retryable `tab_not_showing`. A `screenshot` brings its tab forward only for the capture and then puts back the tab that was showing, unless someone switched tabs meanwhile. A `select_tab` or `screenshot` waits while another agent's native input types, so it can't switch tabs under that text.
- Keep each agent's window at least partly visible: not minimized, not completely covered by other windows, and on the current Space. Safari stops running animation frames for a page whose window is minimized or completely covered, so some web apps show stale or empty content until the window is visible again. A strip of the window on screen is enough. A screenshot of a hidden page says so in its result, and so does any other result from a hidden page (see [Hidden pages](#hidden-pages)). A call that a hidden page doesn't answer fails with `page_hidden` or `page_not_responding` (see [Website access](#website-access)).

The MCPSafari toolbar popup names each connection, so you can tell the agents apart. Once a server has connected it tells the extension who it is: the `--name` it was started with (or `MCP_SAFARI_NAME`), the folder it was started in, and the MCP client that introduced itself to it. Each connected row shows the name, or the last part of the folder when there is no name, with the folder on a second line and your home folder shortened to `~`. The row's tooltip has the connection's state and the client, such as `claude-code 2.1.0`. Two sessions started in the same folder show the same name, so give one of them a `--name`. A server that says neither, such as one started from `/` with no name, is shown by its port and state, as before. The name is what the server says about itself: a label for you, not proof of who is behind it. `status` reports the same under `instance`.

### Element targeting

Targeting options vary by tool. `click` accepts all four:

| Strategy | Example | When to Use |
|-|-|-|
| **UID** | `uid: "f0e42"` | Most precise — from a `snapshot` |
| **CSS selector** | `selector: "#login-btn"` | When you know the DOM structure |
| **Text** | `text: "Sign In"` | Interactive elements are ranked higher |
| **Coordinates** | `x: 100, y: 200` | Last resort — click at exact position |

Text is matched against what a user sees, not against the page source. Hidden content (`hidden`, `display: none`, `opacity: 0`, `aria-hidden`) is skipped along with everything inside it, as are `<script>`, `<style>` and `<template>`, form controls contribute no text, and block-level neighbours are separate words. `visibility: hidden` (or `collapse`) hides an element and its own text but not a child that sets `visibility: visible`, as in CSS, so that child is shown, found and clicked like any other. This is the same rule the snapshot uses to decide what to show, and `find` by text or role follows it too, so `<button>Cancel<span hidden>Delete account</span></button>` is not found by "Delete account". The text `find` and `click` report for an element is read by the same rule, so that button is reported as "Cancel". `find` by `selector` is a plain CSS query and still returns hidden elements.

Text resolves to one element or fails. An exact match beats a longer label that contains the text, and a control beats plain text. When several elements still tie, the call fails with `ambiguous_target` and lists their UIDs.

A synthetic `click`, `hover`, or `drag` hit-tests the middle of the target's visible part first. It fails with `target_covered` when something else is there, such as a modal, a cookie banner, or the page behind a `pointer-events: none` control, and names that element. It fails with `target_not_visible` when no part of the target is inside the viewport after scrolling. `force: true` dispatches anyway. Coordinates target whatever is at the point, descending into open shadow roots to the element a pointer would reach, so they never fail this way. The check runs inside the target's own frame, so an overlay drawn by a parent page over an iframe is not detected.

A native `click`, `hover`, or `drag` (`native: true`) makes the same check for each element it aims at, before the server is told where to click, and fails with the same `target_covered` or `target_not_visible`. A real pointer lands on whatever is at the point, so a covered target is refused rather than clicked through to the overlay. `force: true` waives the cover; an element with no area inside the viewport, such as one scrolling can't bring into view, is refused either way, since it has no point to aim at. The point is the middle of the target's visible part, as for a synthetic one. Coordinates are checked only for being inside the viewport.

`drag` scrolls to both ends before measuring either, and checks both before dispatching anything, so a refused drag never leaves the page holding a pointer down with nothing to drop. The destination is scrolled with `nearest` so that a target already on screen does not push the source back off it. Two elements that cannot be on screen at once fail with `target_not_visible` rather than being dragged between off-screen coordinates.

### Shadow DOM

Every targeting strategy reaches into open shadow roots, so pages built on web components (Lit, Stencil, Salesforce Lightning, most design-system elements) are readable and clickable. So do `wait` for text, `waitForText`, and `read_page` with format `text`, which places each component's text where the component sits on the page. A `type_text` or `press_key` that names no target acts on the field that has the keyboard, inside the component, rather than on the component itself, and native typing can focus a field inside one. `snapshot` follows the flattened tree the user actually sees, so content passed into a `<slot>` is reported once, where the slot places it.

The events the interaction tools dispatch carry the flags a browser's own do: they bubble, can be cancelled, and cross shadow boundaries (`composed`), except where the UI Events and HTML specs say otherwise. `pointerenter` and `mouseenter` do not bubble, `input`, `change` and `dragend` cannot be cancelled, and `change` is not composed. So a listener on a shadow host, or outside the component, sees a click on a button inside it as it would a real one.

On Safari 26 and later, the isolated content script uses [WebKit's extension API](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/) to read author-created closed roots. Snapshots, selectors, text, keyboard focus and point targeting use the same traversal. The page still sees its roots as closed. Browser-internal controls are excluded. File drops that need the page-world helper still require an open root.

If the API is unavailable or Safari declines access, `snapshot` marks apparently empty, visible custom elements with `"shadowClosed": true`. This is a hint. The element might simply be empty.

### Iframes

Iframe content is readable and clickable. `snapshot` returns the whole tab as one tree, hanging each frame's document on the `<iframe>` that hosts it, and `find` searches every frame, top frame first, with its 50 matches counted across the whole page.

For tools that accept `frameId`, specify one nonnegative frame number to restrict the operation. A UID names the frame that minted it (`f3e12` is element 12 in frame 3), so targeting by UID routes automatically. Ordinary selector and text actions without frame restrictions search frames in order, top frame first. Strict locators operate in one frame. That includes `drag` by `fromSelector` and `toSelector`, and `form_input`, which fills the first frame holding any of its fields. A drag between elements in two different frames is refused with `invalid_input`, because one gesture can't cross from one document into another. Frames are matched to their host `<iframe>` by the frame id Safari gives the element, or by resolved `src` where it gives none, and a frame whose host cannot be identified, such as one inside a closed shadow root, is attached to the parent tree and counted in `unmatchedFrames` rather than dropped. In Safari 18.4 and later, frames with no address of their own are read too: `srcdoc`, `data:` and `blob:` frames, and an `about:blank` frame a page writes into, which is how editors such as TinyMCE and CKEditor 4 are built. Earlier versions of Safari don't run extension scripts in them, so MCPSafari can't read them there.

A frame that will not answer at all is named in `unreachableFrames` on the root of the snapshot, one entry per frame with its `frameId` and `origin` (`null` for `about:` and sandboxed frames, which have no origin to grant). The key is absent when every frame answered. The usual cause is website access: **Always Allow on This Website** covers the top-level page only, so a page with third-party frames reads as top-frame-only until the broad grant is given. Treat a non-empty list as a partial page, since the tree is otherwise indistinguishable from a complete one.

If Safari cannot list the page's frames at all, the snapshot still reads the top frame and says so with one entry in the same list, `{"frameId": null, "origin": null, "reason": "frame_enumeration_failed"}`.

`find` says the same thing when it could not search every frame. Its structured result always carries the list as `matches`. A search that left frames out adds `unreachableFrames` beside it, in the entries above, so a short list is not mistaken for a complete one.

Three limits are worth knowing. A native `click`, `hover` or `drag` (`native: true`) reaches the top frame only, because a subframe measures elements in its own viewport and cannot read a cross-origin parent's offset; it fails with `invalid_input` rather than clicking the wrong point, and a native `drag` does so whichever of its ends is in an iframe. Native `type_text` needs no position, so it focuses a field named by UID or selector in any frame, and with no target it types into the field holding the keyboard, in whichever frame that is. When the keyboard may be inside an iframe MCPSafari can't reach, it fails with `unsupported_native_target` naming that iframe's site, and types nothing. `screenshot` refuses a `uid` or `selector` inside an iframe for the same reason. `read_console` and `read_network` report the top frame only.

### Website access

Safari grants extensions access one site at a time. Safari 27.2 doesn't ask when MCPSafari first touches a site nobody has decided on: it refuses, and the only place to allow the site is the MCPSafari button in Safari's toolbar. Safari also hides that tab's address from the extension, so the refusal may not be able to name the site. Earlier versions of Safari have asked instead, with a modal dialog that **can open behind another window** and blocks every extension call for that tab until it's answered.

So a tool that needs a page it hasn't been granted fails with `permission_required` rather than waiting. There are two versions of it, and the difference matters:

- The site isn't allowed. Tell the user to click the MCPSafari button while that tab is showing and allow the site, or to allow it in Safari Settings > Extensions > MCPSafari Extension. While a call is waiting for access, the button shows a **!** badge, and its tooltip names the site when Safari lets MCPSafari see it. The **!** goes once a call on that site gets through, the tab navigates or closes, or after 15 minutes. Safari shows one badge for the whole button, not one per tab.
- A dialog is open and waiting (earlier Safari versions). The message says so and names the origin. Tell the user to look for the dialog, including behind other windows, and choose **Always Allow on This Website** or **Allow for One Day**.

Both are `retryable`, because the same call works once access is granted. Granting every site at once is one click: **Always Allow on Every Website** in that same settings pane. That is also the only way to reach cross-origin iframes, since Safari's per-site grant covers the top-level page only.

Safari reports a URL and title for every tab, granted or not, which would otherwise let an agent read your browsing history. `tabs_context` therefore describes only tabs on sites MCPSafari has reached. Every other tab still appears with its handle, window, position, and state, so it stays usable, but carries no `url` or `title`, and reports `"access": "not_granted"` with an `accessHint` saying that a call on the tab works if the user has allowed the site, and otherwise fails with `permission_required` until the user allows it from the MCPSafari button in Safari's toolbar. Tabs it can describe report `"access": "granted"`. `tabs_create` and `navigate` withhold the page title the same way, and `tabs_create` reports its `access` too. A `tabs_create` with a `url` checks the new tab as soon as it loads, so a site the user has already allowed comes back `granted` with its title. On a site the user hasn't decided yet, that check raises Safari's question and adds up to about 2 seconds; the tab is created either way. Where a tab ends up is held to the same rule: `navigate` and the "Page navigated to" note after a click name only the origin of a landing page on a site that is not granted, with a note that the URL and title are withheld, including a redirect or a back or forward entry nobody asked for. A `tabs_create` with no `url`, which opens the browser's homepage, is described the same way. A URL you passed to `tabs_create` is reported back as given. When the page it loaded is a different one, as after a redirect to a login page, single sign-on or `https`, the result adds `navigatedTo` with where the tab landed, by the same rule: the URL, redacted, on a granted site, and otherwise the origin only. Its `title` and `access` are that page's.

A call on a tab that has closed fails with `tab_closed`, not with `permission_required`, and a granted site is not forgotten because one call on it was slow.

A call on a tab Safari has not loaded fails with `tab_not_loaded`. Safari reopens a window's tabs at launch without loading them, can unload a background tab to save memory, and loads a tab only when it is shown. `select_tab` brings the tab to the front, which loads it, and the same call then works. `navigate` with `reload` reports success on such a tab but leaves it unloaded.

A tab that was open when MCPSafari was updated, restarted, or switched off and on fails with `page_needs_reload` until the page loads again. Safari keeps the earlier MCPSafari's script attached to such a page and lets nothing reach it, and a script injected now can't replace it. Nothing is done to the page, and once it has loaded again the same call works. Reload only a tab your session opened, with `navigate` and `reload`; a tab the user had open may hold something they typed and haven't saved, which a reload discards, so ask them to reload it. The call is `retryable`, with `reload_page`.

A tab that doesn't answer isn't always waiting on a permission dialog. Safari slows or pauses a page it isn't showing (a background tab, or a tab whose window is minimized, completely covered or on another Space), and a busy page can miss the check's two seconds too. While its dialog is open, Safari also stops answering for the tab itself, so MCPSafari asks it once more before naming the reason:

- `page_hidden` with `call_select_tab`: the tab isn't the one showing in its window. `select_tab` brings it to the front, which hides the tab showing there now, so if the user or another agent is working in that window, open a window of your own with `tabs_create` and `newWindow: true` instead.
- `page_hidden` with `ask_user`: its window is minimized. Ask the user to restore it; part of it showing is enough.
- `page_not_responding` with `ask_user`: the tab is the one showing, so its window is completely covered or on another Space, or the page is busy. Ask the user to bring the window at least partly into view, or retry in a moment if it already is.

Both are `retryable`. When Safari doesn't answer for the tab either, the call fails with `permission_required` as above. On a site MCPSafari hasn't reached before, the message keeps the dialog in view as well, because Safari doesn't hold its tab API for an unanswered dialog indefinitely.

A site counts as reached once a page there has loaded or a call has run on a page there. Safari runs MCPSafari's page scripts only on sites the user has allowed, and they tell MCPSafari when a page loads. MCPSafari does not otherwise check ahead, because asking Safari about a site it has not been granted is what raises the permission dialog, and a listing would raise one per site. So a tab whose page hasn't loaded since the user allowed its site, such as one Safari restored without loading it, reads as `not_granted` until it reloads or a call reads it, such as `snapshot` on that tab. A site reached from a private window counts too, but MCPSafari keeps it only in memory and never in its stored data, so it keeps no record of the sites a private window visits. The same goes for every site after MCPSafari's stored data is reset, as a reinstall can do: the sites stay allowed in Safari, and each reads as `not_granted` until a page there loads or a call runs there.

Granted status is remembered across Safari restarts once a tool call has succeeded on that site, for up to 500 sites. A site revoked in Safari Settings keeps showing its URL and title in `tabs_context` until the next call to it is refused, which also forgets it.

Every tool that reads or acts on a page is gated this way, including `navigate` with `back` or `forward` (which runs a script in the page) and `resize_window`. A few operations are browser chrome and need no access to any page, so they work on an ungranted tab: `tabs_context`, `tabs_create`, `close_tab` on a tab an agent opened, `select_tab`, and `navigate` with `goto` or `reload`. (`tabs_create` with a `url` still asks about the new tab's site, as above, and succeeds whatever the answer.) That is deliberate. Going to a new URL is how a caller gets off a page it cannot use, and selecting a tab only records which tab later calls mean.

`select_tab` on a tab whose site is not granted succeeds. It pins the tab and brings it forward, and its result reports `"access": "not_granted"` with the same `accessHint` instead of a URL and title. The first call that reads the page then works if the user has allowed the site, and otherwise fails with `permission_required`, naming the site to grant when Safari lets MCPSafari see it.

### Results

Every successful tool result includes an object in `structuredContent`, alongside the existing `content` text or image blocks. Both MCP 2025-11-25 and 2026-07-28 clients receive the same object envelope. Its payload may contain arrays, objects, strings, numbers, booleans, or null.

| Tools | Structured fields |
|-|-|
| `status` | `status` with listener, authentication and profile details; `instance`, what this server tells Safari it is: its `name` and `folder` (each `null` when it has none) and, once the MCP client has introduced itself, `client` (`name` and `version`) |
| `tabs_context` | `tabs` and `profileFailures`; an incomplete listing names the missing profiles, and `profileDiscoverySecondsLeft` appears while profiles may still be finding a server that just started |
| `tabs_create`, `select_tab`, `close_tab` | `tab`, with the profile-qualified handle; close returns `id` and `closed` |
| `read_page`, `snapshot`, `find` | `page`, `snapshot`, `matches` respectively; `find` adds `unreachableFrames` when it could not search every frame |
| `read_console`, `read_network` | `messages`, `requests` respectively |
| `javascript_tool`, interaction and navigation tools | `result`; interactions can additionally return `wait`, `trace`, and `snapshot` when requested and supported |
| `wait`, `resize_window` | `wait`, `window` respectively |
| `clear_cookies` | `cookies` with `removed` and a verified `exact`, `pageRoot` or `hostOnly` flag for scoped deletion. Bulk results include `removed`, `failed` when Safari refused some removals, and `access` and `accessHint` when the domain is not known to be granted |
| `screenshot` | `screenshot` metadata, including MIME type, byte count, scale, available capture context, and `filePath` when saved; PNG bytes remain in the image block or file and visual PDF output is file-only |
| `run_steps` | `results`, `completedSteps`, `failedStep`, plus requested `trace` and `snapshot`; each completed step includes its own structured result |

`read_page` text and HTML remain strings even for literal JSON. `javascript_tool` returns the typed value in `result` and reports `world`, `kind` and any `warning` separately. JavaScript undefined has `kind: "undefined"` and a null placeholder. A missing execution envelope fails because the page may have run the code without returning a cloneable result.

Any result from a page that wasn't showing when it answered, success or failure, also carries `"pageVisibility": "hidden"` beside its payload (see [Hidden pages](#hidden-pages)). The key is absent when the page was showing.

Set `MCP_SAFARI_OUTPUT_SCHEMAS=1` to advertise version 1 result envelopes. Page-provided fields can vary. Clients should ignore unknown fields.

### Failures

Every tool failure carries a stable `code`, a human-readable `message`, a `retryable` flag, and a `recoveryAction` naming what to do next:

| `recoveryAction` | Meaning |
|-|-|
| `fix_input` | The arguments were wrong. Correct them and call again. |
| `retry` | Transient. The same call may work. |
| `ask_user` | Needs a person: grant website access, allow Safari to come to the front, bring a hidden window into view, or close a tab no agent opened. |
| `call_status` | Check `status` for the bridge, the connected profiles, and token health. |
| `call_tabs_context` | The tab is gone. List the open tabs and choose another. |
| `call_select_tab` | Safari has not loaded the tab, or isn't showing it. `select_tab` on it brings it to the front and loads it; then call again. |
| `reload_page` | The page still has an earlier MCPSafari attached and has to load again. If your session opened the tab, `navigate` with `reload` does that; then call again. Otherwise ask the user to reload it, since a reload discards anything typed into the page and not yet saved. |
| `list_tools` | The tool name is not one this server has. |
| `inspect_error` | Nothing automatic to do; read the message. |
| `inspect_batch_result` | A `run_steps` batch stopped partway; read the per-step results. |
| `grant_accessibility_to_mcp_client` | Native input needs Accessibility for the app running `mcp-safari`. |

An optional argument given with the wrong type, such as `bringToFront: "false"`, `status: "500"`, or `pattern: 5`, is refused with `fix_input` before anything is sent. It is never read as absent, so a call does not run with a default the caller did not ask for. Whole-valued numbers such as `800.0` are accepted where an integer is wanted.

A call made while Safari's extension isn't connected, such as just after the server starts or while the extension reconnects, waits for it, and goes ahead the moment it connects. Each Safari profile finds a new server on its next check, about every 15 seconds, so for its first 25 seconds a server waits until then; after that it waits up to 12 seconds. Either way the wait ends with the call's own time if that comes first, and it counts toward that time, so a call that waited has only the rest of it for Safari's reply. While a new server is still within those 25 seconds, `tabs_context` adds a note that a profile may not be listed yet, with `profileDiscoverySecondsLeft` saying when to look again. If the extension still hasn't connected, the call fails with the retryable `bridge_disconnected`, and `status` shows whether Safari is connected at all. A server that couldn't open any of its ports fails at once with `bridge_unavailable`, and so does a tab handle for a profile that has never connected while another one is, with `profile_not_connected`.

A `bridge_timeout` means no reply arrived before the deadline; the browser operation may already have completed. It is not automatically retryable. Inspect the target state before repeating a click, submission, upload, or JavaScript call. Canceling a request stops the server waiting, but cannot retract work already sent to Safari.

After a timeout the server asks the extension a trivial question that touches no page. If that gets no reply within 3 seconds either, the extension has stopped answering altogether, and the call fails with `extension_not_responding` and `ask_user` instead of `bridge_timeout`. Safari can pause extensions while its windows are hidden or all minimized, so ask the user to bring a Safari window into view, then inspect the browser state before repeating the call, as after a timeout.

A `malformed_response` means Safari did answer and the answer could not be read, so the operation may well have run; inspect the target before repeating it, as with a timeout. A `response_too_large` means the result was bigger than the bridge can carry (about 31 MiB). The call ran and its result was dropped, so ask for less: a smaller region, a lower limit, or a narrower selector. `status` reports `tokenRootOverride` as `null` unless the server was started with `MCP_SAFARI_TOKEN_ROOT`, a test setting that puts its token files where the Safari extension does not look.

### Safari profiles

Every enabled profile is driven from the same server. `tabs_context` asks all of them and returns one merged listing, and each tool call goes to the profile its handle names.

`status` lists connected Safari profiles by handle and opaque ID, with an `alias` for each one the user has [named](setup.md#safari-profiles). Tabs in a named profile carry the name as `profile`. Pass `profile`, an alias or an ID, to `tabs_create` to open a tab there. It waits for that profile as any call does, then fails with `profile_not_connected`. `profile` and `tabId` are mutually exclusive. Before explicit selection the default profile wins, then the earliest connected profile. `select_tab` pins its profile. If that profile disconnects, `pinnedProfile` stays set and no connected profile is selected. An implicit action waits for the pinned profile or returns `profile_not_connected`. A closed tab stays selected and returns `tab_closed` on subsequent attempts. Call `tabs_context` and explicitly select a replacement. Profile numbers are local to one server run.

A profile that fails to answer `tabs_context` is named in the result rather than dropped, so a short listing is not mistaken for a closed tab.

### Strict actions and event evidence

See [locators and editors](locators.md) for `role`, `name`, `scope`, `frameId` and `actionTimeout`. [Event expectations](events.md) arm before dispatch. With `includeSnapshot: true`, pass `snapshotRevision` to receive a structural follow-up under `structuredContent.snapshot`. Use an unscoped default baseline for the same tab and frame. Changing scope resets the baseline. A batch accepts these options at its top level.

[Apple tools](apple-session.md) are discovered separately when enabled. Their results and schemas are specific to the developer session.

### Scoped reads and revisions

Use `read_page` with a `format` from the following table for focused QA without evaluating scripts.

| Format | Returned data |
| --- | --- |
| `forms` | Up to 200 non-hidden-type controls, including UID, tag, type, required, disabled and read-only state. Includes labels and form associations while omitting entered values. CSS-hidden controls can appear. |
| `style` | Supply a CSS `selector` matching exactly one element. Returns its viewport rectangle and common computed styles. Select specific `properties` or request a larger sample with `details`. |
| `viewport` | Layout and visual viewport dimensions in CSS pixels, scroll extent, device pixel ratio, standalone display and reduced motion state where available. |
| `storage` and `compatibility` | [Aggregate storage, WebKit feature support and bounded markup observations](inspection.md). |
| `performance` | Navigation milestones, resource counts and [buffered performance estimates](inspection.md). |
| `css` and `pwa` | Bounded per-stylesheet selector sampling and passive application metadata checks. |
| `options` | Open ARIA listbox choices using a `selector`. See [assertions and editors](assertions.md). |
| `images` | Up to 200 images with UID, source, alt, dimensions, loading, completion and visibility indicators. |
| `analysis`, `metadata` | [Page summary, link and image counts, social fields and optional structured data](inspection.md). |
| `frames` | Up to 200 frame and parent IDs for the entire tab. Use `details` for granted, verified URLs and text lengths. Origins for sites without known grants are withheld. Omit `frameId`. Unavailable with passive or origin-restricted policies. |


`snapshot`, `read_page`, `find`, `javascript_tool` and selector or text waits accept a nonnegative `frameId`. Frame zero is the top document. An element UID embeds the frame number between `f` and `e`. Pass the UID unchanged when acting. Its remaining digits identify a document and element. If a page or frame reloads, get new UIDs.

Use `find` with `{"role":"button","name":"Save","unique":true}` to require a single visible match with an exact accessible name. A partial cross-frame search cannot establish uniqueness. Use `expectRole`, `expectName` and `expectOrigin` with synthetic UID-based click, hover, typing and option selection to refuse a recycled target. These compare page-derived properties at resolution time.

`read_page` with `links` returns up to 200 names and redacted links, target, rel, nofollow and external origin indicators. An optional `filter` matches a case-insensitive substring of the reported name or URL after redaction within the sample. `tables` returns up to 50 rows in DOM order, each with up to 50 cells. Parallel `rows` entries identify table membership, header cell positions and row and column spans. Both formats return `items` and `truncated`. Use `maxNodes` to lower the count for links, images or table rows. `metadata` includes title, language, description, selected social card fields and the presence of JSON-LD. Review page data before sharing it.

A snapshot with `selector` reads a subtree of one frame, defaulting to the top frame. `interactive: true` filters the bounded tree to common controls and their ancestors. Standard snapshots still include accessible subframes. To compare revisions, make these calls using the same scope and tab.

1. Call `snapshot` with `{"tabId":"p0t5","revision":"new"}`. Save `structuredContent.snapshot.tree` and `revision`.
2. Pass that revision to the next snapshot. The result has a new revision, `base` and `changes`. Inserts and moves use final parent UID and zero-based index. Updates replace the node fields. Removals identify the old UID. Apply the changes as one set.
3. A reset returns a replacement tree. For at least 32 operations, the extension returns `reset: "replacement"` when the full result is as short or shorter in JSON characters. Replace the cached tree and continue with its new revision. Incomplete snapshots have no usable revision. The extension keeps at most four recent baselines per profile in memory. Navigation, scope changes, eviction or worker restart can invalidate a baseline. Redacted content cannot establish that a sensitive value stayed the same.

### Waiting and recovery

Synthetic `click`, `press_key`, `type_text`, `form_input` and `select_option` accept `settle: "dispatch"` to skip the normal navigation watch for known same-page actions. Pair it with a concrete postcondition such as `waitForSelector`. For actions that may navigate, keep the default.

Choose one condition for `wait`. Selector states are `attached`, `visible` and `enabled`. Visibility checks layout rectangles and CSS visibility. `urlContains` tests the redacted top-level URL. See [network cursors, response waits and new tabs](events.md) and [full-page PNG and visual PDF capture](full-page.md).

After dispatch, a disconnect (`outcome_unknown`), bridge timeout or unresponsive extension includes `operationId` and disables automatic retry. Ask `status` with that ID to check the most recent 128 extension replies for each live profile connection. A receipt says whether the handler returned or failed. It cannot prove a transaction committed or rolled back. Worker restarts, connection replacement or eviction may leave the state unknown. Inspect the page before deciding whether to repeat any action.

`read_console` returns records with a document-specific `cursor`. Pass the last cursor as `after` to continue. A final `more: true` means there is another page. `evicted` counts capacity losses. Clearing removes returned records from the shared page buffer, so prefer cursors for multiple clients. Capture summarizes objects and skips ordinary accessors and serialization hooks. Page scripts and proxies can still influence diagnostics.

### Form filling

`strict: true` on synthetic edits verifies readback after a render turn. Batches default to strict edits. An explicit `strict: false` allows partial forms. A strict error can leave earlier edits in place and reports available per-field states without echoing values. Synthetic typing checks readback before a submit key even in permissive mode. Verify the final application state separately for delayed saves.


Use `form_input` to fill multiple fields at once:

```json
{
  "fields": {
    "#name": "Jane Doe",
    "#email": "jane@example.com",
    "textarea[name=message]": "Hello!"
  }
}
```

`form_input` and `type_text` enter text the way typing does. The field is focused and the text inserted with the browser's own `insertText` edit, which the page receives as trusted `beforeinput` and `input` events, so controlled inputs in React, Next.js and similar frameworks keep it, and so do pages that ignore untrusted input or render the field again from their own state. Where that edit can't be made, the value is set through the native setter (`nativeInputValueSetter`) with an untrusted `input` event: for a field that would not take focus, a type that isn't typed into such as a date, or an email or number field that already holds text, since those have no caret to place. `type_text` reads the field again once the page's own handlers have run, and fails with `input_not_applied` if the field is back to what it held before. `form_input` reads each text field back the same way, and a field that kept its old value is reported on its line as not applied; when no field took its value, the call fails with `input_not_applied`. A field's `maxlength` cuts the text short, as it cuts typing short, and the result says how much went in: `Typed 5 of 10 character(s) into <input>, which takes at most 5`.

A `<select>` takes the option it names, by value or else by label, the same way `select_option` does. A field that cannot take its value, such as an option that does not exist or an element that is not a form control, is reported in that field's line of the result and does not stop the fields after it or undo the ones before it. The call fails only when no field could be filled.

`select_option` selects the option itself, so with repeated values the label picks the right one. It fires `input` and then `change`, as a user's choice does, and refuses a disabled option (or one in a disabled group) with `invalid_input`, since a user could not choose it.

`type_text` with `submitKey: "Enter"` submits the way the browser does. It sends keydown, keypress and keyup, and if the page cancelled the key it does nothing more, since the page has handled it. Otherwise a text-like input (text, search, url, tel, email, password, number, and the date and time types) submits its form by the HTML implicit submission rules: the form's first submit button is clicked, and nothing is submitted if that button is disabled. A form with no submit button is submitted only when it has a single such field. A `<textarea>` takes Enter as a newline and never submits.

### File upload and drop

`upload_file` attaches local files to a file input, and `drop_file` delivers them to a drop zone:

```json
{ "selector": "input[type=file]", "filePath": "~/Pictures/reference.png" }
```

```json
{ "selector": "#dropzone", "filePaths": ["/tmp/a.pdf", "/tmp/b.pdf"] }
```

Use a UID or a selector matching a single element in its frame. The extension binds the original input or drop target before sending file chunks, rechecks its identity before delivery and refuses a changed delivery method. For uploads it checks the assigned file count, names, MIME types and sizes before sending events. This cannot verify server acceptance. A site requiring the native macOS file chooser still needs manual interaction.

The server reads only the paths you name, infers each MIME type from the file extension (override with `mimeType`), and sends the bytes to the page. `upload_file` accepts the input itself, its `<label>`, or a wrapper containing it, then fires `input` and `change`; `drop_file` dispatches `dragenter`, `dragover`, and `drop` with a `DataTransfer` holding the files, and finds a drop zone inside an open shadow root like any other. Up to 10 files and 512 MB total per call, which covers an App Store app preview. The target is checked before any of a file is sent, so a call aimed at the wrong element fails at once. The files then go to the page's frame in 4 MB pieces, where the extension holds them out of the page's reach, and the page is handed them only when all of them have arrived. A file that changes while it is being sent is refused rather than sent as a mix of two versions. If the page reloads or navigates while the files are on their way, the call fails with the retryable `file_transfer_lost`. Files inside MCPSafari's own token directories are refused, however the path is spelled or linked, including through a hard link, because the token is what authenticates the bridge; `navigate` and `tabs_create` refuse `file:` URLs into them for the same reason. They take a `file:` URL only as `file:///` and an absolute path (or `file://localhost/`), with no backslash in the path, since Safari reads that as a slash, and send it with any `.` and `..` segments already resolved.

### Smart text matching

When targeting by `text`, interactive elements (buttons, links, inputs) are ranked higher than generic containers. Clicking `text: "Submit"` will prefer a `<button>Submit</button>` over a `<div>Submit</div>`.

Text matches across inline markup and ignores how the page's source wraps and indents it, so the `name` a snapshot reports for a link, such as `Human Brain Organoids`, targets that link even though the words sit in separate elements.

`wait` for `text` and the `waitForText` option match the page's text the same way: letter case and whitespace don't matter, and hidden content doesn't count. They match text only, not an `aria-label` or other accessible name.

### Post-action snapshots

Most interaction tools support `includeSnapshot: true`, which returns the updated accessibility tree after the action — useful for verifying the result without a separate `snapshot` call.

### Interactions that load a page

`click`, `press_key`, `form_input`, `select_option`, and `type_text` with a `submitKey` can start a page load: a link, a form submit, a select that routes on change. After one of them is dispatched the extension watches the tab for 400 milliseconds, and if a navigation starts it answers only once the new page has loaded, so the next read, `includeSnapshot`, and any post-action wait run against the new page. The result then ends with a line such as `Page navigated to https://example.com/article (Title)`, with credentials in the URL redacted. When MCPSafari has not been granted the site it landed on, the line gives the origin only and a notice that the URL and title are withheld. A navigation that has not finished after 15 seconds is reported with `; it was still loading`. Where the page changed only its address without loading, as single-page apps do, the call settles half a second after the address changes and reports it the same way.

A click that navigates replaces the page that would have reported its result, so Safari can answer with nothing at all. That is never taken for "nobody was listening": the interaction is not sent again, which is what made a pagination "Next" go two pages on. When the tab did load a page the call succeeds, saying that the interaction was dispatched and the page navigated before it could report a result, followed by the `Page navigated to` line. When nothing loaded, what the interaction did is not known and the call fails with `reply_lost`, which is not retryable. Read the page before repeating it.

An interaction that starts no navigation pays the 400 millisecond watch and answers as before. A navigation the page starts later than that, from a timer or after a request, is not waited for. A `click` on a link that opens a new tab (`target="_blank"`) does not navigate the tab you clicked in, so it answers after the watch with no note; call `tabs_context` to find the new tab. Native `press_key` and `type_text` are sent from the server rather than through the page, so they are not watched, though a `wait` sent afterwards is safe (below).

`wait` survives a navigation that starts while it is pending, including one the page started itself. The extension notices the tab begin to load, waits for the load, and runs the wait again in the new page with the time that remains, instead of leaving the request to time out inside the page that was replaced. If the time runs out first, it fails with the retryable `wait_timeout` and says the page navigated while waiting. A `wait` for a number of `seconds` is a sleep and has nothing to time out on, so when a navigation outlasts it, it reports the time waited.

### Hidden pages

Safari pauses a page it isn't showing: a tab that isn't the one in front of its window, or a tab whose window is minimized, completely covered by other windows or on another Space. Animation frames stop and timers slow right down, so a web app that draws in them can show stale or empty content until the page is visible again. Most reads and writes still work on a hidden page, so calls run as usual, and a result from one says so in a line after its own text, starting `Page visibility: hidden.`, and with `pageVisibility` in its structured result. If the result looks wrong, bring the tab to the front with `select_tab`, or ask the user to make its window at least partly visible. `screenshot` says the same in its own words.

A `wait` for a selector or text that runs out on a hidden page fails with `page_hidden` rather than `wait_timeout`, because retrying it as it stands waits out the same timeout again on a page that isn't drawing. The message says how the tab is hidden and what brings it back: `call_select_tab` when another tab is showing in its window, and `ask_user` when its window is minimized, covered, on another Space, or the screen is locked. It's `retryable` once that's done.

### Argument checking

Every call is checked against the `inputSchema` the tool advertises before anything is sent. An argument the tool does not declare, one of the wrong type (a string where a boolean is declared, say, since `"false"` would be truthy in the page), a value outside a declared set, and a missing required argument are all refused with `invalid_input`, and the message names the argument and the values or argument names that are allowed. Nothing has happened when that comes back, so the corrected call is safe to send. A `run_steps` batch is checked as a whole before its first step runs, each step against its own tool's schema, and that includes opening every file named by `upload_file` and `drop_file` and refusing a missing or protected one. `form_input` takes a map of CSS selector to string, number or boolean, entered as text; a click or hover at a point needs both `x` and `y`. `tabs_create` takes a `tabId` to say which Safari profile gets the new tab, and `resize_window` takes one to say which window.

### Post-action waits

`navigate` and interaction tools support `waitForSelector`, `waitForText`, and `waitTimeout` to wait after a successful action before returning. When combined with `includeSnapshot: true`, the snapshot is captured after the wait. These options, and the trace options below, are checked before the action is sent, so a malformed one is refused without anything having happened and the corrected call is safe to send again. `waitTimeout` defaults to 10 seconds and is capped at 300.

A wait, trace or snapshot that fails after the action succeeded fails the call with its own `code` and `message`, beside the `result` the action returned. It is not `retryable`, because the action happened and the same call would do it again, and a `recoveryAction` of `retry` becomes `inspect_error`. Read the page, or take a `snapshot`, rather than repeating the call.

### Page traces

Interaction tools support `trace: true` and `traceDuration` to return a short page trace after the action. Use `eventTypes` for an exact-match allowlist such as `["dom.mutation", "network.fetch"]`; omit it to capture all URL/history, console, fetch/XHR, and DOM mutation events during the action window.

Attribute mutation events carry the attribute's old and new value, cut to 512 characters with `truncated: true`. They never carry the `value` or `checked` attribute, because frameworks mirror what a user types into `value`, nor any attribute of a field the snapshot would redact, such as a password or one-time-code input. Those events say `valueOmitted: true` instead. When the attribute holds a URL, such as `href`, `src` or `action`, the old and new value are redacted like any other URL in a result.

A trace watches the page from the start of the call until the call stops it. A call your client cancels still stops its trace, without waiting out `traceDuration`, and when a server goes away, the extension stops the traces that server left running. A connection that drops is given 15 seconds to come back from the same server, which then stops its traces as usual, so a call whose connection blipped still gets its trace. A stop that ran out of time waiting for Safari to come back is sent when that profile reconnects. One that is never stopped anyway ends by itself 10 minutes after it started.

### Bounded action batches

Use `run_steps` for a fixed sequence with a shared default tab. Use the canonical names listed in the current step schema. You can mix actions and waits with `find`, `read_page` and approved single-key `site_storage` calls. A batched read limits `maxChars` to 20,000 for formats that use this budget. Use `includeSnapshot` for a final snapshot. Run bulk reads, imports, exports and clearing separately.

A successful `tabs_create` or `select_tab` switches the default for subsequent untargeted steps and the final snapshot. The outer `tabId` supplies the initial target. A mid-batch selection needs an explicit handle or a step reference. For a mid-batch creation, supply a source or establish a default with the outer handle or an earlier creation or selection. Tab changes exclude tracing, adoption and release.

Use `tabFrom` beside `tool` for a one-step override. Its zero-based index must name a previous creation, selection or action with `expectNewTab: true`. Do not also supply `arguments.tabId`. The host accepts only a verified profile-qualified tab from that step. Arbitrary script output and unverified popup observations cannot supply targets. If the tab cannot be confirmed, the batch stops. A popup stays under user control.

For example, open a second tab in the first tab’s window, read both, then close both owned tabs.

```json
{"steps":[
  {"tool":"tabs_create","arguments":{"url":"https://example.org/"}},
  {"tool":"tabs_create","arguments":{"url":"https://example.com/"}},
  {"tool":"read_page","tabFrom":0,"arguments":{"format":"analysis"}},
  {"tool":"read_page","arguments":{"format":"analysis"}},
  {"tool":"close_tab","tabFrom":1},
  {"tool":"close_tab","tabFrom":0}
]}
```

Use `close_tab` only at the end, without a final snapshot. For multiple closes, reference a different creation in each close. Cleanup steps are ordinary steps. After an earlier failure inspect the returned handles and clean up any remaining tabs.

When `javascript_tool` is enabled it also runs inside batches. The host resolves approved files before the first action and rejects script results over 65,536 bytes after execution. Treat batch approvals as permission to run all listed steps, including scripts.

```json
{"steps":[{"tool":"tabs_create","arguments":{"url":"https://example.com"}},{"tool":"read_page","arguments":{"format":"analysis"}},{"tool":"close_tab"}]}
```

To trace an existing tab and capture the final state, use a separate batch.

```json
{
  "tabId": "p0t42",
  "steps": [
    { "tool": "navigate", "arguments": { "url": "https://example.com" } },
    { "tool": "wait", "arguments": { "text": "Example Domain" } }
  ],
  "trace": true,
  "includeSnapshot": true
}
```

Every step's arguments are validated before the first step runs, with the same checks the step's own tool makes: URL scheme, navigation action, wait length and wait options, native key combination and text length, and file arguments. A bad argument in step 3 refuses the whole batch, naming the step and tool, with nothing sent. What cannot be known up front still surfaces at run time, such as a missing element or an unreadable file.

The batch stops at the first structured failure and reports `completedSteps`, `failedStep`, and ordered step results. Completed browser actions are not rolled back. `timeout` is the deadline for the whole batch, and each step gets what is left of it, including any wait for Safari to connect. The 3 second check described under [Failures](#failures) runs after a step's timeout only when it fits before the batch's deadline, so a step that runs out of time at the deadline fails with `bridge_timeout` and the batch ends on time. Batch-level trace and snapshot options produce one trace and one final snapshot rather than one artifact per step.

Once any step has run, a failure of the batch, including its final trace or snapshot, keeps the `code` and `message` but is not `retryable`, and its `recoveryAction` is `inspect_batch_result`: running the batch again would repeat the steps that ran. The failed step's own `code`, `retryable` and `recoveryAction` are in its `results` entry, so a new batch can start from `failedStep`. A batch whose first step fails has run nothing else, and fails as that step did.

### Dialog automation

Call `handle_dialog` with `action` (`accept` or `dismiss`) before triggering an
alert, confirm, or prompt. It arms one dialog for up to 30 seconds and says so;
the next dialog consumes the policy and restores native APIs. It is the next one
from the page or from `javascript_tool` code, whichever comes first, including
code that ran in the extension's isolated world, and a read reports it the same
way wherever it came from. A later call with `action` replaces the armed one and
restarts the 30 seconds, so an agent that armed `accept` can still decide to
dismiss. `promptText` is what an accepted prompt answers, and needs `action`.

Call it again to read the captured result, which names the action that answered
the dialog and, for a prompt, the text it answered with. A call that finds a
captured result returns it and arms nothing, with or without `action`, and says
so when it was given one; call again with `action` to arm the next dialog.
Without `action` and with nothing captured, it says what is armed and how long is
left, or that nothing is. With a Safari extension older than this server, a call
without `action` fails with `extension_outdated` and `ask_user` rather than arm a
dialog, as that extension would: ask the user to update the MCPSafari app, and
until then read with the action you armed. Already-open native dialogs require user
interaction. Navigation clears an armed policy; a disconnect leaves it armed only
until its existing deadline. Captured fields are limited to 4,096 UTF-16 code
units with `truncated: true` when shortened.

### Capture and filter limits

Console messages retain at most 8,192 UTF-16 code units; network string fields retain
at most 2,048. Shortened records have `truncated: true`. Console object serialization
also limits traversal and arguments; omitted values are marked. Existing count
limits (1,000 console messages, 500 network requests and 500 resource entries) apply.

`read_network` matches `urlPattern` against the URLs as it reports them, with credentials already redacted, so a pattern can only test what you can see: `token=\[redacted\]` finds a request that carried a token, and a guess at the token itself finds nothing. `maxResults` and `clear` apply to the entries that matched.

`pattern` and `urlPattern` support a bounded regex subset: literals, dots, anchors,
character classes, escaped characters, and alternation, up to 200 characters.
Repetition (`*`, `+`, `?`, `{}`), groups, and backreferences are rejected, as are
invalid patterns. The server applies the same rule before the request is forwarded, counting length in UTF-16 code units, so a pattern the page-side filter would refuse is refused up front. Filter rejection never silently returns unfiltered data. For
example, use `error|warning` or `^https://example\.com/` rather than `(error)+`.

Output size arguments have ceilings, and a larger value is brought down to the ceiling rather than refused: `maxChars` on `read_page` at 1,000,000 (default 100,000), `maxNodes` on `snapshot` and `read_page` at 10,000 (default 2,000), and `maxResults` on `read_network` at 1,000. Zero and negative values are refused with `invalid_input`.

The bridge accepts up to 128 in-flight requests and 32 MiB per WebSocket message.
File uploads travel in pieces under their own limit of 512 MB per call. Large captures may
need narrower selectors, fewer results, or smaller screenshots.
