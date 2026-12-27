import Foundation
import Logging
import MCP
import Testing
@testable import MCPSafari

/// Names for Safari's own profiles, and what a server does with them. Routing and
/// the launch restriction decide whose browser a call lands in, so those drive
/// real loopback sockets.
struct SafariProfileAliasTests {
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    private let work = "55ED91AD-6A89-43C6-8995-F1A8DA7B7B91"
    private let home = "E1C98F08-F030-4604-B8CF-679301370867"

    @Test func daemonPinsAliasesBeforeAcceptingSessions() async throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SafariProfileAliases(root: root)
        let token = String(repeating: "t", count: 32)
        func daemon(_ value: String?) throws -> HTTPDaemon {
            var environment: [String: String] = [:]
            environment[SafariProfileAliases.restrictionVariable] = value
            guard case let .daemon(_, settings) = try parseCommand(
                arguments: ["daemon", "0", "https://test.example"], environment: environment
            ) else { throw CLIError(description: "Expected daemon settings") }
            return try HTTPDaemon(settings: settings, token: token, aliases: store)
        }
        #expect(try await daemon(nil).restrictedProfileID == nil)
        #expect(try await daemon(work).restrictedProfileID == work)
        #expect(try await daemon("default").restrictedProfileID == "default")
        for invalid in ["", "  ", "missing"] {
            #expect(throws: CLIError.self) { try daemon(invalid) }
        }
        _ = try store.run(.alias(id: work, name: "agent"))
        let running = try daemon(" agent ")
        _ = try store.run(.remove("agent"))
        _ = try store.run(.alias(id: home, name: "agent"))
        #expect(await running.restrictedProfileID == work)
        #expect(try await daemon("agent").restrictedProfileID == home)
    }

    // MARK: - Names

    @Test func theCommandLineTakesAnIDAndAName() throws {
        #expect(try parseCommand(arguments: ["safari-profile", "list"]) == .safariProfile(.list))
        #expect(try parseCommand(arguments: ["safari-profile", "alias", work, "work"])
                == .safariProfile(.alias(id: work, name: "work")))
        #expect(try parseCommand(arguments: ["safari-profile", "remove", "work"]) == .safariProfile(.remove("work")))
        for args in [["safari-profile"], ["safari-profile", "alias", work], ["safari-profile", "list", "x"],
                     ["safari-profile", "alias", "not an id", "work"]] {
            #expect(throws: CLIError.self) { try parseCommand(arguments: args) }
        }
    }

    /// `p0` as a name would read as a handle, and `default` as an id.
    @Test func aNameCannotBeMistakenForAHandleOrAnID() throws {
        for name in ["p0", "p12", "p0t5", "default", "Work", "a b", "", "../x"] {
            #expect(throws: CLIError.self) { try SafariProfileAliases.name(name) }
        }
        for name in ["work", "personal", "p", "team-2"] {
            #expect(try SafariProfileAliases.name(name) == name)
        }
    }

    @Test func namesAreSavedPrivatelyAndResolveToOneProfile() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SafariProfileAliases(root: root)
        #expect(try store.load().isEmpty)
        _ = try store.run(.alias(id: work, name: "work"))
        _ = try store.run(.alias(id: home, name: "home"))
        // One name for two profiles would leave routing to chance.
        #expect(throws: CLIError.self) { try store.run(.alias(id: home, name: "work")) }
        #expect(try store.resolve("work") == work)
        #expect(try store.resolve(home) == home)
        #expect(throws: CLIError.self) { try store.resolve("wrok") }
        let mode = try FileManager.default.attributesOfItem(atPath: store.file.path)[.posixPermissions] as? NSNumber
        #expect(mode?.intValue == 0o600)
        // No half-written files left beside it.
        #expect(try FileManager.default.contentsOfDirectory(atPath: root.path) == ["safari-profiles.json"])
        _ = try store.run(.remove("work"))
        #expect(try store.load() == [home: "home"])
    }

    @Test func aFileThatCannotBeTrustedIsRefusedRatherThanReadAsEmpty() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = SafariProfileAliases(root: root)
        _ = try store.run(.alias(id: work, name: "work"))
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: store.file.path)
        #expect(throws: CLIError.self) { try store.load() }
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: store.file.path)
        for text in ["{", #"{"\#(work)":"p0"}"#, #"{"\#(work)":"same","\#(home)":"same"}"#] {
            try Data(text.utf8).write(to: store.file)
            #expect(throws: CLIError.self) { try store.load() }
        }
        let target = root.appendingPathComponent("target")
        try FileManager.default.moveItem(at: store.file, to: target)
        try Data(#"{"\#(work)":"work"}"#.utf8).write(to: target)
        try FileManager.default.createSymbolicLink(at: store.file, withDestinationURL: target)
        #expect(throws: CLIError.self) { try store.load() }
    }

    // MARK: - Tool arguments

    @Test func aProfileAndATabCannotBothSayWhereATabOpens() throws {
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try SafariMCPServer.tabsCreateParams(["profile": "work", "tabId": "p0t1"])
        }
        #expect(throws: (any Error).self) { try SafariMCPServer.tabsCreateParams(["profile": 1]) }
        // The server routes by it; the extension has no use for it.
        #expect(try SafariMCPServer.tabsCreateParams(["profile": "work"]).isEmpty)
    }

    @Test func aBatchStepThatNamesAProfileDoesNotInheritATab() throws {
        let plan = try RunStepsPlan(arguments: [
            "tabId": "p0t1",
            "steps": [["tool": "tabs_create", "arguments": ["url": "https://example.com", "profile": "work"]],
                      ["tool": "read_page", "arguments": ["format": "text"]]],
        ])
        #expect(plan.steps[0].arguments["tabId"] == nil)
        #expect(plan.steps[0].tabFrom == nil)
        #expect(plan.steps[1].tabFrom == 0)
    }

    @Test func aListingNamesTheProfileOfEachTab() {
        func outcome(_ index: Int, alias: String?) -> WebSocketBridge.ProfileOutcome {
            .init(index: index, profileID: "ID\(index)", alias: alias, reply: .answered(BridgeResponse(
                id: "r", success: true, data: AnyCodable(#"[{"id":5,"profile":"forged"}]"#), error: nil,
                errorCode: nil, retryable: nil, recoveryAction: nil)))
        }
        let merged = SafariMCPServer.mergedTabListing([outcome(0, alias: "work")])
        #expect(merged.tabs.first?.objectValue?["profile"]?.stringValue == "work")
        #expect(merged.tabs.first?.objectValue?["id"]?.stringValue == "p0t5")
        let failed = WebSocketBridge.ProfileOutcome(index: 1, profileID: "ID1", alias: "home", reply: .unreachable("gone"))
        #expect(SafariMCPServer.mergedTabListing([failed]).failures == ["p1 (home): gone"])
    }

    // MARK: - Routing over real sockets

    private func withBridge(
        restrictedTo profile: String? = nil,
        _ body: (WebSocketBridge, UInt16) async throws -> Void
    ) async throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let bridge = try WebSocketBridge(port: 0, logger: Logger(label: "SafariProfileAliasTests"), tokenRoot: root,
                                         handshakeDeadline: .seconds(30), connectGraceTimeout: .seconds(10),
                                         restrictedProfileID: profile)
        await bridge.start()
        let port = await bridge.port
        do { try await body(bridge, port) } catch { await bridge.stop(); throw error }
        await bridge.stop()
    }

    private func connect(_ bridge: WebSocketBridge, _ port: UInt16, _ profile: String) async throws -> URLSessionWebSocketTask {
        let task = webSocketTask(port: port)
        task.resume()
        let peer = TestExtension(token: await bridge.authToken, port: port, profileId: profile, extensionVersion: "0.5.0")
        let reply = try await peer.handshake(over: task)
        #expect(reply["auth"] as? String == "ok")
        return task
    }

    @Test func aNameFindsItsProfileWhateverOrderTheyConnectIn() async throws {
        try await withBridge { bridge, port in
            let store = SafariProfileAliases(root: root)
            _ = try store.run(.alias(id: work, name: "work"))
            let first = try await connect(bridge, port, home)
            // Named and not connected yet: the call waits, and does not settle for p0.
            async let index = bridge.waitForProfile(named: "work", timeout: .seconds(10))
            let second = try await connect(bridge, port, work)
            #expect(try await index == 1)
            #expect(await bridge.status().profiles.map(\.alias) == [nil, "work"])
            // A new name applies without a restart.
            _ = try store.run(.alias(id: home, name: "home"))
            #expect(await bridge.status().profiles.map(\.alias) == ["home", "work"])
            #expect(try await bridge.waitForProfile(named: "home", timeout: .seconds(1)) == 0)
            first.cancel()
            second.cancel()
        }
    }

    @Test func aNamedProfileThatIsAwayIsAnErrorAndNotAnotherProfile() async throws {
        try await withBridge { bridge, port in
            _ = try SafariProfileAliases(root: root).run(.alias(id: work, name: "work"))
            let task = try await connect(bridge, port, home)
            let failure = await bridgeFailure {
                _ = try await bridge.waitForProfile(named: "work", timeout: .milliseconds(200))
            }
            #expect(failure?.code == "profile_not_connected")
            await #expect(throws: CLIError.self) {
                try await bridge.waitForProfile(named: "typo", timeout: .seconds(1))
            }
            task.cancel()
        }
    }

    @Test func aRestrictedServerNeverReachesAnotherProfile() async throws {
        try await withBridge(restrictedTo: work) { bridge, port in
            let outsider = try await connect(bridge, port, home)
            #expect(await bridge.status().profiles.isEmpty)
            #expect(await bridge.status().restrictedToProfile == work)
            let named = await bridgeFailure { _ = try await bridge.waitForProfile(named: home, timeout: .seconds(1)) }
            #expect(named?.code == "profile_not_connected")

            // The allowed one is p0 although it came second, so no handle names the other.
            let member = try await connect(bridge, port, work)
            #expect(await bridge.status().profiles.map(\.id) == [work])
            #expect(await bridge.profileID(atIndex: 0) == work)
            #expect(await bridge.profileID(atIndex: 1) == nil)

            // Hung up on, the extension would dial again for as long as the server runs.
            #expect(await serverHungUp(on: outsider, timeout: .milliseconds(500)) == false)

            // With the allowed profile gone, nothing falls back to the other.
            let replacement = try await connect(bridge, port, home)
            member.cancel(with: .goingAway, reason: nil)
            #expect(await eventually { await bridge.status().profiles.isEmpty })
            let implicit = await bridgeFailure {
                _ = try await bridge.send(action: "tabs_query", timeout: 0.3)
            }
            #expect(implicit?.code == "bridge_disconnected")
            replacement.cancel()
        }
    }

    private func bridgeFailure(_ call: () async throws -> Void) async -> ToolFailure? {
        await MCPSafariTests.bridgeFailure(of: call)
    }
}
