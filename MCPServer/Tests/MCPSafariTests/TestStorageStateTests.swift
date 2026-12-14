import Foundation
import MCP
import Testing
@testable import MCPSafari

struct TestStorageStateTests {
    @Test func stateChecksEveryKeyAndTheSourceOriginBeforeDispatch() throws {
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_QA":"1", "MCP_SAFARI_MODE":"owned",
            "MCP_SAFARI_ORIGINS":"https://qa.example", "MCP_SAFARI_STORAGE_KEYS":"theme,cookie/layout"])
        let state: [String:Value] = ["origin":"https://qa.example", "local":["theme":"light"],
                                    "session":["theme":"dark"], "cookie":["cookie/layout":"wide"]]
        func request(_ fields: [String:Value]) -> [String:Value] {
            ["area":"state", "operation":"import", "tabId":"p0t7", "state":.object(state.merging(fields) { $1 })]
        }
        for bad: [String:Value] in [["origin":"https://qa.example.fake"], ["local":["unapproved":"no"]],
                                   ["session":["other":"no"]], ["cookie":["cookie/session":"no"]]] {
            #expect(throws: ToolFailure.self) { try policy.authorize("site_storage",request(bad)) }
        }
        for invalid: [String:Value] in [["session":["theme":42]], ["cookie":["cookie/layout":.string(String(repeating:"é",count:513))]],
                                       ["local":["cookie/layout":"no"]], ["extra":"no"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try TestStorageState(request(invalid)) }
        }
        let export: [String:Value] = ["area":"state","operation":"export","tabId":"p0t7","keys":["theme","cookie/layout"]]
        try ClientPolicy.$current.withValue(policy) {
            for args in [request([:]), request([:]).merging(["operation":"verify"]) { $1 }, export] {
                try policy.authorize("site_storage",args)
                try SafariMCPServer.preflight(tool:"site_storage", arguments:args)
                let wire = try DeveloperTools.parameters("site_storage",args)
                let decoded = try JSONDecoder().decode([String:Value].self, from: JSONEncoder().encode(wire))
                #expect(decoded["state"] == args["state"])
                #expect(decoded["tabId"] == nil)
            }
        }
        let insecure = try ClientPolicy(environment: ["MCP_SAFARI_QA":"1", "MCP_SAFARI_MODE":"owned",
            "MCP_SAFARI_ORIGINS":"http://qa.example", "MCP_SAFARI_STORAGE_KEYS":"theme,cookie/layout"])
        #expect(throws: ToolFailure.self) { try insecure.authorize("site_storage",export) }
    }
}

extension StorageGrantTests {
    @Test func pagedGrantsComeOnlyFromTheLauncher() throws {
        let grant = try policy("theme,cookie/ui,cart:*,cookie/demo-*,idb/app/store")
        let state: Args = ["area":"state","operation":"export","allApproved":true,"limit":4]
        let cookies: Args = ["area":"cookie","operation":"get","allApproved":true]
        #expect(try wire(state, using:grant) == [
            "area":"approvedPage","store":"state","operation":"export","limit":4,"offset":0,
            "keys":["cookie/ui","theme"],"prefixes":["cart:","cookie/demo-"]
        ])
        #expect(try wire(cookies, using:grant) == [
            "area":"approvedPage","store":"cookie","operation":"get","limit":32,"offset":0,
            "keys":["cookie/ui"],"prefixes":["cookie/demo-"]
        ])
        for patch: Args in [["limit":33],["offset":-1],["operation":"import"],["prefix":"cart:"],
                           ["keys":["theme"]],["prefixes":["extra:"]],["allApproved":false]] {
            #expect(throws: Invalid.self) { try wire(state.merging(patch) { $1 }, using:grant) }
        }
        #expect(throws: Invalid.self) { try wire(state, using:policy("idb/catalog")) }
        #expect(throws: Invalid.self) { try wire(state, using:policy("cookie/ui",origin:"http://qa.example")) }
    }

    @Test func explicitBatchCookiesRequireEveryGrant() throws {
        let grant = try policy("cookie/ui,cookie/demo-*")
        let args: Args = ["area":"cookie","operation":"import","cookiePath":"/cart","maxAge":60,"sameSite":"Lax",
                          "values":["cookie/ui":"a","cookie/demo-view":"b"]]
        let read: Args = ["area":"cookie","operation":"export","cookiePath":"/cart","keys":["cookie/ui"]]
        for request in [args, read] {
            #expect(try wire(request, using:grant) == .object(request.merging(["area":"cookieOptions"]) { $1 }))
            #expect(throws: ToolFailure.self) { try wire(request, using:policy("cookie/other")) }
        }
        #expect(throws: Invalid.self) { try wire(read.merging(["maxAge":60]) { $1 }, using:grant) }
    }
}

extension StorageGrantTests {
    @Test func mixedStatePreservesCookiePathAndChecksAllGrants() throws {
        let grant = try policy("theme,cookie/demo-*")
        let state: Value = ["origin":"https://qa.example","cookiePath":"/cart","local":["theme":"dark"],
                            "session":[:],"cookie":["cookie/demo-ui":"wide"]]
        for operation: Value in ["verify","import"] {
            let args: Args = ["area":"state","operation":operation,"state":state]
            let request = try wire(args, using:grant).objectValue
            #expect(request?["area"] == "scopedState")
            #expect(request?["cookiePath"] == "/cart")
            #expect(request?["state"]?.objectValue?["cookiePath"] == nil)
            #expect(throws: ToolFailure.self) { try wire(args, using:policy("theme")) }
            #expect(throws: Invalid.self) { try wire(args.merging(["cookiePath":"/"]) { $1 }, using:grant) }
        }
        for shape: Args in [["keys":["theme","cookie/demo-ui"]],["prefix":"cookie/demo-"],["allApproved":true]] {
            let args: Args = ["area":"state","operation":"export","cookiePath":"/cart"]
            let request = try wire(args.merging(shape) { $1 }, using:grant).objectValue
            #expect(request?["area"] == (shape["allApproved"] == true ? "approvedPage" : "scopedState"))
            #expect(request?["cookiePath"] == "/cart")
            #expect(throws: Invalid.self) { try wire(args.merging(shape) { $1 }.merging(["cookiePath":"/../x"]) { $1 }, using:grant) }
        }
    }
}
