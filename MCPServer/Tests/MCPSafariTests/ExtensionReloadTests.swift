import Foundation
import MCP
import Testing
@testable import MCPSafari

struct ExtensionReloadTests {
    @Test func maintenanceIsExplicitAndIsolated() throws {
        for environment in [[:], ["MCP_SAFARI_TOOLS":"reload_extension"], ["MCP_SAFARI_CATALOG":"compact"],
                            ["MCP_SAFARI_MODE":"adopted"]] {
            let standard = try ClientPolicy(environment: environment)
            #expect(!standard.allowed.contains("reload_extension"))
            #expect(throws: ToolFailure.self) { try standard.authorize("reload_extension", ["profile":"p0","confirm":true]) }
        }
        let launch = ["MCP_SAFARI_MAINTENANCE":"1"]
        let policy = try ClientPolicy(environment: launch)
        #expect(policy.advertisedTools().map(\.name) == ["status","reload_extension"])
        #expect(policy.advertisedTools().last?.annotations.destructiveHint == true)
        #expect(!RunStepsPlan.allowedTools.contains("reload_extension"))
        for name in ["tabs_create","javascript_tool","run_steps","clipboard"] {
            #expect(throws: ToolFailure.self) { try policy.authorize(name, [:]) }
        }
        for extra in [["MCP_SAFARI_APPLE":"1"], ["MCP_SAFARI_CLIPBOARD":"1"], ["MCP_SAFARI_MODE":"read-only"],
                      ["MCP_SAFARI_TOOLS":"click"], ["MCP_SAFARI_BACKGROUND_ONLY":"1"], ["MCP_SAFARI_MAINTENANCE":"yes"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try ClientPolicy(environment: launch.merging(extra) { $1 }) }
        }
    }

    @Test func preflightRequiresCanonicalProfileAndTrueConfirmation() throws {
        try SafariMCPServer.preflight(tool: "reload_extension", arguments: ["profile":"p0", "confirm":true])
        for arguments: [String:Value] in [
            [:], ["confirm":true], ["profile":"p0"], ["profile":"p1","confirm":"true"], ["profile":"p1","confirm":false],
            ["profile":"p01","confirm":true], ["profile":"p-1","confirm":true], ["profile":"p0t1","confirm":true],
            ["profile":"p0","confirm":true,"tabId":"p0t1"],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "reload_extension", arguments: arguments)
            }
        }
    }

    private func connect(_ bridge: WebSocketBridge, _ port: UInt16, profile: String = "work") async throws -> RawSocket {
        let socket = try #require(RawSocket.dial(port: port))
        try #require(await socket.reply() == .upgraded)
        let client = TestExtension(token: await bridge.authToken, port: port, profileId: profile)
        let hello = try await client.handshake(over: socket)
        try #require(hello["auth"] as? String == "ok")
        return socket
    }

    private func answer(_ socket: RawSocket, _ expected: String, _ worker: String) async throws {
        let request = try TestExtension.parse(try await socket.receiveFrame())
        try #require(request["action"] as? String == expected)
        if expected == "reload_extension" {
            let params = try #require(request["params"] as? [String: Any])
            #expect(params["workerId"] as? String == worker)
            #expect(params["confirm"] as? Bool == true)
            #expect(params["deadlineMs"] is Double)
        }
        let id = try #require(request["id"] as? String)
        try await socket.sendFrame(TestExtension.json(["id":id, "success":true, "data":worker]))
    }

    @Test(arguments: ["new", "same", "otherProfile"])
    func reloadRequiresNewWorkerAndAuthenticatedProfile(_ change: String) async throws {
        try await withStartedBridge { bridge, port in
            let socket = try await connect(bridge, port)
            let worker = BridgeHandshake.makeNonce()
            // Every case ends as soon as the bridge decides, so a long budget only
            // matters on a busy machine, where 4 s once ran out mid-handshake.
            let reload = Task { try await bridge.reloadExtension(profileIndex: 0, timeout: 10) }
            defer { reload.cancel() }
            try await answer(socket, "worker_identity", worker)
            try await answer(socket, "reload_extension", worker)
            let replacement = try await connect(bridge, port, profile: change == "otherProfile" ? "private" : "work")
            defer { withExtendedLifetime((socket, replacement)) {} }
            if change != "otherProfile" {
                try await answer(replacement, "worker_identity", change == "same" ? worker : BridgeHandshake.makeNonce())
            }
            if change == "new" {
                try await reload.value
            } else {
                await #expect(throws: ExtensionReload.uncertain) { try await reload.value }
            }
            await #expect(throws: ExtensionReload.unavailable) { try await bridge.reloadExtension(profileIndex: 0) }
        }
    }

    @Test func wrongProfileOrMultipleConnectionsRefuseBeforeDispatch() async throws {
        try await withStartedBridge { bridge, port in
            let first = try await connect(bridge, port)
            await #expect(throws: ExtensionReload.unavailable) { try await bridge.reloadExtension(profileIndex: 1, timeout: 0.5) }
            let second = try await connect(bridge, port, profile: "other")
            await #expect(throws: ExtensionReload.unavailable) { try await bridge.reloadExtension(profileIndex: 0, timeout: 0.5) }
            #expect(await first.readText(within: 0.1) == nil)
            #expect(await second.readText(within: 0.1) == nil)
        }
    }

    @Test func noReconnectIsAmbiguousAndNeverRetriesTheAction() async throws {
        try await withStartedBridge { bridge, port in
            let socket = try await connect(bridge, port)
            let worker = BridgeHandshake.makeNonce()
            // Long enough for both replies on a busy machine. A late reply to the
            // identity check times the socket out, and the test then reads a
            // closed socket instead of reaching the case it is about.
            let reload = Task { try await bridge.reloadExtension(profileIndex: 0, timeout: 2) }
            defer { reload.cancel() }
            try await answer(socket, "worker_identity", worker)
            try await answer(socket, "reload_extension", worker)
            await #expect(throws: ExtensionReload.uncertain) { try await reload.value }
            await #expect(throws: ExtensionReload.unavailable) { try await bridge.reloadExtension(profileIndex: 0) }
            #expect(await socket.readText(within: 0.1) == nil)
        }
    }
}
