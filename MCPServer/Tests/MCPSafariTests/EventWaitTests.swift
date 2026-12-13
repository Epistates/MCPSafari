import MCP
import Testing
@testable import MCPSafari

struct EventWaitTests {
    @Test func headerCaptureRequiresAnUnfilteredCheckpoint() throws {
        for duration in [0, 1, 300] {
            let valid: [String: Value] = ["after":"latest", "headerSeconds":.int(duration)]
            try SafariMCPServer.preflight(tool: "read_network", arguments: valid)
            #expect(try SafariMCPServer.readNetworkParams(valid)["headerSeconds"]?.intValue == duration)
        }
        for args: [String: Value] in [
            ["headerSeconds": 301, "after":"latest"], ["headerSeconds": -1, "after":"latest"],
            ["headerSeconds": 5], ["headerSeconds": 5, "after":"start"],
            ["headerSeconds": 5, "after":"latest", "type":"resource"],
            ["headerSeconds": 5, "after":"latest", "maxResults":1],
            ["headerSeconds": 5, "requestId":"doc.n.1"]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "read_network", arguments: args)
            }
        }
        let policy = try ClientPolicy(environment:["MCP_SAFARI_BACKGROUND_ONLY":"1"])
        #expect(throws: ToolFailure.self) { try policy.authorize("read_network", ["after":"latest", "headerSeconds":1]) }
    }

    @Test func cursorsAreScopedToOneStreamAndReadsCannotClear() throws {
        let params = try SafariMCPServer.readNetworkParams(["after": "abc.n.0"])
        #expect(params["after"]?.stringValue == "abc.n.0")
        for args: [String: Value] in [
            ["after": "abc.n.0", "type": "resource"],
            ["after": "abc.r.0"],
            ["after": "wrong"],
            ["after": "latest", "clear": true],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "read_network", arguments: args)
            }
        }
    }

    @Test func eventWaitPreflightValidatesCombinationsAndPatterns() throws {
        for args: [String: Value] in [
            ["responsePattern": "api", "responseStatus": 0, "after": "abc.n.2"],
            ["newTab": true, "timeout": 1],
            ["networkIdleMs": 500, "timeout": 2],
        ] {
            try SafariMCPServer.preflight(tool: "wait", arguments: args)
        }
        for args: [String: Value] in [
            ["networkIdleMs": 99],
            ["networkIdleMs": 10001, "timeout": 30],
            ["networkIdleMs": 500, "timeout": 0.5],
            ["networkIdleMs": 500, "responsePattern": "api"],
            ["networkIdleMs": 500, "after": "latest"],
            ["networkIdleMs": 500, "frameId": 2],
            ["newTab": false],
            ["newTab": true, "frameId": 1],
            ["newTab": true, "seconds": 1],
            ["selector": "#x", "after": "start"],
            ["responsePattern": "x*"],
            ["responsePattern": "x", "responseStatus": 600],
            ["responsePattern": "x", "after": "abc.r.0"],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "wait", arguments: args)
            }
        }
    }
}
