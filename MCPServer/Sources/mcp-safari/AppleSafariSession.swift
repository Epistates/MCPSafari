import Foundation
import MCP
import Darwin

/// One optional, separate Safari developer session per server run. Only the
/// supervisor can enable it. No page, profile, token or extension handle is
/// transferred and failure never selects a different browser.
actor AppleSafariSession {
    nonisolated static func validName(_ name: String) -> Bool {
        !name.isEmpty && name.utf8.count <= 120 &&
            name.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == ".") }
    }

    // safaridriver speaks 2024-11-05, so skip `server/discover` and go straight to `initialize`.
    private let client = Client(name: "MCPSafari", version: MCPSafariProduct.version, configuration: .handshake)
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private let allowed: Set<String>?
    private let deadline: Duration
    private let callDeadline: Duration
    private let messageLimit: Int
    private let onCatalogChanged: @Sendable () async -> Void
    private var retiring: Task<Void, Never>?
    private var catalog: [Tool] = []
    private var phase = "idle"
    private enum StopReason: String {
        case driverExited = "driver_exited", launchFailed = "launch_failed"
        case discoveryFailed = "discovery_failed", badCatalog = "invalid_catalog"
        case noTools = "no_matching_tools", timeout, cancelled
        case callFailed = "call_failed", shutdown
        case driverLimit = "driver_message_too_large", catalogChanged = "catalog_changed"
    }
    private var stopReason: StopReason?
    private var exitCode: Int?
    private var generation = 0
    private var discovering: Task<[Tool], Never>?

    init(allowed: Set<String>? = nil, executable: String = "/usr/bin/safaridriver",
         arguments: [String] = ["--mcp"], deadline: Duration = .seconds(4),
         callDeadline: Duration = .seconds(60), messageLimit: Int = 16 * 1024 * 1024,
         onCatalogChanged: @escaping @Sendable () async -> Void = {}) {
        self.allowed = allowed
        self.deadline = deadline
        self.callDeadline = callDeadline
        self.messageLimit = messageLimit
        self.onCatalogChanged = onCatalogChanged
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        process.environment = ProcessInfo.processInfo.environment.filter {
            ["HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "PATH", "__CF_USER_TEXT_ENCODING"].contains($0.key)
        }
    }

    var status: Value {
        var details: [String: Value] = ["state": .string(phase), "session": "isolated",
                                         "tools": .int(catalog.count), "prefix": "apple_"]
        if let stopReason { details["reason"] = .string(stopReason.rawValue) }
        if let exitCode { details["exitCode"] = .int(exitCode) }
        return .object(details)
    }

    // Share concurrent discovery. Keep the schema stable while the session is live.
    func tools() async -> [Tool] {
        if let discovering {
            _ = await discovering.value
        } else if phase == "idle", !Task.isCancelled {
            let task = Task { await discover() }
            discovering = task
            _ = await task.value
            discovering = nil
        }
        return catalog
    }

    private func discover() async -> [Tool] {
        guard phase == "idle" else { return [] }
        phase = "starting"
        let timer = watchdog(deadline)
        defer { timer.cancel() }
        do {
            process.terminationHandler = { [weak self] _ in Task { await self?.retire(.driverExited) } }
            do { try process.run() } catch {
                await retire(.launchFailed)
                return []
            }
            // Never await retirement inside an SDK receive callback. The
            // disconnect itself waits for that same receive task to finish.
            await client.addNotificationHandler(for: ToolListChangedNotification.self) { [weak self] _ in
                Task { await self?.retire(.catalogChanged) }
            }
            guard phase == "starting" else { return [] }
            let transport = AppleDriverTransport(
                input: output.fileHandleForReading, output: input.fileHandleForWriting, limit: messageLimit
            ) { [weak self] failure in
                Task { await self?.retire(failure == .oversizedReply ? .driverLimit : .driverExited) }
            }
            try await client.connect(transport: transport)
            var cursor: String?
            var seen: Set<String> = []
            var tools: [Tool] = []
            var remaining = 2 * 1024 * 1024
            var count = 0
            repeat {
                let page = try await client.listTools(cursor: cursor)
                count += page.tools.count
                guard count <= 256 else { throw SessionError.badCatalog }
                for tool in page.tools {
                    guard Self.validName(tool.name),
                          allowed?.contains(tool.name) ?? true else { continue }
                    let name = "apple_" + tool.name
                    guard !tools.contains(where: { $0.name == name }) else { throw SessionError.badCatalog }
                    let advertised = Tool(name: name,
                        description: "Apple developer session only. Use its own tabs and references. " + (tool.description ?? tool.name),
                        inputSchema: tool.inputSchema, annotations: tool.annotations, outputSchema: tool.outputSchema)
                    remaining -= try JSONEncoder().encode(advertised).count
                    guard remaining >= 0 else { throw SessionError.badCatalog }
                    tools.append(advertised)
                }
                cursor = page.nextCursor
                if let cursor, cursor.utf8.count > 4096 || !seen.insert(cursor).inserted || seen.count >= 16 { throw SessionError.badCatalog }
            } while cursor != nil
            guard phase == "starting", process.isRunning else {
                await retire(.driverExited)
                return []
            }
            guard !tools.isEmpty else {
                await retire(.noTools)
                return []
            }
            catalog = tools
            phase = "ready"
            return tools
        } catch {
            await retire(error is SessionError ? .badCatalog : .discoveryFailed)
            return []
        }
    }

    private enum SessionError: Error { case badCatalog }

    // The server's focus lock serializes calls. A cancelled/expired call can
    // have changed state, so retire the whole session instead of reconnecting.
    func call(_ params: CallTool.Parameters) async throws -> CallTool.Result {
        guard await tools().contains(where: { $0.name == params.name }), phase == "ready", process.isRunning else {
            throw ToolFailure(code: "apple_unavailable", message: "No matching Apple tool in this session. Check status and tools/list. Check Safari remote automation settings before restarting the server.",
                              retryable: false, recoveryAction: "call_status")
        }
        for key in ["tabId", "tab", "tabHandle", "handle", "uid", "ref", "elementId"] {
            if let value = params.arguments?[key]?.stringValue,
               value.wholeMatch(of: /p[0-9]+t[0-9]+|f[0-9]+e[0-9]+/) != nil {
                throw SafariMCPServer.ToolInputError("Use a reference from the Apple session, not an extension tab or element.")
            }
        }
        try Task.checkCancellation()
        let name = String(params.name.dropFirst("apple_".count))
        let timer = watchdog(callDeadline)
        defer { timer.cancel() }
        do {
            let result = try await withTaskCancellationHandler {
                try Task.checkCancellation()
                let request = try await client.send(CallTool.request(.init(name: name, arguments: params.arguments)))
                return try await request.value
            } onCancel: {
                Task { await self.retire(.cancelled) }
            }
            try Task.checkCancellation()
            guard phase == "ready" else { throw AppleDriverTransport.Failure.closed }
            return result
        } catch AppleDriverTransport.Failure.oversizedRequest {
            throw SafariMCPServer.ToolInputError("Apple request exceeds the driver message limit. No action was sent.")
        } catch {
            await retire(Task.isCancelled ? .cancelled : .callFailed)
            try Task.checkCancellation()
            throw ToolFailure(code: "outcome_unknown", message: "The Apple session did not return a usable reply. Inspect the outcome before repeating this action. No extension action was attempted.",
                              retryable: false, recoveryAction: "inspect_error")
        }
    }

    private func watchdog(_ duration: Duration) -> Task<Void, Never> {
        generation += 1
        let token = generation
        return Task {
            do { try await Task.sleep(for: duration) } catch { return }
            if !Task.isCancelled && generation == token { await retire(.timeout) }
        }
    }

    func shutdown() async { await retire(.shutdown) }

    private func retire(_ reason: StopReason) async {
        if let retiring { return await retiring.value }
        let invalidate = !catalog.isEmpty && reason != .shutdown
        // Report only local categories and a natural exit code. The driver's
        // replies and stderr may contain page data or other private details.
        if reason != .launchFailed && (phase == "starting" || phase == "ready") && !process.isRunning {
            stopReason = .driverExited
            if process.terminationReason == .exit { exitCode = Int(process.terminationStatus) }
        } else {
            stopReason = reason
        }
        catalog = []
        phase = "unavailable"
        generation += 1
        process.terminationHandler = nil
        // Use a separate task so cancellation of the caller cannot skip the
        // grace period or strand a driver that ignores the first signal.
        let task = Task {
            if process.isRunning { process.terminate() }
            await client.disconnect()
            try? input.fileHandleForWriting.close()
            try? output.fileHandleForReading.close()
            await waitForDriverExit(for: .milliseconds(250))
            if process.isRunning, process.processIdentifier > 0 {
                _ = Darwin.kill(process.processIdentifier, SIGKILL)
                await waitForDriverExit(for: .milliseconds(500))
            }
            if invalidate { await onCatalogChanged() }
        }
        retiring = task
        await task.value
    }

    private func waitForDriverExit(for duration: Duration) async {
        let end = ContinuousClock.now.advanced(by: duration)
        while process.isRunning && ContinuousClock.now < end {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }
}
