import Foundation
import MCP
import Testing
@testable import MCPSafari

struct NativeAXKeyTests {
    typealias Server = SafariMCPServer
    typealias Args = [String: Value]

    private func request(_ key: String, _ text: String, _ start: Int, _ end: Int) -> Args {
        ["native": true, "axSetValue": true, "uid": "f0e17", "tabId": "p1t4", "key": .string(key),
         "axExpectedValue": .string(text), "axSelectionStart": .int(start), "axSelectionEnd": .int(end)]
    }

    @Test func caretDeletionChecksTheOriginalCaretAndRemovesOneGrapheme() throws {
        for cluster in ["🙂", "e\u{301}", "🇨🇦", "👩🏽‍💻", "\n"] {
            let initial = "a" + cluster + "b"
            for (key, caret) in [("Backspace", 1 + cluster.utf16.count), ("Delete", 1)] {
                let args = request(key, initial, caret, caret)
                try Server.preflight(tool: "press_key", arguments: args)
                let edit = try Server.AXTextEdit(keyPress: args)
                #expect(edit.text == "ab")
                #expect(edit.selection == NSRange(location: caret, length: 0))
                let before = edit.measurement(after: false)
                #expect(before["valueDigest"]?.stringValue == Server.pressDigest(initial + "\0\(caret):\(caret)"))
                #expect(before["key"] == nil && before["text"] == nil && before["axExpectedValue"] == nil)
                #expect(edit.measurement(after: true)["valueDigest"]?.stringValue == Server.pressDigest("ab"))
            }
        }
    }

    @Test func selectionsAndFieldEdgesHaveExplicitResults() throws {
        for key in ["Backspace", "Delete", "Space"] {
            let edit = try Server.AXTextEdit(keyPress: request(key, "a🙂b", 1, 3))
            #expect(edit.text == (key == "Space" ? "a b" : "ab"))
        }
        #expect(try Server.AXTextEdit(keyPress: request("Space", "", 0, 0)).text == " ")
        for (key, caret) in [("Backspace", 0), ("Delete", 1)] {
            let edit = try Server.AXTextEdit(keyPress: request(key, "a", caret, caret))
            var writes = 0
            _ = try edit.apply(read: { "a" }, readSelection: { NSRange(location: caret, length: 0) },
                               write: { _ in writes += 1; return .success }, ready: {})
            #expect(writes == 0)
        }
    }

    @Test func insertionPreservesLiteralCaseAndReplacesExactlyOneSelection() throws {
        for key in ["A", "z", "0", "+", "~", "\\", "\""] {
            let args = request(key, "a🙂b", 1, 3)
            try Server.preflight(tool: "press_key", arguments: args)
            let edit = try Server.AXTextEdit(keyPress: args)
            #expect(edit.text == "a" + key + "b")
            #expect(edit.selection == NSRange(location: 1, length: 2))
            #expect(edit.measurement(after: false)["multiline"]?.value as? Bool == false)
            #expect(try Server.AXTextEdit(keyPress: request(key, "ab", 1, 1)).text == edit.text)
        }
    }

    @Test func enterRequiresAMultilineTargetAndTheOriginalSelection() throws {
        let args = request("Enter", "a🙂b", 1, 3)
        try Server.preflight(tool: "press_key", arguments: args)
        let edit = try Server.AXTextEdit(keyPress: args)
        #expect(edit.text == "a\nb")
        #expect(try Server.AXTextEdit(keyPress: request("enter", "ab", 1, 1)).text == edit.text)
        for after in [false, true] {
            let params = edit.measurement(after: after)
            #expect(params["multiline"]?.value as? Bool == true)
            #expect(params["targetLength"]?.value as? Int == 3)
            #expect(params["key"] == nil && params["submitKey"] == nil && params["text"] == nil)
        }
        var writes = 0
        #expect(throws: Server.NativeInputError.self) {
            try edit.apply(read: { "a🙂b" }, readSelection: { NSRange(location: 1, length: 0) },
                           write: { _ in writes += 1; return .success }, ready: {})
        }
        #expect(writes == 0)
    }

    @Test func malformedAndIncompleteRequestsCannotFallBackToKeyboardInput() throws {
        let args = request("Delete", "a🙂b", 1, 1)
        for field in args.keys {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "press_key", arguments: args.filter { $0.key != field })
            }
        }
        for invalid: Args in [
            ["native": false], ["axSetValue": false], ["uid": "f2e9"], ["key": "Meta+Delete"],
            ["key": "Shift+Home", "axSelectionEnd": 3], ["key": "Shift+Delete"], ["key": "Tab"], ["key": "Shift+Enter"], ["key": "ab"], ["key": "🙂"], ["key": "\u{7f}"],
            ["key": "\n"], ["axSelectionEnd": 2], ["axSelectionStart": -1], ["axSelectionEnd": 10],
            ["key": "Enter", "axExpectedValue": .string(String(repeating: "x", count: 1000))],
            ["key": "Space", "axExpectedValue": .string(String(repeating: "x", count: 1000))]
        ] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "press_key", arguments: args.merging(invalid) { $1 })
            }
        }
        try Server.preflight(tool: "press_key", arguments: ["key": "Backspace", "native": true])
        try Server.preflight(tool: "press_key", arguments: ["key": "Delete"])
    }

    @Test func editingRequiresPermissionForBothTools() throws {
        let restricted = try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "press_key,run_steps"])
        let args = request("Space", "ab", 1, 1)
        #expect(throws: ToolFailure.self) { try restricted.authorize("press_key", args) }
        #expect(throws: ToolFailure.self) {
            try restricted.authorize("run_steps", ["steps": [["tool": "press_key", "arguments": .object(args)]]])
        }
        try restricted.authorize("press_key", ["key": "Enter"])
        try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "press_key,type_text"]).authorize("press_key", args)
    }
}

extension NativeAXKeyTests {
    @Test func logicalMovementNeverChangesTextAndRequiresADigestOfTheResultingRange() throws {
        let original = "a🙂b"
        for (key, start, end, location, count) in [
            ("ArrowLeft", 3, 3, 1, 0), ("ArrowRight", 1, 1, 3, 0),
            ("ArrowLeft", 1, 3, 1, 0), ("ArrowRight", 1, 3, 3, 0),
            ("ArrowLeft", 0, 0, 0, 0), ("ArrowRight", 4, 4, 4, 0),
            ("Home", 1, 3, 0, 0), ("End", 1, 3, 4, 0),
            ("Meta+A", 1, 1, 0, 4), ("Cmd+a", 0, 4, 0, 4),
            ("Shift+ArrowLeft", 3, 3, 1, 2), ("Shift+ArrowRight", 1, 1, 1, 2),
            ("Shift+Home", 3, 3, 0, 3), ("Shift+End", 1, 1, 1, 3),
            ("Shift+ArrowLeft", 0, 0, 0, 0), ("Shift+End", 4, 4, 4, 0)
        ] {
            let args = request(key, original, start, end)
            try Server.preflight(tool: "press_key", arguments: args)
            let edit = try Server.AXTextEdit(keyPress: args)
            #expect(edit.text == original)
            let target = NSRange(location: location, length: count)
            #expect(edit.targetSelection == target)
            let after = edit.measurement(after: true)
            #expect(after["valueDigest"]?.stringValue == Server.pressDigest(original + "\0\(location):\(location + count)"))
            #expect(after["axSelectionStart"]?.value as? Int == location)
            #expect(after["axSelectionEnd"]?.value as? Int == location + count)
            var actual = NSRange(location: start, length: end - start)
            let unchanged = actual == target
            var writes = 0
            _ = try edit.applySelection(read: { original }, readSelection: { actual }, write: { range in
                writes += 1
                actual = range
                return .success
            }, ready: {})
            #expect(actual == target)
            #expect(writes == (unchanged ? 0 : 1))
        }
    }

    @Test func staleOrUnverifiedMovementNeverReplays() throws {
        let edit = try Server.AXTextEdit(keyPress: request("Meta+A", "text", 0, 0))
        var writes = 0
        #expect(throws: Server.NativeInputError.self) {
            try edit.applySelection(read: { "text" }, readSelection: { nil },
                                    write: { _ in writes += 1; return .success }, ready: {})
        }
        #expect(writes == 0)
        do {
            _ = try edit.applySelection(read: { "text" }, readSelection: { NSRange(location: 0, length: 0) },
                                        write: { _ in writes += 1; return .success }, ready: {})
            Issue.record("An unchanged selection must fail confirmation")
        } catch let error as Server.NativeInputError {
            #expect(error.failure.code == "outcome_unknown")
            #expect(!error.failure.retryable)
        }
        #expect(writes == 1)
    }

    @Test func searchFieldsRequireAnExactAccessibilitySubrole() {
        let search = Server.AXControlKind.search
        #expect(search.isText)
        #expect(search.role == "AXTextField")
        #expect(search.acceptsSubrole("AXSearchField"))
        #expect(!search.acceptsSubrole(nil))
        #expect(!Server.AXControlKind.text.acceptsSubrole("AXSearchField"))
        for kind in Server.AXControlKind.allCases {
            #expect(!kind.acceptsSubrole("AXSecureTextField"))
        }
    }
}
