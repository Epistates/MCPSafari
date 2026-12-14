import Darwin
import Foundation
import MCP
import Testing
@testable import MCPSafari

struct AppleSafariSessionTests {
    // Isolated subprocess. Never invoke a browser from the unit suite.
    private func fixture(
        _ mode: String = "normal", allowed: Set<String>? = nil, marker: String = "",
        callDeadline: Duration = .seconds(3), limit: Int = 16 * 1024 * 1024,
        onChange: @escaping @Sendable () async -> Void = {}
    ) -> AppleSafariSession {
        let script = #"""
        import sys, json, time, os, signal
        mode = sys.argv[1]
        calls = 0
        for line in sys.stdin:
            msg = json.loads(line)
            method = msg["method"]
            if method == "notifications/initialized":
                continue
            if mode == "stall":
                time.sleep(15)
            if method == "initialize":
                result = {"protocolVersion":msg["params"]["protocolVersion"], "capabilities":{"tools":{}}, "serverInfo":{"name":"fixture","version":"1"}}
            elif method == "tools/list":
                more = msg.get("params",{}).get("cursor")
                name = "list_tabs" if more else "screenshot"
                result = {"tools":[{"name":name,"description":"test","inputSchema":{"type":"object","properties":{}}}]}
                if mode == "tooMany":
                    result["tools"] = [dict(result["tools"][0], name="item_" + str(i)) for i in range(257)]
                if not more or mode == "badCursor":
                    result["nextCursor"] = "next"
            elif method == "tools/call":
                calls += 1
                if mode == "ignoreTerm":
                    signal.signal(signal.SIGTERM, signal.SIG_IGN)
                    with open(sys.argv[2], "w") as marker:
                        marker.write(str(os.getpid()))
                    time.sleep(15)
                if mode == "oversized":
                    sys.stdout.write("x" * 8192)
                    sys.stdout.flush()
                    time.sleep(15)
                if mode == "changed":
                    print(json.dumps({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}), flush=True)
                    time.sleep(15)
                if mode == "large":
                    msg["params"]["name"] = "x" * 129037
                if mode == "lost":
                    sys.exit(1)
                result = {"content":[{"type":"text","text":msg["params"]["name"]}],
                          "structuredContent":{"calls":calls,"tokenRoot":"MCP_SAFARI_TOKEN_ROOT" in os.environ}}
            print(json.dumps({"jsonrpc":"2.0","id":msg["id"],"result":result}), flush=True)
        """#
        return AppleSafariSession(allowed: allowed, executable: "/usr/bin/python3", arguments: ["-u", "-c", script, mode, marker],
                                  // A cold python3 on a loaded CI runner can take longer
                                  // than the driver's 4 s to answer, and discovery then
                                  // fails as a timeout before the case it was testing.
                                  // Only "stall" tests the deadline itself.
                                  deadline: mode == "stall" ? .milliseconds(150) : .seconds(30),
                                  callDeadline: callDeadline, messageLimit: limit, onCatalogChanged: onChange)
    }

    @Test func launchPolicyRequiresExplicitUnrestrictedOptIn() throws {
        #expect(try !ClientPolicy(environment: [:]).appleEnabled)
        #expect(try ClientPolicy(environment: ["MCP_SAFARI_APPLE": "1"]).appleEnabled)
        for restriction in ["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_UPLOAD_ROOT": "/tmp",
                            "MCP_SAFARI_ARTIFACT_ROOT": "/tmp", "MCP_SAFARI_TOOLS": "status"] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try ClientPolicy(environment: ["MCP_SAFARI_APPLE": "1", restriction.key: restriction.value])
            }
        }
    }

    @Test func discoveryAndCallsAreNamespacedAndSessionScoped() async throws {
        let session = fixture()
        async let first = session.tools()
        async let second = session.tools()
        let (a, b) = await (first, second)
        #expect(a == b)
        #expect(a.map(\.name) == ["apple_screenshot", "apple_list_tabs"])
        await #expect(throws: SafariMCPServer.ToolInputError.self) {
            try await session.call(.init(name: "apple_list_tabs", arguments: ["tabId": "p0t5"]))
        }
        await #expect(throws: ToolFailure.self) { try await session.call(.init(name: "snapshot")) }
        let result = try await session.call(.init(name: "apple_screenshot"))
        #expect(result.structuredContent?.objectValue?["calls"]?.intValue == 1)
        #expect(result.structuredContent?.objectValue?["tokenRoot"]?.boolValue == false)
        guard case .text(let text, _, _) = result.content.first else { Issue.record("Missing text"); return }
        #expect(text == "screenshot")
        await session.shutdown()
        await #expect(throws: ToolFailure.self) { try await session.call(.init(name: "apple_screenshot")) }
    }

    @Test func filteredAppleCatalogIsEnforcedOnDirectCalls() async throws {
        let session = fixture(allowed: ["list_tabs"])
        let list = await session.tools()
        #expect(list.map(\.name) == ["apple_list_tabs"])
        await #expect(throws: ToolFailure.self) {
            try await session.call(.init(name: "apple_screenshot"))
        }
        let result = try await session.call(.init(name: "apple_list_tabs"))
        #expect(result.structuredContent?.objectValue?["calls"]?.intValue == 1)
        await session.shutdown()
    }

    @Test func badCatalogAndDiscoveryTimeoutAreBounded() async {
        for (mode, reason) in [("badCursor", "invalid_catalog"), ("tooMany", "invalid_catalog"), ("stall", "timeout")] {
            let session = fixture(mode)
            #expect(await session.tools().isEmpty)
            #expect(await session.status.objectValue?["state"] == "unavailable")
            #expect(await session.status.objectValue?["reason"] == .string(reason))
            await session.shutdown()
        }
    }

    @Test func missingDriverAndEmptyAllowlistHaveDistinctDiagnostics() async {
        let missing = AppleSafariSession(executable: "/usr/bin/nonexistent-safaridriver")
        #expect(await missing.tools().isEmpty)
        #expect(await missing.status.objectValue?["reason"] == "launch_failed")
        let filtered = fixture(allowed: ["no_such_tool"])
        #expect(await filtered.tools().isEmpty)
        #expect(await filtered.status.objectValue?["reason"] == "no_matching_tools")
    }

    @Test func lostReplyRetiresSession() async throws {
        let session = fixture("lost")
        #expect(await session.tools().count == 2)
        do {
            _ = try await session.call(.init(name: "apple_list_tabs"))
            Issue.record("Expected session termination")
        } catch let failure as ToolFailure {
            #expect(failure.code == "outcome_unknown")
            #expect(!failure.retryable)
        }
        #expect(await session.tools().isEmpty)
        #expect(await session.status.objectValue?["tools"]?.intValue == 0)
        await session.shutdown()
    }

    private actor CatalogEvents {
        var count = 0
        func changed() { count += 1 }
    }

    @Test func oversizedRequestLeavesSessionUsableAndLargeRepliesSpanPipeReads() async throws {
        let session = fixture("large", limit: 150_000)
        await #expect(throws: SafariMCPServer.ToolInputError.self) {
            try await session.call(.init(name: "apple_list_tabs", arguments: ["s": .string(String(repeating: "x", count: 160_000))]))
        }
        let result = try await session.call(.init(name: "apple_list_tabs"))
        #expect(result.structuredContent?.objectValue?["calls"]?.intValue == 1)
        guard case .text(let text, _, _) = result.content.first else { Issue.record("Missing text"); return }
        #expect(text.utf8.count == 129_037)
        await session.shutdown()
    }

    @Test func retiringAnAdvertisedCatalogSendsOneInvalidation() async throws {
        for (mode, reason) in [("oversized", "driver_message_too_large"), ("changed", "catalog_changed")] {
            let events = CatalogEvents()
            let session = fixture(mode, limit: 4096) { await events.changed() }
            #expect(await session.tools().count == 2)
            await #expect(throws: ToolFailure.self) {
                try await session.call(.init(name: "apple_list_tabs"))
            }
            #expect(await session.status.objectValue?["reason"] == .string(reason))
            #expect(await session.tools().isEmpty)
            await session.shutdown()
            #expect(await events.count == 1)
        }
    }

    @Test(arguments: [true, false])
    func cancellationAndTimeoutReapAnUnresponsiveDriver(cancel: Bool) async throws {
        let marker = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: marker) }
        let session = fixture("ignoreTerm", marker: marker.path, callDeadline: cancel ? .seconds(5) : .milliseconds(500))
        #expect(await session.tools().count == 2)
        let pending = Task { try await session.call(.init(name: "apple_list_tabs")) }
        let end = ContinuousClock.now.advanced(by: .seconds(2))
        var pid: Int32?
        while pid == nil && ContinuousClock.now < end {
            if let text = try? String(contentsOf: marker, encoding: .utf8) { pid = Int32(text) }
            try await Task.sleep(for: .milliseconds(10))
        }
        if cancel { pending.cancel() }
        do {
            _ = try await pending.value
            Issue.record("Expected interrupted call")
        } catch is CancellationError {
            #expect(cancel)
        } catch let failure as ToolFailure {
            #expect(!cancel)
            #expect(failure.code == "outcome_unknown")
        }
        await session.shutdown()
        #expect(await session.status.objectValue?["reason"] == (cancel ? "cancelled" : "timeout"))
        let driver = try #require(pid)
        #expect(kill(driver, 0) == -1)
    }
}
