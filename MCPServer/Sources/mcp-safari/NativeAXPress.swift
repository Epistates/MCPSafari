import AppKit
import ApplicationServices
import CryptoKit
import Foundation
import MCP

extension SafariMCPServer {
    enum AXControlKind: String, Decodable, CaseIterable, Sendable {
        case button, file, checkbox, radio, link, text, search, textarea

        var role: String {
            switch self {
            case .button, .file: kAXButtonRole
            case .link: "AXLink"
            case .checkbox: kAXCheckBoxRole
            case .radio: kAXRadioButtonRole
            case .text, .search: kAXTextFieldRole
            case .textarea: kAXTextAreaRole
            }
        }

        var isText: Bool { self == .text || self == .search || self == .textarea }

        func acceptsSubrole(_ subrole: String?) -> Bool {
            guard isText else { return false }
            if self == .search { return subrole == kAXSearchFieldSubrole }
            return subrole == nil || subrole == ""
        }
    }

    struct AXPressPoint: Decodable, Equatable, Sendable {
        let x, y, scrollX, scrollY: Double

        static func requested(_ args: [String: Value]) -> CGPoint? {
            guard let x = SafariMCPServer.numberValue(args["x"]), let y = SafariMCPServer.numberValue(args["y"]),
                  x.isFinite, y.isFinite, x >= 0, y >= 0 else { return nil }
            return CGPoint(x: x, y: y)
        }
    }

    /// A measurement from the selected tab's existing top-frame listener.
    /// The ID or label and full URL cross the bridge only as digests.
    struct AXControlTarget: Decodable, Equatable, Sendable {
        let kind: AXControlKind
        let token: UUID?
        let nativeTarget: NativeTarget
        let addressDigest: String
        let idDigest: String?
        var labelDigest: String? = nil
        let destinationDigest: String?
        let pageWidth: Double
        let x, y, width, height: Double
        var point: AXPressPoint? = nil

        // A point must have been measured at that exact CSS location. Never
        // substitute a center hit when a listener omitted the point binding.
        func hitPoint(in page: CGRect, requested: CGPoint?) -> CGPoint? {
            guard let rect = expectedFrame(page) else { return nil }
            guard let requested else {
                return point == nil ? CGPoint(x: rect.midX, y: rect.midY) : nil
            }
            guard let point, !kind.isText, point.x == requested.x, point.y == requested.y else { return nil }
            let scale = SafariMCPServer.pageZoom(page: page, cssWidth: pageWidth)
            let hit = CGPoint(x: page.minX + (point.x + point.scrollX) * scale,
                              y: page.minY + (point.y + point.scrollY) * scale)
            guard hit.x.isFinite, hit.y.isFinite, rect.contains(hit) else { return nil }
            return hit
        }

        func expectedFrame(_ page: CGRect) -> CGRect? {
            guard pageWidth > 0, width > 0, height > 0, page.width > 0, page.height > 0 else { return nil }
            let scale = SafariMCPServer.pageZoom(page: page, cssWidth: pageWidth)
            let rect = CGRect(x: page.minX + x * scale, y: page.minY + y * scale, width: width * scale, height: height * scale)
            guard rect.midX.isFinite, rect.midY.isFinite, page.contains(rect) else { return nil }
            return rect
        }

        func matches(role: String?, enabled: Bool?, identifier: String?, label: String? = nil,
                     frame: CGRect?, expected: CGRect) -> Bool {
            guard role == kind.role, enabled == true, let frame, frame.width > 0, frame.height > 0 else { return false }
            if let idDigest {
                guard labelDigest == nil, let identifier, !identifier.isEmpty,
                      SafariMCPServer.pressDigest(identifier) == idDigest else { return false }
            } else {
                guard kind != .file, identifier?.isEmpty != false, let label, !label.isEmpty,
                      SafariMCPServer.pressDigest(label) == labelDigest else { return false }
            }
            return abs(frame.minX - expected.minX) <= 2 && abs(frame.minY - expected.minY) <= 2
                && abs(frame.maxX - expected.maxX) <= 2 && abs(frame.maxY - expected.maxY) <= 2
        }

        // Match the URL exposed by Safari itself, including its query and fragment.
        // A page can repurpose a link without changing its DOM id or bounds.
        func matchesDestination(_ url: URL?) -> Bool {
            guard kind == .link, let url, url.scheme == "https", url.host != nil,
                  url.user == nil, url.password == nil else { return false }
            return SafariMCPServer.pressDigest(url.absoluteString) == destinationDigest
        }

        /// Only proceed when a single Safari window could be the target. A
        /// second matching window with an unreadable URL is still ambiguous.
        func windowIndex(_ windows: [NativeWindowSummary]) -> Int? {
            guard let title = nativeTarget.title, !title.isEmpty, nativeTarget.urlDigest?.count == 64 else { return nil }
            let possible = windows.indices.filter { SafariMCPServer.windowMayBeTarget(windows[$0], nativeTarget) }
            guard possible.count == 1, let index = possible.first, let url = windows[index].url,
                  SafariMCPServer.windowIsTarget(windows[index], nativeTarget),
                  SafariMCPServer.pressDigest(url) == addressDigest else { return nil }
            return index
        }
    }

    nonisolated static func pressDigest(_ value: String) -> String {
        SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// The page receives only a digest to compare. Never return the existing
    /// field value or send the proposed text across the bridge for delivery.
    struct AXTextEdit: Sendable {
        let uid: String
        let expected: String
        let text: String
        let selection: NSRange?
        // Set only by a range-only key. Text edits leave the caret to Safari.
        let targetSelection: NSRange?

        init(_ args: [String: Value]) throws {
            guard let uid = args["uid"]?.stringValue, let text = args["text"]?.stringValue,
                  let replace = args["clearFirst"]?.boolValue else {
                throw ToolInputError("axSetValue requires uid, text and an explicit clearFirst.")
            }
            guard replace || args["axExpectedValue"]?.stringValue != nil else {
                throw ToolInputError("With clearFirst=false, supply the exact current axExpectedValue.")
            }
            let expected = args["axExpectedValue"]?.stringValue ?? ""
            guard [text, expected].allSatisfy({ value in
                value.utf16.count <= 1000 && !value.unicodeScalars.contains {
                    // Foundation also classifies the joiner in emoji sequences as a control.
                    $0 != "\n" && $0.value != 0x200D && CharacterSet.controlCharacters.contains($0)
                }
            }) else {
                throw ToolInputError("axSetValue requires values up to 1000 UTF-16 units without control characters except newline.")
            }
            self.uid = uid
            self.targetSelection = nil
            self.expected = expected
            // All modes perform one whole-field write. Derive the final value
            // solely from caller input, never from an unchecked page value.
            let start = try SafariMCPServer.optionalInt("axSelectionStart", in: args)
            let end = try SafariMCPServer.optionalInt("axSelectionEnd", in: args)
            if start != nil || end != nil {
                guard !replace, let start, let end, start >= 0, start <= end, end <= expected.utf16.count else {
                    throw ToolInputError("Use clearFirst=false and both axSelectionStart and axSelectionEnd within axExpectedValue.")
                }
                let range = NSRange(location: start, length: end - start)
                // Foundation can accept UTF-16 offsets inside a surrogate pair.
                // Check both endpoints against actual character boundaries.
                let boundaries = Set(expected.indices.map { $0.utf16Offset(in: expected) } + [expected.utf16.count])
                guard boundaries.contains(start), boundaries.contains(end),
                      let indices = Range(range, in: expected) else {
                    throw ToolInputError("Selection offsets must be UTF-16 character boundaries.")
                }
                self.selection = range
                self.text = expected.replacingCharacters(in: indices, with: text)
            } else {
                self.selection = nil
                self.text = replace ? text : expected + text
            }
            guard self.text.utf16.count <= 1000 else {
                throw ToolInputError("The resulting value exceeds 1000 UTF-16 units.")
            }
        }

        func measurement(after: Bool) -> [String: AnyCodable] {
            var params = ["native": AnyCodable(true), "axSetValue": AnyCodable(true), "clearFirst": AnyCodable(true),
                          "uid": AnyCodable(uid), "targetLength": AnyCodable(text.utf16.count),
                          "multiline": AnyCodable(text.contains("\n"))]
            var baseline = after ? text : expected
            if let selection = after ? targetSelection : selection {
                // Bind the offsets to the digest so older listeners that ignore
                // selection checks cannot accept an unverified insertion.
                params["axSelectionStart"] = AnyCodable(selection.location)
                params["axSelectionEnd"] = AnyCodable(selection.upperBound)
                baseline += "\0\(selection.location):\(selection.upperBound)"
            }
            params["valueDigest"] = AnyCodable(SafariMCPServer.pressDigest(baseline))
            return params
        }

        func apply(read: () -> String?, readSelection: () -> NSRange? = { nil },
                   write: (String) -> AXError, ready: () throws -> Void) throws -> String {
            guard targetSelection == nil, let current = read(), current.utf8.elementsEqual(expected.utf8),
                  selection == nil || readSelection() == selection else {
                throw directAXUnavailable(editing: true)
            }
            try ready()
            if text.utf8.elementsEqual(expected.utf8) {
                return "The field already matched. No write was necessary."
            }
            guard write(text) == .success, let actual = read(), actual.utf8.elementsEqual(text.utf8) else {
                throw unverifiedAXEdit()
            }
            return "Replaced the field value and verified the exact text through Accessibility and the page."
        }
    }

    nonisolated static func unverifiedAXEdit() -> NativeInputError {
        NativeInputError(failure: ToolFailure(
            code: "outcome_unknown", message: "Could not verify the Accessibility edit. Inspect the field before another action.",
            retryable: false, recoveryAction: "take_snapshot"
        ))
    }

    nonisolated static func ensureDirectAXReady(editing: Bool) throws {
        try ensureNativeInputPermission()
        guard !screenIsLocked() else { throw directAXUnavailable(editing: editing) }
        try UserActivity.ensureIdle()
    }

    nonisolated static func directAXUnavailable(editing: Bool) -> NativeInputError {
        NativeInputError(failure: ToolFailure(
            code: editing ? "native_edit_unavailable" : "native_press_unavailable",
            message: editing
                ? "Could not verify a unique writable field and its current value. No edit was sent."
                : "Could not verify a unique enabled control in the selected Safari page. No press was sent.",
            retryable: false, recoveryAction: "take_snapshot"
        ))
    }

    /// A hit test on Safari's own application returns an element, never an
    /// event destination. Walk only its ancestry up to the first web area.
    /// Reject inner frames, chrome, unrelated windows and nested controls.
    private nonisolated static func accessibleControl(
        _ hit: AXUIElement, in page: AXUIElement
    ) -> AXUIElement? {
        var current = hit
        var control: AXUIElement?
        for _ in 0..<32 {
            guard let role = string(current, kAXRoleAttribute) else { return nil }
            if role == "AXWebArea" { return CFEqual(page, current) ? control : nil }
            if AXControlKind.allCases.contains(where: { $0.role == role }) {
                guard control == nil else { return nil }
                control = current
            }
            guard let parent = element(attribute(current, kAXParentAttribute)) else { return nil }
            current = parent
        }
        return nil
    }

    nonisolated static func directAXTarget(_ raw: String?, editing: Bool, filePicker: Bool = false) -> AXControlTarget? {
        guard let raw, let target = try? JSONDecoder().decode(AXControlTarget.self, from: Data(raw.utf8)),
              (target.idDigest != nil) != (target.labelDigest != nil), !filePicker || target.idDigest != nil,
              (target.kind == .file) == filePicker, !filePicker || (!editing && target.point == nil),
              target.kind.isText == editing, (target.token != nil) == editing,
              (target.destinationDigest != nil) == (target.kind == .link) else { return nil }
        return target
    }

    nonisolated static func performDirectAX(
        _ raw: String?, edit: AXTextEdit?, deadline: Double?, requestedPoint: CGPoint? = nil, filePicker: Bool = false
    ) async throws -> String {
        let start = ContinuousClock.now
        let editing = edit != nil
        let unavailable = directAXUnavailable(editing: editing)
        func ready() throws {
            try ensureDirectAXReady(editing: editing)
            try Task.checkCancellation()
            try checkNativeDeadline(deadline)
            guard start.duration(to: .now) < .seconds(2) else { throw unavailable }
        }
        try ready()
        guard let target = directAXTarget(raw, editing: editing, filePicker: filePicker),
              NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Safari").count == 1
        else { throw unavailable }

        let windows = safariWindows()
        guard !windows.isEmpty, windows.count <= 32 else { throw unavailable }
        var summaries: [NativeWindowSummary] = []
        for window in windows {
            guard start.duration(to: .now) < .seconds(2) else { throw unavailable }
            let summary = windowSummary(window, lookingFor: target.nativeTarget)
            guard !summary.frame.isNull, summary.title != nil else { throw unavailable }
            summaries.append(summary)
        }
        guard let index = target.windowIndex(summaries),
              let area = largestWebArea(in: windows[index]), let page = summaries[index].page,
              let expected = target.expectedFrame(page), summaries[index].frame.contains(expected),
              let hitPoint = target.hitPoint(in: page, requested: requestedPoint),
              let app = safariApplicationForPress(windows[index]) else { throw unavailable }

        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(app, Float(hitPoint.x), Float(hitPoint.y), &hit) == .success,
              let hit, let control = accessibleControl(hit, in: area),
              let window = element(attribute(control, kAXWindowAttribute)), CFEqual(windows[index], window),
              windowSummary(window, lookingFor: target.nativeTarget) == summaries[index],
              let currentArea = largestWebArea(in: window), CFEqual(area, currentArea) else { throw unavailable }

        // A failed read must never count as proof of an absent DOM ID.
        var rawIdentifier: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(control, "AXDOMIdentifier" as CFString, &rawIdentifier)
        guard status == .noValue || status == .attributeUnsupported || (status == .success && rawIdentifier is String),
              target.matches(role: string(control, kAXRoleAttribute), enabled: attribute(control, kAXEnabledAttribute) as? Bool,
                             identifier: rawIdentifier as? String,
                             label: target.labelDigest == nil ? nil : string(control, kAXDescriptionAttribute),
                             frame: frame(of: control), expected: expected)
        else { throw unavailable }

        if let edit {
            guard target.kind == .textarea || !edit.text.contains("\n") else { throw unavailable }
            let value = kAXValueAttribute as CFString
            let selectedRange = kAXSelectedTextRangeAttribute as CFString
            let attributeToWrite = edit.targetSelection == nil ? value : selectedRange
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(control, attributeToWrite, &settable) == .success, settable.boolValue else {
                throw unavailable
            }
            func readText() -> String? {
                var subrole: CFTypeRef?
                let status = AXUIElementCopyAttributeValue(control, kAXSubroleAttribute as CFString, &subrole)
                if status == .success {
                    guard let name = subrole as? String, target.kind.acceptsSubrole(name) else { return nil }
                } else {
                    guard (status == .noValue || status == .attributeUnsupported),
                          target.kind.acceptsSubrole(nil) else { return nil }
                }
                return string(control, kAXValueAttribute)
            }
            func readSelection() -> NSRange? {
                var range = CFRange()
                guard let raw = attribute(control, kAXSelectedTextRangeAttribute),
                      CFGetTypeID(raw) == AXValueGetTypeID(),
                      AXValueGetValue(unsafeDowncast(raw, to: AXValue.self), .cfRange, &range),
                      range.location >= 0, range.location <= 1000,
                      range.length >= 0, range.length <= 1000 - range.location else { return nil }
                return NSRange(location: range.location, length: range.length)
            }
            if edit.targetSelection != nil {
                return try edit.applySelection(read: readText, readSelection: readSelection, write: { range in
                    var targetRange = CFRange(location: range.location, length: range.length)
                    guard let encoded = AXValueCreate(.cfRange, &targetRange) else { throw unavailable }
                    return AXUIElementSetAttributeValue(control, selectedRange, encoded)
                }, ready: ready)
            }
            return try edit.apply(read: readText, readSelection: readSelection,
                                  write: { AXUIElementSetAttributeValue(control, value, $0 as CFString) }, ready: ready)
        }
        if target.kind == .link, !target.matchesDestination(attribute(control, kAXURLAttribute) as? URL) {
            throw unavailable
        }
        try ready()
        return try submitAXPress { AXUIElementPerformAction(control, kAXPressAction as CFString) }
    }

    private nonisolated static func safariApplicationForPress(_ window: AXUIElement) -> AXUIElement? {
        var pid: pid_t = 0
        guard AXUIElementGetPid(window, &pid) == .success, pid > 0 else { return nil }
        return AXUIElementCreateApplication(pid)
    }

    nonisolated static func submitAXPress(_ perform: () -> AXError) throws -> String {
        guard perform() == .success else {
            throw NativeInputError(failure: ToolFailure(
                code: "outcome_unknown", message: "Safari did not confirm the Accessibility press. Check page state before retrying.",
                retryable: false, recoveryAction: "take_snapshot"
            ))
        }
        return "Safari accepted one Accessibility press. Check page state to verify the effect."
    }
}
