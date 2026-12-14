import Foundation
import MCP
import Testing
@testable import MCPSafari

struct FixtureTests {
    @Test func routeValidationIsAtomicAndWireFormatCannotDowngradeWrites() throws {
        let update: Value = ["method":"PATCH","path":"/cart/:item","pathMatch":"template","status":204]
        let list: Value = ["path":"/cart","body":"[]"]
        let args: [String: Value] = ["tabId":"p0t1","operation":"mock","routes":.array([update, list])]
        try SafariMCPServer.preflight(tool: "page_fixture", arguments: args)
        let params = try DeveloperTools.parameters("page_fixture", args)
        let encoded = try JSONEncoder().encode(params)
        let decoded = try JSONDecoder().decode([String: AnyCodable].self, from: encoded)
        let routes = try #require(decoded["routes"]?.arrayValue)
        #expect(routes.count == 2)
        #expect(routes.first?.objectValue?["method"]?.stringValue == "PATCH")
        #expect(routes.last?.objectValue?["body"]?.stringValue == "[]")

        let single = try DeveloperTools.parameters("page_fixture", [
            "tabId":"p0t1","operation":"mock","method":"POST","path":"/cart","body":"{}",
        ])
        #expect(single["path"] == nil)
        #expect(single["routes"]?.arrayValue?.first?.objectValue?["method"]?.stringValue == "POST")
        let large: Value = ["path":"/cart","body":.string(String(repeating:"é", count:9000)),"contentType":"text/plain"]
        for invalid: Value in [
            [], .array(Array(repeating: list, count: 9)), .array([large, large]),
            [list, ["method":"CONNECT","path":"/cart","body":"{}"]],
            [list, ["method":"POST","path":"//elsewhere","status":204]],
            [list, ["method":"HEAD","path":"/cart","body":"{}"]],
            [list, ["path":"/cart","body":"{}","headers":[:]]],
            [list, ["path":"/cart/:x/:x","pathMatch":"template","body":"{}"]],
            [list, ["path":"/:x","pathMatch":"template","body":"{}"]],
            [list, ["path":"/cart/:id?x=1","pathMatch":"template","body":"{}"]],
            [list, ["path":"/cart/:id/.*","pathMatch":"template","body":"{}"]],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "page_fixture", arguments: args.merging(["routes":invalid]) { $1 })
            }
        }
    }

    @Test func validatesOperationSpecificOptions() throws {
        for args: [String: Value] in [
            ["operation":"device","device":"phone","userAgent":"Test 1"],
            ["operation":"location","latitude":1,"longitude":2,"accuracy":0],
            ["operation":"mock","path":"/cart/","pathMatch":"prefix","body":"Hi","contentType":"text/plain"],
            ["operation":"delay","path":"/","profile":"4g","downloadKbps":42],
        ] {
            try SafariMCPServer.preflight(tool:"page_fixture", arguments:args.merging(["tabId":"p0t1"]) { $1 })
        }
        let params = try DeveloperTools.parameters("page_fixture", ["tabId":"p0t1","operation":"device","device":"phone"])
        #expect(params["viewportWidth"]?.value as? Int == 390)
        #expect(params["viewportHeight"]?.value as? Int == 844)
        let named = try DeveloperTools.parameters("page_fixture", ["tabId":"p0t1","operation":"device","device":"iphone-18-pro"])
        #expect(named["viewportWidth"]?.value as? Int == 402)
        #expect(named["viewportHeight"]?.value as? Int == 874)
        for args: [String: Value] in [
            ["operation":"device","device":"phone","viewportWidth":100],
            ["operation":"device","device":"phone","userAgent":"bad\nvalue"],
            ["operation":"location","latitude":1,"longitude":2,"accuracy":-1],
            ["operation":"mock","path":"/api/../","pathMatch":"prefix","body":"{}"],
            ["operation":"delay","path":"/","profile":"4g","delayMs":20],
            ["operation":"delay","path":"/","profile":"4g","downloadKbps":0],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool:"page_fixture", arguments:args.merging(["tabId":"p0t1"]) { $1 })
            }
        }
    }
}
