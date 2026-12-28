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
    private static func withTargetGuards(_ properties: [String: Value]) -> [String: Value] {
        var props = withActionOptions(properties)
        props["role"] = ["type": "string", "description": "Unique visible role within one frame. Enables readiness checks."]
        props["name"] = ["type": "string", "description": "Exact accessible name with role."]
        props["scope"] = ["type": "string", "description": "Unique CSS ancestor for a selector or role."]
        props["actionTimeout"] = ["type": "number", "exclusiveMinimum": 0, "maximum": 15,
                                  "description": "Wait for one stable, enabled, reachable synthetic target in this frame. Seconds, default 3 with role or scope."]
        props["frameId"] = Self.frame
        props["expectRole"] = ["type": "string", "description": "Require this role on a synthetic UID target."]
        props["expectName"] = ["type": "string", "description": "Require this exact accessible name on a synthetic UID target."]
        props["expectOrigin"] = ["type": "string", "description": "Require this exact frame origin on a synthetic UID target."]
        return props
    }

    private static let frame: Value = ["type": "integer", "minimum": 0, "description": "Restrict this call to one Safari frame ID (0 for top)."]
    private static let uid: Value = .object(["type": .string("string"), "description": .string("Element UID from snapshot")])
    private static let sel: Value = .object(["type": .string("string"), "description": .string("CSS selector")])
    private static let txt: Value = .object(["type": .string("string"), "description": .string("Visible text to match")])
    private static let force: Value = .object(["type": .string("boolean"), "description": .string("Dispatch even when another element covers the target")])
    private static let followRevision: Value = ["type": "string", "description": "Revision for includeSnapshot. Use new for a baseline."]
    private static let snap: Value = .object(["type": .string("boolean"), "description": .string("Return snapshot after action")])
    private static let coordX: Value = .object(["type": .string("number"), "description": .string("Viewport x in CSS pixels. With axPress the point identifies the control to activate.")])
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
        props["snapshotRevision"] = Self.followRevision
        props["waitForSelector"] = Self.waitSel
        props["waitForText"] = Self.waitTxt
        props["waitTimeout"] = Self.waitTimeout
        return props
    }

    private static func withActionOptions(_ properties: [String: Value]) -> [String: Value] {
        var props = Self.withPostActionWait(properties)
        if properties["settle"] != nil {
            props["expectNewTab"] = ["type": "boolean", "description": "Arm before dispatch and require a verified opener."]
            props["expectResponsePattern"] = ["type": "string", "description": "Arm a redacted response URL pattern before dispatch. Top-frame synthetic actions only."]
            props["expectResponseStatus"] = ["type": "integer", "minimum": 0, "maximum": 599]
            props["expectTimeout"] = ["type": "number", "exclusiveMinimum": 0, "maximum": 20,
                                     "description": "Seconds for dispatch and event confirmation, default 10."]
        }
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
    nonisolated static let focusMovingTools: Set<String> = [
        "tabs_create", "select_tab", "close_tab", "screenshot", "navigate", "click", "hover",
        "drag", "scroll", "type_text", "press_key", "select_option", "form_input", "upload_file",
        "drop_file", "javascript_tool", "resize_window", "handle_dialog",
        // QA execution can prompt for host access or invoke test-page code.
        "page_fixture", "site_storage", "download", "dev_probe",
    ]

    private static let settle: Value = [
        "type": "string", "enum": ["navigation", "dispatch"],
        "description": "Default navigation watches for a new load. Dispatch skips that watch for known same-page actions. Explicit waits still run.",
    ]

    private static let strictEdit: Value = .object([
        "type": "boolean", "description": "Verify edits after render and fail before submission or the next step on partial results. Synthetic only.",
    ])

    private static func alternatives(_ keys: String...) -> Value {
        .array(keys.map { key in
            .object(["required": .array((key == "x" ? ["x", "y"] : [key]).map(Value.string))])
        })
    }

    nonisolated static let toolDefinitions: [Tool] = buildToolDefinitions()

    private nonisolated static func buildToolDefinitions() -> [Tool] {
        [
            Tool(
                name: "status",
                description: "Report local Safari MCP listener, authentication, version, token health, and which Safari profiles are connected. Each profile's handle (p0, p1) is the prefix of its tab handles, alias is the name the user gave it, and selected marks the default target if available. Works without an extension connection.",
                inputSchema: .object(["type": .string("object"), "properties": .object([
                    "capabilities": ["type": "boolean", "description": "List enabled tools, operations and read formats for this launch."],
                    "operationId": ["type": "string", "description": "Look up a recent extension receipt after a timeout or outcome_unknown. A missing receipt says nothing about delivery."],
                ])]),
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
                        "background": ["type": "boolean", "description": "Request an inactive tab in an existing window. Check tab.background for confirmation. Incompatible with newWindow."],
                        "newWindow": .object([
                            "type": .string("boolean"),
                            "description": .string("Open the tab in a new window of its own (default false)"),
                        ]),
                        "tabId": .object([
                            "type": .string("string"),
                            "description": .string("Tab handle whose window, and Safari profile, get the new tab (default: the pinned tab's window, else the window in front, in the selected profile)"),
                        ]),
                        "profile": ["type": "string", "description": "Open in this Safari profile: an alias or id from status. Never falls back to another profile. Incompatible with tabId."],
                    ]),
                ]),
                // A new tab replaces no page: everything open stays as it was.
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "close_tab",
                description: "Close a tab this server run or its configured workspace opened with tabs_create. Any other tab, including one a page opened, may be the user's, so it is left open and the call fails with tab_not_owned; ask the user to close it.",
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
                        "newTab": ["type":"boolean", "const":true, "description":"Wait for a newly opened tab from tabId and select it only with a verified opener."],
                        "popupUrlContains": ["type":"string", "description":"Optional substring of the redacted popup URL. Requires newTab."],
                        "timeout": ["type":"number", "exclusiveMinimum":0, "maximum":30, "description":"Popup deadline in seconds (default 10)."],
                        "release": ["type": "boolean", "description": "Relinquish this run’s lease after selection. The tab stays open and loses close permission."],
                        "adopt": ["type": "boolean", "description": "In adopted mode only, explicitly include this existing tab in this run. Does not grant close permission."],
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
                    "oneOf": [["required": ["url"], "properties": ["action": ["const": "goto"]]], ["required": ["action"], "properties": ["action": ["enum": ["back", "forward", "reload"]]], "not": ["required": ["url"]]]],
                    "properties": .object(Self.withPostActionWait([
                        "url": .object(["type": .string("string")]),
                        "bypassCache": ["type":"boolean", "description":"Ask Safari to bypass cache on reload. Cache behavior is browser dependent."],
                        "action": .object(["type": .string("string"), "enum": .array([.string("goto"), .string("back"), .string("forward"), .string("reload")])]),
                        "includeSnapshot": Self.snap,
                        "tabId": Self.tab,
                    ])),
                ])
            ),

            // ── Page Reading ─────────────────────────────────────────

            Tool(
                name: "snapshot",
                description: "Accessibility tree with element UIDs for interaction tools. UIDs stay stable for surviving nodes in this document. Capped at 2000 nodes by default; a cut tree marks the root `truncated` and each parent whose children were dropped `childrenTruncated`.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "toFile": ["type": "boolean", "description": "Save this bounded result privately under the configured artifact root and return only a receipt."],
                        "frameId": Self.frame,
                        "selector": Self.sel,
                        "interactive": ["type": "boolean", "description": "Keep interactive controls and their ancestors."],
                        "revision": ["type": "string", "description": "Use new to start a baseline, then pass the returned revision for structural changes."],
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
                description: "Page text, html, snapshot, links, images, frames, tables (rows), form controls, open ARIA options, metadata, analysis (page overview), PWA signals, CSS selector usage, viewport, performance, storage counts, compatibility or computed style. Text and html are capped at 100000 characters by default and say so when cut; snapshot takes maxNodes.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "toFile": ["type": "boolean", "description": "Save this bounded result privately under the configured artifact root and return only a receipt."],
                        "frameId": Self.frame,
                        "format": .object(["type": .string("string"), "enum": .array(Self.allowedPageFormats.sorted().map(Value.string))]),
                        "details": ["type":"boolean", "description":"For frames, include granted URLs and measured text lengths. For metadata, include bounded JSON-LD. For style, sample all standard properties instead of fixed defaults. For css, include unmatched rule positions."],
                        "properties": ["type":"array", "minItems":1, "maxItems":32, "uniqueItems":true, "items":["type":"string"], "description":"CSS properties for style, e.g. font-size and padding. URLs, custom properties and generated content are excluded."],
                        "cursor": ["type":"string", "description":"text_page only. Pass nextCursor with the same tab, frame and optional selector. Restart if text changes."],
                        "startAt": ["type":"string", "description":"Start text_page at the first exact substring (1–256 UTF-8 bytes), without cursor."],
                        "filter": ["type":"string", "description":"Only links. Literal substring of the reported URL or name, ignoring case, within the bounded sample."],
                        "selector": ["type": "string", "description": "Optional for text (default), html (outerHTML) and text_page, required for style and options. Match one element. Options reports the rendered window of one expanded ARIA combobox or visible listbox. Use select_option with traverse to scroll."],
                        "maxChars": .object([
                            "type": .string("integer"),
                            "description": .string("UTF-16 cap for text_page (default 4000, min 2), text and html (default 100000, max \(Self.maxPageChars))"),
                        ]),
                        "maxNodes": .object([
                            "type": .string("integer"),
                            "description": .string("Cap for snapshot or compatibility (2000), css (500), images or links (200), or table rows (50)"),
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
                        "frameId": Self.frame,
                        "name": ["type": "string", "description": "Exact accessible name with role."],
                        "details": ["type":"boolean", "description":"Include visibility, selected attributes, HTTP(S) link and non-sensitive control value."],
                        "limit": ["type":"integer", "minimum":1, "maximum":50, "description":"Maximum returned matches across frames. Omit with unique."],
                        "unique": ["type": "boolean", "description": "Require a single match across all requested frames."],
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
                description: "Click element by UID, selector, text, or x/y coordinates. Text that matches several elements equally fails with their UIDs. A target covered by another element (modal, banner) fails with target_covered, and one outside the viewport with target_not_visible, unless force=true. Set native=true without axPress to move the real OS pointer there and press the button, so the page receives the trusted events a person's click produces.",
                inputSchema: .object([
                    "type": .string("object"),
                    "oneOf": Self.alternatives("uid", "selector", "role", "text", "x"),
                    "properties": .object(Self.withTargetGuards([
                        "settle": Self.settle,
                        "uid": Self.uid, "selector": Self.sel, "text": Self.txt,
                        "x": Self.coordX,
                        "y": Self.coordY,
                        "axPress": .object(["type": .string("boolean"), "description": .string("With native=true, tabId and a top-frame UID, unique CSS selector (up to 1024 UTF-16 units) or viewport x/y in CSS pixels, request one semantic Accessibility press without raising Safari or moving the pointer. Requires an already selected tab and a visible button, checkbox, radio (including eligible focusable ARIA controls) or same-origin HTTPS link with a unique DOM id or, when absent, a unique aria-label matching AXDescription. No force or double click. No fallback.")]),
                        "doubleClick": .object(["type": .string("boolean")]),
                        "contextClick": .object(["type": .string("boolean"), "description": .string("Dispatch a synthetic secondary press and contextmenu to a page handler. No Safari menu. Incompatible with doubleClick or native.")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("With axPress, use Accessibility directly. Otherwise click with the real OS pointer and left button. Pointer requirements follow. " + Self.nativeRequirements),
                        ]),
                        "force": Self.force,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "type_text",
                description: "Type into element. Use native=true for real macOS keystrokes or add axSetValue=true for verified Accessibility editing.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withTargetGuards([
                        "settle": Self.settle,
                        "text": .object(["type": .string("string")]),
                        "uid": Self.uid, "selector": Self.sel,
                        "strict": Self.strictEdit,
                        "editor": ["type": "string", "enum": ["monaco", "codemirror5", "codemirror6", "ace", "prosemirror", "lexical", "quill"],
                                   "description": "Compare or replace a single exposed editor model by exact top-frame root selector. Requires javascript_tool access. Use clearFirst=true for replacement. Rich editors require plain paragraphs without styling or embeds."],
                        "verifyOnly": ["type":"boolean", "description":"Compare exact model text without writing. Omit clearFirst and expectEditorText. strict=true fails on mismatch and is the default in run_steps."],
                        "axSetValue": ["type":"boolean", "description":"With native=true, tabId and a top-frame UID, use clearFirst=true to replace or clearFirst=false with explicit axExpectedValue to append to a non-sensitive text or search input or textarea via Accessibility without sending keys or raising Safari. Requires a selected HTTPS tab, a visible field with known value and a unique DOM id or, when absent, a unique aria-label matching AXDescription. Up to 1000 UTF-16 units. No submit or fallback."],
                        "axSelectionStart": ["type":"integer", "minimum":0, "maximum":1000, "description":"For axSetValue with clearFirst=false and axExpectedValue. Both offsets must match the current DOM and Accessibility selection. Start is inclusive in UTF-16 units."],
                        "axSelectionEnd": ["type":"integer", "minimum":0, "maximum":1000, "description":"Exclusive UTF-16 selection end. Equal offsets insert at the caret."],
                        "axExpectedValue": ["type":"string", "description":"Exact current text required before axSetValue. Defaults to empty for replacement. Required for append."],
                        "perKey": ["type":"boolean", "description":"Verified synthetic events per character on a plain input, textarea or text-only contenteditable. Up to 512 UTF-16 units."],
                        "expectEditorText": ["type": "string", "description": "Require the current editor model to match exactly before replacing."],
                        "clearFirst": .object(["type": .string("boolean")]),
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Without axSetValue, types one character at a time with real macOS key events; this is not paste, and keystrokes follow focus into whatever app is frontmost. Use only for short input that synthetic typing cannot enter, never for bulk text or source code; text over 1000 characters is refused. " + Self.nativeKeyboardFocus + " " + Self.nativeRequirements),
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
                        "settle": Self.settle,
                        "strict": Self.strictEdit,
                        "submit": ["type":"boolean", "description":"Require one form and verified fields, then activate its single submit control. Requires click permission."],
                        "submitSelector": ["type":"string", "description":"Exact submit control selector when submit is true."],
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
                    "allOf": [["oneOf": Self.alternatives("uid", "selector", "role")], ["oneOf": [
                        ["required": ["value"]], ["required": ["label"]],
                        ["required": ["selector", "reactSelect"], "properties": ["reactSelect": ["const": true]],
                         "not": ["anyOf": Self.alternatives("label", "value")]],
                        ["required": ["selector", "aria"], "properties": ["aria": ["const": true]],
                         "anyOf": [["required": ["open"], "properties": ["open": ["const": true]]],
                                   ["required": ["traverse"], "properties": ["traverse": ["const": true]]]],
                         "not": ["anyOf": Self.alternatives("label", "value")]],
                    ]]],
                    "properties": .object(Self.withTargetGuards([
                        "settle": Self.settle,
                        "uid": Self.uid, "selector": Self.sel,
                        "value": .object(["type": .string("string")]),
                        "label": .object(["type": .string("string")]),
                        "reactSelect": ["type": "boolean", "description": "React Select v5 on one top-frame combobox input or control. Discover the bound component or use an explicit element.reactSelect ref. Use a selector with an exact value or label, or omit both to list. Requires javascript_tool access."],
                        "open": ["type":"boolean", "description":"With aria=true, open a collapsed combobox via ArrowDown. Omit label to return rendered choices."],
                        "traverse": ["type": "boolean", "description": "With aria=true, scroll a virtual listbox for up to 32 windows and 200 options. Omit label to list and check truncated. Selection requires complete ARIA positions."],
                        "aria": ["type": "boolean", "description": "Use one ARIA listbox or combobox by selector. Supply an exact label for one verified click, or omit label with open or traverse for listing. Use read_page format options for passive inspection."],
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "scroll",
                description: "Scroll by direction and amount, to measured x and y, intoView for one selector or UID, or down a list for findText. Check matched and partial on measured results.",
                inputSchema: .object([
                    "type": .string("object"),
                    "oneOf": Self.alternatives("direction", "x", "intoView", "findText"),
                    "properties": .object(Self.withActionOptions([
                        "direction": .object(["type": .string("string"), "enum": .array([.string("up"), .string("down"), .string("left"), .string("right")])]),
                        "amount": .object(["type": .string("integer"), "description": .string("Pixels (default: 80% of viewport height)")]),
                        "frameId": Self.frame,
                        "intoView": ["type": "boolean", "enum": [true], "description": "Bring one UID or unique CSS target into view in its frame."],
                        "block": ["type": "string", "enum": ["start", "center", "end", "nearest"], "description": "Alignment for intoView or findText (default center)."],
                        "findText": ["type": "string", "description": "Exact whitespace-normalized rendered item text. Requires itemSelector. Optional UID or selector chooses the scroll container."],
                        "itemSelector": ["type": "string", "description": "CSS for list items inside the container. Up to 200 rendered candidates per scan."],
                        "maxSteps": ["type": "integer", "minimum": 1, "maximum": 30, "description": "Downward search increments (default 12). Deadline 5 seconds."],
                        "x": ["type": "number"], "y": ["type": "number"],
                        "uid": Self.uid, "selector": Self.sel, "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false)
            ),
            Tool(
                name: "press_key",
                description: "Press a key combo. Use native=true for a macOS key event, or add axSetValue for a verified plain-text edit without key events.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object(Self.withActionOptions([
                        "settle": Self.settle,
                        "key": .object(["type": .string("string")]),
                        "uid": Self.uid,
                        "axSetValue": ["type":"boolean","description":"With native=true, tabId, top-frame uid, axExpectedValue and both selection offsets, apply Backspace, Delete, Space, Enter (textarea only) or a printable ASCII character through Accessibility in a selected HTTPS text field. Move the selection with ArrowLeft, ArrowRight, Home, End or Meta+A. From a caret, add Shift to those arrows, Home or End to select. Requires type_text. No key events."],
                        "axExpectedValue": ["type":"string","description":"Exact current plain text for axSetValue."],
                        "axSelectionStart": ["type":"integer","minimum":0,"maximum":1000,"description":"Inclusive start of the current selection in UTF-16 units."],
                        "axSelectionEnd": ["type":"integer","minimum":0,"maximum":1000,"description":"Exclusive end in UTF-16 units. Equal offsets identify the caret."],
                        "native": .object([
                            "type": .string("boolean"),
                            "description": .string("Without axSetValue, send a real macOS key event. Clipboard shortcuts (Command+C, Command+V, Command+X) and shortcuts that quit, close, hide, or leave Safari (Command+Q, Command+W, Command+Tab) are refused. " + Self.nativeKeyboardFocus + " " + Self.nativeRequirements),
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
                    "oneOf": Self.alternatives("uid", "selector", "role", "text", "x"),
                    "properties": .object(Self.withTargetGuards([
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
                    "allOf": [["oneOf": [["required":["fromUid"]], ["required":["fromSelector"]], ["required":["fromX","fromY"]]]],
                              ["oneOf": [["required":["toUid"]], ["required":["toSelector"]], ["required":["toX","toY"]]]]],
                    "properties": .object(Self.withActionOptions([
                        "fromX": ["type":"number", "description":"Synthetic drag source X in top viewport CSS pixels. Supply fromY."],
                        "fromY": ["type":"number"],
                        "toX": ["type":"number", "description":"Synthetic drag destination X in top viewport CSS pixels. Supply toY."],
                        "toY": ["type":"number"],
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
                    "oneOf": Self.alternatives("uid", "selector"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel,
                        "nativePicker": ["type":"boolean", "description":"Experimental unattended Open sheet. One absolute filePath, explicit tabId and empty visible HTTPS file input with a unique ID. Requires Safari in front, Accessibility, click and press_key. No retry or fallback. A refusal can leave the sheet open."],
                        "userPicker": ["type":"boolean", "description":"Wait up to 45s for the user to click the visible empty top-frame input and choose the specified files in order. Tell them before calling. Requires tabId. Verifies bytes after selection, cannot prevent upload. No batch, previews or automatic retry."],
                        "verifyPreview": ["type":"boolean", "description":"Require one distinct new visible blob/data preview source per file in the target frame within two seconds. Checks images, video, SVG and inline backgrounds. Does not prove file identity or server acceptance. previewSelector takes precedence."],
                        "previewSelector": ["type":"string", "description":"Require one new or changed visible blob/data image matching this selector within two seconds. Never repeats delivery."],
                        "filePath": Self.filePath, "filePaths": Self.filePaths, "mimeType": Self.mimeType,
                        "includeSnapshot": Self.snap, "tabId": Self.tab,
                    ])),
                ])
            ),
            Tool(
                name: "drop_file",
                description: "Drop local files onto an element (dragenter/dragover/drop) or send them to its paste handler.",
                inputSchema: .object([
                    "type": .string("object"),
                    "oneOf": Self.alternatives("uid", "selector"),
                    "properties": .object(Self.withActionOptions([
                        "uid": Self.uid, "selector": Self.sel,
                        "filePath": Self.filePath, "filePaths": Self.filePaths, "mimeType": Self.mimeType,
                        "paste": .object(["type": .string("boolean"), "description": .string("Send one synthetic paste with files to a UID or unique top-frame selector. Leaves the system clipboard unchanged. Dispatch does not confirm acceptance.")]),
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
                description: "Capture visible tab as PNG or save a visual PDF. A tab behind another in its window is brought forward for the capture, then the tab that was showing is put back. Pass uid or selector to scroll that element into view and capture it with padding, scale to shrink the image, and filePath to save the PNG to disk and get the path back instead of inline image data.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "renderDOM": ["type": "boolean", "description": "Reconstruct the page without activating its tab, including on a locked Mac if Safari is running. Approximate, excludes frames and video. Supports selector or fullPage, no uid or padding."],
                        "uid": Self.uid, "selector": Self.sel,
                        "format": ["type": "string", "enum": ["png", "pdf"], "description": "PNG by default. PDF requires a new .pdf path and embeds the rendered image."],
                        "fullPage": ["type": "boolean", "description": "Scroll and stitch the top document, up to 12 tiles and 32 million device pixels. Fixed content can repeat. Excludes uid, selector and padding."],
                        "padding": .object(["type": .string("number"), "description": .string("CSS px kept around the element (default: 16)")]),
                        "scale": .object(["type": .string("number"), "description": .string("Shrink the PNG by this factor, 0 to 1 (default: 1)")]),
                        "filePath": .object(["type": .string("string"), "description": .string("Save to a local .png or .pdf path (~ expanded). Only PNG can replace an existing PNG.")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                // `filePath` may replace an existing PNG.
                annotations: .init(readOnlyHint: false, destructiveHint: true)
            ),
            Tool(
                name: "javascript_tool",
                description: "Execute JS in page context. A single expression returns its value; a multi-statement body must end in an explicit `return` to produce a value. If the page blocks string evaluation, the tool fails. Use snapshot, find or read_page for inspection.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "frameId": Self.frame,
                        "code": .object(["type": .string("string")]),
                        "tabId": Self.tab,
                    ]),
                    "required": .array([.string("code")]),
                ])
            ),
            Tool(
                name: "read_console",
                description: "Read captured messages. Call once before reproducing a problem to enable console methods for this document. Uncaught errors are captured from page load.",
                inputSchema: .object([
                    "type": .string("object"),
                    "properties": .object([
                        "after": ["type": "string", "description": "Continue after the previous record cursor in this document. The last entry has more=true if another page is available."],
                        "maxResults": ["type": "integer", "minimum": 1, "maximum": 1000],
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
                        "headerSeconds": ["type":"integer", "minimum":0, "maximum":300, "description":"With after=latest alone, enable normalized same-origin response headers for this many seconds. Zero stops capture. Use details to read."],
                        "details": ["type":"boolean", "description":"Include bounded same-origin response metadata or resource timing phases."],
                        "requestId": ["type":"string", "description":"Read one retained row by its exact cursor, with details. Omit filters, type, clear and after."],
                        "after": ["type": "string", "description": "Cursor read in completion order. Use start for retained records, latest to checkpoint or a returned cursor to resume. Incompatible with clear."],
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
                description: "Delete cookies in one profile, including HttpOnly and Secure cookies. Choose target for one exact cookie, host for up to 32 host-only cookies across all paths on one host, or domain for ALL visible cookies on that domain and subdomains. Target and host require confirmation and refuse partitioned matches. Bulk results warn about missing access. Returns counts without cookie values.",
                inputSchema: [
                    "type": "object",
                    "properties": [
                        "domain": ["type": "string", "description": "Bulk deletion on a bare hostname and all subdomains. Public suffixes are refused."],
                        "host": [
                            "type": "object",
                            "properties": [
                                "domain": ["type": "string", "description": "Bare hostname. Keep Domain cookies and cookies on subdomains."],
                                "pageRoot": ["type":"boolean","const":true,"description":"Limit host deletion to non-HttpOnly cookies at path / on this HTTPS host. Omit to include HttpOnly cookies and all paths."],
                                "confirm": ["type": "boolean", "const": true],
                            ],
                            "required": ["domain", "confirm"],
                            "additionalProperties": false,
                        ],
                        "target": [
                            "type": "object",
                            "properties": [
                                "domain": ["type": "string", "description": "Exact hostname without a leading dot or scheme."],
                                "name": ["type": "string", "description": "Exact case-sensitive ASCII token."],
                                "path": ["type": "string", "description": "Exact literal cookie path starting with /, without escapes or dot segments."],
                                "hostOnly": ["type": "boolean", "description": "True for a host-only cookie, false for a Domain cookie."],
                                "confirm": ["type": "boolean", "const": true],
                            ],
                            "required": ["domain", "name", "path", "hostOnly", "confirm"],
                            "additionalProperties": false,
                        ],
                        "tabId": ["type": "string", "description": "Tab handle identifying the Safari profile (default selected profile)."],
                    ],
                    "oneOf": Self.alternatives("domain", "target", "host"),
                    "additionalProperties": false,
                ],
                annotations: .init(readOnlyHint: false, destructiveHint: true)
            ),

            // ── Utility ──────────────────────────────────────────────

            Tool(
                name: "resize_window",
                description: "Resize the outer window or target a measured CSS viewport in the showing tab. Presets set dimensions only. Check window.matched for size limits. Alternatively measure safe-area insets with a temporary DOM probe.",
                inputSchema: .object([
                    "type": .string("object"),
                    "oneOf": [
                        ["required": ["width", "height"]],
                        ["required": ["viewportWidth", "viewportHeight"]],
                        ["required": ["device"]],
                        ["required": ["measureInsets"]],
                        ["required": ["restore"]],
                    ],
                    "properties": .object([
                        "width": .object(["type": .string("integer")]),
                        "height": .object(["type": .string("integer")]),
                        "viewportWidth": ["type": "integer", "minimum": 1, "maximum": 10000],
                        "viewportHeight": ["type": "integer", "minimum": 1, "maximum": 10000],
                        "measureInsets": ["type": "boolean", "const": true, "description": "Insert and remove a hidden CSS probe, leaving the window size unchanged."],
                        "restore": ["type": "boolean", "const": true, "description": "Restore the original outer size after viewport sizing in this same tab, window and server run."],
                        "device": ["type": "string", "enum": .array(Self.viewportSizes.keys.sorted().map(Value.string)),
                                   "description": "CSS pixels. phone 390×844, tablet 768×1024, desktop 1280×720."],
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: false, destructiveHint: false, idempotentHint: true)
            ),
            runStepsTool(steps: RunStepsPlan.allowedTools),
            Tool(
                name: "wait",
                description: "Wait for a duration, page condition, captured response or new tab. With selector use one expect* assertion instead of state. Assertions retry in one frame (default top).",
                inputSchema: .object([
                    "type": .string("object"),
                    "oneOf": Self.alternatives("seconds", "selector", "text", "urlContains", "responsePattern", "networkIdleMs", "newTab"),
                    "properties": .object([
                        "frameId": Self.frame,
                        "expectCount": ["type": "integer", "minimum": 0, "maximum": 10000, "description": "Exact attached match count, including zero."],
                        "expectText": ["type": "string", "description": "Exact visible innerText with whitespace collapsed."],
                        "expectValue": ["type": "string", "description": "Exact non-sensitive form value."],
                        "expectChecked": ["type": "boolean", "description": "Checkbox or radio state."],
                        "expectEnabled": ["type": "boolean"],
                        "expectVisible": ["type": "boolean", "description": "Require one attached element. Use expectCount=0 for absence."],
                        "networkIdleMs": ["type": "integer", "minimum": 100, "maximum": 10000,
                                          "description": "Require zero pending top-frame fetch/XHR throughout this interval. Requires read_network. Fetch completes at response headers."],
                        "responsePattern": ["type": "string", "description": "Bounded regex on the redacted URL of a new top-frame fetch or XHR response."],
                        "responseStatus": ["type": "integer", "minimum": 0, "maximum": 599],
                        "after": ["type": "string", "description": "Resume a response wait from a read_network checkpoint. Omit to start listening now."],
                        "newTab": ["type": "boolean", "const": true, "description": "Observe a new tab without selecting it. If Safari omits the opener, reports a same-window candidate with openerVerified=false."],
                        "urlContains": ["type": "string", "description": "Wait for a substring of the redacted top-level URL, including same-document changes."],
                        "state": ["type": "string", "enum": ["attached", "visible", "enabled"], "description": "Required selector state. Defaults to attached."],
                        "seconds": .object(["type": .string("number")]),
                        "selector": Self.sel,
                        "text": Self.txt,
                        "timeout": .object(["type": .string("number"), "description": .string("Max seconds (default: 10)")]),
                        "tabId": Self.tab,
                    ]),
                ]),
                annotations: .init(readOnlyHint: true)
            ),
        ] + DeveloperTools.definitions + [ClipboardRequest.definition, ExtensionReload.definition]
    }

    nonisolated static func runStepsTool(steps: Set<String>) -> Tool {
        Tool(
            name: "run_steps",
            description: "Run up to 10 allowed steps (including reads, actions and scripts) sequentially. Create/select changes the default tab. Use tabFrom for earlier tabs. Close last. No rollback. Use includeSnapshot for final snapshots.",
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
                                    "enum": .array(steps.sorted().map(Value.string)),
                                ]),
                                "tabFrom": ["type": "integer", "minimum": 0, "maximum": .int(RunStepsPlan.maxSteps - 2),
                                            "description": "Use the verified tab from a previous create, selection or expectNewTab action. Zero-based step index. Omit arguments.tabId."],
                                "arguments": .object([
                                    "type": .string("object"),
                                    "additionalProperties": .bool(true),
                                ]),
                            ]),
                            "required": .array([.string("tool")]),
                            "additionalProperties": .bool(false),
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
                    "snapshotRevision": Self.followRevision,
                    "includeSnapshot": Self.snap,
                ]),
                "required": .array([.string("steps")]),
            ]),
            annotations: .init(readOnlyHint: false)
        )
    }
}
