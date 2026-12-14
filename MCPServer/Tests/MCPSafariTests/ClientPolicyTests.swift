import Foundation
import MCP
import Testing
@testable import MCPSafari

struct ClientPolicyTests {
    @Test func restrictionsApplyBeforeFileAccessAndBeforeAnyStepRuns() throws {
        let read = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "read-only"])
        #expect(read.allowed == SafariMCPServer.readOnlyTools)
        #expect(throws: ToolFailure.self) { try read.authorize("upload_file", [:]) }
        let owned = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "owned"])
        #expect(owned.bridgeOptions["ownedOnly"]?.boolValue == true)
        #expect(throws: ToolFailure.self) { try owned.authorize("run_steps", ["steps": [
            ["tool": "click"], ["tool": "type_text", "arguments": ["native": true]],
        ]]) }
        #expect(throws: ToolFailure.self) { try owned.authorize("run_steps", ["steps": [["tool": "drop_file"]]]) }
    }

    @Test func allowListOnlyNarrowsAndUnknownSettingsFailClosed() throws {
        let limited = try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "click,run_steps"])
        try limited.authorize("click", [:])
        #expect(throws: ToolFailure.self) { try limited.authorize("click", ["includeSnapshot": true]) }
        #expect(throws: ToolFailure.self) { try limited.authorize("run_steps", ["steps": [["tool": "navigate"]]]) }
        #expect(throws: SafariMCPServer.ToolInputError.self) { try ClientPolicy(environment: ["MCP_SAFARI_MODE": "typo"]) }
        #expect(throws: SafariMCPServer.ToolInputError.self) { try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "typo"]) }
    }

    @Test func originChecksAreRestrictedToReadOnlyAndNetworkWaitNeedsPermission() throws {
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_ORIGINS": "https://example.org", "MCP_SAFARI_MODE": "read-only"])
        #expect(policy.origins == ["https://example.org"])
        #expect(throws: ToolFailure.self) { try policy.authorize("wait", ["responsePattern": "x"]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("wait", ["networkIdleMs": 100]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("wait", ["urlContains": "x"]) }
        #expect(throws: SafariMCPServer.ToolInputError.self) { try ClientPolicy(environment: ["MCP_SAFARI_ORIGINS": "https://a.test"]) }
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try ClientPolicy(environment: ["MCP_SAFARI_MODE": "read-only", "MCP_SAFARI_ORIGINS": "https://a.test/path"])
        }
        let owned = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "owned"])
        #expect(throws: ToolFailure.self) { try owned.authorize("select_tab", ["adopt": true]) }
        #expect(throws: ToolFailure.self) { try owned.authorize("wait", ["newTab": true]) }
    }

    @Test func explicitRootsCheckTheFileAndTheDestinationDirectory() throws {
        let manager = FileManager.default
        let base = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let inside = base.appendingPathComponent("workspace")
        try manager.createDirectory(at: inside, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: base) }
        let outside = base.appendingPathComponent("outside.txt")
        try Data([1]).write(to: outside)
        try Data([2]).write(to: inside.appendingPathComponent("ok.txt"))
        let link = inside.appendingPathComponent("link.txt")
        try manager.createSymbolicLink(at: link, withDestinationURL: outside)
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_UPLOAD_ROOT": inside.path, "MCP_SAFARI_ARTIFACT_ROOT": inside.path])
        try ClientPolicy.$current.withValue(policy) {
            try FileAttachmentLoader.validate(paths: [inside.appendingPathComponent("ok.txt").path])
            #expect(throws: FileAttachmentError.self) { try FileAttachmentLoader.validate(paths: [link.path]) }
            #expect(throws: FileAttachmentError.self) { try SafariMCPServer.captureDestination(base.appendingPathComponent("bad.png").path) }
            _ = try SafariMCPServer.writeCapture(Data([3]), to: inside.appendingPathComponent("ok.png").path)
            #expect(throws: SafariMCPServer.ToolInputError.self) { try SafariMCPServer.validatedNavigationURL(outside.absoluteString) }
        }
    }
}

extension ClientPolicyTests {
    @Test func managedOriginsLimitCreationNavigationAndFollowups() throws {
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_ORIGINS": "https://approved.example"])
        try policy.authorize("tabs_create", ["url": "https://approved.example/page"])
        try policy.authorize("click", ["role": "button"])
        for args: [String: Value] in [
            ["action":"back"], ["url":"https://approved.example.other/"], ["url":"https://user@approved.example/"],
            ["url":"https://approved.example:8080/"], ["url":"file:///tmp/doc"], ["url":"https://outside.example/"],
        ] {
            #expect(throws: ToolFailure.self) { try policy.authorize("navigate", args) }
            #expect(throws: ToolFailure.self) {
                try policy.authorize("run_steps", ["steps": [["tool":"navigate", "arguments":.object(args)]]])
            }
        }
        #expect(throws: ToolFailure.self) { try policy.authorize("tabs_create", [:]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("select_tab", ["tabId":"p0t7"]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("handle_dialog", [:]) }
    }
}
