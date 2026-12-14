import ApplicationServices
import Foundation
import MCP
import Testing
@testable import MCPSafari

struct NativeAXPressTests {
    private typealias Server = SafariMCPServer

    private let address = "https://example.org/page#section"
    private var target: Server.AXControlTarget {
        .init(kind: .button, token: nil, nativeTarget: .init(left: 20, top: 40, width: 1000, height: 800, title: "Form", urlDigest: Server.urlDigest(address)),
              addressDigest: Server.pressDigest(address), idDigest: Server.pressDigest("save"), destinationDigest: nil, pageWidth: 500,
              x: 10, y: 50, width: 100, height: 40)
    }

    @Test func selectorPressRequiresOneBoundedTarget() throws {
        let args: [String:Value] = ["native":true, "axPress":true, "tabId":"p0t7", "selector":"button.save"]
        try Server.preflight(tool:"click", arguments:args)
        for extra: [String:Value] in [["uid":"f0e1"], ["selector":""], ["selector":.string(String(repeating:"x", count:1025))],
                                     ["x":2,"y":1], ["force":true]] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool:"click", arguments:args.merging(extra) { $1 })
            }
        }
    }

    @Test func requiresExplicitTopFrameUIDForElementPress() throws {
        let args: [String: Value] = ["native": true, "axPress": true, "tabId": "p0t7", "uid": "f0e123"]
        try Server.preflight(tool: "click", arguments: args)
        for invalid: [String: Value] in [["native": false], ["uid": "f1e1"], ["uid": "f0e1oops"],
                                        ["force": true], ["doubleClick": true], ["contextClick": true]] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "click", arguments: args.merging(invalid) { _, new in new })
            }
        }
        for key in ["native", "tabId", "uid"] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "click", arguments: args.filter { $0.key != key })
            }
        }
    }

    @Test func pointPressRequiresAnExactViewportPairAndVerifiedZoomedHit() throws {
        let args: [String:Value] = ["native":true, "axPress":true, "tabId":"p0t7", "x":16.5, "y":38]
        try Server.preflight(tool: "click", arguments: args)
        for extra: [String:Value] in [
            ["uid":"f0e1"], ["x":-1], ["y":-1], ["y":.null], ["x":.null],
            ["frameId":0], ["doubleClick":true], ["force":true], ["tabId":.null], ["native":false]
        ] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "click", arguments: args.merging(extra) { $1 })
            }
        }
        let request = try #require(Server.AXPressPoint.requested(args))
        let page = CGRect(x: 20, y: 80, width: 1000, height: 2500)
        var element = target
        #expect(element.hitPoint(in: page, requested: request) == nil)
        #expect(element.hitPoint(in: page, requested: nil) == CGPoint(x: 140, y: 220))
        element.point = .init(x: 16.5, y: 38, scrollX: 5, scrollY: 20)
        #expect(element.hitPoint(in: page, requested: request) == CGPoint(x: 63, y: 196))
        #expect(element.hitPoint(in: page, requested: nil) == nil)
        #expect(element.hitPoint(in: page, requested: CGPoint(x: 16, y: 38)) == nil)
        element.point = .init(x: 16.5, y: 38, scrollX: 5, scrollY: 100)
        #expect(element.hitPoint(in: page, requested: request) == nil)
    }

    @Test func requiresUniqueWindowAndExactAddress() {
        var window = Server.NativeWindowSummary(frame: CGRect(x: 20, y: 40, width: 1_000, height: 800),
                                                title: "Form", url: address)
        #expect(target.windowIndex([window]) == 0)
        #expect(target.windowIndex([window, window]) == nil)
        window.url = "https://example.org/page#changed"
        #expect(target.windowIndex([window]) == nil)
        window.url = nil
        #expect(target.windowIndex([window]) == nil)
    }

    @Test func verifiesRoleIDEnabledAndGeometryAtPageZoom() throws {
        let expected = try #require(target.expectedFrame(CGRect(x: 20, y: 80, width: 1_000, height: 2_500)))
        #expect(expected == CGRect(x: 40, y: 180, width: 200, height: 80))
        #expect(target.expectedFrame(.zero) == nil)
        func matches(_ role: String = "AXButton", _ enabled: Bool? = true, id: String? = "save", dx: CGFloat = 0) -> Bool {
            target.matches(role: role, enabled: enabled, identifier: id, frame: expected.offsetBy(dx: dx, dy: 0), expected: expected)
        }
        #expect(matches())
        #expect(!matches("AXLink"))
        #expect(!matches("AXButton", false))
        #expect(!matches("AXButton", nil))
        #expect(!matches(id: "cancel"))
        #expect(!matches(id: nil))
        #expect(!matches(dx: 3))
    }

    @Test func labelBindingRequiresExactDescriptionAndNoCompetingID() throws {
        let frame = CGRect(x: 40, y: 180, width: 200, height: 80)
        let bound = Server.AXControlTarget(kind: .button, token: nil, nativeTarget: target.nativeTarget,
              addressDigest: target.addressDigest, idDigest: nil, labelDigest: Server.pressDigest("Save"),
              destinationDigest: nil, pageWidth: 500, x: 10, y: 50, width: 100, height: 40)
        func matches(_ label: String?, id: String? = nil) -> Bool {
            bound.matches(role: "AXButton", enabled: true, identifier: id, label: label, frame: frame, expected: frame)
        }
        #expect(matches("Save"))
        #expect(matches("Save", id: ""))
        #expect(!matches("Save", id: "save"))
        #expect(!matches("save"))
        #expect(!matches(nil))
        #expect(!target.matches(role: "AXButton", enabled: true, identifier: nil, label: "save", frame: frame, expected: frame))
    }

    @Test func linkRequiresAccessibilityURLAndExactDestination() throws {
        let link = Server.AXControlTarget(kind: .link, token: nil, nativeTarget: target.nativeTarget,
              addressDigest: target.addressDigest, idDigest: target.idDigest,
              destinationDigest: Server.pressDigest("https://example.org/details?id=1#part"),
              pageWidth: 500, x: 10, y: 50, width: 100, height: 40)
        #expect(link.kind.role == "AXLink")
        #expect(link.matchesDestination(URL(string: "https://example.org/details?id=1#part")))
        #expect(!link.matchesDestination(URL(string: "https://example.org/details?id=1")))
        #expect(!link.matchesDestination(URL(string: "https://example.org/details?id=2#part")))
        #expect(!link.matchesDestination(nil))
    }

    @Test func neverRetriesUnknownPress() throws {
        var calls = 0
        do {
            _ = try Server.submitAXPress {
                calls += 1
                return .cannotComplete
            }
            Issue.record("A timed-out press must be reported as outcome unknown")
        } catch let error as Server.NativeInputError {
            #expect(error.failure.code == "outcome_unknown")
            #expect(error.failure.retryable == false)
        }
        #expect(calls == 1)
    }
}

extension NativeAXPressTests {
    private var textArgs: [String: Value] {
        ["native": true, "axSetValue": true, "tabId": "p0t7", "uid": "f0e123",
         "clearFirst": true, "text": "Résumé 📄", "axExpectedValue": "Draft"]
    }

    @Test func replacementRequiresBoundTargetAndNeverUsesKeyboardOptions() throws {
        try Server.preflight(tool: "type_text", arguments: textArgs)
        try Server.preflight(tool: "type_text", arguments: textArgs.filter { $0.key != "axExpectedValue" })
        for key in ["native", "tabId", "uid", "clearFirst", "text", "axSetValue"] {
            var args = textArgs
            args.removeValue(forKey: key)
            if key == "axSetValue" { args["native"] = false }
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "type_text", arguments: args)
            }
        }
        for invalid: [String: Value] in [
            ["native": false], ["uid": "f2e4"], ["uid": "f0ex"],
            ["submitKey": "Enter"], ["selector": "#other"], ["perKey": true], ["editor": "ace"],
            ["text": .string(String(repeating: "😀", count: 501))], ["text": "a\0b"], ["axExpectedValue": "a\rb"]
        ] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "type_text", arguments: textArgs.merging(invalid) { _, new in new })
            }
        }
    }

    @Test func guardedAppendRequiresAnExplicitBaselineAndBoundsTheFinalValue() throws {
        var args = textArgs
        args["clearFirst"] = false
        args["axExpectedValue"] = .string(String(repeating: "😀", count: 499))
        args["text"] = "😀"
        try Server.preflight(tool: "type_text", arguments: args)
        #expect(try Server.AXTextEdit(args).text.utf16.count == 1000)
        args["text"] = "😀!"
        #expect(throws: Server.ToolInputError.self) {
            try Server.preflight(tool: "type_text", arguments: args)
        }
        args.removeValue(forKey: "axExpectedValue")
        #expect(throws: Server.ToolInputError.self) {
            try Server.preflight(tool: "type_text", arguments: args)
        }
    }

    @Test func guardedAppendVerifiesTheWholeValueAndRejectsReplay() throws {
        var args = textArgs
        args["clearFirst"] = false
        args["text"] = "\nSecond line"
        let edit = try Server.AXTextEdit(args)
        let result = "Draft\nSecond line"
        let measurement = edit.measurement(after: true)
        #expect(measurement["valueDigest"]?.stringValue == Server.pressDigest(result))
        #expect(measurement["targetLength"]?.value as? Int == result.utf16.count)
        #expect(measurement["multiline"]?.value as? Bool == true)
        #expect(measurement["clearFirst"]?.value as? Bool == true)
        #expect(measurement["text"] == nil && measurement["axExpectedValue"] == nil)
        var value = edit.expected
        var writes = 0
        func write(_ new: String) -> AXError {
            writes += 1
            value = new
            return .success
        }
        _ = try edit.apply(read: { value }, write: write, ready: {})
        #expect(value == result)
        #expect(throws: Server.NativeInputError.self) {
            _ = try edit.apply(read: { value }, write: write, ready: {})
        }
        #expect(writes == 1)
    }

    @Test func selectedRangeRequiresBothChecksAndReplacesExactlyOneUTF16Span() throws {
        let args = textArgs.merging([
            "clearFirst": false, "text": "new", "axExpectedValue": "a📄b",
            "axSelectionStart": 1, "axSelectionEnd": 3
        ]) { $1 }
        try Server.preflight(tool: "type_text", arguments: args)
        let edit = try Server.AXTextEdit(args)
        #expect(edit.text == "anewb")
        let before = edit.measurement(after: false)
        #expect(before["valueDigest"]?.stringValue == Server.pressDigest("a📄b\u{0}1:3"))
        #expect(before["axSelectionStart"]?.value as? Int == 1)
        #expect(before["axSelectionEnd"]?.value as? Int == 3)
        let after = edit.measurement(after: true)
        #expect(after["valueDigest"]?.stringValue == Server.pressDigest("anewb"))
        #expect(after["axSelectionStart"] == nil && after["axSelectionEnd"] == nil)
        var value = edit.expected
        var writes = 0
        func write(_ new: String) -> AXError {
            writes += 1
            value = new
            return .success
        }
        for stale: NSRange? in [nil, NSRange(location: 1, length: 0), NSRange(location: 0, length: 2)] {
            #expect(throws: Server.NativeInputError.self) {
                _ = try edit.apply(read: { value }, readSelection: { stale }, write: write, ready: {})
            }
        }
        #expect(writes == 0)
        _ = try edit.apply(read: { value }, readSelection: { NSRange(location: 1, length: 2) }, write: write, ready: {})
        #expect(writes == 1)
        #expect(value == "anewb")
        let caret = try Server.AXTextEdit(args.merging(["axSelectionStart": 3]) { $1 })
        #expect(caret.text == "a📄newb")
        for key in ["axSelectionStart", "axSelectionEnd", "axExpectedValue", "axSetValue"] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "type_text", arguments: args.filter { $0.key != key })
            }
        }
        for invalid: [String: Value] in [
            ["axSelectionStart": 2], ["axSelectionEnd": 2], ["axSelectionEnd": 5],
            ["axSelectionStart": -1], ["axSelectionEnd": 0], ["axSelectionEnd": 1.5],
            ["clearFirst": true], ["text": .string(String(repeating: "a", count: 999))]
        ] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool: "type_text", arguments: args.merging(invalid) { $1 })
            }
        }
    }

    @Test func measurementDoesNotForwardText() throws {
        let edit = try Server.AXTextEdit(textArgs)
        for after in [true, false] {
            let payload = edit.measurement(after: after)
            let expected = after ? edit.text : edit.expected
            #expect(payload["valueDigest"]?.stringValue == Server.pressDigest(expected))
            #expect(payload["targetLength"]?.value as? Int == edit.text.utf16.count)
            #expect(payload["text"] == nil)
            #expect(payload["axExpectedValue"] == nil)
        }
    }

    @Test func editRequiresExactPriorTextAndReadback() throws {
        let edit = try Server.AXTextEdit(textArgs)
        var value = edit.expected
        var writes = 0
        func write(_ new: String) -> AXError {
            writes += 1
            value = new
            return .success
        }
        _ = try edit.apply(read: { value }, write: write, ready: {})
        #expect(writes == 1)
        #expect(value == edit.text)
        // String equality in Swift ordinarily accepts alternate normalization.
        // This comparison must agree with the page's byte-exact digest.
        let exact = try Server.AXTextEdit(["uid": "f0e123", "clearFirst": true, "text": "", "axExpectedValue": "é"])
        #expect(throws: Server.NativeInputError.self) {
            _ = try exact.apply(read: { "e\u{301}" }, write: write, ready: {})
        }
        #expect(throws: CancellationError.self) {
            _ = try edit.apply(read: { edit.expected }, write: write, ready: { throw CancellationError() })
        }
        let noChange = try Server.AXTextEdit(["uid": "f0e123", "clearFirst": true, "text": "Draft", "axExpectedValue": "Draft"])
        _ = try noChange.apply(read: { "Draft" }, write: write, ready: {})
        #expect(writes == 1)
    }

    @Test func unverifiedEditDoesNotRetryOrReturnText() throws {
        let edit = try Server.AXTextEdit(textArgs)
        for result in [AXError.cannotComplete, AXError.success] {
            var calls = 0
            do {
                _ = try edit.apply(read: { edit.expected }, write: { _ in calls += 1; return result }, ready: {})
                Issue.record("Expected failure for missing readback")
            } catch let error as Server.NativeInputError {
                #expect(error.failure.code == "outcome_unknown")
                #expect(!error.failure.retryable)
                #expect(!error.failure.message.contains(edit.text))
            }
            #expect(calls == 1)
        }
    }

    @Test func measurementIdentityIncludesControlKindAndInstance() {
        func raw(_ kind: String, _ token: UUID? = nil) -> String {
            let identity = token.map { "\"token\":\"\($0)\"," } ?? ""
            return """
            {"kind":"\(kind)",\(identity)"idDigest":"id","addressDigest":"address",
             "nativeTarget":{"left":1,"top":1,"width":500,"height":500},
             "pageWidth":480,"x":10,"y":10,"width":200,"height":20}
            """
        }
        let first = UUID()
        let label = raw("button").replacingOccurrences(of: "idDigest", with: "labelDigest")
        #expect(Server.directAXTarget(label, editing: false)?.labelDigest == "id")
        #expect(Server.directAXTarget(label.replacingOccurrences(of: "button", with: "file"), editing: false, filePicker: true) == nil)
        let both = label.replacingOccurrences(of: "addressDigest", with: #"idDigest":"other","addressDigest"#)
        #expect(Server.directAXTarget(both, editing: false) == nil)
        #expect(Server.directAXTarget(raw("link"), editing: false) == nil)
        #expect(Server.directAXTarget(raw("file"), editing: false) == nil)
        #expect(Server.directAXTarget(raw("file"), editing: false, filePicker: true)?.kind.role == kAXButtonRole)
        #expect(Server.directAXTarget(raw("button"), editing: false, filePicker: true) == nil)
        #expect(Server.directAXTarget(raw("text", first), editing: true, filePicker: true) == nil)
        #expect(Server.directAXTarget(raw("radio"), editing: false)?.kind.role == kAXRadioButtonRole)
        #expect(Server.directAXTarget(raw("checkbox"), editing: false)?.kind.role == kAXCheckBoxRole)
        #expect(Server.directAXTarget(raw("text", first), editing: true)?.kind.role == kAXTextFieldRole)
        #expect(Server.directAXTarget(raw("text", first), editing: true) != Server.directAXTarget(raw("text", UUID()), editing: true))
        #expect(Server.directAXTarget(raw("textarea"), editing: true) == nil)
        #expect(Server.directAXTarget(raw("text", first), editing: false) == nil)
        #expect(Server.directAXTarget(raw("button", first), editing: true) == nil)
        #expect(Server.directAXTarget(raw("password", first), editing: true) == nil)
    }
}
