import MCP
import Testing
@testable import MCPSafari

struct InteractionWorkflowTests {
    @Test func explicitWorkflowsPassPreflight() throws {
        let cases: [(String, [String: Value])] = [
            ("type_text", ["editor": "prosemirror", "verifyOnly": true, "text": "", "selector": "#editor"]),
            ("type_text", ["perKey": true, "selector": "#field", "text": "abc"]),
            ("form_input", ["fields": ["#name": "New"], "submit": true, "submitSelector": "#save"]),
            ("select_option", ["aria": true, "open": true, "selector": "#country"]),
            ("select_option", ["aria": true, "traverse": true, "selector": "#country", "frameId": 1]),
            ("select_option", ["aria": true, "open": true, "traverse": true, "selector": "#country", "label": "Canada"]),
            ("select_option", ["aria": true, "open": true, "selector": "#country", "label": "Canada"]),
            ("drag", ["fromX": 0, "fromY": 1, "toSelector": "#drop"]),
            ("drag", ["fromX": 0, "fromY": 1, "toX": 2, "toY": 3]),
            ("upload_file", ["filePath": .string(#filePath), "selector": "#file", "verifyPreview": true]),
            ("upload_file", ["filePath": .string(#filePath), "selector": "#file", "previewSelector": "#preview"])
        ]
        for (tool, input) in cases {
            try SafariMCPServer.preflight(tool: tool, arguments: input)
        }
    }

    @Test func conflictingModesFailBeforeActions() throws {
        let cases: [(String, [String: Value])] = [
            ("type_text", ["editor": "prosemirror", "verifyOnly": true, "clearFirst": true, "text": "", "selector": "#editor"]),
            ("type_text", ["perKey": true, "selector": "#field", "text": "abc", "native": true]),
            ("type_text", ["perKey": true, "selector": "#field", "text": "abc", "submitKey": "Enter"]),
            ("form_input", ["fields": ["#name": "New"], "strict": false, "submit": true]),
            ("form_input", ["fields": ["#name": "New"], "submitSelector": "#go"]),
            ("select_option", ["open": true, "selector": "#country"]),
            ("select_option", ["traverse": true, "selector": "#country"]),
            ("select_option", ["traverse": true, "aria": true, "selector": "#country", "value": "ca"]),
            ("select_option", ["traverse": true, "aria": true, "uid": "f0e1"]),
            ("select_option", ["traverse": true, "aria": true, "selector": "#country", "actionTimeout": 2]),
            ("select_option", ["open": true, "aria": true, "selector": "#country", "value": "ca"]),
            ("drag", ["fromX": 0, "toSelector": "#drop"]),
            ("drag", ["fromX": 0, "fromY": 1, "toX": 2, "toY": 3, "native": true]),
            ("upload_file", ["filePath": .string(#filePath), "selector": "#file", "previewSelector": " "])
        ]
        for (tool, input) in cases {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: tool, arguments: input)
            }
        }
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "form_input"])
        #expect(throws: ToolFailure.self) { try policy.authorize("form_input", ["submit": true]) }
    }

    @Test func reactSelectUsesOnlyTopFrameBindingsAndRequiresScriptPermission() throws {
        let base: [String: Value] = ["reactSelect": true, "selector": "#country"]
        let personal = try ClientPolicy(environment: [:])
        let restricted = try ClientPolicy(environment: ["MCP_SAFARI_TOOLS": "select_option"])
        let managed = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "owned"])
        for choice: [String: Value] in [[:], ["label": "Canada"], ["value": "CA"], ["value": ""]] {
            let args = base.merging(choice) { _, new in new }
            try SafariMCPServer.preflight(tool: "select_option", arguments: args)
            try personal.authorize("select_option", args)
            for policy in [restricted, managed] {
                #expect(throws: ToolFailure.self) { try policy.authorize("select_option", args) }
            }
        }
        for conflict: [String: Value] in [
            ["selector": .null, "uid": "f0e1"], ["frameId": 2], ["aria": true], ["traverse": true],
            ["label": "Canada", "value": "CA"], ["open": true], ["actionTimeout": 1],
            ["value": .string(String(repeating: "x", count: 257))], ["expectNewTab": true],
            ["scope": "main"], ["settle": "dispatch"]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "select_option", arguments: base.merging(conflict) { _, new in new })
            }
        }
    }
}
