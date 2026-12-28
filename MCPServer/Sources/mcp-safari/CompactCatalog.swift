import MCP

/// A catalog projection only. Every operation maps to a canonical tool before
/// authorization, validation, audit, lock selection or execution.
extension ClientPolicy {
    func canonicalCall(_ request: CallTool.Parameters) throws -> CallTool.Parameters {
        if request.name == "javascript_tool" && allowed.contains(request.name) { return try scripts.resolve(request) }
        guard catalog == .compact, let family = ToolFamily.all.first(where: { $0.name == request.name }) else {
            return request
        }
        var arguments = request.arguments ?? [:]
        guard let operation = arguments.removeValue(forKey: family.key)?.stringValue,
              let member = family.members.first(where: { $0.operation == operation }) else {
            throw SafariMCPServer.ToolInputError("\(family.name) requires a valid \(family.key). Check tools/list.")
        }
        return .init(name: member.name, arguments: arguments, meta: request.meta)
    }

    func advertisedTools() -> [Tool] {
        let steps = RunStepsPlan.allowedTools.intersection(allowed)
        let selected = SafariMCPServer.toolDefinitions.compactMap { definition -> Tool? in
            guard allowed.contains(definition.name) else { return nil }
            var tool = definition.name == "javascript_tool" ? scripts.definition(definition) : definition
            if tool.name == "run_steps" {
                guard !steps.isEmpty else { return nil }
                tool = SafariMCPServer.runStepsTool(steps: steps)
            }
            tool = projected(tool)
            return outputSchemas ? SafariMCPServer.withOutputContract(tool) : tool
        }
        guard catalog == .compact else { return selected }
        let tools = Dictionary(uniqueKeysWithValues: selected.map { ($0.name, $0) })
        var emitted = Set<String>()
        return selected.compactMap { tool -> Tool? in
            guard let family = ToolFamily.all.first(where: { $0.contains(tool.name) }) else { return tool }
            guard emitted.insert(family.name).inserted else { return nil }
            return family.definition(tools)
        }
    }
}

private struct ToolFamily: Sendable {
    typealias Member = (operation: String, name: String, summary: String)
    let name: String
    let key: String
    let members: [Member]

    static let all = [
        Self(name: "tabs", key: "action", members: [
            ("list", "tabs_context", "List tabs across profiles. Pass handles like p0t5 as tabId."),
            ("create", "tabs_create", "Open a tab in the window of tabId or the selected tab, or in a named Safari profile. With a URL, wait for load."),
            ("select", "select_tab", "Pin tabId and its profile for future calls. Set bringToFront=false to avoid activation."),
            ("close", "close_tab", "Close a tab created by this run or workspace. Requires tabId."),
        ]),
        Self(name: "logs", key: "source", members: [
            ("console", "read_console", "Read messages by level and pattern. Call once before reproducing to enable console capture for this document."),
            ("network", "read_network", "Read XHR/fetch by urlPattern and status, or resource timings without status or headers."),
        ]),
        Self(name: "attach_file", key: "method", members: [
            ("upload", "upload_file", "Attach local files to a file input."),
            ("drop", "drop_file", "Dispatch a synthetic file drop or paste on an element."),
        ]),
        Self(name: "pointer", key: "action", members: [
            ("click", "click", "Click one target."),
            ("hover", "hover", "Dispatch hover events. Only a real pointer activates CSS hover."),
            ("drag", "drag", "Drag between two elements or viewport points in the same frame."),
        ]),
    ]

    func contains(_ name: String) -> Bool { members.contains { $0.name == name } }

    func definition(_ tools: [String: Tool]) -> Tool {
        let enabled = members.filter { tools[$0.name] != nil }
        let definitions = enabled.compactMap { tools[$0.name] }
        let inputs = definitions.map { $0.inputSchema.objectValue ?? [:] }
        let descriptions = enabled.map { "\($0.operation) (\($0.name)) — \($0.summary)" }
        let mutating = definitions.filter { $0.annotations.readOnlyHint != true }
        let annotations = Tool.Annotations(
            readOnlyHint: mutating.isEmpty,
            destructiveHint: mutating.contains { $0.annotations.destructiveHint != false },
            idempotentHint: mutating.allSatisfy { $0.annotations.idempotentHint == true },
            openWorldHint: definitions.contains { $0.annotations.openWorldHint != false }
        )
        var outputs: [Value] = []
        for schema in definitions.compactMap(\.outputSchema) where !outputs.contains(schema) { outputs.append(schema) }
        let output: Value? = outputs.count > 1 ? ["type": "object", "anyOf": .array(outputs)] : outputs.first
        return Tool(name: name, description: descriptions.joined(separator: " "),
                    inputSchema: combinedSchema(enabled.map(\.operation), inputs),
                    annotations: annotations, outputSchema: output)
    }

    /// Share the property descriptions at the root so clients can still find
    /// arguments without walking oneOf. Retain each operation's own required,
    /// oneOf and allOf constraints and reject fields from other operations.
    private func combinedSchema(_ operations: [String], _ inputs: [[String: Value]]) -> Value {
        let properties = inputs.map { $0["properties"]?.objectValue ?? [:] }
        var shared: [String: Value] = [:]
        for field in Set(properties.flatMap(\.keys)) {
            let variants = properties.compactMap { $0[field] }
            if variants.allSatisfy({ $0 == variants.first }) {
                shared[field] = variants.first
            } else if field == "native" {
                shared[field] = ["type": "boolean", "description": "Requires Accessibility. Moves the OS pointer with Safari frontmost unless axPress is enabled. Get permission before raising Safari."]
            } else if field == "tabId" {
                shared[field] = ["type": "string", "description": "Profile-qualified tab handle such as p0t5."]
            } else {
                // Different cursor descriptions and limits live in their
                // respective branches. Expose only the common type here.
                let types = Set(variants.compactMap { $0.objectValue?["type"] })
                if types.count == 1, let type = types.first {
                    shared[field] = ["type": type]
                } else {
                    shared[field] = .object([:])
                }
            }
        }
        let branches = inputs.indices.map { index -> Value in
            var branch = inputs[index]
            branch.removeValue(forKey: "type")
            var constraints: [String: Value] = [key: ["const": .string(operations[index])]]
            for field in shared.keys {
                guard let rule = properties[index][field] else {
                    constraints[field] = false
                    continue
                }
                if rule != shared[field] && field != "native" && field != "tabId" {
                    constraints[field] = rule
                }
            }
            branch["properties"] = .object(constraints)
            return .object(branch)
        }
        shared[key] = ["type": "string", "enum": .array(operations.map(Value.string))]
        return ["type": "object", "properties": .object(shared), "required": [.string(key)],
                "additionalProperties": false, "oneOf": .array(branches)]
    }
}

extension ClientPolicy {
    /// Apply launch restrictions before grouping so canonical names and
    /// compact operations describe the same capabilities. Runtime checks
    /// continue to validate the original schema and authorize every call.
    private func projected(_ tool: Tool) -> Tool {
        guard var schema = tool.inputSchema.objectValue,
              var fields = schema["properties"]?.objectValue else { return tool }
        var description = tool.description
        func omit(_ keys: String...) { for key in keys { fields.removeValue(forKey: key) } }
        func require(_ field: String, _ rule: Value? = nil) {
            if let rule { fields[field] = rule }
            schema["required"] = .array((schema["required"]?.arrayValue ?? []) + [.string(field)])
        }
        func availableAlternatives(_ branches: [Value]) -> Value {
            .array(branches.filter { branch in
                let needs = branch.objectValue?["required"]?.arrayValue ?? []
                return needs.compactMap(\.stringValue).allSatisfy { fields[$0] != nil }
            })
        }
        if mode != .personal {
            omit("native", "axPress", "axSetValue", "axExpectedValue", "axSelectionStart", "axSelectionEnd", "trace", "traceDuration", "eventTypes")
            switch tool.name {
            case "click": description = "Click one page target with synthetic events."
            case "hover": description = "Dispatch synthetic pointer and mouse hover events."
            case "drag": description = "Drag between two targets using synthetic events."
            case "press_key": description = "Send a synthetic key combination to the page."
            case "type_text": description = "Type into a control with synthetic events."
            default: break
            }
        }
        if tool.name == "press_key", mode != .personal || !allowed.contains("type_text") {
            omit("uid", "axSetValue", "axExpectedValue", "axSelectionStart", "axSelectionEnd")
            if mode == .personal { description = "Press a key combo. Use native=true for a macOS key event." }
        }
        if tool.name == "upload_file", mode != .personal || !allowed.isSuperset(of: ["press_key","click"]) {
            omit("nativePicker")
        }
        if mode != .personal || !allowed.contains("javascript_tool") {
            omit("editor", "verifyOnly", "expectEditorText", "reactSelect")
        }
        if development && tool.name == "javascript_tool" {
            omit("frameId")
        }
        if !allowed.contains("snapshot") { omit("includeSnapshot", "snapshotRevision") }
        if !allowed.contains("wait") { omit("waitForSelector", "waitForText", "waitTimeout") }
        let network = allowed.contains("read_network") && !backgroundOnly
        let popups = allowed.contains("tabs_context") && !backgroundOnly && origins == nil && mode != .owned && mode != .adopted
        if !network { omit("expectResponsePattern", "expectResponseStatus") }
        if !popups {
            omit("expectNewTab")
        }
        if fields["expectNewTab"] == nil && fields["expectResponsePattern"] == nil { omit("expectTimeout") }
        if requireHidden && ["click", "type_text", "select_option"].contains(tool.name) {
            omit("force", "contextClick", "doubleClick", "role", "name", "scope", "actionTimeout",
                 "selector", "x", "y", "frameId", "perKey", "submitKey", "open", "traverse", "aria")
            fields["settle"] = ["type": "string", "const": "dispatch"]
            require("uid")
        }
        switch tool.name {
        case "site_storage":
            if let fixtureOrigin {
                description = "Manage disposable Web Storage. Clear removes the entire selected area."
                    + (FixtureStorage.confirmedOrigin(fixtureOrigin)
                        ? " Requires local approval on every standalone call. Use synthetic data only." : "")
                require("fixtureOrigin", ["type":"string","const":.string(fixtureOrigin)])
                omit("allApproved","values","keys","prefix","state","sameSite","maxAge","cookiePath","expiresAt")
                fields["area"] = ["type":"string","enum":["local","session"]]
                fields["operation"] = ["type":"string","enum":["get","list","set","remove","export","import","verify","clear"]]
                fields["limit"] = ["type":"integer","minimum":1,"maximum":32]
                fields["offset"] = ["type":"integer","minimum":0,"maximum":4096]
                fields["key"] = ["type":"string","description":"Exact key for get, set or remove, up to 1024 UTF-8 bytes."]
                fields["confirm"] = ["type":"boolean","description":"Required true for whole-area clear."]
            } else { omit("fixtureOrigin","fixturePage") }
        case "wait":
            if !network { omit("networkIdleMs", "responsePattern", "responseStatus", "after") }
            if !popups { omit("newTab") }
            if backgroundOnly || origins != nil { omit("urlContains") }
            if let choices = schema["oneOf"]?.arrayValue {
                schema["oneOf"] = availableAlternatives(choices)
                if schema["oneOf"]?.arrayValue?.count != choices.count {
                    description = "Wait for one advertised condition. With selector use state or one expect* assertion in the selected frame."
                }
            }
        case "select_option":
            if let groups = schema["allOf"]?.arrayValue {
                schema["allOf"] = .array(groups.map { group in
                    guard let choices = group.objectValue?["oneOf"]?.arrayValue else { return group }
                    return ["oneOf": availableAlternatives(choices)]
                })
            }
        case "form_input" where !allowed.contains("click"):
            omit("submit", "submitSelector")
        case "navigate" where origins != nil:
            description = "Go to an allowed URL."
            fields["action"] = ["type": "string", "const": "goto"]
            omit("bypassCache")
            schema.removeValue(forKey: "oneOf")
            require("url")
        case "read_page" where backgroundOnly || origins != nil:
            if var format = fields["format"]?.objectValue, let choices = format["enum"]?.arrayValue {
                format["enum"] = .array(choices.filter { $0 != "frames" })
                fields["format"] = .object(format)
            }
        case "tabs_create":
            if origins != nil { require("url") }
            if requireHidden {
                omit("newWindow")
                require("background", ["type": "boolean", "const": true])
            }
        case "select_tab":
            if !popups || !allowed.contains("wait") {
                omit("newTab", "popupUrlContains", "timeout")
            }
            if mode != .adopted { omit("adopt") }
            if backgroundOnly { omit("release") }
            if origins != nil || backgroundOnly {
                require("bringToFront", ["type": "boolean", "const": false])
            }
        case "read_console", "read_network":
            if backgroundOnly { omit("clear", "headerSeconds") }
        case "click" where requireHidden:
            omit("text")
            schema.removeValue(forKey: "oneOf")
        case "upload_file" where catalog == .compact, "drop_file" where catalog == .compact:
            schema["anyOf"] = [["required": ["filePath"]], ["required": ["filePaths"]]]
        default: break
        }
        if !canExportReads { omit("toFile") }
        if origins != nil { omit("renderDOM") }
        let exports = fields["toFile"] != nil
        schema["properties"] = .object(fields)
        return Tool(name: tool.name, description: description, inputSchema: .object(schema), title: tool.title,
                    annotations: exports ? .init(readOnlyHint: false, destructiveHint: false) : tool.annotations, outputSchema: tool.outputSchema, icons: tool.icons,
                    execution: tool.execution, meta: tool.meta)
    }
}

extension ClientPolicy {
    /// Derive choices from the published schemas after all policy filters.
    func capabilityIndex() -> [String: Value] {
        var index = [String: Value]()
        let selectors = ["action", "method", "source", "format", "operation", "mode"]
        for tool in advertisedTools() {
            let properties = tool.inputSchema.objectValue?["properties"]?.objectValue ?? [:]
            var choices = [String: Value]()
            for key in selectors {
                if let values = properties[key]?.objectValue?["enum"] { choices[key] = values }
            }
            index[tool.name] = .object(choices)
        }
        return index
    }
}
