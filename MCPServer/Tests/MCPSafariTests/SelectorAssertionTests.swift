import MCP
import Testing
@testable import MCPSafari

struct SelectorAssertionTests {
    @Test func assertionsAreTypedAndMutuallyExclusive() throws {
        for option: [String: Value] in [
            ["expectCount": 0], ["expectCount": 10000], ["expectText": ""], ["expectValue": "ok"],
            ["expectChecked": false], ["expectVisible": false], ["expectEnabled": true]
        ] {
            let args = option.merging(["selector": "#result", "frameId": 7]) { first, _ in first }
            try SafariMCPServer.preflight(tool: "wait", arguments: args)
            _ = try RunStepsPlan(arguments: ["steps": [["tool": "wait", "arguments": .object(args)]]])
        }
        for args: [String: Value] in [
            ["text": "hello", "expectChecked": true], ["seconds": 1, "expectCount": 0],
            ["selector": "button", "expectCount": -1], ["selector": "button", "expectCount": 10001],
            ["selector": "button", "expectCount": 0.5], ["selector": "button", "expectChecked": 0],
            ["selector": "button", "expectText": false], ["selector": "button", "expectValue": 1],
            ["selector": "button", "expectCount": 1, "expectText": "a"],
            ["selector": "button", "expectValue": "x", "state": "visible"]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "wait", arguments: args)
            }
            #expect(throws: RunStepsInputError.self) {
                try RunStepsPlan(arguments: ["steps": [["tool": "click", "arguments": ["selector": "#go"]],
                                                      ["tool": "wait", "arguments": .object(args)]]])
            }
        }
    }

    @Test func contextClickAndFilePasteAreExplicit() throws {
        try SafariMCPServer.preflight(tool: "click", arguments: ["selector": "#menu", "contextClick": true])
        for invalid: [String: Value] in [["native": true], ["doubleClick": true], ["contextClick": "true"]] {
            let base: [String: Value] = ["selector": "#menu", "contextClick": true]
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "click", arguments: base.merging(invalid) { _, rhs in rhs })
            }
        }
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try SafariMCPServer.preflight(tool: "drop_file", arguments: ["uid": "f0e1", "filePath": "/tmp/input", "paste": 1])
        }
    }

    @Test func accessibleMenuRequiresExactSelectorAndLabel() throws {
        let args: [String: Value] = ["selector": "#combo", "label": "Seattle", "aria": true]
        try SafariMCPServer.preflight(tool: "select_option", arguments: args)
        try SafariMCPServer.preflight(tool: "read_page", arguments: ["format": "options", "selector": "#menu"])
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try SafariMCPServer.preflight(tool: "read_page", arguments: ["format": "options"])
        }
        for invalid: [String: Value] in [
            ["aria": "yes"], ["selector": .null, "uid": "f0e1"], ["actionTimeout": 1],
            ["label": .null, "value": "Seattle"], ["expectNewTab": true], ["settle": "navigation"]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "select_option", arguments: args.merging(invalid) { _, rhs in rhs })
            }
        }
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_INACTIVE": "1",
                                                    "MCP_SAFARI_ORIGINS": "https://example.com"])
        #expect(throws: ToolFailure.self) { try policy.authorize("select_option", args) }
    }

    @Test func editorReplacementRequiresExplicitTargetAndScriptingAccess() throws {
        let args: [String: Value] = ["editor": "monaco", "selector": "#root", "clearFirst": true,
                                     "text": "new", "expectEditorText": "old"]
        for adapter in ["monaco", "ace", "codemirror5", "codemirror6", "prosemirror", "lexical", "quill"] {
            var input = args
            input["editor"] = .string(adapter)
            try SafariMCPServer.preflight(tool: "type_text", arguments: input)
            input["verifyOnly"] = true
            input["strict"] = true
            input.removeValue(forKey: "clearFirst")
            input.removeValue(forKey: "expectEditorText")
            try SafariMCPServer.preflight(tool: "type_text", arguments: input)
            _ = try RunStepsPlan(arguments: ["steps": [["tool": "type_text", "arguments": .object(input)]]])
        }
        for invalid: [String: Value] in [
            ["editor": "unknown"], ["selector": .null], ["selector": " "], ["editor": .null],
            ["clearFirst": false], ["native": true], ["actionTimeout": 2], ["submitKey": "Enter"],
            ["frameId": 1], ["uid": "f0e1"], ["expectNewTab": true], ["expectResponsePattern": "api"]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "type_text", arguments: args.merging(invalid) { _, rhs in rhs })
            }
        }
        try ClientPolicy(environment: [:]).authorize("type_text", args)
        for environment in [["MCP_SAFARI_MODE": "owned"], ["MCP_SAFARI_MODE": "adopted"],
                            ["MCP_SAFARI_TOOLS": "type_text,run_steps"], ["MCP_SAFARI_CATALOG": "core"]] {
            let policy = try ClientPolicy(environment: environment)
            #expect(throws: ToolFailure.self) { try policy.authorize("type_text", args) }
            #expect(throws: ToolFailure.self) {
                try policy.authorize("run_steps", ["steps": [["tool": "type_text", "arguments": .object(args)]]])
            }
        }
    }
}
