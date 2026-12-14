import ApplicationServices
import Foundation
import MCP

extension SafariMCPServer.AXTextEdit {
    /// A semantic text edit. The selection sent for verification is always
    /// the caller's original selection, even when deletion extends past it.
    init(keyPress args: [String: Value]) throws {
        typealias Server = SafariMCPServer
        let literal = try Server.requiredKey(args)
        let key = literal.lowercased()
        let insertion: String
        switch key {
        case "shift+arrowleft", "shift+arrowright", "shift+home", "shift+end",
             "backspace", "delete", "arrowleft", "arrowright", "home", "end", "cmd+a", "meta+a": insertion = ""
        case "space": insertion = " "
        case "enter":
            // The resulting newline requires a textarea in both the DOM
            // measurement and the AX role check. Never submit a form.
            insertion = "\n"
        default:
            guard literal.utf8.count == 1, let byte = literal.utf8.first, (33...126).contains(byte) else {
                throw Server.ToolInputError("Use Backspace, Delete, Space, textarea Enter, one printable ASCII character, ArrowLeft, ArrowRight, Home, End or Meta+A. Add Shift to arrows, Home or End from a caret.")
            }
            insertion = literal
        }
        var fields = args
        fields["text"] = .string(insertion)
        fields["clearFirst"] = false
        let edit = try Self(fields)
        guard let range = edit.selection else {
            throw Server.ToolInputError("Accessibility key edits require the exact current axSelectionStart and axSelectionEnd.")
        }
        // AXSelectedTextRange reports ordered endpoints without direction.
        // Only a collapsed range has an unambiguous anchor for Shift.
        let extend = key.hasPrefix("shift+")
        if extend && range.length != 0 {
            throw Server.ToolInputError("Shift selection requires a collapsed caret with equal selection offsets.")
        }
        let movement = extend ? String(key.dropFirst("shift+".count)) : key
        if let target = Self.selectionDestination(movement, from: range, in: edit.expected) {
            self.uid = edit.uid
            self.expected = edit.expected
            self.selection = range
            self.targetSelection = extend
                ? NSRange(location: min(range.location, target.location), length: abs(target.location - range.location))
                : target
            self.text = edit.expected
            return
        }
        guard range.length == 0, insertion.isEmpty else {
            self = edit
            return
        }

        // AXTextEdit already validated this offset against the exact string's
        // grapheme boundaries. Keep the full cluster intact for either key.
        let original = edit.expected
        let caret = String.Index(utf16Offset: range.location, in: original)
        var result = original
        if key == "backspace", caret > original.startIndex {
            result.remove(at: original.index(before: caret))
        } else if key == "delete", caret < original.endIndex {
            result.remove(at: caret)
        }
        self.uid = edit.uid
        self.expected = original
        self.selection = range
        self.targetSelection = nil
        self.text = result
    }

    // Logical string movement. These offsets are independent of visual layout.
    private static func selectionDestination(_ key: String, from range: NSRange, in text: String) -> NSRange? {
        let offset: Int
        switch key {
        case "cmd+a", "meta+a":
            return NSRange(location: 0, length: text.utf16.count)
        case "home": offset = 0
        case "end": offset = text.utf16.count
        case "arrowleft":
            let start = String.Index(utf16Offset: range.location, in: text)
            offset = range.length > 0 || start == text.startIndex
                ? range.location : text.index(before: start).utf16Offset(in: text)
        case "arrowright":
            let end = String.Index(utf16Offset: range.upperBound, in: text)
            offset = range.length > 0 || end == text.endIndex
                ? range.upperBound : text.index(after: end).utf16Offset(in: text)
        default: return nil
        }
        return NSRange(location: offset, length: 0)
    }

    func applySelection(read: () -> String?, readSelection: () -> NSRange?,
                        write: (NSRange) throws -> AXError, ready: () throws -> Void) throws -> String {
        guard let selection, let targetSelection, read()?.utf8.elementsEqual(expected.utf8) == true,
              readSelection() == selection else {
            throw SafariMCPServer.directAXUnavailable(editing: true)
        }
        try ready()
        if targetSelection == selection { return "Selection already matched. No write was necessary." }
        guard try write(targetSelection) == .success, readSelection() == targetSelection,
              read()?.utf8.elementsEqual(expected.utf8) == true else {
            throw SafariMCPServer.unverifiedAXEdit()
        }
        return "Changed the selection and verified the range and unchanged text through Accessibility and the page."
    }
}
