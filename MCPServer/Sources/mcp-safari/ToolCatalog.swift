import MCP

// MARK: - Tool Catalog

/// The advertised tool surface: every `inputSchema` the server publishes, and
/// the shared fragments those schemas are assembled from.
///
/// This is pure declaration. Nothing in here reads actor state, which is what
/// lets it sit apart from the handlers that do.
extension SafariMCPServer {
    // MARK: - Shared Schema Fragments (terse to minimize token usage)

    private static let tab: Value = .object([
        "type": .string("string"),
        "description": .string("Tab handle from tabs_context, such as p0t5 (default: selected tab)"),
    ])
    private static let uid: Value = .object(["type": .string("string"), "description": .string("Element UID from snapshot")])
    private static let sel: Value = .object(["type": .string("string"), "description": .string("CSS selector")])
    private static let txt: Value = .object(["type": .string("string"), "description": .string("Visible text to match")])
    private static let force: Value = .object(["type": .string("boolean"), "description": .string("Dispatch even when another element covers the target")])
    private static let snap: Value = .object(["type": .string("boolean"), "description": .string("Return snapshot after action")])
    private static let coordX: Value = .object(["type": .string("number"), "description": .string("Viewport x in CSS px; events dispatch at this exact point (overrides uid/selector/text)")])
    private static let coordY: Value = .object(["type": .string("number"), "description": .string("Viewport y in CSS px")])
    private static let nativeRequirements = "Requires Safari to already be the frontmost application and Accessibility permission. Native input takes over the user's keyboard and mouse, so ask the user before bringing Safari to the front unless they have already allowed it."
    private static let nativeKeyboardFocus = "If Safari's own controls, such as the address bar, hold the keyboard while the agent's window is in front, the keyboard is moved into its page first. To type into a particular field, click it with native=true first."
    private static let waitSel: Value = .object(["type": .string("string"), "description": .string("Wait for CSS selector after action")])
    private static let waitTxt: Value = .object(["type": .string("string"), "description": .string("Wait for visible text after action")])
    private static let waitTimeout: Value = .object(["type": .string("number"), "description": .string("Post-action wait timeout seconds (default: 10)")])
    private static let trace: Value = .object(["type": .string("boolean"), "description": .string("Capture page trace events during and shortly after action")])
    private static let traceDuration: Value = .object(["type": .string("number"), "description": .string("Seconds to continue trace capture after action and waits (default: 2, max: 30)")])
    private static let eventTypes: Value = .object([
        "type": .string("array"),
        "items": .object(["type": .string("string"), "minLength": .int(1)]),
        "description": .string("Exact trace event types to capture (for example dom.mutation, network.fetch, console.error); omitted captures all"),
    ])
    private static let filePath: Value = .object(["type": .string("string"), "description": .string("Local file path (~ expanded)")])
    private static let filePaths: Value = .object([
        "type": .string("array"),
        "items": .object(["type": .string("string"), "minLength": .int(1)]),
        "description": .string("Local file paths, up to \(FileAttachmentLoader.maxFileCount) and \(FileAttachmentLoader.maxTotalBytes / (1024 * 1024)) MB per call"),
    ])
    private static let mimeType: Value = .object(["type": .string("string"), "description": .string("Override the MIME type inferred from the file extension")])

    private static func withPostActionWait(_ properties: [String: Value]) -> [String: Value] {
        var props = properties
        props["waitForSelector"] = Self.waitSel
        props["waitForText"] = Self.waitTxt
        props["waitTimeout"] = Self.waitTimeout
        return props
    }

    private static func withActionOptions(_ properties: [String: Value]) -> [String: Value] {
        var props = Self.withPostActionWait(properties)
        props["trace"] = Self.trace
        props["traceDuration"] = Self.traceDuration
        props["eventTypes"] = Self.eventTypes
        return props
    }
    // MARK: - Tool Definitions

    /// The tools that change nothing, by their own annotation. A tool that is
    /// not in this set is treated as one that may move focus or alter the page,
    /// and takes the focus lock for the whole call; see `handleToolCall`.
    nonisolated static let readOnlyTools: Set<String> = Set(
        toolDefinitions.filter { $0.annotations.readOnlyHint == true }.map(\.name)
    )

    /// The tools that can move Safari's keyboard to another page: a new tab or
    /// window takes it, `select_tab` brings its tab and window forward, closing
    /// the tab showing in a window makes Safari show a neighbouring one, and a
    /// screenshot of a background tab shows that tab for the capture. Native
    /// typing goes wherever the keyboard is, so these wait while any server
    /// types; see `NativeInputLock`.
    nonisolated static let focusMovingTools: Set<String> = ["tabs_create", "select_tab", "close_tab", "screenshot"]

    nonisolated static let toolDefinitions: [Tool] = buildToolDefinitions()

    private nonisolated static func buildToolDefinitions() -> [Tool] {
        [
            Tool(
                name: "status",
                description: "Report local Safari MCP listener, authentication, version, token health, and which Safari profiles are connected. Each profile's handle (p0, p1) is the prefix of its tab handles, and one profile is marked selected: that is where a call naming no tab lands. Works without an extension connection.",
                inputSchema: .object(["type": .string("object"), "properties": .object([:])]),
                annotations: .init(readOnlyHint: true, openWorldHint: false)
            ),

            // ── Tabs ─────────────────────────────────────────────────

            Tool(
                name: "tabs_context",
                description: "List open tabs across every connected Safari profile, with handles, URLs, titles. Each id is a handle such as p0t5; pass it back as tabId.",
                inputSchema: .object(["type": .string("object"), "properties": .object([:])]),
                annotations: .init(readOnlyHint: true, openWorldHint: false)
            ),
            Tool(
                name: "tabs_create",
                description: "Open a new tab. With a url, answers once the page has loaded. The tab opens in the window of tabId, else of the tab pinned with select_tab, else in the window in front. With newWindow, it opens in a new window of its own, offset from the window in front so both stay partly visible: use it once when several agents share Safari, since a window shows one tab at a time, then add tabs to that window with its tabId.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "url": .object(["type": .string("string"), "description": .string("URL to open")]),
                        "newWindow": .object([
                            "type": .string("boolean"),
                            "description": .string("Open the tab in a new window of its own (default false)"),
                        ]),
                        "tabId": .object([
                            "type": .string("string"),
                            "description": .string("Tab handle whose window, and Safari profile, get the new tab (default: the pinned tab's window, else the window in front, in the selected profile)"),
                        ]),
                    ]),
                ]),
                // A new tab replaces no page: everything open stays as it was.
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "close_tab",
                description: "Close a tab an agent opened: one from tabs_create, or a tab a page in one of those opened. Any other tab may be the user's, so it is left open and the call fails with tab_not_owned; ask the user to close it.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(["tabId": Self.tab]),
                    "required": .array([.string("tabId")]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: true)
            ),
            Tool(
                name: "select_tab",
                description: "Pin a tab as default context for future calls, including its Safari profile. Activates and focuses the tab unless bringToFront is false.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "tabId": Self.tab,
                        "bringToFront": .object(["type": .string("boolean"), "description": .string("Show the tab in its window and focus that window within Safari (default: true). It doesn't bring Safari in front of another app.")]),
                    ]),
                    "required": .array([.string("tabId")]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false, idempotentHint: true)
            ),

            // ── Navigation ───────────────────────────────────────────

            Tool(
                name: "navigate",
                description: "Go to URL or back/forward/reload.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withPostActionWait([
                        "url": .object(["type": .string("string")]),
                        "action": .object(["type": .string("string"), "enum": .array([.string("goto"), .string("back"), .string("forward"), .string("reload")])]),
                        "includeSnapshot": Self.snap,
                        "tabId": Self.tab,
                    ])),
                ])
            ),

            // ── Page Reading ─────────────────────────────────────────

            Tool(
                name: "snapshot",
                description: "Accessibility tree with element UIDs for interaction tools. UIDs change between snapshots. Capped at 2000 nodes by default; a cut tree marks the root `truncated` and each parent whose children were dropped `childrenTruncated`.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "maxNodes": .object([
                            "type": .string("integer"),
                            "description": .string("Maximum nodes to return (default 2000, max \(Self.maxSnapshotNodes))"),
                        ]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: true)
            ),
            Tool(
                name: "read_page",
                description: "Page content as text, html, or snapshot. Text and html are capped at 100000 characters by default and say so when cut; snapshot takes maxNodes.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "format": .object(["type": .string("string"), "enum": .array([.string("text"), .string("html"), .string("snapshot")])]),
                        "maxChars": .object([
                            "type": .string("integer"),
                            "description": .string("Character cap for text and html (default 100000, max \(Self.maxPageChars))"),
                        ]),
                        "maxNodes": .object([
                            "type": .string("integer"),
                            "description": .string("Node cap when format is snapshot (default 2000, max \(Self.maxSnapshotNodes))"),
                        ]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: true)
            ),
            Tool(
                name: "find",
                description: "Find elements by selector, visible text or accessible name, or ARIA role. Returns up to 50 UIDs.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "selector": Self.sel, "text": Self.txt,
                        "role": .object(["type": .string("string"), "description": .string("ARIA role (button, link, textbox, etc.)")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: true)
            ),

            // ── Interaction ──────────────────────────────────────────

            Tool(
                name: "click",
                description: "Click element by UID, selector, text, or x/y coordinates. Text that matches several elements equally fails with their UIDs. A target covered by another element (modal, banner) fails with target_covered, and one outside the viewport with target_not_visible, unless force=true. Set native=true to move the real OS pointer there and press the button, so the page receives the trusted events a person's click produces.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel, "text": Self.txt,
                        "x": Self.coordX,
                        "y": Self.coordY,
                        "doubleClick": .object(["type": .string("boolean")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Click with the real OS pointer and left button; this is also how to give a field the keyboard before native typing. " + Self.nativeRequirements),
                        ]),
                        "force": Self.force,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "type_text",
                description: "Type into element. Set native=true for real macOS key events in editors that depend on keyboard input.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "text": .object(["type": .string("string")]),
                        "uid": Self.uid, "selector": Self.sel,
                        "clearFirst": .object(["type": .string("boolean")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Types one character at a time with real macOS key events; this is not paste, and keystrokes follow focus into whatever app is frontmost. Use only for short input that synthetic typing cannot enter, never for bulk text or source code; text over 1000 characters is refused. " + Self.nativeKeyboardFocus + " " + Self.nativeRequirements),
                        ]),
                        "submitKey": .object(["type": .string("string"), "description": .string("Key after typing (Enter, Tab)")]),
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                    "required": .array([.string("text")]),
                ])
            ),
            Tool(
                name: "form_input",
                description: "Batch fill form fields. React-compatible.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "fields": .object([
                            // A JSON object serialized as a string is read as the object,
                            // because some clients send nested objects that way.
                            "type": .array([.string("object"), .string("string")]),
                            "description": .string("CSS selector → value map; numbers and booleans are entered as their text"),
                            "additionalProperties": .object([
                                "type": .array([.string("string"), .string("number"), .string("boolean")]),
                            ]),
                        ]),
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                    "required": .array([.string("fields")]),
                ])
            ),
            Tool(
                name: "select_option",
                description: "Select dropdown option by value or label.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel,
                        "value": .object(["type": .string("string")]),
                        "label": .object(["type": .string("string")]),
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "scroll",
                description: "Scroll page or element.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "direction": .object(["type": .string("string"), "enum": .array([.string("up"), .string("down"), .string("left"), .string("right")])]),
                        "amount": .object(["type": .string("integer"), "description": .string("Pixels (default: viewport height)")]),
                        "uid": Self.uid, "selector": Self.sel, "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                    "required": .array([.string("direction")]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "press_key",
                description: "Press key combo (Enter, Tab, Meta+a, Control+c). Set native=true for a real macOS key event that triggers default actions (focus moves, dialog dismiss).",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "key": .object(["type": .string("string")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Use a real macOS key event; shortcuts that quit, close, hide, or leave Safari (Command+Q, Command+W, Command+Tab) are refused. " + Self.nativeKeyboardFocus + " " + Self.nativeRequirements),
                        ]),
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                    "required": .array([.string("key")]),
                ])
            ),
            Tool(
                name: "hover",
                description: "Hover element to trigger tooltips/menus. Dispatches pointer and mouse events; synthetic events never apply CSS :hover. Set native=true to move the real OS pointer there, producing true :hover state and boundary events along the path. Synthetic hover fails with target_covered or target_not_visible when a real pointer could not reach the target, unless force=true.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel, "text": Self.txt,
                        "x": Self.coordX,
                        "y": Self.coordY,
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Move the real OS pointer. " + Self.nativeRequirements),
                        ]),
                        "force": Self.force,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "drag",
                description: "Drag and drop between elements along an interpolated pointer-event path plus HTML5 drag events. Set native=true for a real macOS mouse drag that threshold-based drag libraries (pointer sensors) accept. A synthetic drag scrolls to both ends and hit-tests each, failing with target_covered or target_not_visible when one of them is somewhere a real pointer could not reach, unless force=true.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "fromUid": .object(["type": .string("string")]),
                        "toUid": .object(["type": .string("string")]),
                        "fromSelector": .object(["type": .string("string")]),
                        "toSelector": .object(["type": .string("string")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Use real macOS mouse events. " + Self.nativeRequirements),
                        ]),
                        "force": Self.force,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "upload_file",
                description: "Attach local files to a file input.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel,
                        "filePath": Self.filePath, "filePaths": Self.filePaths, "mimeType": Self.mimeType,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "drop_file",
                description: "Drop local files onto an element (dragenter/dragover/drop).",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel,
                        "filePath": Self.filePath, "filePaths": Self.filePaths, "mimeType": Self.mimeType,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "handle_dialog",
                description: "With action, arm accept or dismiss for the next alert, confirm, or prompt within 30 seconds, replacing any action armed before and restarting the 30 seconds. Call it before triggering the dialog. Without action, only read what is armed. A call that finds a captured result returns it and arms nothing, with or without action. Native dialogs already open cannot be handled.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "action": .object([
                            "type": .string("string"), "enum": .array([.string("accept"), .string("dismiss")]),
                            "description": .string("Arm this for the next dialog. Omit to read without arming."),
                        ]),
                        "promptText": .object(["type": .string("string"), "description": .string("What an accepted prompt answers (default: its default value). Used only with action: accept.")]),
                        "tabId": Self.tab,
                    ]),
                ])
            ),

            // ── Capture ──────────────────────────────────────────────

            Tool(
                name: "screenshot",
                description: "Capture visible tab as PNG. A tab behind another in its window is brought forward for the capture, then the tab that was showing is put back. Pass uid or selector to scroll that element into view and capture it with padding, scale to shrink the image, and filePath to save the PNG to disk and get the path back instead of inline image data.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "uid": Self.uid, "selector": Self.sel,
                        "padding": .object(["type": .string("number"), "description": .string("CSS px kept around the element (default: 16)")]),
                        "scale": .object(["type": .string("number"), "description": .string("Shrink the PNG by this factor, 0 to 1 (default: 1)")]),
                        "filePath": .object(["type": .string("string"), "description": .string("Save the PNG to this local path (~ expanded, must end in .png, may only replace an existing PNG) and return the path instead of the image")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                // `filePath` may replace an existing PNG.
                annotations: .init(readOnlyHint: false, destructiveHint: true)
            ),
            Tool(
                name: "javascript_tool",
                description: "Execute JS in page context. A single expression returns its value; a multi-statement body must end in an explicit `return` to produce a value. If the page's Content Security Policy forbids evaluating strings, the code runs in the extension's isolated world instead, where the DOM is shared but the page's own JavaScript globals are not visible; the result says so when that happens. Either way the code runs once.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "code": .object(["type": .string("string")]),
                        "tabId": Self.tab,
                    ]),
                    "required": .array([.string("code")]),
                ])
            ),
            Tool(
                name: "read_console",
                description: "Read captured console messages.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "level": .object(["type": .string("string"), "enum": .array([.string("all"), .string("log"), .string("warn"), .string("error"), .string("info"), .string("debug")])]),
                        "clear": .object(["type": .string("boolean")]),
                        "pattern": .object(["type": .string("string"), "description": .string("Bounded regex: literals, dots, anchors, character classes, alternation; no repetitions or groups (max 200 characters)")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                // `clear` empties the buffer, so the call is not read-only.
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "read_network",
                description: "Read captured XHR/fetch requests; use type resource for resource timings (no status or headers). Filter with urlPattern (regex), status, and maxResults (most recent N).",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "type": .object(["type": .string("string"), "enum": .array([.string("all"), .string("xhr"), .string("fetch"), .string("resource")])]),
                        "urlPattern": .object(["type": .string("string"), "description": .string("Bounded regex on URL: literals, dots, anchors, character classes, alternation; no repetitions or groups (max 200 characters)")]),
                        "status": .object(["type": .string("integer"), "description": .string("Filter by HTTP status code (fetch/xhr only; 0 means network error)")]),
                        "maxResults": .object(["type": .string("integer"), "description": .string("Return at most this many most recent entries (max \(Self.maxNetworkResults))")]),
                        "clear": .object(["type": .string("boolean")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),

            // ── Cookies ──────────────────────────────────────────────

            Tool(
                name: "clear_cookies",
                description: "Remove every cookie whose domain is domain or a subdomain of it, HttpOnly and Secure ones included, in one Safari profile. Use it to switch accounts on a site or identity provider that remembers the last one. The cookies of a site the extension has no access to cannot be seen, so a result for a domain not yet reached also reports access not_granted, whatever the count.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "domain": .object([
                            "type": .string("string"),
                            "description": .string("Bare hostname such as idp.example.com, with no scheme, port or path. A public suffix that unrelated sites share, such as co.uk or github.io, is refused"),
                        ]),
                        "tabId": .object([
                            "type": .string("string"),
                            "description": .string("Tab handle whose Safari profile is cleared (default: the selected profile)"),
                        ]),
                    ]),
                    "required": .array([.string("domain")]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: true)
            ),

            // ── Utility ──────────────────────────────────────────────

            Tool(
                name: "resize_window",
                description: "Resize browser window.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "width": .object(["type": .string("integer")]),
                        "height": .object(["type": .string("integer")]),
                        "tabId": Self.tab,
                    ]),
                    "required": .array([.string("width"), .string("height")]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false, idempotentHint: true)
            ),
            Tool(
                name: "run_steps",
                description: "Run up to 10 interaction or wait steps sequentially. Stops on the first failure; completed actions are not rolled back.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "tabId": Self.tab,
                        "steps": .object([
                            "type": .string("array"),
                            "minItems": .int(1),
                            "maxItems": .int(RunStepsPlan.maxSteps),
                            "items": .object([
                                "type": .string("object"),
                                "properties": .object([
                                    "tool": .object([
                                        "type": .string("string"),
                                        "enum": .array(RunStepsPlan.allowedTools.sorted().map(Value.string)),
                                    ]),
                                    "arguments": .object([
                                        "type": .string("object"),
                                        "additionalProperties": .bool(true),
                                    ]),
                                ]),
                                "required": .array([.string("tool")]),
                            ]),
                        ]),
                        "timeout": .object([
                            "type": .string("number"),
                            "description": .string("Total batch deadline in seconds (default and max: 60)"),
                            "minimum": .double(0.1),
                            "maximum": .double(RunStepsPlan.maxTimeout),
                        ]),
                        "trace": Self.trace,
                        "traceDuration": Self.traceDuration,
                        "eventTypes": Self.eventTypes,
                        "includeSnapshot": Self.snap,
                    ]),
                    "required": .array([.string("steps")]),
                ]),
                annotations: .init(readOnlyHint: false)
            ),
            Tool(
                name: "wait",
                description: "Wait for duration, selector, or text to appear.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "seconds": .object(["type": .string("number")]),
                        "selector": Self.sel,
                        "text": Self.txt,
                        "timeout": .object(["type": .string("number"), "description": .string("Max seconds (default: 10)")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: true)
            ),
        ]
    }
}
