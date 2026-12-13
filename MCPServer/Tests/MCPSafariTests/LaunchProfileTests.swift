import Foundation
import Testing
@testable import MCPSafari

struct LaunchProfileTests {
    private let settings = [
        "MCP_SAFARI_MODE": "read-only",
        "MCP_SAFARI_ORIGINS": "https://qa.example",
        "MCP_SAFARI_BACKGROUND_ONLY": "1",
        "MCP_SAFARI_TOOLS": "status,tabs_context",
    ]
    private let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    @Test func selectionIsExplicitAndUnambiguous() throws {
        #expect(try parseCommand(arguments: ["--profile", "team-2"], environment: [:])
                == .serve(port: 8089, logLevel: .notice, profile: "team-2"))
        #expect(try parseCommand(arguments: ["profile", "save", "review"]) == .profile(.save("review")))
        #expect(try parseCommand(arguments: ["profile", "show", "review"]) == .profile(.show("review")))
        #expect(try parseCommand(arguments: ["profile", "list"]) == .profile(.list))
        for args in [["--profile"], ["--profile", "a", "--profile", "b"], ["--name", "--profile"],
                     ["profile", "save"], ["profile", "list", "a"], ["doctor", "--profile", "a"]] {
            #expect(throws: CLIError.self) { try parseCommand(arguments: args) }
        }
        for name in ["", "a/b", "../team", "-a", "a.b", "Foo", "a b", "x\n", String(repeating: "a", count: 49)] {
            #expect(throws: CLIError.self) { try LaunchProfiles.name(name) }
        }
    }

    @Test func restrictedProfileSurvivesRestartAndCannotOverrideTheLauncher() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = LaunchProfiles(root: root)
        let input = settings.merging(["MCP_SAFARI_NAME":"private-label", "MCP_SAFARI_TOKEN_ROOT":"/tmp/demo", "TOKEN":"secret"]) { $1 }
        try store.save("review", environment: input)
        let reopened = LaunchProfiles(root: root)
        #expect(try reopened.run(.list, environment: [:]) == "review")
        #expect(try reopened.load("review") == settings)
        let shown = try reopened.run(.show("review"), environment: [:])
        #expect(try JSONDecoder().decode([String:String].self, from: Data(shown.utf8)) == settings)
        let merged = try reopened.applying("review", to: ["MCP_SAFARI_AUDIT":"1"])
        let policy = try ClientPolicy(environment: merged)
        #expect(policy.mode == .readOnly && policy.backgroundOnly && policy.audit)
        #expect(policy.allowed == ["status", "tabs_context"])
        #expect(try reopened.applying(nil, to: [:]).isEmpty)
        #expect(throws: CLIError.self) { try reopened.applying("missing", to: [:]) }
        for key in settings.keys {
            #expect(throws: CLIError.self) { try reopened.applying("review", to: [key:"conflict"]) }
        }
        #expect(throws: CLIError.self) { try reopened.save("review", environment: settings) }
    }

    @Test func invalidOrSensitiveSettingsCannotBeSaved() throws {
        defer { try? FileManager.default.removeItem(at: root) }
        let store = LaunchProfiles(root: root)
        for extra in [["MCP_SAFARI_MODE":"personal"], ["MCP_SAFARI_ORIGINS":"https://u:p@qa.example/"],
                      ["MCP_SAFARI_INACTIVE":"1"], ["MCP_SAFARI_WORKSPACE":UUID().uuidString],
                      ["MCP_SAFARI_QA":"1"], ["MCP_SAFARI_SCRIPTS":"{}"], ["MCP_SAFARI_UNKNOWN":"1"]] {
            #expect(throws: (any Error).self) { try store.save("bad", environment: settings.merging(extra) { $1 }) }
        }
        #expect(throws: CLIError.self) { try store.save("bad", environment: ["MCP_SAFARI_MODE":"owned"]) }
        #expect(!FileManager.default.fileExists(atPath: store.directory.path))
    }

    @Test func privateFilesOnlyAndNoSymlinks() throws {
        let manager = FileManager.default
        defer { try? manager.removeItem(at: root) }
        let store = LaunchProfiles(root: root)
        try store.save("safe", environment: settings)
        let file = store.directory.appendingPathComponent("safe.json")
        let link = store.directory.appendingPathComponent("alias.json")
        try manager.createSymbolicLink(at: link, withDestinationURL: file)
        #expect(throws: CLIError.self) { try store.load("alias") }
        try manager.setAttributes([.posixPermissions: 0o644], ofItemAtPath: file.path)
        #expect(throws: CLIError.self) { try store.load("safe") }
        try manager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        try Data("{}".utf8).write(to: file)
        #expect(throws: CLIError.self) { try store.load("safe") }
    }
}
