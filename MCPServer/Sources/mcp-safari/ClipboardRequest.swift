import AppKit
import MCP

/// Restrict production access to the explicit UTF-8 plain text representation.
/// Tests use an in-memory implementation and injected confirmation callbacks.
@MainActor
protocol ClipboardAccess {
    var changeCount: Int { get }
    func readText() -> Data?
    func beginReplacement() -> Int
    func writeText(_ data: Data) -> Bool
}

struct SystemClipboard: ClipboardAccess {
    var changeCount: Int { NSPasteboard.general.changeCount }
    func readText() -> Data? { NSPasteboard.general.data(forType: .string) }
    func beginReplacement() -> Int { NSPasteboard.general.clearContents() }
    func writeText(_ data: Data) -> Bool { NSPasteboard.general.setData(data, forType: .string) }
}

enum ClipboardRequest: Sendable {
    case read
    case write(Data)

    static let byteLimit = 16 * 1024
    static let definition = Tool(
        name: "clipboard",
        description: "Read plain text from the macOS clipboard or replace all contents with plain text. Each call requires local confirmation. Reads send up to 16 KiB of text to this client. Writes do not paste into Safari.",
        inputSchema: [
            "type": "object", "required": ["operation"], "additionalProperties": false,
            "properties": [
                "operation": ["type": "string", "enum": ["read", "write"]],
                "text": ["type": "string", "maxLength": .int(byteLimit), "description": "Write only. At most 16384 UTF-8 bytes."],
            ],
            "oneOf": [
                ["properties": ["operation": ["const": "read"]], "not": ["required": ["text"]]],
                ["properties": ["operation": ["const": "write"]], "required": ["text"]],
            ],
        ],
        annotations: .init(readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true)
    )

    init(_ args: [String: Value]) throws {
        switch args["operation"]?.stringValue {
        case "read" where args["text"] == nil:
            self = .read
        case "write":
            guard let text = args["text"]?.stringValue, text.utf8.count <= Self.byteLimit else {
                throw SafariMCPServer.ToolInputError("Clipboard writes require text of at most 16384 UTF-8 bytes.")
            }
            self = .write(Data(text.utf8))
        default:
            throw SafariMCPServer.ToolInputError("Use operation read without text or write with text.")
        }
    }

    private var message: String {
        switch self {
        case .read:
            "Send the current clipboard text to the MCP client once? This may disclose passwords or other private data. Deny unless you requested this and know the contents."
        case .write(let data):
            "Replace everything on your clipboard with \(data.count) bytes of plain text from the MCP client? This discards the current contents. Deny unless you requested this."
        }
    }

    @MainActor
    func perform(
        using board: some ClipboardAccess,
        interactive: @Sendable () -> Bool = NativeApproval.interactiveSession,
        prompt: (@Sendable (String) async -> Bool)? = nil
    ) async throws -> CallTool.Result {
        let denied = ToolFailure(code: "clipboard_not_approved", message: "Clipboard access requires local approval.",
                                 retryable: false, recoveryAction: "ask_user")
        let changed = ToolFailure(code: "clipboard_changed", message: "Clipboard contents changed. No text was sent or replaced.",
                                  retryable: false, recoveryAction: "ask_user")
        try Task.checkCancellation()
        guard interactive() else { throw denied }
        let version = board.changeCount
        try await NativeApproval.clipboard.requireConsent(message, denied: denied, interactive: interactive, prompt: prompt)
        try Task.checkCancellation()
        guard board.changeCount == version else { throw changed }
        switch self {
        case .read:
            let data = board.readText()
            guard board.changeCount == version else { throw changed }
            guard let data, data.count <= Self.byteLimit, let text = String(data: data, encoding: .utf8) else {
                throw ToolFailure(code: "clipboard_text_unavailable",
                    message: "A clipboard read requires plain text of at most 16384 UTF-8 bytes.",
                    retryable: false, recoveryAction: "ask_user")
            }
            try Task.checkCancellation()
            return .init(content: [SafariMCPServer.textContent(text)],
                         structuredContent: ["result": ["operation":"read", "text": .string(text), "bytes": .int(data.count)]])
        case .write(let data):
            // AppKit has no compare-and-swap. Minimize the interval between the
            // version check and replacement. After clearing, never restore an
            // old value, retry a write or read clipboard data back.
            let claimed = board.beginReplacement()
            guard claimed != version, board.changeCount == claimed, board.writeText(data) else {
                throw ToolFailure(code: "outcome_unknown",
                    message: "The clipboard may have been cleared or changed. Inspect it before another write.",
                    retryable: false, recoveryAction: "inspect_error")
            }
            return .init(content: [SafariMCPServer.textContent("Wrote \(data.count) UTF-8 bytes to the clipboard.")],
                         structuredContent: ["result": ["operation":"write", "bytes": .int(data.count)]])
        }
    }
}
