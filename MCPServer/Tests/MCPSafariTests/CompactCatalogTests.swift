import Foundation
import Logging
import MCP
import Testing
@testable import MCPSafari

struct CompactCatalogTests {
    private func compact(_ extra: [String: String] = [:]) throws -> ClientPolicy {
        try ClientPolicy(environment: extra.merging(["MCP_SAFARI_CATALOG": "compact"]) { _, new in new })
    }

    private func tool(_ name: String, _ policy: ClientPolicy) throws -> Tool {
        try #require(policy.advertisedTools().first { $0.name == name })
    }

    private func properties(_ tool: Tool) -> [String: Value] {
        tool.inputSchema.objectValue?["properties"]?.objectValue ?? [:]
    }

    private func steps(_ policy: ClientPolicy) throws -> Set<String> {
        let batch = try tool("run_steps", policy)
        let items = properties(batch)["steps"]?.objectValue?["items"]?.objectValue
        let names = items?["properties"]?.objectValue?["tool"]?.objectValue?["enum"]?.arrayValue
        return Set(try #require(names).compactMap(\.stringValue))
    }

    @Test func smallerCatalogKeepsTheSameOperationsAndOriginalNames() throws {
        let full = try ClientPolicy(environment: [:])
        let compact = try compact()
        let original = full.advertisedTools()
        let merged = compact.advertisedTools()
        #expect(full.allowed == compact.allowed)
        #expect(merged.count == original.count - 7)
        #expect(Set(merged.map(\.name)).count == merged.count)
        let fullSize = try JSONEncoder().encode(original).count
        let compactSize = try JSONEncoder().encode(merged).count
        #expect(compactSize < fullSize)
        print("Catalog JSON: full \(original.count) tools \(fullSize) bytes, compact \(merged.count) tools \(compactSize) bytes")
        var resolved = Set<String>()
        for definition in merged {
            let key = ["tabs":"action", "pointer":"action", "logs":"source", "attach_file":"method"][definition.name]
            guard let key else { resolved.insert(definition.name); continue }
            let choices = try #require(properties(definition)[key]?.objectValue?["enum"]?.arrayValue)
            let schema = try #require(definition.inputSchema.objectValue)
            #expect(schema["required"] == .array([.string(key)]))
            #expect(schema["oneOf"]?.arrayValue?.count == choices.count)
            #expect(schema["additionalProperties"] == false)
            for choice in choices {
                let request = CallTool.Parameters(name: definition.name, arguments: [key: choice])
                let call = try compact.canonicalCall(request)
                #expect(call.arguments?.isEmpty == true)
                #expect(SafariMCPServer.declaresTool(call.name))
                #expect(try full.canonicalCall(request) == request)
                #expect(try compact.canonicalCall(call) == call)
                resolved.insert(call.name)
            }
        }
        #expect(resolved == compact.allowed)
    }

    @Test func restrictedCatalogDerivesHintsOptionsAndSchemasFromPermittedOperations() throws {
        let policy = try compact(["MCP_SAFARI_TOOLS":"tabs_context,hover,read_network,run_steps", "MCP_SAFARI_OUTPUT_SCHEMAS":"1"])
        #expect(Set(policy.advertisedTools().map(\.name)) == ["tabs","pointer","logs","run_steps"])
        let tabs = try tool("tabs", policy)
        #expect(properties(tabs)["action"]?.objectValue?["enum"] == ["list"])
        #expect(properties(tabs)["tabId"] == nil)
        #expect(tabs.annotations.readOnlyHint == true)
        #expect(tabs.annotations.openWorldHint == false)
        let list = try #require(SafariMCPServer.toolDefinitions.first { $0.name == "tabs_context" })
        #expect(tabs.outputSchema == SafariMCPServer.withOutputContract(list).outputSchema)
        let pointer = try tool("pointer", policy)
        #expect(pointer.annotations.destructiveHint == false)
        #expect(pointer.annotations.readOnlyHint == false)
        #expect(properties(pointer)["includeSnapshot"] == nil)
        #expect(properties(pointer)["doubleClick"] == nil)
        #expect(properties(pointer)["waitTimeout"] == nil)
        let logs = try tool("logs", policy)
        #expect(properties(logs)["source"]?.objectValue?["enum"] == ["network"])
        #expect(properties(logs)["level"] == nil)
        #expect(try steps(policy) == ["hover"])
        let both = try compact(["MCP_SAFARI_OUTPUT_SCHEMAS":"1"])
        let combined = try tool("tabs", both)
        #expect(combined.annotations.readOnlyHint == false)
        #expect(combined.annotations.destructiveHint == true)
        #expect(combined.annotations.idempotentHint == false)
        #expect(combined.outputSchema?.objectValue?["anyOf"]?.arrayValue?.count == 2)
        #expect(try tool("logs", both).outputSchema?.objectValue?["anyOf"]?.arrayValue?.count == 2)
        #expect(try tool("pointer", both).annotations.destructiveHint == true)
    }

    @Test func modesConstrainFieldsAndKeepDeveloperCatalogSeparate() throws {
        let background = try compact(["MCP_SAFARI_BACKGROUND_ONLY":"1"])
        let tabs = try tool("tabs", background)
        #expect(properties(tabs)["action"]?.objectValue?["enum"] == ["list", "select"])
        #expect(properties(tabs)["bringToFront"]?.objectValue?["const"] == false)
        #expect(properties(tabs)["adopt"] == nil)
        #expect(properties(tabs)["release"] == nil)
        #expect(try properties(tool("logs", background))["clear"] == nil)
        let inactive = try compact(["MCP_SAFARI_MODE":"owned", "MCP_SAFARI_INACTIVE":"1", "MCP_SAFARI_ORIGINS":"https://example.org"])
        let pointer = try tool("pointer", inactive)
        #expect(properties(pointer)["action"]?.objectValue?["enum"] == ["click"])
        #expect(properties(pointer)["native"] == nil)
        #expect(properties(pointer)["selector"] == nil)
        #expect(properties(pointer)["uid"] != nil)
        #expect(try properties(tool("tabs", inactive))["background"]?.objectValue?["const"] == true)
        #expect(try compact(["MCP_SAFARI_APPLE":"1"]).appleEnabled)
        for environment in [["MCP_SAFARI_APPLE":"1", "MCP_SAFARI_MODE":"adopted"], ["MCP_SAFARI_TOOLS":"tabs"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try compact(environment) }
        }
    }

    @Test func stepEnumIsPerLaunchAndUsesCanonicalNamesForEveryCatalog() throws {
        for catalog in ["full", "compact", "core"] {
            let regular = try ClientPolicy(environment: ["MCP_SAFARI_CATALOG":catalog])
            #expect(try steps(regular) == regular.allowed.intersection(RunStepsPlan.allowedTools))
            #expect(try !steps(regular).contains("site_storage"))
            let limited = try ClientPolicy(environment: ["MCP_SAFARI_CATALOG":catalog, "MCP_SAFARI_TOOLS":"click,run_steps"])
            #expect(try steps(limited) == ["click"])
        }
        let qa = try compact(["MCP_SAFARI_QA":"1", "MCP_SAFARI_STORAGE_KEYS":"test",
                              "MCP_SAFARI_ORIGINS":"https://example.org", "MCP_SAFARI_MODE":"owned"])
        #expect(try steps(qa).contains("site_storage"))
        let empty = try compact(["MCP_SAFARI_TOOLS":"run_steps"])
        #expect(empty.advertisedTools().isEmpty)
    }

    @Test func directCallsAndFamiliesShareAuthorizationAndPreflightBeforeAnyBridgeAccess() async throws {
        let server = try SafariMCPServer(
            logger: Logger(label: "tests") { _ in SwiftLogNoOpLogHandler() }, connectGraceTimeout: .zero,
            environment: ["MCP_SAFARI_CATALOG":"compact", "MCP_SAFARI_TOOLS":"click,select_tab,read_console,upload_file"])
        let requests: [(String, [String: Value], String)] = [
            ("tabs", [:], "invalid_input"),
            ("tabs", ["action":false], "invalid_input"),
            ("tabs", ["action":"create"], "policy_denied"),
            ("tabs_create", [:], "policy_denied"),
            ("tabs", ["action":"select"], "invalid_input"),
            ("pointer", ["action":"hover","uid":"f0e1"], "policy_denied"),
            ("pointer", ["action":"click","selector":"#x","uid":"f0e1"], "invalid_input"),
            ("pointer", ["action":"click","uid":"f0e1","includeSnapshot":true], "policy_denied"),
            ("click", ["uid":"f0e1","includeSnapshot":true], "policy_denied"),
            ("logs", ["source":"console","urlPattern":"x"], "invalid_input"),
            ("logs", ["source":"network","clear":true], "policy_denied"),
            ("attach_file", ["method":"upload","selector":"#x"], "invalid_input"),
            ("attach_file", ["method":"drop"], "policy_denied"),
        ]
        for (name, arguments, code) in requests {
            let result = try await server.handleToolCall(.init(name: name, arguments: arguments))
            #expect(result.isError == true)
            #expect(result.structuredContent?.objectValue?["code"] == .string(code), "\(name) \(arguments)")
        }
    }
}

extension CompactCatalogTests {
    @Test func waitDiscoveryPrunesUnavailableConditionsAndTheirOptions() throws {
        let page = Set(["seconds", "selector", "text"])
        let traffic = Set(["networkIdleMs", "responsePattern"])
        for catalog in ["full", "compact", "core"] {
            let expectedNetwork = catalog == "core" ? Set<String>() : traffic
            let cases: [([String: String], Set<String>)] = [
                ([:], page.union(["urlContains", "newTab"]).union(expectedNetwork)),
                (["MCP_SAFARI_BACKGROUND_ONLY": "1"], page),
                (["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_ORIGINS": "https://example.org"], page.union(expectedNetwork)),
                (["MCP_SAFARI_TOOLS": "wait"], page.union(["urlContains"])),
            ]
            for (options, expected) in cases {
                let policy = try ClientPolicy(environment: options.merging(["MCP_SAFARI_CATALOG": catalog]) { _, new in new })
                let wait = try tool("wait", policy)
                let fields = properties(wait)
                let branches = try #require(wait.inputSchema.objectValue?["oneOf"]?.arrayValue)
                let names = branches.compactMap { $0.objectValue?["required"]?.arrayValue?.first?.stringValue }
                #expect(Set(names) == expected)
                #expect(branches.count == expected.count)
                for option in page.union(traffic).union(["urlContains", "newTab"]) {
                    #expect((fields[option] != nil) == expected.contains(option))
                }
                for option in ["responseStatus", "after"] {
                    #expect((fields[option] != nil) == expected.contains("responsePattern"))
                }
                if policy.backgroundOnly && catalog != "core" {
                    let log = try tool(catalog == "compact" ? "logs" : "read_network", policy)
                    #expect(properties(log)["headerSeconds"] == nil)
                    #expect(properties(log)["clear"] == nil)
                    #expect(properties(log)["after"] != nil)
                }
            }
        }
    }

    @Test func managedCatalogRemovesUnsupportedInputAndTraceOptionsBeforeGrouping() throws {
        for catalog in ["full", "compact", "core"] {
            let policy = try ClientPolicy(environment: ["MCP_SAFARI_CATALOG": catalog, "MCP_SAFARI_MODE": "owned"])
            for definition in policy.advertisedTools() {
                let fields = properties(definition)
                for key in ["native", "axPress", "axSetValue", "axExpectedValue", "editor", "reactSelect", "trace"] {
                    #expect(fields[key] == nil, "\(definition.name) exposes \(key) in managed mode")
                }
            }
            let inactive = try ClientPolicy(environment: [
                "MCP_SAFARI_CATALOG": catalog, "MCP_SAFARI_MODE": "owned", "MCP_SAFARI_INACTIVE": "1",
                "MCP_SAFARI_ORIGINS": "https://example.org"
            ])
            let typing = try tool("type_text", inactive)
            #expect(Set(typing.inputSchema.objectValue?["required"]?.arrayValue ?? []) == Set<Value>(["uid", "text"]))
            #expect(properties(typing)["selector"] == nil)
            #expect(properties(typing)["perKey"] == nil)
            let select = try tool("select_option", inactive)
            let groups = try #require(select.inputSchema.objectValue?["allOf"]?.arrayValue)
            let choices = groups.compactMap { $0.objectValue?["oneOf"]?.arrayValue?.count }
            #expect(choices == [1, 2])
        }
    }
}
