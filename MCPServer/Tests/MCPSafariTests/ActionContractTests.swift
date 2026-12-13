import MCP
import Testing
@testable import MCPSafari

struct ActionContractTests {
    @Test func strictLocatorsAndObservationAreValidatedBeforeDispatch() throws {
        for name in ["click", "type_text", "select_option", "hover"] {
            var args: [String: Value] = ["scope": "#shop", "role": "button", "name": "Save", "actionTimeout": 2, "frameId": 0]
            if name == "type_text" { args["text"] = "example" }
            if name == "select_option" { args["value"] = "us" }
            try SafariMCPServer.preflight(tool: name, arguments: args)
            args["selector"] = ".conflict"
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: name, arguments: args)
            }
        }
        for args: [String: Value] in [
            ["selector":"#a", "actionTimeout":0], ["text":"submit", "actionTimeout":1],
            ["selector":"#a", "name":"wrong"], ["selector":"#a", "actionTimeout":16],
            ["selector":"#a", "native":true, "role":"button"], ["selector":"#a", "expectTimeout":1],
            ["selector":"#a", "expectResponseStatus":200], ["selector":"#a", "expectResponsePattern":"(.*)"],
            ["selector":"#a", "expectNewTab":true, "expectResponsePattern":"ok"],
            ["selector":"#a", "frameId":1, "expectNewTab":true], ["uid":"f1e7", "expectNewTab":true],
            ["selector":"#a", "expectResponsePattern":"ok", "expectResponseStatus":600],
            ["selector":"#a", "expectResponsePattern":"ok", "expectTimeout":21],
            ["selector":"#a", "snapshotRevision":"new"], ["selector":"#a", "scope":"", "includeSnapshot":true],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "click", arguments: args)
            }
            #expect(throws: RunStepsInputError.self) {
                try RunStepsPlan(arguments: ["steps": [["tool":"click", "arguments":["selector":"#a"]],
                                                      ["tool":"click", "arguments":.object(args)]]])
            }
        }
        try SafariMCPServer.preflight(tool: "click", arguments: ["role":"button", "name":"Save",
            "expectResponsePattern":"/save", "expectResponseStatus":201, "expectTimeout":5,
            "includeSnapshot":true, "snapshotRevision":"new"])
    }

    @Test func catalogAndBackgroundPolicyNarrowEveryPath() throws {
        let core = try ClientPolicy(environment: ["MCP_SAFARI_CATALOG":"core"])
        #expect(!core.allowed.contains("clear_cookies"))
        #expect(throws: ToolFailure.self) { try core.authorize("click", ["expectResponsePattern":"save"]) }
        #expect(throws: ToolFailure.self) { try core.authorize("run_steps", ["steps":[["tool":"drop_file"]]]) }
        let inspect = try ClientPolicy(environment: ["MCP_SAFARI_CATALOG":"inspect"])
        #expect(inspect.allowed == SafariMCPServer.readOnlyTools)
        let bg = try ClientPolicy(environment: ["MCP_SAFARI_BACKGROUND_ONLY":"1"])
        #expect(bg.bridgeOptions["backgroundOnly"]?.boolValue == true)
        try bg.authorize("select_tab", ["bringToFront":false])
        #expect(throws: ToolFailure.self) { try bg.authorize("select_tab", [:]) }
        #expect(throws: ToolFailure.self) { try bg.authorize("read_console", ["clear":true]) }
        #expect(throws: ToolFailure.self) { try bg.authorize("click", [:]) }
        #expect(throws: ToolFailure.self) { try bg.authorize("wait", ["newTab":true]) }
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try ClientPolicy(environment: ["MCP_SAFARI_MODE":"owned", "MCP_SAFARI_BACKGROUND_ONLY":"1"])
        }
        let owned = try ClientPolicy(environment: ["MCP_SAFARI_MODE":"owned"])
        #expect(throws: ToolFailure.self) { try owned.authorize("click", ["expectNewTab":true]) }
    }
}
