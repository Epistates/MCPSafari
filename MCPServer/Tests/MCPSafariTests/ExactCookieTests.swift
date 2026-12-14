import Foundation
import MCP
import Testing
@testable import MCPSafari

struct ExactCookieTests {
    private let target: [String: Value] = [
        "domain": "IdP.Example.com", "name": "Session", "path": "/login",
        "hostOnly": false, "confirm": true,
    ]

    @Test func exactWireHasNoBulkDomain() throws {
        let args: [String: Value] = ["tabId": "p1t3", "target": .object(target)]
        try SafariMCPServer.preflight(tool: "clear_cookies", arguments: args)
        let wire = try SafariMCPServer.clearCookiesParams(args)
        let decoded = try JSONDecoder().decode([String: Value].self, from: JSONEncoder().encode(wire))
        var normalized = target
        normalized["domain"] = "idp.example.com"
        #expect(decoded == ["target": .object(normalized)])
    }

    @Test func hostScopeRequiresConfirmationAndNeverSendsABulkDomain() throws {
        let host: Value = ["domain": "IdP.Example.com", "confirm": true]
        let args: [String: Value] = ["tabId": "p1t3", "host": host]
        try SafariMCPServer.preflight(tool: "clear_cookies", arguments: args)
        let wire = try SafariMCPServer.clearCookiesParams(args)
        let decoded = try JSONDecoder().decode([String: Value].self, from: JSONEncoder().encode(wire))
        #expect(decoded == ["host": ["domain": "idp.example.com", "confirm": true]])

        let page: [String: Value] = ["host": ["domain":"idp.example.com", "confirm":true, "pageRoot":true]]
        try SafariMCPServer.preflight(tool: "clear_cookies", arguments: page)
        let pageWire = try SafariMCPServer.clearCookiesParams(page)
        #expect(try JSONDecoder().decode([String: Value].self, from: JSONEncoder().encode(pageWire)) == page)

        let invalid: [[String: Value]] = [
            ["host":["domain":"idp.example.com","confirm":true,"pageRoot":false]],
            ["host": host, "domain": "idp.example.com"], ["host": host, "target": .object(target)],
            ["host": .null], ["host": ["domain": "example.com"]], ["host": ["confirm": true]],
            ["host": ["domain": "example.com", "confirm": false]],
            ["host": ["domain": "example.com", "confirm": true, "name": "Session"]],
            ["host": ["domain": ".example.com", "confirm": true]],
        ]
        for input in invalid {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "clear_cookies", arguments: input)
            }
        }
    }

    @Test func partialTargetsCannotWidenToDomainClears() {
        var invalid: [[String: Value]] = [
            ["domain": "idp.example.com", "target": .object(target)],
            ["domain": "idp.example.com", "target": .null],
            ["domain": "idp.example.com", "name": "Session"],
            ["target": .null],
        ]
        for key in target.keys {
            var incomplete = target
            incomplete[key] = nil
            invalid.append(["target": .object(incomplete)])
        }
        let changes: [[String: Value]] = [
            ["path": "/a/../login"], ["path": "/a%2Fb"], ["path": "/login?x"], ["path": "//login"],
            ["name": ""], ["name": "bad name"], ["hostOnly": "false"], ["confirm": false],
            ["domain": ".example.com"], ["unknown": true],
        ]
        for change in changes {
            invalid.append(["target": .object(target.merging(change) { _, new in new })])
        }
        for args in invalid {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "clear_cookies", arguments: args)
            }
        }
    }
}
