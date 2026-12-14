import Foundation
import MCP

/// The operation is already validated. Keep arbitrary page text, names and
/// values out of the native prompt. Consent is scoped to this single call.
struct StorageApproval: Sendable {
    let message: String

    static var denied: ToolFailure {
        ToolFailure(code: "storage_not_approved", message: "Test site storage requires local approval.",
                    retryable: false, recoveryAction: "ask_user")
    }

    init(site: String, args: [String: Value]) throws {
        guard FixtureStorage.confirmedOrigin(site), args["fixtureOrigin"] == .string(site),
              let area = args["area"]?.stringValue, let op = args["operation"]?.stringValue,
              args["_batchDeadline"] == nil else { throw Self.denied }
        let tab = try SafariMCPServer.requiredTabHandle(args, tool: "site_storage")
        let storage = try FixtureStorage(args)
        let action: String
        switch op {
        case "set": action = "Write one storage value from the MCP client? An existing value may be overwritten."
        case "remove": action = "Delete one storage entry? This cannot be undone."
        case "clear": action = "Delete ALL entries in this storage area? This cannot be undone."
        case "import": action = "Merge up to 32 entries from the MCP client? Existing values may be overwritten."
        case "verify": action = "Compare up to 32 values and return mismatched key names to the MCP client?"
        case "list": action = "Send up to 32 storage key names to the MCP client?"
        case "get", "export":
            action = storage.params["key"] == nil
                ? "Send up to 32 storage keys and their full values to the MCP client?"
                : "Send the full value of one storage key to the MCP client?"
        default: throw Self.denied
        }
        message = "\(site)\nTab \(tab) • \(area) storage\n\n\(action) "
            + (area == "local" ? "Local storage is shared with other tabs on this origin. " : "")
            + "Only allow requested test data. Deny for accounts, credentials or personal data."
    }

    func requireConsent(interactive: @Sendable () -> Bool = NativeApproval.interactiveSession,
                        prompt: (@Sendable (String) async -> Bool)? = nil) async throws {
        try await NativeApproval.storage.requireConsent(message, denied: Self.denied, interactive: interactive, prompt: prompt)
    }
}
