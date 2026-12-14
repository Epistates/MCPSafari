import Foundation
import Logging
import MCP
import Testing
@testable import MCPSafari

@MainActor
private final class TestClipboard: ClipboardAccess {
    var changeCount = 10
    var data: Data?
    var ownerChangedOnRead = false
    var ownerChangedOnClear = false
    var writeSucceeds = true
    var operations: [String] = []

    func readText() -> Data? {
        operations.append("read")
        if ownerChangedOnRead { changeCount += 1 }
        return data
    }

    func beginReplacement() -> Int {
        operations.append("clear")
        data = nil
        changeCount += 1
        let claim = changeCount
        if ownerChangedOnClear { changeCount += 1 }
        return claim
    }

    func writeText(_ data: Data) -> Bool {
        operations.append("write")
        if writeSucceeds { self.data = data }
        return writeSucceeds
    }
}

struct ClipboardRequestTests {
    @Test func requiresIndependentExplicitOptInAndRespectsTheAllowlist() throws {
        for environment in [[:], ["MCP_SAFARI_TOOLS":"clipboard"], ["MCP_SAFARI_CATALOG":"compact"],
                            ["MCP_SAFARI_APPLE":"1"], ["MCP_SAFARI_CLIPBOARD":"1", "MCP_SAFARI_TOOLS":"status"]] {
            let policy = try ClientPolicy(environment: environment)
            #expect(!policy.advertisedTools().contains { $0.name == "clipboard" })
            #expect(throws: ToolFailure.self) { try policy.authorize("clipboard", ["operation":"read"]) }
        }
        for catalog in ["full", "compact"] {
            let policy = try ClientPolicy(environment: ["MCP_SAFARI_CLIPBOARD":"1", "MCP_SAFARI_TOOLS":"clipboard",
                                                       "MCP_SAFARI_CATALOG":catalog, "MCP_SAFARI_OUTPUT_SCHEMAS":"1"])
            #expect(policy.allowed == ["clipboard"])
            let tools = policy.advertisedTools()
            #expect(tools.map(\.name) == ["clipboard"])
            #expect(tools.first?.annotations.readOnlyHint == false)
            #expect(tools.first?.annotations.destructiveHint == true)
            #expect(tools.first?.outputSchema != nil)
            #expect(throws: ToolFailure.self) { try policy.authorize("status", [:]) }
        }
        #expect(!RunStepsPlan.allowedTools.contains("clipboard"))
        for flag in [["MCP_SAFARI_MODE":"owned"], ["MCP_SAFARI_MODE":"read-only"], ["MCP_SAFARI_MODE":"adopted"],
                     ["MCP_SAFARI_CATALOG":"inspect"], ["MCP_SAFARI_CATALOG":"core"],
                     ["MCP_SAFARI_BACKGROUND_ONLY":"1"], ["MCP_SAFARI_CLIPBOARD":"true"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try ClientPolicy(environment: ["MCP_SAFARI_CLIPBOARD":"1"].merging(flag) { $1 })
            }
        }
    }

    @Test func invalidCallsFailBeforeReachingThePasteboard() throws {
        let exact = String(repeating: "🔥", count: ClipboardRequest.byteLimit / 4)
        try SafariMCPServer.preflight(tool: "clipboard", arguments: ["operation":"write","text":.string(exact)])
        try SafariMCPServer.preflight(tool: "clipboard", arguments: ["operation":"read"])
        for arguments: [String: Value] in [
            [:], ["operation":"write"], ["operation":"write","text":3], ["operation":"write","text":.string(exact + "x")],
            ["operation":"read","text":"secret"], ["operation":"read","text":.null], ["operation":"read","tabId":"p0t5"],
            ["operation":"read","includeSnapshot":true], ["operation":"paste"],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "clipboard", arguments: arguments)
            }
        }
    }

    @MainActor
    @Test func denialCancellationAndVersionChangesPreventBothOperations() async throws {
        for request in [ClipboardRequest.read, try ClipboardRequest(["operation":"write","text":"secret"])] {
            let board = TestClipboard()
            await #expect(throws: ToolFailure.self) {
                try await request.perform(using: board, interactive: { false }, prompt: { _ in
                    Issue.record("Inactive session requested confirmation")
                    return true
                })
            }
            await #expect(throws: ToolFailure.self) {
                try await request.perform(using: board, interactive: { true }, prompt: { message in
                    #expect(!message.contains("secret"))
                    return false
                })
            }
            let cancelled = Task {
                try await request.perform(using: board, interactive: { true }, prompt: { _ in
                    withUnsafeCurrentTask { $0?.cancel() }
                    return true
                })
            }
            await #expect(throws: CancellationError.self) { try await cancelled.value }
            do {
                _ = try await request.perform(using: board, interactive: { true }, prompt: { _ in
                    await MainActor.run { board.changeCount += 1 }
                    return true
                })
                Issue.record("Changed pasteboard was accepted")
            } catch let failure as ToolFailure {
                #expect(failure.code == "clipboard_changed")
                #expect(!failure.retryable)
            }
            #expect(board.operations.isEmpty)
        }
    }

    @MainActor
    @Test func readsValidateTheBytesAndRecheckOwnershipBeforeReturningData() async throws {
        let board = TestClipboard()
        let valid = String(repeating: "é", count: ClipboardRequest.byteLimit / 2)
        for invalid in [nil, Data([0xff]), Data((valid + "a").utf8)] {
            board.data = invalid
            await #expect(throws: ToolFailure.self) {
                try await ClipboardRequest.read.perform(using: board, interactive: { true }, prompt: { _ in true })
            }
        }
        board.data = Data(valid.utf8)
        board.ownerChangedOnRead = true
        await #expect(throws: ToolFailure.self) {
            try await ClipboardRequest.read.perform(using: board, interactive: { true }, prompt: { _ in true })
        }
        board.ownerChangedOnRead = false
        let result = try await ClipboardRequest.read.perform(using: board, interactive: { true }, prompt: { _ in true })
        let fields = result.structuredContent?.objectValue?["result"]?.objectValue
        #expect(fields?["text"]?.stringValue == valid)
        #expect(fields?["bytes"]?.intValue == ClipboardRequest.byteLimit)
        #expect(board.operations == Array(repeating:"read", count:5))
    }

    @MainActor
    @Test func writesNeverReadRestoreOrEchoAndReportPartialFailure() async throws {
        let request = try ClipboardRequest(["operation":"write", "text":"secret"])
        let board = TestClipboard()
        let result = try await request.perform(using: board, interactive: { true }, prompt: { _ in true })
        #expect(board.data == Data("secret".utf8))
        #expect(board.operations == ["clear","write"])
        #expect(try !String(decoding: JSONEncoder().encode(result), as: UTF8.self).contains("secret"))
        for interrupted in [true, false] {
            let failureBoard = TestClipboard()
            failureBoard.ownerChangedOnClear = interrupted
            failureBoard.writeSucceeds = false
            do {
                _ = try await request.perform(using: failureBoard, interactive: { true }, prompt: { _ in true })
                Issue.record("A partial write was reported as successful")
            } catch let failure as ToolFailure {
                #expect(failure.code == "outcome_unknown")
                #expect(!failure.retryable)
                #expect(!failure.message.contains("secret"))
            }
            #expect(failureBoard.operations == (interrupted ? ["clear"] : ["clear","write"]))
        }
    }
}
