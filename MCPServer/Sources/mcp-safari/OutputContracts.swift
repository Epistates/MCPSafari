import MCP

/// Version 1 describes the stable envelope. Payloads supplied by a web page
/// can have arbitrary JSON values. Failure and partial-success details can
/// coexist, so require at least one shape instead of making them exclusive.
extension SafariMCPServer {
    nonisolated static func withOutputContract(_ tool: Tool) -> Tool {
        let required: [String]
        switch tool.name {
        case "status": required = ["status", "instance", "policy"]
        case "tabs_context": required = ["tabs", "profileFailures"]
        case "select_tab", "tabs_create", "close_tab": required = ["tab"]
        case "snapshot", "screenshot", "wait": required = [tool.name]
        case "read_page": required = ["page"]
        case "find": required = ["matches"]
        case "read_console": required = ["messages"]
        case "read_network": required = ["requests"]
        case "clear_cookies": required = ["cookies"]
        case "resize_window": required = ["window"]
        case "run_steps": required = ["results", "completedSteps"]
        default: required = ["result"]
        }
        let errors: [String: Value] = [
            "code": ["type": "string"], "message": ["type": "string"],
            "retryable": ["type": "boolean"], "recoveryAction": ["type": "string"],
        ]
        var properties = errors
        for key in required {
            switch key {
            case "status", "instance", "screenshot": properties[key] = ["type": "object"]
            case "tabs", "profileFailures", "matches", "results": properties[key] = ["type": "array"]
            case "completedSteps": properties[key] = ["type": "integer", "minimum": 0]
            case "policy": properties[key] = ["type": "string"]
            default: properties[key] = .object([:])
            }
        }
        let schema: Value = [
            "type": "object", "properties": .object(properties),
            "anyOf": [
                ["required": .array(required.map(Value.string))],
                ["required": .array(errors.keys.sorted().map(Value.string))],
            ],
        ]
        return Tool(name: tool.name, description: tool.description, inputSchema: tool.inputSchema, title: tool.title,
                    annotations: tool.annotations, outputSchema: schema, icons: tool.icons, execution: tool.execution,
                    meta: tool.meta)
    }
}
