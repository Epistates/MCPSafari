import Foundation
import Logging
import MCP
import struct os.OSAllocatedUnfairLock

/// Core MCP server that registers Safari automation tools and bridges
/// tool calls to the Safari extension via WebSocket.
actor SafariMCPServer {
    private let policy: ClientPolicy
    private let apple: AppleSafariSession?
    private let runID = UUID()
    private let server: Server
    private let bridge: WebSocketBridge
    private let logger: Logger
    /// Clients the SDK admitted, in order. `initialize` names the client once; at
    /// 2026-07-28 every request names it again, so repeats are dropped on the way.
    private let introductions: AsyncStream<Implementation>

    /// Held for the whole of every call to a tool that is not annotated read-only.
    ///
    /// Almost everything that acts can move focus or change what is frontmost:
    /// `tabs_create` activates the new tab, `close_tab` hands focus to another,
    /// `resize_window` and `click` can raise a window, `javascript_tool` can do
    /// any of it. And the tools that depend on focus (native input, `screenshot`)
    /// prepare it in one bridge request and use it in the next, so none of those
    /// may run in between. A list of the tools that move focus would be wrong
    /// the first time one was added; the annotation each tool already carries is
    /// the rule, and it errs towards waiting. Read-only tools touch nothing and
    /// run alongside everything.
    ///
    /// A `run_steps` batch holds it once for all its steps, which run without
    /// asking for it again: the lock is not reentrant.
    private let focusLock = AsyncFIFOLock()

    init(
        port: UInt16 = 8089,
        portCount: UInt16 = WebSocketBridge.defaultPortCount,
        logger: Logger,
        connectGraceTimeout: Duration = WebSocketBridge.defaultConnectGraceTimeout,
        discoveryWindow: Duration = WebSocketBridge.defaultDiscoveryWindow,
        instance: InstanceIdentity = InstanceIdentity(),
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) throws {
        self.policy = try ClientPolicy(environment: environment)
        self.logger = logger
        // Settled once, so renaming a profile cannot move a running server to
        // another one. A name nobody has given stops the launch.
        let restriction = try environment[SafariProfileAliases.restrictionVariable].map { text in
            try SafariProfileAliases().resolve(text.trimmingCharacters(in: .whitespaces))
        }
        self.bridge = try WebSocketBridge(
            port: port,
            portCount: portCount,
            logger: logger,
            connectGraceTimeout: connectGraceTimeout,
            discoveryWindow: discoveryWindow,
            instance: instance,
            restrictedProfileID: restriction
        )
        let (introductions, introduced) = AsyncStream.makeStream(
            of: Implementation.self,
            bufferingPolicy: .bufferingNewest(1)
        )
        self.introductions = introductions
        let listing = policy.catalog == .compact ? "tabs(action=list)" : "tabs_context"
        let interactions = policy.catalog == .compact ? "pointer and type_text" : "click, type_text and hover"
        let discovery = policy.allowed.contains("status")
            ? "Use status(capabilities=true) for the enabled operations and read formats. " : ""
        let host = Server(
            name: "mcp-safari",
            version: MCPSafariProduct.version,
            instructions: policy.allowed.contains("reload_extension")
                ? "Maintenance only. Check status. Reload the extension only on explicit operator request, with one idle host and one profile. Never retry an uncertain reload."
                : """
                Safari browser automation. \(discovery)When available, use \(listing) to list tabs, snapshot for element UIDs, \
                then \(interactions) by UID. Use includeSnapshot on interactions to see updated state. \
                Tab handles look like p0t5, where p0 names the Safari profile. \
                A profile the user has named also shows that name: as alias in status, as profile on each tab. Read handles from the tab listing. \
                If a call reports bridge_disconnected right after \
                startup or a reconnect, call status. For outcome_unknown inspect state before repeating anything. \
                If apple_ tools are listed, they control a separate developer session. Never use them to recover an extension action.
                """,
            // No `logging`: the server logs to stderr, sends no MCP log messages
            // and has no `logging/setLevel` for a client to call.
            capabilities: Server.Capabilities(
                tools: .init(listChanged: policy.appleEnabled)
            ),
            admissionCheck: { context in
                if let info = context.clientInfo { introduced.yield(info) }
            }
        )
        self.server = host
        self.apple = policy.appleEnabled ? AppleSafariSession(allowed: policy.appleTools) { [weak host] in
            try? await host?.notify(ToolListChangedNotification.message())
        } : nil
    }

    private var httpNaming: Task<Void, Never>?

    func startHTTP(_ transport: StatefulHTTPServerTransport) async throws {
        await bridge.start()
        guard await bridge.status().listener == .listening else {
            throw CLIError(description: "Could not start a Safari bridge.")
        }
        await registerToolHandlers()
        httpNaming = watchClient()
        try await server.start(transport: transport)
    }

    func stopHTTP() async {
        httpNaming?.cancel()
        await shutdown()
        await server.stop()
    }

    func start() async throws {
        // Not awaited: a bind that stalls must not hold up `initialize`. Until it
        // finishes, tool calls fail with `bridge_unavailable` rather than waiting.
        Task { await bridge.start() }
        await registerToolHandlers()
        let naming = watchClient()
        defer { naming.cancel() }
        do {
            try await server.start(transport: StdioTransport())
            logger.info("Safari MCP server started")
            try await server.waitUntilFinished()
        } catch {
            await shutdown()
            throw error
        }
        await shutdown()
    }

    private func watchClient() -> Task<Void, Never> {
        let introductions = self.introductions
        return Task { [weak self] in
            var last: ClientIdentity?
            for await info in introductions {
                let client = Self.identity(of: info)
                guard client != last else { continue }
                last = client
                await self?.clientIntroduced(client)
            }
        }
    }

    /// Tells Safari which MCP client is behind this server, for the tooltip on the
    /// connection's row in the popup. Profiles that connect later get it in the
    /// handshake. Not awaited by `initialize`: Safari may not be there yet, and a
    /// label is no reason to hold up the client. An extension that predates
    /// naming answers `identify` with "Unknown action", which is ignored with
    /// every other failure here.
    private func clientIntroduced(_ client: ClientIdentity) async {
        await bridge.setClient(client)
        Task { [bridge] in
            _ = try? await bridge.broadcast(action: "identify", params: client.parameters, timeout: 5, waitForConnection: false)
        }
    }

    static func identity(of info: Implementation) -> ClientIdentity {
        ClientIdentity(name: String(info.name.prefix(100)), version: String(info.version.prefix(100)))
    }

    /// Takes the bridge down and removes its token files. For a signal, which ends the
    /// process without letting `start()` return.
    func shutdown() async {
        await bridge.stop()
        await apple?.shutdown()
    }

    // MARK: - Tool Registration

    private func registerToolHandlers() async {
        let allTools = policy.advertisedTools()

        let apple = self.apple
        await server.setHandler(for: ListTools.self) { _, _ in
            let developerTools = await apple?.tools() ?? []
            return .init(tools: allTools + developerTools)
        }

        await server.setHandler(for: CallTool.self) { [weak self] params, _ -> CallTool.Result in
            guard let self else {
                return Self.failureResult(
                    ToolFailure(
                        code: "server_shutting_down",
                        message: "Server shutting down",
                        retryable: true,
                        recoveryAction: "retry"
                    )
                )
            }
            return try await self.handleToolCall(params)
        }
    }

    // MARK: - Request Keys

    private static let fileInputKeys: Set<String> = ["filePath", "filePaths", "mimeType"]
    private static let postActionWaitKeys: Set<String> = ["waitForSelector", "waitForText", "waitTimeout"]
    private static let postActionTraceKeys: Set<String> = ["trace", "traceDuration", "eventTypes"]
    private static let actionControlKeys: Set<String> = postActionWaitKeys
        .union(postActionTraceKeys)
        .union(["_batchDeadline", "snapshotRevision"])

    static func textContent(_ text: String) -> Tool.Content {
        .text(text)
    }

    private static func imageContent(_ data: Data, mimeType: String) -> Tool.Content {
        .image(data, mimeType: mimeType)
    }

    // MARK: - Tool Dispatch

    /// A call from a client. Its arguments are checked against the tool's schema
    /// before anything runs, and `_batchDeadline` is no argument a client may give.
    ///
    /// A call the client cancelled throws `CancellationError`, which is how the
    /// SDK knows to send no response: the protocol asks that a cancelled request
    /// go unanswered. Inside, a cancellation can surface as an ordinary failure,
    /// or arrive as the call finishes, so it is checked once on the way out. What
    /// the call got to is dropped with it. Its client has stopped waiting, and a
    /// failure would claim more than is known, since work already sent to Safari
    /// may have run.
    func handleToolCall(_ params: CallTool.Parameters) async throws -> CallTool.Result {
        try await ClientPolicy.$current.withValue(policy) {
            try await authorizedCall(params)
        }
    }

    private func authorizedCall(_ request: CallTool.Parameters) async throws -> CallTool.Result {
        let params: CallTool.Parameters
        let args: [String: Value]
        let start = ProcessInfo.processInfo.systemUptime
        let actionID = UUID()
        let appleCall = request.name.hasPrefix("apple_") && apple != nil
        var auditedName = request.name
        var outcome = AuditEntry.Outcome.refused
        defer {
            if policy.audit || policy.auditLog != nil {
                let ms = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
                let entry = AuditEntry(run: runID, action: actionID, mode: policy.mode,
                                       name: auditedName, apple: appleCall, outcome: outcome, ms: ms)
                if policy.audit {
                    var auditLogger = logger
                    if policy.development && auditLogger.logLevel > .notice { auditLogger.logLevel = .notice }
                    auditLogger.notice("audit v=1 run=\(runID) action=\(actionID) mode=\(entry.mode) tool=\(entry.tool) outcome=\(outcome.rawValue) ms=\(ms)")
                }
                do { try policy.auditLog?.append(entry) }
                catch { logger.error("Could not persist audit event \(actionID). Check audit directory availability and permissions.") }
            }
        }
        do {
            params = try policy.canonicalCall(request)
            auditedName = params.name
            args = params.arguments ?? [:]
            if Self.declaresTool(params.name) { try policy.authorize(params.name, args) }
            if !appleCall { try Self.preflight(tool: params.name, arguments: args) }
        } catch {
            return Self.failureResult(toolFailure(for: error))
        }
        outcome = .cancelled
        let result: CallTool.Result
        if appleCall || (Self.declaresTool(params.name) && !Self.readOnlyTools.contains(params.name)) {
            do {
                // Validate every step before taking a queue slot. The same
                // monotonic deadline bounds waiting, tracing and execution.
                let plan = params.name == "run_steps" ? try RunStepsPlan(arguments: args) : nil
                let deadline = plan.map { start + $0.timeout }
                result = try await focusLock.withLock(deadline: deadline) {
                    if appleCall, let apple {
                        return try await NativeInputLock.withLock(at: NativeInputLock.defaultURL, timeout: 30, shared: true) {
                            try await apple.call(params)
                        }
                    }
                    if let plan, let deadline {
                        return try await handleRunSteps(args, plan: plan, deadline: deadline)
                    }
                    return await dispatch(tool: params.name, arguments: args)
                }
            } catch AsyncFIFOLock.AdmissionError.full {
                result = Self.failureResult(ToolFailure(code: "server_busy", message: "Action queue full. No action was sent.",
                                                        retryable: true, recoveryAction: "retry"))
            } catch AsyncFIFOLock.AdmissionError.expired {
                result = Self.failureResult(ToolFailure(code: "batch_timeout", message: "Batch expired before dispatch. No steps ran.",
                                                        retryable: true, recoveryAction: "retry"))
            } catch let error as RunStepsInputError {
                result = Self.failureResult(toolFailure(for: ToolInputError(error.description)))
            } catch {
                result = Self.failureResult(toolFailure(for: error))
            }
        } else {
            result = await dispatch(tool: params.name, arguments: args)
        }
        try Task.checkCancellation()
        outcome = result.isError == true ? .failure : .success
        return result
    }

    /// Runs a tool whose arguments are already checked. A `run_steps` batch checks
    /// every step while it plans and then calls here, adding the deadline and tab
    /// it pins to the arguments after that check, so each step reports its own
    /// page's visibility.
    private func dispatch(tool: String, arguments args: [String: Value]) async -> CallTool.Result {
        let report = PageVisibilityReport()
        let result = await Self.$pageVisibility.withValue(report) {
            do {
                // Native handlers take the exclusive lock themselves. Batches
                // dispatch each step separately so they never upgrade a lock.
                if args["native"]?.boolValue == true || args["nativePicker"] == true {
                    return await dispatchUnreported(tool: tool, arguments: args)
                }
                if Self.focusMovingTools.contains(tool) { try await waitForSafari(args) }
                return try await Self.whileNoServerTypes(tool, timeout: Self.bridgeTimeout(args)) {
                    await dispatchUnreported(tool: tool, arguments: args)
                }
            } catch {
                // Refused while another server typed, so it never ran.
                return Self.failureResult(toolFailure(for: error))
            }
        }
        // A screenshot reads visibility itself and says so in its own words.
        guard report.sawHidden, tool != "screenshot", !policy.requireHidden else { return result }
        return Self.notingHiddenPage(result)
    }

    /// Waits, within the call's own time, for Safari to connect the profile the
    /// call is for. A call takes this wait before the native input lock, never
    /// while holding it, so a server whose Safari is reconnecting doesn't keep
    /// every other server's typing waiting too.
    private func waitForSafari(_ args: [String: Value]) async throws {
        if let name = args["profile"]?.stringValue {
            _ = try await bridge.waitForProfile(named: name, timeout: .seconds(Self.bridgeTimeout(args)))
            return
        }
        let pin = await bridge.selectedProfileIndex
        let profileIndex = try TabHandle.resolve(args["tabId"])?.profileIndex ?? pin
        try await bridge.waitForConnection(profileIndex: profileIndex, timeout: .seconds(Self.bridgeTimeout(args)))
    }

    /// Runs a call that can move Safari's keyboard once no server is typing,
    /// and any other call at once. A server sending native input holds the lock
    /// alone for as long as it types, so a new window or tab switch from another
    /// agent can't take the keyboard from under its text.
    static func whileNoServerTypes<T>(
        _ tool: String,
        timeout: Double,
        lockURL: URL = NativeInputLock.defaultURL,
        isolation: isolated (any Actor)? = #isolation,
        _ body: () async throws -> T
    ) async throws -> T {
        guard focusMovingTools.contains(tool) else { return try await body() }
        return try await NativeInputLock.withLock(at: lockURL, timeout: timeout, shared: true, body)
    }

    private func dispatchUnreported(tool: String, arguments args: [String: Value]) async -> CallTool.Result {
        let params = (name: tool, arguments: args)
        do {
            switch params.name {
            case "reload_extension":
                let reload = try ExtensionReload(args)
                try await bridge.reloadExtension(profileIndex: reload.profileIndex)
                return reload.result
            case "clipboard":
                let request = try ClipboardRequest(args)
                return try await NativeInputLock.withLock {
                    try await request.perform(using: SystemClipboard())
                }
            case "status":          return try await handleStatus(args)
            case "tabs_context":    return try await handleTabsContext()
            case "tabs_create":     return try await handleTabsCreate(args)
            case "close_tab":       return try await handleCloseTab(args)
            case "select_tab":      return try await handleSelectTab(args)
            case "navigate":        return try await handleNavigate(args)
            case "read_page":       return try await handleReadPage(args)
            case "snapshot":        return try await handleSnapshot(args)
            case "find":            return try await handleFind(args)
            case "click":           return try await handleClick(args)
            case "type_text":       return try await handleTypeText(args)
            case "form_input":      return try await handleFormInput(args)
            case "select_option":
                if args["reactSelect"]?.boolValue == true {
                    let deadline = Date().timeIntervalSince1970 + min(5, Self.batchRemaining(args))
                    return try await handleInteraction("react_select", args, extraParams: ["actionDeadlineMs": AnyCodable(deadline * 1000)])
                }
                guard args["aria"]?.boolValue == true else { return try await handleInteraction("select_option", args) }
                let deadline = Date().timeIntervalSince1970 + min(10, Self.batchRemaining(args))
                let action = args["traverse"]?.boolValue == true ? "traverse_aria_options"
                    : (args["open"]?.boolValue == true ? "open_aria_option" : "select_aria_option")
                return try await handleInteraction(action, args, extraParams: ["actionDeadlineMs": AnyCodable(deadline * 1000)])
            case "scroll":
                if args["intoView"]?.boolValue == true || args["findText"]?.stringValue != nil {
                    let deadline = Date().timeIntervalSince1970 + min(5, Self.batchRemaining(args))
                    return try await handleInteraction("scroll_into_view", args, extraParams: ["actionDeadlineMs": AnyCodable(deadline * 1000)])
                }
                let action = Self.numberValue(args["x"]) == nil ? "scroll" : "scroll_to"
                return try await handleInteraction(action, args)
            case "press_key":       return try await handlePressKey(args)
            case "hover":           return try await handleHover(args)
            case "drag":            return try await handleDrag(args)
            case "upload_file":     return try await handleFileAction("upload_file", args)
            case "drop_file":       return try await handleFileAction("drop_file", args)
            case "handle_dialog":   return try await handleDialog(args)
            case "screenshot":      return try await handleScreenshot(args)
            case "javascript_tool": return try await handleJavaScript(args)
            case "read_console":    return try await handleReadConsole(args)
            case "read_network":    return try await handleReadNetwork(args)
            case "resize_window":   return try await handleResizeWindow(args)
            case "clear_cookies":   return try await handleClearCookies(args)
            case "wait":            return try await handleWait(args)
            case "site_storage", "page_fixture", "download", "dev_probe":
                var params = try DeveloperTools.parameters(tool, args)
                if tool == "site_storage", let site = policy.fixtureOrigin, FixtureStorage.confirmedOrigin(site) {
                    let approval = try StorageApproval(site: site, args: args)
                    try await approval.requireConsent()
                    // Never accept an approval or its expiry from MCP arguments.
                    params["confirmedStorage"] = AnyCodable(true)
                    params["qaDeadlineMs"] = AnyCodable((Date().timeIntervalSince1970 + 20) * 1000)
                }
                let response = try await send(tool, args, params: params)
                if tool == "download", response.success {
                    return try DeveloperTools.save(response.data, args)
                }
                return textResult(response, as: "result")
            default:
                return Self.failureResult(
                    ToolFailure(
                        code: "unknown_tool",
                        message: "Unknown tool: \(params.name)",
                        retryable: false,
                        recoveryAction: "list_tools"
                    )
                )
            }
        } catch {
            return Self.failureResult(toolFailure(for: error))
        }
    }

    // MARK: - Profile Routing

    /// Every bridge call goes through here so the caller's `tabId` is read in one
    /// place. The handle names the profile, so the request is routed to that
    /// profile's extension instance and the numeric tab id, which is all that
    /// instance knows, is what crosses the bridge.
    private func send(
        _ action: String,
        _ args: [String: Value],
        params: [String: AnyCodable] = [:],
        timeout: Double? = nil
    ) async throws -> BridgeResponse {
        let handle = try TabHandle.resolve(args["tabId"])
        var params = params
        params.merge(policy.bridgeOptions) { _, enforced in enforced }
        if let handle { params["tabId"] = AnyCodable(handle.tabID) }
        if let frame = Self.numberValue(args["frameId"]), let id = Int(exactly: frame) { params["frameId"] = AnyCodable(id) }
        // Resolved here rather than left to the bridge, so the profile a request
        // went to is known and can qualify the tab the extension reports back.
        let profileIndex: Int
        if let handle { profileIndex = handle.profileIndex } else { profileIndex = try await resolveProfileIndex(args) }
        var response = try await bridge.send(
            action: action,
            params: params,
            timeout: timeout ?? Self.bridgeTimeout(args),
            profileIndex: profileIndex,
            endBy: Self.numberValue(args["_batchDeadline"])
        )
        response.profileIndex = profileIndex
        if let tab = Self.resolvedHandle(of: response) { Self.batchPin?.recordFirst(tab) }
        Self.pageVisibility?.record(response)
        return response
    }

    /// The tab the extension resolved for a response, named by a handle.
    static func resolvedHandle(of response: BridgeResponse) -> TabHandle? {
        guard let tabID = response.resolvedTabId, let profileIndex = response.profileIndex else { return nil }
        return TabHandle(profileIndex: profileIndex, tabID: tabID)
    }

    /// `args` with `tabId` filled in from the tab `response` was resolved against,
    /// when the caller named none.
    ///
    /// A call that names no tab acts on whichever tab is selected at the time,
    /// and the follow-ups it makes itself (the wait, the snapshot, the end of a
    /// trace) are separate requests that would each pick again. If the user, or
    /// a parallel call, moves the selection in between, they land on a different
    /// tab than the action did. An older extension reports no tab, and the
    /// arguments are returned as they were.
    static func pinned(_ args: [String: Value], to response: BridgeResponse) -> [String: Value] {
        guard args["tabId"] == nil || args["tabId"] == .null,
              let handle = resolvedHandle(of: response)
        else { return args }
        var pinned = args
        pinned["tabId"] = .string(handle.description)
        return pinned
    }

    /// The first tab a `run_steps` batch resolved, so the steps after it act on
    /// the same one when the batch names none. Set around each step by
    /// `handleRunSteps`, and read by `send`, which is where responses arrive.
    @TaskLocal static var batchPin: BatchTabPin?

    final class BatchTabPin: Sendable {
        private let first = OSAllocatedUnfairLock<TabHandle?>(initialState: nil)

        var handle: TabHandle? { first.withLock { $0 } }

        func recordFirst(_ handle: TabHandle) {
            first.withLock { if $0 == nil { $0 = handle } }
        }
    }

    /// Whether a page this tool call read or acted on said it wasn't showing.
    /// Set around each tool call by `dispatch`, and fed by `send`, where
    /// responses arrive.
    @TaskLocal static var pageVisibility: PageVisibilityReport?

    final class PageVisibilityReport: Sendable {
        private let hidden = OSAllocatedUnfairLock(initialState: false)

        var sawHidden: Bool { hidden.withLock { $0 } }

        /// A `page_hidden` or `page_not_responding` failure already says why,
        /// in more detail than the note could.
        func record(_ response: BridgeResponse) {
            guard response.pageVisibility == "hidden",
                  !["page_hidden", "page_not_responding"].contains(response.errorCode ?? "")
            else { return }
            hidden.withLock { $0 = true }
        }
    }

    static let hiddenPageNote = "Page visibility: hidden. This tab's window is minimized, completely "
        + "covered by other windows or on another Space, or another tab is showing in its window, and "
        + "Safari pauses pages it isn't showing. Some web apps show stale or empty content until the page "
        + "is visible again. If this result looks wrong, bring the tab to the front with select_tab, or "
        + "ask the user to make its window at least partly visible."

    /// `result` with the hidden-page note after its text, and `pageVisibility`
    /// beside its payload. Most reads and writes work on a hidden page, so the
    /// call stands; the note is there for a result that looks wrong.
    static func notingHiddenPage(_ result: CallTool.Result) -> CallTool.Result {
        var structured = result.structuredContent
        if case var .object(fields) = structured {
            fields["pageVisibility"] = .string("hidden")
            structured = .object(fields)
        }
        var noted = CallTool.Result(
            content: result.content + [textContent(hiddenPageNote)],
            structuredContent: structured,
            isError: result.isError
        )
        noted.meta = result.meta
        return noted
    }

    /// Rewrites the `id` of a tab object the extension returned into the handle
    /// that names it, so the only tab identifier a caller ever sees is one they
    /// can hand straight back.
    private func tabResult(_ response: BridgeResponse, profileIndex: Int, newWindowRequested: Bool = false, inactiveRequested: Bool = false) -> CallTool.Result {
        guard response.success, let raw = response.data?.stringValue else {
            return textResult(response, as: "tab")
        }
        guard let data = raw.data(using: .utf8),
              var tab = try? JSONDecoder().decode([String: AnyCodable].self, from: data),
              let tabID = tab["id"]?.intValue
        else {
            return textResult(response, as: "tab")
        }
        tab["id"] = AnyCodable(TabHandle(profileIndex: profileIndex, tabID: tabID).description)
        var content = [Self.textContent(Self.jsonText(tab) ?? raw)]
        if let note = Self.accessNote(for: [tab]) { content.append(Self.textContent(note)) }
        if inactiveRequested && tab["background"]?.boolValue != true {
            return Self.failureResult(ToolFailure(code: "background_unavailable",
                message: "Tab created but inactivity was not confirmed. Inspect the returned tab before continuing.",
                retryable: false, recoveryAction: "inspect_error"), content: content, details: ["tab": (try? Value(encoding: tab)) ?? .null])
        }
        if let note = Self.newWindowNote(requested: newWindowRequested, tab: tab) { content.append(Self.textContent(note)) }
        return CallTool.Result(
            content: content,
            structuredContent: .object(["tab": (try? Value(encoding: tab)) ?? .null])
        )
    }

    /// An extension older than `newWindow` ignores it and opens the tab in the
    /// window in front, and says nothing. One that opened a window says so in
    /// the tab it reports, so its absence is how the caller hears about the
    /// first case rather than believing it has a window of its own.
    static func newWindowNote(requested: Bool, tab: [String: AnyCodable]) -> String? {
        guard requested, tab["newWindow"]?.boolValue != true else { return nil }
        return "The Safari extension is older than this server and opened the tab in the window in front, "
            + "not in a new window. Update the MCPSafari app to get newWindow; until then, ask the user "
            + "for a window of your own."
    }

    /// An extension older than `read_dialog` answers it "Unknown action", which
    /// says nothing a caller could act on. Any other failure is the read's own.
    static func dialogReadFailure(_ failure: ToolFailure) -> ToolFailure {
        guard failure.message.hasPrefix("Unknown action") else { return failure }
        return ToolFailure(
            code: "extension_outdated",
            message: "The Safari extension is older than this server and can't read a dialog without arming one. "
                + "Update the MCPSafari app to read with handle_dialog and no action. Until then, a call with "
                + "action returns a captured dialog and otherwise arms that action, so read with the action you armed.",
            retryable: false,
            recoveryAction: "ask_user"
        )
    }

    /// Tabs on a site the extension hasn't confirmed access to are listed,
    /// selected and created like any other and carry `access: "not_granted"` and
    /// an `accessHint`. The JSON carries that for a program; this note is for the
    /// model reading the result, once for a whole listing rather than once per
    /// tab.
    ///
    /// `not_granted` means unconfirmed: the extension learns a site is allowed
    /// only when a call works there, so after a reinstall every allowed site
    /// reads this way until then. The note says what the next call will do
    /// rather than that it will fail, and it is the server's own words, so a
    /// listing from an older extension, whose hint says "not granted", is not
    /// repeated back.
    static func accessNote(for tabs: [[String: AnyCodable]]) -> String? {
        let unconfirmed = tabs.filter { $0["access"]?.stringValue == "not_granted" }.count
        guard unconfirmed > 0 else { return nil }
        let subject = unconfirmed == 1
            ? "One tab is on a site MCPSafari hasn't confirmed access to, so its URL and title are withheld."
            : "\(unconfirmed) tabs are on sites MCPSafari hasn't confirmed access to, so their URLs and titles are withheld."
        return subject
            + " A call on such a tab works if the user has allowed its site, and later listings then describe the tab."
            + " If not, the call fails with permission_required, and the user can allow the site"
            + " from the MCPSafari button in Safari's toolbar."
    }

    /// Which profile a call will land on. An explicit handle names it; otherwise it
    /// is whichever profile the bridge drives right now. Resolved once and reused
    /// for both the routing and the handle, so a tab cannot be created in one
    /// profile and named as if it were in another.
    private func resolveProfileIndex(_ args: [String: Value]) async throws -> Int {
        if let handle = try TabHandle.resolve(args["tabId"]) { return handle.profileIndex }
        if let name = args["profile"]?.stringValue {
            return try await bridge.waitForProfile(named: name, timeout: .seconds(Self.bridgeTimeout(args)))
        }
        if let pin = await bridge.selectedProfileIndex { return pin }
        if await bridge.connectedProfiles().isEmpty {
            try await bridge.waitForConnection(timeout: .seconds(Self.bridgeTimeout(args)))
        }
        guard let selected = await bridge.connectedProfiles().first(where: \.selected) else {
            throw await bridge.noConnectionError()
        }
        return selected.index
    }

    private static func jsonText(_ value: some Encodable) -> String? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(value) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    // MARK: - Tool Handlers

    private func handleStatus(_ args: [String: Value]) async throws -> CallTool.Result {
        let status = await bridge.status()
        let instance = Self.instanceStatus(bridge.instance, client: await bridge.client)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(status)
        var content = [Self.textContent(String(decoding: data, as: UTF8.self))]
        content.append(Self.textContent(Self.jsonText(["instance": AnyCodable(instance)]) ?? "{}"))
        var fields: [String: Value] = [
            "policy": .string(policy.mode.rawValue),
            "backgroundOnly": .bool(policy.backgroundOnly),
            "requireHidden": .bool(policy.requireHidden),
            "confirmAdoption": .bool(policy.confirmAdoption),
            "workspaceResume": .bool(policy.workspace != nil),
            "maintenance": .bool(policy.allowed.contains("reload_extension")),
            "fileAuditConfigured": .bool(policy.auditLog != nil),
            "catalog": .string(policy.catalog.rawValue),
            "readResults": policy.structuredReads ? "structured" : "both",
            "outputContractVersion": policy.outputSchemas ? 1 : .null,
            "status": try Value(encoding: status),
            "instance": try Value(encoding: AnyCodable(instance)),
        ]
        if policy.development {
            fields["development"] = true
            fields["audit"] = true
            let count = Set(policy.origins ?? []).count
            fields["developmentOriginCount"] = .int(count)
            content.append(Self.textContent("Development mode enabled. Owned tabs, allowed origins: \(count), audit logging on."))
        }
        if let apple {
            let state = await apple.status
            fields["apple"] = state
            content.append(Self.textContent(Self.jsonText(["apple": state]) ?? "{}"))
        }
        if args["capabilities"]?.boolValue == true {
            let capabilities = policy.capabilityIndex()
            fields["capabilities"] = .object(capabilities)
            if let json = try? encoder.encode(capabilities) {
                content.append(Self.textContent(String(decoding: json, as: UTF8.self)))
            }
        }
        if let id = args["operationId"]?.stringValue {
            let replies = try? await bridge.broadcast(action: "lookup_receipt", params: ["operationId": AnyCodable(id.uppercased())],
                                                       timeout: 2, waitForConnection: false)
            var receipt: [String: Value] = ["operationId": .string(id), "state": "unknown"]
            for profile in replies ?? [] {
                guard case .answered(let reply) = profile.reply, reply.success,
                      let item = Self.structuredPayload(reply.data).objectValue, item["operationId"] == .string(id.uppercased()),
                      let state = item["state"]?.stringValue, ["returned", "failed"].contains(state) else { continue }
                receipt["state"] = .string(state)
                if let tab = item["tabId"]?.intValue {
                    receipt["tabId"] = .string(TabHandle(profileIndex: profile.index, tabID: tab).description)
                }
                break
            }
            fields["receipt"] = .object(receipt)
            content.append(Self.textContent(Self.jsonText(receipt) ?? "{}"))
        }
        return CallTool.Result(content: content, structuredContent: .object(fields))
    }

    /// Who this server tells Safari it is: its name, the folder it was started in,
    /// and the MCP client behind it.
    static func instanceStatus(_ instance: InstanceIdentity, client: ClientIdentity?) -> [String: AnyCodable] {
        var object: [String: AnyCodable] = [:]
        object["name"] = AnyCodable(instance.name ?? NSNull())
        object["folder"] = AnyCodable(instance.folder ?? NSNull())
        if let client {
            object["client"] = AnyCodable(["name": AnyCodable(client.name), "version": AnyCodable(client.version ?? NSNull())])
        }
        return object
    }

    /// Asks every connected profile for its tabs and returns one merged listing,
    /// each tab named by a handle that says which profile it belongs to. A profile
    /// that fails to answer is named in a second block rather than dropped, so a
    /// short listing is never mistaken for an empty browser.
    private func handleTabsContext() async throws -> CallTool.Result {
        let merged = Self.mergedTabListing(try await bridge.broadcast(action: "tabs_query", params: policy.bridgeOptions))

        guard !merged.tabs.isEmpty || merged.failures.isEmpty else {
            return Self.failureResult(ToolFailure(
                code: "extension_error",
                message: "No Safari profile returned its tabs. \(merged.failures.joined(separator: "; "))",
                retryable: true,
                recoveryAction: "retry"
            ))
        }

        var content = [Self.textContent(Self.jsonText(merged.tabs) ?? "[]")]
        if let note = Self.accessNote(for: merged.tabs.compactMap(\.objectValue)) {
            content.append(Self.textContent(note))
        }
        if !merged.failures.isEmpty {
            content.append(Self.textContent(
                "Tabs are missing from \(merged.failures.count) profile(s): "
                + merged.failures.joined(separator: "; ")
            ))
        }
        var structured: [String: Value] = [
            "tabs": try Value(encoding: merged.tabs),
            "profileFailures": .array(merged.failures.map(Value.string)),
        ]
        // A profile that hasn't found this server yet is missing without a trace,
        // and a short listing that looks complete sends the caller the wrong way.
        if let timeLeft = await bridge.profileDiscoveryTimeLeft() {
            content.append(Self.textContent(Self.profileDiscoveryNote(timeLeft: timeLeft)))
            structured["profileDiscoverySecondsLeft"] = .int(Self.wholeSeconds(timeLeft))
        }
        return CallTool.Result(content: content, structuredContent: .object(structured))
    }

    /// What `tabs_context` says while Safari's profiles may still be finding this server.
    static func profileDiscoveryNote(timeLeft: Duration) -> String {
        "This server started moments ago, and each Safari profile finds a new server on its next "
            + "check, which comes every 15 seconds, so a profile may not be listed yet. If one you "
            + "need is missing, call tabs_context again in \(wholeSeconds(timeLeft)) seconds."
    }

    /// `duration` rounded up to whole seconds, so a wait it names is never too short.
    private static func wholeSeconds(_ duration: Duration) -> Int {
        Int((Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18).rounded(.up))
    }

    /// Flattens what each profile returned into one listing, naming every tab by
    /// its handle. A profile that could not answer is reported rather than
    /// dropped: a short listing that looks complete is worse than a named gap,
    /// because the caller concludes the tab they wanted is closed.
    static func mergedTabListing(
        _ outcomes: [WebSocketBridge.ProfileOutcome]
    ) -> (tabs: [AnyCodable], failures: [String]) {
        var tabs: [AnyCodable] = []
        var failures: [String] = []

        for outcome in outcomes {
            let response: BridgeResponse
            switch outcome.reply {
            case .answered(let answer):
                response = answer
            case .unreachable(let detail):
                failures.append("\(outcome.label): \(detail)")
                continue
            }

            guard response.success else {
                failures.append("\(outcome.label): \(response.error ?? "no reason given")")
                continue
            }
            guard let raw = response.data?.stringValue,
                  let data = raw.data(using: .utf8),
                  let listing = try? JSONDecoder().decode([[String: AnyCodable]].self, from: data)
            else {
                failures.append("\(outcome.label): unreadable tab listing")
                continue
            }
            for var tab in listing {
                if let alias = outcome.alias { tab["profile"] = AnyCodable(alias) }
                if let tabID = tab["id"]?.intValue {
                    tab["id"] = AnyCodable(
                        TabHandle(profileIndex: outcome.index, tabID: tabID).description
                    )
                }
                tabs.append(AnyCodable(tab))
            }
        }

        return (tabs, failures)
    }

    private func handleTabsCreate(_ args: [String: Value]) async throws -> CallTool.Result {
        let profileIndex = try await resolveProfileIndex(args)
        var params = try Self.tabsCreateParams(args)
        params.merge(policy.bridgeOptions) { _, enforced in enforced }
        // The named tab's window is where the new tab opens, so the extension
        // needs the tab as well as the profile it picks.
        if let handle = try TabHandle.resolve(args["tabId"]) { params["tabId"] = AnyCodable(handle.tabID) }
        let response = try await bridge.send(
            action: "tabs_create",
            params: params,
            timeout: Self.bridgeTimeout(args),
            profileIndex: profileIndex,
            endBy: Self.numberValue(args["_batchDeadline"])
        )
        // A batch can send scripts or close the tab next. Never bind to an
        // echoed opener, untrusted profile-qualified string or stale worker.
        if args["_batchDeadline"] != nil && response.success {
            let reply = Self.structuredPayload(response.data).objectValue
            guard case let .int(id) = reply?["id"], (0...9_007_199_254_740_991).contains(id),
                  id != params["tabId"]?.intValue, params["newWindow"] == nil || reply?["newWindow"] == true else {
                throw ToolFailure(code: "outcome_unverified", message: "Could not verify the created tab. Inspect tabs_context.",
                                  retryable: false, recoveryAction: "call_tabs_context")
            }
        }
        return tabResult(response, profileIndex: profileIndex, newWindowRequested: params["newWindow"] != nil,
                         inactiveRequested: params["background"] != nil)
    }

    private func handleCloseTab(_ args: [String: Value]) async throws -> CallTool.Result {
        let handle = try Self.requiredTabHandle(args, tool: "close_tab")
        let response = try await send("tabs_close", args)
        guard response.success else { return textResult(response, as: "tab") }
        // The extension's confirmation names the tab by its own number, which is
        // ambiguous across profiles; the server knows the handle the caller used.
        return CallTool.Result(
            content: [Self.textContent("Closed tab \(handle)")],
            structuredContent: .object(["tab": .object([
                "id": .string(handle.description), "closed": .bool(true),
            ])])
        )
    }

    private func adoptionTarget(_ handle: TabHandle, bringToFront: Bool) async throws -> AdoptionApproval {
        let listing = try await bridge.send(action: "tabs_query", params: policy.bridgeOptions,
                                            timeout: 5, profileIndex: handle.profileIndex)
        guard listing.success else { throw AdoptionApproval.denied }
        return try AdoptionApproval(handle: handle, listing: listing.data?.stringValue, bringToFront: bringToFront)
    }

    private func handleSelectTab(_ args: [String: Value]) async throws -> CallTool.Result {
        let handle = try Self.requiredTabHandle(args, tool: "select_tab")
        let params = try Self.selectTabParams(args)
        if policy.confirmAdoption && params["adopt"]?.boolValue == true {
            let foreground = params["bringToFront"]?.boolValue != false
            let approval = try await adoptionTarget(handle, bringToFront: foreground)
            try await approval.requireConsent(recheck: {
                try await self.adoptionTarget(handle, bringToFront: foreground)
            })
        }
        let popup = args["newTab"] == true
        let timeout = Self.bridgeTimeout(args, default: (Self.numberValue(args["timeout"]) ?? 10) + 5)
        let response = try await send(popup ? "select_popup" : "select_tab", args, params: params,
                                      timeout: popup ? timeout : nil)
        guard response.success else { return textResult(response, as: "tab") }
        if popup || args["_batchDeadline"] != nil {
            let reply = Self.structuredPayload(response.data).objectValue
            guard case let .int(id) = reply?["id"], (0...9_007_199_254_740_991).contains(id), reply?["selected"] == true,
                  popup ? (id != handle.tabID && reply?["openerVerified"] == true) : id == handle.tabID else {
                throw ToolFailure(code: "outcome_unverified", message: "Could not verify the tab selection. Inspect tabs_context.",
                                  retryable: false, recoveryAction: "call_tabs_context")
            }
        }
        // Pinning the tab pins its profile too, so later calls that name no tab
        // stay in the browser window the caller just chose.
        try await bridge.selectProfile(atIndex: handle.profileIndex)
        return tabResult(response, profileIndex: handle.profileIndex)
    }

    private func handleNavigate(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("navigate", args, params: try Self.navigateParams(args))
        return await resultAfterAction(response, args)
    }

    private func handleReadPage(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("read_page", args, params: try Self.readPageParams(args))
        let format = args["format"]?.stringValue ?? "text"
        if response.success, args["toFile"] == true, let root = policy.artifactRoot {
            return try Self.exportRead(response, key: "page", root: root, plain: ["text", "html"].contains(format))
        }
        return textResult(response, as: "page", decoding: ["text", "html"].contains(format) ? .text : .containers)
    }

    private func handleSnapshot(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("snapshot", args, params: try Self.snapshotParams(args))
        if response.success, args["toFile"] == true, let root = policy.artifactRoot {
            return try Self.exportRead(response, key: "snapshot", root: root, plain: false)
        }
        return textResult(response, as: "snapshot")
    }

    private func handleFind(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("find", args, params: try Self.findParams(args))
        return findResult(response)
    }

    /// Sends the caller's local files to the page a chunk at a time, then runs the
    /// interaction with them attached.
    ///
    /// The content script of the frame holding the target keeps the files until
    /// the action: `stage_files` finds the target and opens a transfer there,
    /// each `file_chunk` adds to it, and `upload_file` or `drop_file` builds the
    /// files from what arrived. The chunks stay in the content script's isolated
    /// world, so the page sees nothing until it is handed the finished files.
    private func handleFileAction(_ action: String, _ args: [String: Value]) async throws -> CallTool.Result {
        let inputs = try Self.fileAttachmentInputs(args)
        let files: [OpenedFile]
        do {
            files = try FileAttachmentLoader.open(paths: inputs.paths, mimeTypeOverride: inputs.mimeType)
        } catch let error as FileAttachmentError {
            throw ToolInputError(error.description)
        }
        defer { FileAttachmentLoader.close(files) }

        var stageParams = interactionParams(args, skipKeys: Self.fileInputKeys)
        let automatic = action == "upload_file" && args["nativePicker"] == true
        if automatic {
            try Self.ensureNativeInputReady()
            try UserActivity.ensureIdle()
            try PickerFile(path: inputs.paths[0], file: files[0]).verify()
        }
        let picker = action == "upload_file" && args["userPicker"] == true
        let checked = action == "upload_file" && (args["previewSelector"]?.stringValue != nil || args["verifyPreview"]?.boolValue == true)
        let delivery: String
        if automatic { delivery = "picker_arm" }
        else if picker { delivery = "upload_picker" }
        else if checked { delivery = "upload_checked" }
        else if action == "drop_file", args["paste"] == true { delivery = "paste_file" }
        else { delivery = action }
        stageParams["intent"] = AnyCodable(delivery)
        if automatic || picker || delivery == "paste_file", args["selector"]?.stringValue != nil {
            stageParams["frameId"] = AnyCodable(0)
        }
        stageParams["files"] = AnyCodable(files.map { file in
            AnyCodable([
                "name": AnyCodable(file.name),
                "type": AnyCodable(file.mimeType),
                "size": AnyCodable(file.size),
            ] as [String: AnyCodable])
        })
        let staged = try await send("stage_files", args, params: stageParams)
        guard staged.success else { return Self.failureResult(staged.toolFailure) }
        guard let transfer = Self.stagedTransfer(staged) else {
            return Self.failureResult(ToolFailure(
                code: "extension_error",
                message: "The Safari extension did not say where it is keeping the files.",
                retryable: false,
                recoveryAction: "inspect_error"
            ))
        }
        // Every chunk, and the action, go to the tab the target was found in.
        let args = Self.pinned(args, to: staged)

        do {
            for (index, file) in files.enumerated() {
                var offset = 0
                while offset < file.size {
                    let bytes: Data
                    do {
                        bytes = try FileAttachmentLoader.chunk(of: file, at: offset)
                    } catch let error as FileAttachmentError {
                        throw ToolInputError(error.description)
                    }
                    let sent = try await send("file_chunk", args, params: [
                        "transfer": transfer,
                        "file": AnyCodable(index),
                        "offset": AnyCodable(offset),
                        "data": AnyCodable(bytes.base64EncodedString()),
                    ])
                    guard sent.success else {
                        await discardStagedFiles(transfer, args)
                        return Self.failureResult(sent.toolFailure)
                    }
                    offset += bytes.count
                }
                // Before the page is handed anything, so a file that changed
                // while it was read is let go rather than delivered.
                do {
                    try FileAttachmentLoader.confirmUnchanged(file)
                } catch let error as FileAttachmentError {
                    throw ToolInputError(error.description)
                }
            }
            if automatic {
                let file = PickerFile(path: inputs.paths[0], file: files[0])
                let handle = try Self.requiredTabHandle(args, tool: "upload_file")
                guard Self.resolvedHandle(of: staged) == handle else { throw Self.pickerUnavailable }
                return try await NativeInputLock.withLock(timeout: 5) {
                    try await performPicker(args, handle: handle, transfer: transfer, file: file)
                }
            }
            var deliveryParams = ["transfer": transfer]
            if checked || picker {
                let deadline = Date().timeIntervalSince1970 + min(picker ? 45 : 5, Self.batchRemaining(args))
                deliveryParams["actionDeadlineMs"] = AnyCodable(deadline * 1000)
            }
            let result = try await handleInteraction(
                delivery,
                args,
                extraParams: deliveryParams,
                skipKeys: Self.fileInputKeys
            )
            // The action takes the files whether it succeeds or not; this lets go
            // of them if it never reached the content script.
            if result.isError == true { await discardStagedFiles(transfer, args) }
            return result
        } catch {
            await discardStagedFiles(transfer, args)
            throw error
        }
    }

    private func performPicker(_ args: [String: Value], handle: TabHandle,
                               transfer: AnyCodable, file: PickerFile) async throws -> CallTool.Result {
        try Self.ensureNativeInputReady()
        try UserActivity.ensureIdle()
        try file.verify()
        let started = ContinuousClock.now
        let probe: [String: AnyCodable] = ["transfer": transfer, "nativePicker": AnyCodable(true)]
        var arm = interactionParams(args, skipKeys: Self.fileInputKeys)
        arm["transfer"] = transfer
        arm["actionDeadlineMs"] = AnyCodable((Date().timeIntervalSince1970 + 45) * 1000)
        let reply = try await send("picker_arm", args, params: arm, timeout: 2)
        guard reply.success, Self.resolvedHandle(of: reply) == handle,
              let raw = reply.data?.stringValue,
              let target = Self.directAXTarget(raw, editing: false, filePicker: true) else { throw Self.pickerUnavailable }
        let window = try PickerWindow(target: target, file: file)
        guard started.duration(to: .now) < .seconds(2) else { throw Self.pickerUnavailable }
        // After the first press any failure may follow a completed user action.
        // Never report a retryable bridge error or try another delivery path.
        do {
            _ = try await Self.performDirectAX(raw, edit: nil, deadline: nil, filePicker: true)
            try await window.choose {
                let status = try await send("picker_status", args, params: probe, timeout: 2)
                guard Self.pickerReply(status, tab: handle, completed: false) else { throw Self.pickerUnconfirmed }
            }
            let result = try await send("picker_result", args, params: probe, timeout: 45)
            guard Self.pickerReply(result, tab: handle, completed: true) else { throw Self.pickerUnconfirmed }
            return await resultAfterAction(result, args)
        } catch {
            throw Self.pickerUnconfirmed
        }
    }

    nonisolated static func pickerReply(_ response: BridgeResponse, tab: TabHandle, completed: Bool) -> Bool {
        guard response.success, resolvedHandle(of: response) == tab, let raw = response.data?.stringValue,
              let data = try? JSONDecoder().decode([String:AnyCodable].self, from: Data(raw.utf8)) else { return false }
        return completed ? data["pickerVerified"]?.boolValue == true && data["files"]?.intValue == 1
            : data["opened"]?.boolValue == true
    }

    /// The transfer `stage_files` opened: its id and the frame that holds it.
    static func stagedTransfer(_ response: BridgeResponse) -> AnyCodable? {
        guard let raw = response.data?.stringValue,
              let data = raw.data(using: .utf8),
              let reply = try? JSONDecoder().decode([String: AnyCodable].self, from: data),
              let id = reply["transferId"]?.stringValue,
              let frameId = reply["frameId"]?.intValue
        else { return nil }
        return AnyCodable(["id": AnyCodable(id), "frameId": AnyCodable(frameId)] as [String: AnyCodable])
    }

    /// Best effort: the content script also lets go of a transfer nothing has
    /// added to for a minute, and a page that navigated has dropped it already.
    private func discardStagedFiles(_ transfer: AnyCodable, _ args: [String: Value]) async {
        _ = try? await send("discard_files", args, params: ["transfer": transfer])
    }

    /// Unified handler for interaction tools: click, type_text, hover, scroll, press_key, select_option, drag.
    /// Forwards all params to the extension and optionally appends a snapshot.
    private func handleInteraction(
        _ action: String,
        _ args: [String: Value],
        extraParams: [String: AnyCodable] = [:],
        skipKeys: Set<String> = []
    ) async throws -> CallTool.Result {
        var params = interactionParams(args, skipKeys: skipKeys)
        let wantSnapshot = args["includeSnapshot"]?.boolValue == true

        // Server-supplied params win over forwarded caller args.
        params.merge(extraParams) { _, supplied in supplied }

        let traceSession = try await startTraceIfNeeded(args)
        // The action goes to the tab the trace is on, not to whichever is selected
        // by the time it is sent.
        let args = traceSession?.pinning(args) ?? args
        // Only the action's own request: once it has answered, `resultAfterAction`
        // stops the trace however the rest goes.
        let response: BridgeResponse
        do {
            response = try await send(action, args, params: params, timeout: action == "upload_picker" ? 50 : nil)
        } catch {
            if let traceSession {
                _ = try? await stopTraceResponse(traceSession, args, waitForDuration: false)
            }
            throw error
        }
        return await resultAfterAction(response, args, wantSnapshot: wantSnapshot, traceSession: traceSession)
    }

    /// Forwards the caller's arguments to the extension verbatim, minus the ones
    /// the server handles itself. `tabId` is one of those: it arrives as a handle
    /// the extension cannot read, and `send` puts the numeric id back.
    private func interactionParams(_ args: [String: Value], skipKeys: Set<String> = []) -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        for (key, value) in args {
            if key == "includeSnapshot" || key == "tabId" || Self.actionControlKeys.contains(key) { continue }
            if skipKeys.contains(key) { continue }
            if let s = value.stringValue { params[key] = AnyCodable(s) }
            else if let i = value.intValue { params[key] = AnyCodable(i) }
            else if let d = value.doubleValue { params[key] = AnyCodable(d) }
            else if let b = value.boolValue { params[key] = AnyCodable(b) }
        }
        return params
    }

    /// A call with `action` arms, as `handle_dialog`, which every extension arms
    /// with. One without only reads, and goes as `read_dialog`: an extension
    /// older than reading without arming takes a `handle_dialog` that finds
    /// nothing captured as an order to arm, and dismiss when no action is given,
    /// so a read sent that way would arm. That extension refuses `read_dialog`
    /// instead (`dialogReadFailure`).
    private func handleDialog(_ args: [String: Value]) async throws -> CallTool.Result {
        if try Self.optionalString("action", in: args) != nil {
            return try await handleInteraction("handle_dialog", args)
        }
        let response = try await send("read_dialog", args)
        guard response.success else {
            return Self.failureResult(Self.dialogReadFailure(response.toolFailure))
        }
        return await resultAfterAction(response, args)
    }

    private func handleTypeText(_ args: [String: Value]) async throws -> CallTool.Result {
        if let native = args["native"], native.boolValue == nil {
            throw ToolInputError("native must be a boolean")
        }
        if args["editor"]?.stringValue != nil {
            // An older extension must reject a model edit as unknown, never
            // reinterpret it as ordinary typing into a similarly named field.
            let deadline = Date().timeIntervalSince1970 + min(10, Self.batchRemaining(args))
            // An older extension must also refuse an assertion it cannot
            // enforce, so a mismatched model never lets the next step run.
            let comparison = args["strict"]?.boolValue == true ? "assert_editor" : "verify_editor"
            let action = args["verifyOnly"]?.boolValue == true ? comparison : "replace_editor"
            return try await handleInteraction(action, args, extraParams: ["editDeadlineMs": AnyCodable(deadline * 1000)])
        }
        if args["perKey"]?.boolValue == true {
            let deadline = Date().timeIntervalSince1970 + min(8, Self.batchRemaining(args))
            return try await handleInteraction("type_keys", args, extraParams:["actionDeadlineMs": AnyCodable(deadline * 1000)])
        }
        guard args["native"]?.boolValue == true else {
            return try await handleInteraction("type_text", args)
        }
        return try await handleNativeTypeText(args)
    }

    private func handleNativeTypeText(_ args: [String: Value]) async throws -> CallTool.Result {
        if args["axSetValue"]?.boolValue == true {
            let edit = try AXTextEdit(args)
            return try await runNativeAction("native_ax_text", args, edit: edit) { preparation in
                try await Self.performDirectAX(preparation.data?.stringValue, edit: edit, deadline: Self.numberValue(args["_batchDeadline"]))
            }
        }
        let input = try Self.nativeInputPlan(args)
        return try await runNativeAction("native_type_text", args) { _ in
            try await Self.typeNativeText(input, deadline: Self.numberValue(args["_batchDeadline"]))
        }
    }

    // MARK: - Native key combos (press_key native=true)

    private func nativeRequested(_ args: [String: Value]) throws -> Bool {
        if let native = args["native"], native.boolValue == nil {
            throw ToolInputError("native must be a boolean")
        }
        return args["native"]?.boolValue == true
    }

    // Shared flow for native input tools: permission, trace, bridge
    // preparation, then the CGEvent posting supplied by the caller.
    //
    // Preparation and posting are one unit. The extension focuses the tab or
    // element during preparation, and the events are only right while that focus
    // holds. Inside this process the call already holds the focus lock, so no
    // parallel call can focus something else in between; across processes, the
    // native input lock does the same for the other servers sharing the keyboard.
    private func runNativeAction(
        _ action: String,
        _ args: [String: Value],
        edit: AXTextEdit? = nil,
        perform: (BridgeResponse) async throws -> String
    ) async throws -> CallTool.Result {
        // Before the trace starts and before the extension is asked to focus
        // anything: neither is worth doing for input that will be refused.
        let direct = action == "native_ax_press" || edit != nil
        if direct {
            try Self.ensureDirectAXReady(editing: edit != nil)
        } else {
            try Self.ensureNativeInputReady()
        }
        let traceSession = try await startTraceIfNeeded(args)
        let args = traceSession?.pinning(args) ?? args
        // Up to the end of the posting; from there `resultAfterAction` stops the
        // trace however the rest goes.
        let prepared: (BridgeResponse, String?)
        do {
            try await waitForSafari(args)
            prepared = try await NativeInputLock.withLock(
                timeout: Self.bridgeTimeout(args)
            ) { () -> (BridgeResponse, String?) in
                // Inside the lock, so another server's typing has finished and
                // been recorded, and before anything is focused or raised.
                try UserActivity.ensureIdle()
                if direct {
                    // Never enter focus recovery for a direct Accessibility action.
                    let handle = try Self.requiredTabHandle(args, tool: edit == nil ? "click" : "type_text")
                    let started = ContinuousClock.now
                    let params = edit?.measurement(after: false) ?? interactionParams(args)
                    let preparation = try await send(action, args, params: params, timeout: min(2, Self.bridgeTimeout(args)))
                    guard preparation.success else { return (preparation, nil) }
                    guard Self.resolvedHandle(of: preparation) == handle, started.duration(to: .now) < .seconds(2) else {
                        throw Self.directAXUnavailable(editing: edit != nil)
                    }
                    let message = try await perform(preparation)
                    if let edit {
                        // The write may already have happened. Failure of any
                        // observation must not turn into a retryable transport error.
                        guard let confirmation = try? await send(
                            action, args, params: edit.measurement(after: true), timeout: min(2, Self.bridgeTimeout(args))
                        ), confirmation.success, Self.resolvedHandle(of: confirmation) == handle,
                            let target = Self.directAXTarget(preparation.data?.stringValue, editing: true),
                            Self.directAXTarget(confirmation.data?.stringValue, editing: true) == target else {
                            throw Self.unverifiedAXEdit()
                        }
                    }
                    return (preparation, message)
                }
                let preparation = try await Self.prepareNativeInput(
                    pointer: action == "native_pointer",
                    pageFocus: .live
                ) { windowVerified in
                    var params = interactionParams(args)
                    if windowVerified { params["windowVerified"] = AnyCodable(true) }
                    return try await send(action, args, params: params)
                }
                guard preparation.success else { return (preparation, nil) }
                try UserActivity.ensureIdle()
                // Recorded however the posting ends, since some events may be out.
                defer { UserActivity.recordOwnInput() }
                return (preparation, try await perform(preparation))
            }
        } catch {
            if let traceSession {
                _ = try? await stopTraceResponse(traceSession, args, waitForDuration: false)
            }
            throw error
        }
        let (preparation, delivered) = prepared
        guard let message = delivered else {
            return await resultAfterAction(preparation, args, traceSession: traceSession)
        }

        let response = BridgeResponse(
            id: preparation.id,
            success: true,
            data: AnyCodable(message),
            error: nil,
            errorCode: nil,
            retryable: nil,
            recoveryAction: nil,
            resolvedTabId: preparation.resolvedTabId,
            profileIndex: preparation.profileIndex
        )
        return await resultAfterAction(response, args, traceSession: traceSession)
    }

    private func handlePressKey(_ args: [String: Value]) async throws -> CallTool.Result {
        if args["axSetValue"] == true {
            let edit = try AXTextEdit(keyPress: args)
            return try await runNativeAction("native_ax_text", args, edit: edit) { preparation in
                try await Self.performDirectAX(preparation.data?.stringValue, edit: edit, deadline: Self.numberValue(args["_batchDeadline"]))
            }
        }
        guard try nativeRequested(args) else {
            return try await handleInteraction("press_key", args)
        }
        let combo = try Self.nativeKeyCombo(Self.requiredKey(args))
        return try await runNativeAction("native_press_key", args) { _ in
            try await Self.pressNativeKey(combo, deadline: Self.numberValue(args["_batchDeadline"]))
        }
    }

    // MARK: - Native pointer (click, hover, drag native=true)

    private func handleClick(_ args: [String: Value]) async throws -> CallTool.Result {
        guard try nativeRequested(args) else {
            return try await handleInteraction(args["contextClick"]?.boolValue == true ? "context_click" : "click", args)
        }
        if args["axPress"]?.boolValue == true {
            return try await runNativeAction("native_ax_press", args) { preparation in
                try await Self.performDirectAX(preparation.data?.stringValue, edit: nil,
                    deadline: Self.numberValue(args["_batchDeadline"]), requestedPoint: AXPressPoint.requested(args))
            }
        }
        let clickCount = args["doubleClick"]?.boolValue == true ? 2 : 1
        return try await runNativeAction("native_pointer", args) { preparation in
            let targets = try await Self.placedPointerTargets(preparation)
            return try await Self.clickNativePointer(
                at: targets.from, clickCount: clickCount, deadline: Self.numberValue(args["_batchDeadline"]),
                agentWindow: targets.window
            )
        }
    }

    /// The extension's pointer points placed on screen through Accessibility.
    private static func placedPointerTargets(_ preparation: BridgeResponse) async throws -> PlacedPointerTargets {
        try await placedPointerTargets(nativePointerTargets(from: preparation.data), pageFocus: .live)
    }

    private func handleHover(_ args: [String: Value]) async throws -> CallTool.Result {
        guard try nativeRequested(args) else {
            return try await handleInteraction("hover", args)
        }
        return try await runNativeAction("native_pointer", args) { preparation in
            let targets = try await Self.placedPointerTargets(preparation)
            _ = try await Self.moveNativePointer(
                to: targets.from, deadline: Self.numberValue(args["_batchDeadline"]), agentWindow: targets.window
            )
            return "Hovered with native input; pointer at (\(Int(targets.from.x)), \(Int(targets.from.y)))"
        }
    }

    private func handleDrag(_ args: [String: Value]) async throws -> CallTool.Result {
        guard try nativeRequested(args) else {
            let coordinates = Self.numberValue(args["fromX"]) != nil || Self.numberValue(args["toX"]) != nil
            return try await handleInteraction(coordinates ? "drag_points" : "drag", args)
        }
        return try await runNativeAction("native_pointer", args) { preparation in
            let targets = try await Self.placedPointerTargets(preparation)
            guard let to = targets.to else {
                throw ToolInputError("drag requires toUid or toSelector")
            }
            return try await Self.dragNativePointer(
                from: targets.from, to: to, deadline: Self.numberValue(args["_batchDeadline"]), agentWindow: targets.window
            )
        }
    }

    private func handleFormInput(_ args: [String: Value]) async throws -> CallTool.Result {
        let submit = args["submit"]?.boolValue == true
        var extra = ["fields": AnyCodable(try Self.formInputFields(args))]
        if submit {
            let deadline = Date().timeIntervalSince1970 + min(8, Self.batchRemaining(args))
            extra["actionDeadlineMs"] = AnyCodable(deadline * 1000)
            extra["strict"] = true
        }
        return try await handleInteraction(submit ? "form_submit" : "form_input", args, extraParams: extra, skipKeys: ["fields"])
    }

    private func handleScreenshot(_ args: [String: Value]) async throws -> CallTool.Result {
        var params: [String: AnyCodable] = [:]
        if let uid = args["uid"]?.stringValue { params["uid"] = AnyCodable(uid) }
        if let selector = args["selector"]?.stringValue { params["selector"] = AnyCodable(selector) }
        // Validated before the bridge call (see `preflight`): a targeted capture
        // scrolls the page, and a refused destination should not have cost that.
        let format = try Self.captureFormat(args)
        let padding = try Self.capturePadding(args)
        let scale = try Self.captureScale(args)
        let fullPage = args["fullPage"]?.boolValue == true
        if fullPage { params["fullPage"] = AnyCodable(true) }
        let dom = args["renderDOM"] == true
        let response = try await send(dom ? "render_dom" : "screenshot", args, params: params)

        guard response.success, let raw = response.data?.stringValue else {
            if response.success && fullPage { throw FullPageCapture.incomplete("Missing screenshot response.") }
            return textResult(response, as: "screenshot")
        }

        var captureDetails: [String: AnyCodable]
        var png: Data
        var note: String?
        var sourceSize: CGSize?
        if fullPage && !dom {
            (png, captureDetails, note) = try await FullPageCapture.renderReply(raw, scale: scale)
            try Task.checkCancellation()
        } else {
            // Older extensions send a bare base64 PNG.
            let capture = Self.decodeCapture(raw)
            let imageData = capture?["image"]?.stringValue ?? raw
            if let failure = Self.captureFailure(imageData) { return Self.failureResult(failure) }
            note = dom ? "DOM reconstruction. Frames, video and some styles or images may be missing." : capture.flatMap(Self.captureNote)
            png = Data(base64Encoded: imageData) ?? Data()
            let clip = dom ? nil : try Self.captureClip(args, capture: capture, padding: padding)
            if clip != nil || scale < 1 {
                let rendered = try Self.renderCapture(png, clip: clip, scale: scale)
                sourceSize = rendered.clip.size
                png = rendered.png
                note = [note, Self.renderNote(rendered, args: args, capture: capture, scale: scale)]
                    .compactMap { $0 }
                    .joined(separator: " ")
            }
            captureDetails = capture ?? [:]
            captureDetails.removeValue(forKey: "image")
        }
        let bytes: Data
        if format == .pdf {
            let pdf = try await VisualPDF.render(png, capture: captureDetails, scale: scale, sourceSize: sourceSize)
            try Task.checkCancellation()
            bytes = pdf.data
            captureDetails["pixelWidth"] = AnyCodable(pdf.pixelWidth)
            captureDetails["pixelHeight"] = AnyCodable(pdf.pixelHeight)
            captureDetails["pageWidthPoints"] = AnyCodable(pdf.pageWidth)
            captureDetails["pageHeightPoints"] = AnyCodable(pdf.pageHeight)
            note = [note, pdf.note].compactMap { $0 }.joined(separator: " ")
        } else { bytes = png }
        captureDetails["mimeType"] = AnyCodable(format == .pdf ? "application/pdf" : "image/png")
        captureDetails["byteCount"] = AnyCodable(bytes.count)
        captureDetails["scale"] = AnyCodable(scale)
        if let note { captureDetails["note"] = AnyCodable(note) }

        if let path = try Self.optionalString("filePath", in: args) {
            let url: URL
            do {
                url = try Self.writeCapture(bytes, to: path, format: format)
            } catch {
                return Self.failureResult(ToolFailure(
                    code: "invalid_input",
                    message: "\(error)",
                    retryable: false,
                    recoveryAction: "fix_input"
                ))
            }
            let text = ["Saved \(format.rawValue.uppercased()) to \(url.path) (\(bytes.count) bytes).", note]
                .compactMap { $0 }
                .joined(separator: "\n")
            captureDetails["filePath"] = AnyCodable(url.path)
            return CallTool.Result(
                content: [Self.textContent(text)],
                structuredContent: .object(["screenshot": try Value(encoding: captureDetails)])
            )
        }

        if fullPage && png.count > 8 * 1024 * 1024 {
            throw FullPageCapture.incomplete("PNG exceeds 8 MiB inline. Use filePath or a smaller scale.")
        }
        var content: [Tool.Content] = [
            Self.imageContent(png, mimeType: "image/png"),
        ]
        if let note {
            content.append(Self.textContent(note))
        }
        return CallTool.Result(content: content, structuredContent: .object(["screenshot": try Value(encoding: captureDetails)]))
    }

    private func handleJavaScript(_ args: [String: Value]) async throws -> CallTool.Result {
        var params = try Self.javaScriptParams(args)
        params["typedReply"] = AnyCodable(true)
        if policy.development { DeveloperTools.applyDeadline(args, to: &params) }
        // An older extension must reject this call instead of using its legacy evaluator.
        let response = try await send(policy.development ? "dev_javascript" : "javascript_tool", args, params: params)
        if args["_batchDeadline"] != nil, (response.data?.stringValue?.utf8.count ?? 0) > 65536 {
            throw ToolFailure(code: "batch_result_too_large", message: "JavaScript was dispatched. Its result exceeded 65536 bytes.",
                              retryable: false, recoveryAction: "inspect_batch_result")
        }
        guard response.success, var reply = Self.structuredPayload(response.data).objectValue,
              let value = reply.removeValue(forKey: "value"), reply["world"] != nil, reply["kind"] != nil else {
            return textResult(response, as: "result", decoding: .json)
        }
        reply["result"] = value
        var text = reply["kind"] == "undefined" ? "undefined" : Self.jsonText(value) ?? "null"
        if let warning = reply["warning"]?.stringValue { text += "\n\n[" + warning + "]" }
        return CallTool.Result(content: [Self.textContent(text)], structuredContent: .object(reply), isError: false)
    }

    private func handleReadConsole(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("read_console", args, params: try Self.readConsoleParams(args))
        return textResult(response, as: "messages")
    }

    private func handleReadNetwork(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await send("read_network", args, params: try Self.readNetworkParams(args))
        if response.success, let seconds = try Self.optionalInt("headerSeconds", in: args) {
            let page = Self.structuredPayload(response.data).objectValue
            guard page?["headerSeconds"]?.intValue == seconds, page?["cursor"]?.stringValue != nil,
                  page?["requests"]?.arrayValue?.isEmpty == true else {
                return Self.failureResult(ToolFailure(code: "outcome_unverified",
                    message: "Header capture was not confirmed. Check the extension version and reload the page.",
                    retryable: false, recoveryAction: "inspect_error"))
            }
        }
        if response.success, let id = args["requestId"]?.stringValue {
            guard let rows = Self.structuredPayload(response.data).objectValue?["requests"]?.arrayValue,
                  rows.count == 1, rows[0].objectValue?["cursor"]?.stringValue == id else {
                return Self.failureResult(ToolFailure(code: "network_cursor_lost",
                    message: "That request is no longer available. Read a new checkpoint in the same tab and document.",
                    retryable: false, recoveryAction: "inspect_error"))
            }
            let details: [String:Value] = ["requests":.array(rows), "requestId":.string(id), "source":"page"]
            return CallTool.Result(content: [Self.textContent(Self.jsonText(details) ?? "{}")],
                                   structuredContent: .object(details), isError: false)
        }
        if response.success, args["after"]?.stringValue != nil, let page = Self.structuredPayload(response.data).objectValue,
           page["requests"]?.arrayValue != nil, page["cursor"]?.stringValue != nil {
            return CallTool.Result(content: [Self.textContent(responseText(response))], structuredContent: .object(page), isError: false)
        }
        return textResult(response, as: "requests")
    }

    private func handleResizeWindow(_ args: [String: Value]) async throws -> CallTool.Result {
        let params = try Self.resizeWindowParams(args)
        let action = params["measureInsets"]?.boolValue == true ? "measure_insets"
            : params["restore"]?.boolValue == true ? "restore_window" : "resize_window"
        let response = try await send(action, args, params: params)
        if response.success, let width = params["viewportWidth"]?.intValue, let height = params["viewportHeight"]?.intValue {
            // An older extension can acknowledge the resize without measuring it.
            let reply = Self.structuredPayload(response.data).objectValue
            guard let viewport = reply?["viewport"]?.objectValue,
                  let actualWidth = viewport["width"]?.intValue, actualWidth > 0,
                  let actualHeight = viewport["height"]?.intValue, actualHeight > 0,
                  let matched = reply?["matched"]?.boolValue,
                  matched == (actualWidth == width && actualHeight == height),
                  reply?["partial"]?.boolValue == !matched else {
                return Self.failureResult(ToolFailure(code: "viewport_unavailable",
                    message: "Safari did not confirm the viewport size. Inspect the window and check the extension version.",
                    retryable: false, recoveryAction: "inspect_error"))
            }
        }
        return textResult(response, as: "window")
    }

    /// Acts on a profile, not a tab: `tabId` only names which profile, as it does
    /// for `tabs_create`, and is not sent.
    private func handleClearCookies(_ args: [String: Value]) async throws -> CallTool.Result {
        let response = try await bridge.send(
            action: "clear_cookies",
            params: try Self.clearCookiesParams(args),
            timeout: Self.bridgeTimeout(args),
            profileIndex: try await resolveProfileIndex(args),
            endBy: Self.numberValue(args["_batchDeadline"])
        )
        if response.success, args["target"] != nil || args["host"] != nil {
            let single = args["target"] != nil
            let marker = single ? "exact" : (args["host"]?.objectValue?["pageRoot"] == true ? "pageRoot" : "hostOnly")
            let maximum = single ? 1 : 32
            guard let reply = Self.structuredPayload(response.data).objectValue, reply.count == 2,
                  reply[marker] == .bool(true), case let .int(count)? = reply["removed"], (0...maximum).contains(count) else {
                return Self.failureResult(ToolFailure(code: "outcome_unverified",
                    message: "Safari did not verify the requested cookie deletion. Check the site before retrying.",
                    retryable: false, recoveryAction: "inspect_error"))
            }
            return CallTool.Result(content: [Self.textContent(#"{"\#(marker)":true,"removed":\#(count)}"#)],
                                   structuredContent: .object(["cookies": .object(reply)]))
        }
        return textResult(response, as: "cookies")
    }

    private func handleRunSteps(_ args: [String: Value], plan: RunStepsPlan, deadline: Double) async throws -> CallTool.Result {
        var batchArgs = args
        batchArgs["_batchDeadline"] = .double(deadline)
        let traceSession = try await startTraceIfNeeded(batchArgs)
        let pin = BatchTabPin()
        // A trace lives on the tab it started on, and that is the batch's tab: the
        // steps that name none act there, and the trace and the final snapshot are
        // read from there. Left to the first step's response, a first step on some
        // other tab would have made that the batch's tab and stopped the trace on a
        // tab that has none.
        if let tab = traceSession?.tab {
            pin.recordFirst(tab)
            batchArgs = traceSession?.pinning(batchArgs) ?? batchArgs
        }
        var results: [Value] = []
        var content: [Tool.Content] = []
        var verifiedTabs: [Int: Value] = [:]
        var createdTabs = Set<String>()

        for (index, step) in plan.steps.enumerated() {
            guard Self.batchRemaining(batchArgs) > 0 else {
                return await runStepsFailure(
                    ToolFailure(
                        code: "batch_timeout",
                        message: "run_steps reached its \(plan.timeout)-second deadline before step \(index)",
                        retryable: false,
                        recoveryAction: "inspect_batch_result"
                    ),
                    failedStep: index,
                    completedSteps: index,
                    results: results,
                    content: content,
                    traceSession: traceSession,
                    args: batchArgs
                )
            }

            var stepArguments = step.arguments
            if ["type_text", "form_input"].contains(step.tool), stepArguments["native"]?.boolValue != true,
               stepArguments["strict"]?.boolValue == nil {
                stepArguments["strict"] = .bool(true)
            }
            stepArguments["_batchDeadline"] = batchArgs["_batchDeadline"]
            // A step reference is exact. An absent or malformed result
            // must never redirect a script or mutation to a selected tab.
            if let source = step.tabFrom {
                guard let tab = verifiedTabs[source] else {
                    return await runStepsFailure(ToolFailure(code: "outcome_unverified",
                        message: "Step \(source) did not confirm a tab. No action was sent for step \(index).",
                        retryable: false, recoveryAction: "inspect_batch_result"),
                        failedStep: index, completedSteps: index, results: results, content: content,
                        traceSession: traceSession, args: batchArgs)
                }
                stepArguments["tabId"] = tab
            } else if stepArguments["tabId"] == nil {
                stepArguments["tabId"] = pin.handle.map { .string($0.description) }
            }
            var result = await Self.$batchPin.withValue(pin) {
                await dispatch(tool: step.tool, arguments: stepArguments)
            }
            if (step.changesTarget || step.observesPopup) && result.isError != true {
                let payload = result.structuredContent?.objectValue
                let handle = step.changesTarget ? payload?["tab"]?.objectValue?["id"]
                    : payload?["observation"]?.objectValue?["tabId"]
                if let handle, let tab = try? TabHandle.resolve(handle),
                   step.tool != "tabs_create" || createdTabs.insert(tab.description).inserted {
                    verifiedTabs[index] = handle
                    if step.changesTarget { batchArgs["tabId"] = handle }
                } else {
                    result = Self.failureResult(ToolFailure(code: "outcome_unverified",
                        message: "Tab action returned no usable handle. Inspect tabs_context before continuing.",
                        retryable: false, recoveryAction: "call_tabs_context"))
                }
            }
            if batchArgs["tabId"] == nil, let tab = pin.handle {
                batchArgs["tabId"] = .string(tab.description)
            }
            content.append(Self.textContent("--- Step \(index): \(step.tool) ---"))
            content.append(contentsOf: result.content)
            results.append(try .object([
                "index": .int(index),
                "tool": .string(step.tool),
                "result": Value(encoding: result),
            ]))

            if result.isError == true {
                return await runStepsFailure(
                    Self.toolFailure(from: result, step: index, tool: step.tool),
                    failedStep: index,
                    completedSteps: index,
                    results: results,
                    content: content,
                    traceSession: traceSession,
                    args: batchArgs
                )
            }
        }

        // Every step has run, so a trace or snapshot that fails now fails a batch
        // whose actions all happened.
        let completedSteps = plan.steps.count
        var details = Self.runStepsDetails(results: results, completedSteps: completedSteps)
        if let traceSession, let traceFailure = await stopTrace(traceSession, batchArgs, content: &content, details: &details) {
            let failure = Self.batchFailure(traceFailure, completedSteps: completedSteps)
            return Self.failureResult(failure, content: content, details: details)
        }

        if args["includeSnapshot"]?.boolValue == true {
            do {
                let snapshot = try await snapshotResponse(batchArgs)
                let snapshotText = responseText(snapshot)
                content.append(Self.textContent("--- Page Snapshot ---\n\(snapshotText)"))
                details["snapshot"] = Self.structuredPayload(snapshot.data)
                guard snapshot.success else {
                    let failure = Self.batchFailure(snapshot.toolFailure, completedSteps: completedSteps)
                    return Self.failureResult(failure, content: content, details: details)
                }
            } catch {
                let failure = Self.batchFailure(toolFailure(for: error), completedSteps: completedSteps)
                return Self.failureResult(failure, content: content, details: details)
            }
        }

        return CallTool.Result(content: content, structuredContent: .object(details), isError: false)
    }

    private func runStepsFailure(
        _ failure: ToolFailure,
        failedStep: Int?,
        completedSteps: Int,
        results: [Value],
        content: [Tool.Content],
        traceSession: TraceSession?,
        args: [String: Value]
    ) async -> CallTool.Result {
        var content = content
        var details = Self.runStepsDetails(
            results: results,
            completedSteps: completedSteps,
            failedStep: failedStep
        )
        if let traceSession {
            _ = await stopTrace(traceSession, args, waitForDuration: false, content: &content, details: &details)
        }
        return Self.failureResult(
            Self.batchFailure(failure, completedSteps: completedSteps),
            content: content,
            details: details
        )
    }

    private func handleWait(_ args: [String: Value]) async throws -> CallTool.Result {
        let request = try Self.waitRequest(args)
        switch request {
        case .duration(let requested):
            let duration = min(requested, Self.batchRemaining(args))
            try await Task.sleep(for: .seconds(duration))
            guard duration == requested else {
                return Self.failureResult(ToolFailure(
                    code: "batch_timeout",
                    message: "run_steps reached its deadline while waiting",
                    retryable: false,
                    recoveryAction: "inspect_batch_result"
                ))
            }
            return CallTool.Result(
                content: [Self.textContent("Waited \(duration) seconds")],
                structuredContent: .object(["wait": .object(["seconds": .double(duration)])])
            )

        case .condition(let selector, let text, let timeout):
            var params: [String: AnyCodable] = [:]
            if let selector { params["selector"] = AnyCodable(selector) }
            if let text { params["text"] = AnyCodable(text) }
            let assertion = Self.selectorAssertions.first { args[$0] != nil && args[$0] != .null }
            if let assertion {
                // A zero count in an unrelated frame cannot satisfy an assertion.
                params["frameId"] = AnyCodable(try Self.optionalInt("frameId", in: args) ?? 0)
                if assertion == "expectCount", let count = try Self.optionalInt(assertion, in: args) {
                    params[assertion] = AnyCodable(count)
                } else if let flag = args[assertion]?.boolValue {
                    params[assertion] = AnyCodable(flag)
                } else if let value = args[assertion]?.stringValue {
                    params[assertion] = AnyCodable(value)
                }
            }
            if args["newTab"]?.boolValue == true { params["newTab"] = AnyCodable(true) }
            let idle = try Self.optionalInt("networkIdleMs", in: args)
            if let idle { params["networkIdleMs"] = AnyCodable(idle) }
            if let status = try Self.optionalInt("responseStatus", in: args) { params["responseStatus"] = AnyCodable(status) }
            for key in ["urlContains", "state", "responsePattern", "after"] {
                if let value = args[key]?.stringValue { params[key] = AnyCodable(value) }
            }
            let userTimeout = min(timeout, Self.batchRemaining(args))
            params["timeout"] = AnyCodable(userTimeout)
            // Extend bridge timeout to exceed the wait timeout so it doesn't race
            let response = try await send(
                "wait", args,
                params: params,
                timeout: Self.bridgeTimeout(args, default: userTimeout + 5)
            )
            if let idle, response.success {
                let report = Self.structuredPayload(response.data).objectValue
                guard report?["networkIdleMs"]?.intValue == idle, report?["pending"]?.intValue == 0, report?["source"] == "page" else {
                    return Self.failureResult(ToolFailure(code: "network_cursor_lost",
                        message: "The extension did not confirm network inactivity. Check the extension version and reload the page.",
                        retryable: false, recoveryAction: "inspect_error"))
                }
            }
            if let assertion, response.success {
                let report = Self.structuredPayload(response.data).objectValue
                guard report?["matched"]?.boolValue == true,
                      report?["assertion"]?.stringValue == assertion.dropFirst(6).lowercased() else {
                    return Self.failureResult(ToolFailure(code: "assertion_unverified",
                        message: "The extension did not confirm this assertion. Check the extension version and reload the page.",
                        retryable: false, recoveryAction: "inspect_error"))
                }
            }
            if args["newTab"]?.boolValue == true, response.success, let index = response.profileIndex,
               var event = Self.structuredPayload(response.data).objectValue, let id = event.removeValue(forKey: "newTabId")?.intValue {
                event["tabId"] = .string(TabHandle(profileIndex: index, tabID: id).description)
                return CallTool.Result(content: [Self.textContent(Self.jsonText(event) ?? "{}")],
                                       structuredContent: .object(["wait": .object(event)]), isError: false)
            }
            return textResult(response, as: "wait")
        }
    }

    // MARK: - Helpers

    private struct TraceSession {
        let id: String
        let duration: Double
        /// The tab `start_trace` resolved, when the extension reported one.
        let tab: TabHandle?

        /// `args` aimed at that tab when the caller named none. The action the
        /// trace is for happens there, and so does everything that follows it.
        func pinning(_ args: [String: Value]) -> [String: Value] {
            guard args["tabId"] == nil || args["tabId"] == .null, let tab else { return args }
            var pinned = args
            pinned["tabId"] = .string(tab.description)
            return pinned
        }
    }

    private func resultAfterAction(
        _ response: BridgeResponse,
        _ args: [String: Value],
        wantSnapshot: Bool? = nil,
        traceSession: TraceSession? = nil
    ) async -> CallTool.Result {
        // Everything after the action goes to the tab the action went to.
        let args = Self.pinned(args, to: response)
        var content = [Self.textContent(responseText(response))]
        var details: [String: Value] = ["result": Self.structuredPayload(response.data)]
        // This is where the trace is stopped, once, however the call ends, and
        // nothing here throws: a bridge error in the wait, the stop or the
        // snapshot fails the call like the failure the extension would have
        // sent, rather than escaping to a caller that would stop the trace again
        // and report the bridge error in place of what happened.
        guard response.success else {
            details["result"] = nil // the action failed; the failure is its result
            if response.errorCode == "input_not_applied",
               let fields = Self.structuredPayload(response.data).objectValue?["fields"] {
                details["fields"] = fields
            }
            if let traceSession {
                _ = await stopTrace(traceSession, args, waitForDuration: false, content: &content, details: &details)
            }
            return Self.failureResult(response.toolFailure, content: content, details: details)
        }

        if args["expectNewTab"]?.boolValue == true || args["expectResponsePattern"]?.stringValue != nil {
            guard let payload = details["result"]?.objectValue, let action = payload["action"],
                  var event = payload["observation"]?.objectValue, event["verified"]?.boolValue == true,
                  let index = response.profileIndex,
                  (args["expectNewTab"]?.boolValue == true
                    ? (event["kind"] == "new_tab" && event["newTabId"]?.intValue != nil && event["openerVerified"] == true)
                    : (event["kind"] == "response" && event["response"]?.objectValue != nil)) else {
                if let traceSession { _ = try? await stopTraceResponse(traceSession, args, waitForDuration: false) }
                return Self.failureResult(ToolFailure(code: "outcome_unverified",
                    message: "Missing event evidence after dispatch. Inspect the result before repeating the action.",
                    retryable: false, recoveryAction: "inspect_error"))
            }
            if args["expectNewTab"] == true {
                guard case .int(let id) = event.removeValue(forKey: "newTabId"),
                      (0...9_007_199_254_740_991).contains(id),
                      let opener = Self.resolvedHandle(of: response), opener.tabID != id,
                      args["tabId"]?.stringValue.map({ TabHandle.parse($0) == opener }) ?? true else {
                    if let traceSession { _ = try? await stopTraceResponse(traceSession, args, waitForDuration: false) }
                    return Self.failureResult(ToolFailure(code: "outcome_unverified",
                        message: "The popup could not be distinguished from its opener. Inspect tabs_context.",
                        retryable: false, recoveryAction: "call_tabs_context"))
                }
                event["tabId"] = .string(TabHandle(profileIndex: index, tabID: id).description)
            }
            details["result"] = action
            details["observation"] = .object(event)
            content = [Self.textContent(Self.jsonText(details) ?? "{}")]
        }

        // A step after the action can fail when the action itself did not. The
        // failure carries everything gathered so far in `details`, so a caller
        // told the wait timed out can still read what the click returned, and
        // it is never retryable, since the action happened.
        var waitFailure: ToolFailure?
        do {
            if let waitResponse = try await waitAfterAction(args) {
                content.append(Self.textContent(responseText(waitResponse)))
                if waitResponse.success {
                    details["wait"] = Self.structuredPayload(waitResponse.data)
                } else {
                    waitFailure = waitResponse.toolFailure
                }
            }
        } catch {
            let failure = toolFailure(for: error)
            content.append(Self.textContent(failure.message))
            waitFailure = failure
        }
        if let waitFailure {
            if let traceSession {
                _ = await stopTrace(traceSession, args, waitForDuration: false, content: &content, details: &details)
            }
            return Self.failureResult(Self.failureAfterAction(waitFailure), content: content, details: details)
        }

        if let traceSession, let traceFailure = await stopTrace(traceSession, args, content: &content, details: &details) {
            return Self.failureResult(Self.failureAfterAction(traceFailure), content: content, details: details)
        }

        if wantSnapshot ?? args["includeSnapshot"]?.boolValue == true {
            let snapResponse: BridgeResponse
            do {
                snapResponse = try await snapshotResponse(args)
            } catch {
                let failure = toolFailure(for: error)
                content.append(Self.textContent("--- Page Snapshot ---\n\(failure.message)"))
                return Self.failureResult(Self.failureAfterAction(failure), content: content, details: details)
            }
            details["snapshot"] = Self.structuredPayload(snapResponse.data)
            let snapText = responseText(snapResponse)
            content.append(Self.textContent("--- Page Snapshot ---\n\(snapText)"))
            guard snapResponse.success else {
                return Self.failureResult(Self.failureAfterAction(snapResponse.toolFailure), content: content, details: details)
            }
        }

        return CallTool.Result(content: content, structuredContent: .object(details))
    }

    private func startTraceIfNeeded(_ args: [String: Value]) async throws -> TraceSession? {
        // Every option is validated before `start_trace` goes out, so a bad one
        // cannot leave a trace running that nothing will stop.
        guard let options = try Self.traceOptions(args) else { return nil }

        var params: [String: AnyCodable] = [:]
        if let eventTypes = options.eventTypes { params["eventTypes"] = AnyCodable(eventTypes) }

        // Refused for the page's sake, not the arguments': a site that isn't
        // granted or a tab that isn't loaded fails the call as the action would
        // have, and nothing has acted yet.
        let response = try await send("start_trace", args, params: params)
        guard response.success else { throw response.toolFailure }
        guard let traceID = response.data?.stringValue, !traceID.isEmpty else {
            throw ToolFailure(
                code: "extension_error",
                message: "The Safari extension did not return an id for the trace it started.",
                retryable: false,
                recoveryAction: "inspect_error"
            )
        }

        return TraceSession(
            id: traceID,
            duration: options.duration,
            tab: Self.resolvedHandle(of: response)
        )
    }

    /// Ends `traceSession` and adds what it caught to `content` and `details`,
    /// and returns the stop's own failure if it had one. It never throws: the
    /// call has a result to report whatever becomes of the trace, and a stop that
    /// failed is noted in `content` rather than sent again.
    private func stopTrace(
        _ traceSession: TraceSession,
        _ args: [String: Value],
        waitForDuration: Bool = true,
        content: inout [Tool.Content],
        details: inout [String: Value]
    ) async -> ToolFailure? {
        do {
            let traceResponse = try await stopTraceResponse(traceSession, args, waitForDuration: waitForDuration)
            content.append(Self.textContent("--- Page Trace ---\n\(responseText(traceResponse))"))
            details["trace"] = Self.structuredPayload(traceResponse.data)
            return traceResponse.success ? nil : traceResponse.toolFailure
        } catch {
            content.append(Self.textContent("--- Page Trace ---\nFailed to stop trace: \(error)"))
            return toolFailure(for: error)
        }
    }

    private func stopTraceResponse(
        _ traceSession: TraceSession,
        _ args: [String: Value],
        waitForDuration: Bool = true
    ) async throws -> BridgeResponse {
        // The trace lives on the tab it was started on, so stopping it goes there
        // whatever tab the rest of the call has been addressed to: a batch whose
        // first step is on another tab would otherwise stop it where there is none.
        var args = args
        if let tab = traceSession.tab {
            args["tabId"] = .string(tab.description)
        }
        // A call the client cancels still stops its trace, which would otherwise
        // watch the page until it navigates. Cancelling cuts the duration short,
        // and the stop is sent from a task of its own, because the bridge refuses
        // a send from a cancelled task before anything goes out.
        if waitForDuration, traceSession.duration > 0 {
            try? await Task.sleep(for: .seconds(min(traceSession.duration, Self.batchRemaining(args))))
        }
        let stopArgs = args
        let traceID = traceSession.id
        do {
            return try await Task {
                try await self.send("stop_trace", stopArgs, params: ["id": AnyCodable(traceID)])
            }.value
        } catch let error as WebSocketBridge.BridgeError {
            // Safari wasn't back within what the call had left, or went away
            // before answering. The extension keeps a dropped connection's traces
            // for a while, so the stop is sent again when the profile is back
            // (`holdTraceStop`). One that did arrive leaves the second nothing to
            // stop, and it answers that the trace was not found.
            if let tab = traceSession.tab, error.isDisconnection {
                await bridge.holdTraceStop(traceID: traceID, tabID: tab.tabID, profileIndex: tab.profileIndex)
            }
            throw error
        }
    }

    private func waitAfterAction(_ args: [String: Value]) async throws -> BridgeResponse? {
        guard let wait = try Self.postActionWait(args) else { return nil }
        var params: [String: AnyCodable] = [:]
        if let selector = wait.selector { params["selector"] = AnyCodable(selector) }
        if let text = wait.text { params["text"] = AnyCodable(text) }
        let timeout = min(wait.timeout, Self.batchRemaining(args))
        params["timeout"] = AnyCodable(timeout)
        return try await send(
            "wait", args,
            params: params,
            timeout: Self.bridgeTimeout(args, default: timeout + 5)
        )
    }

    private func snapshotResponse(_ args: [String: Value]) async throws -> BridgeResponse {
        var params: [String: AnyCodable] = [:]
        if let revision = args["snapshotRevision"]?.stringValue { params["revision"] = AnyCodable(revision) }
        return try await send("snapshot", args, params: params)
    }

    private static func batchRemaining(_ args: [String: Value]) -> Double {
        guard let deadline = numberValue(args["_batchDeadline"]) else { return .infinity }
        return max(0, deadline - ProcessInfo.processInfo.systemUptime)
    }

    private static func bridgeTimeout(_ args: [String: Value], default defaultTimeout: Double = 30) -> Double {
        max(0.1, min(defaultTimeout, batchRemaining(args)))
    }
}
