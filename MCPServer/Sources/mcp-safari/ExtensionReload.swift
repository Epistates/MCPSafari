import MCP

struct ExtensionReload {
    let profileIndex: Int

    static let definition = Tool(
        name: "reload_extension",
        description: "Operator maintenance only. Request one extension reload with a single idle host and profile. Interrupts the worker and can discard session state. Check status first. Never retry an uncertain result.",
        inputSchema: [
            "type": "object", "required": ["profile", "confirm"], "additionalProperties": false,
            "properties": [
                "profile": ["type": "string", "pattern": "^p(0|[1-9][0-9]*)$", "description": "Exact profile label from status, such as p0."],
                "confirm": ["type": "boolean", "const": true],
            ],
        ], annotations: .init(readOnlyHint: false, destructiveHint: true, idempotentHint: false)
    )

    init(_ args: [String: Value]) throws {
        guard let label = args["profile"]?.stringValue, label.utf8.count <= 20,
              let index = Int(label.dropFirst()), index >= 0, label == "p\(index)",
              args["confirm"]?.boolValue == true else {
            throw SafariMCPServer.ToolInputError("Provide the exact profile from status (for example p0) and confirm=true.")
        }
        profileIndex = index
    }

    var result: CallTool.Result {
        .init(content: [SafariMCPServer.textContent("Verified a new authenticated extension worker for p\(profileIndex).")],
              structuredContent: ["result": ["profile": .string("p\(profileIndex)"), "workerReplaced": true]])
    }

    static let unavailable = ToolFailure(code: "maintenance_unavailable",
        message: "Reload requires a matching idle extension, a single MCP host, no leases or traces and one connected profile after discovery. No reload was accepted.",
        retryable: false, recoveryAction: "call_status")
    static let uncertain = ToolFailure(code: "outcome_unknown",
        message: "Could not verify the extension reload. Check status and inspect Safari before taking further action. Do not repeat automatically.",
        retryable: false, recoveryAction: "call_status")
}
