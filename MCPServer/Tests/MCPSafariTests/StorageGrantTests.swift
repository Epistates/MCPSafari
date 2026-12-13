import Foundation
import MCP
import Testing
@testable import MCPSafari

struct StorageGrantTests {
    typealias Invalid = SafariMCPServer.ToolInputError
    typealias Args = [String: Value]

    func policy(_ grants: String, origin: String = "https://qa.example") throws -> ClientPolicy {
        try ClientPolicy(environment: [
            "MCP_SAFARI_QA": "1", "MCP_SAFARI_MODE": "owned",
            "MCP_SAFARI_ORIGINS": origin, "MCP_SAFARI_STORAGE_KEYS": grants,
        ])
    }

    func wire(_ args: Args, using policy: ClientPolicy) throws -> Value {
        try ClientPolicy.$current.withValue(policy) {
            let request = args.merging(["tabId": "p0t1"]) { $1 }
            try policy.authorize("site_storage", request)
            try SafariMCPServer.preflight(tool: "site_storage", arguments: request)
            let params = try DeveloperTools.parameters("site_storage", request)
            return try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(params))
        }
    }

    @Test func namespacesDoNotExpandExistingBulkOperations() throws {
        for invalid in ["*", "demo*", "a:*", "demo:**", "idb/demo/*", "cookie/*", "cookie/demo:*", "a/b:*"] {
            #expect(throws: Invalid.self) { try policy(invalid) }
        }
        let narrow = try policy("demo:*")
        let local: Args = ["area":"local", "operation":"export", "prefix":"demo:", "offset":5, "limit":10]
        #expect(try wire(local, using:narrow) == .object(local))
        #expect(throws: ToolFailure.self) { try wire(local, using:policy("demo:1")) }
        let mixed = try policy("demo:*,other,cookie/demo-*")
        #expect(try wire(["area":"local", "operation":"clear", "confirm":true], using:mixed) ==
            ["area":"local", "operation":"clear", "confirm":true, "keys":["other"]])
        let clear: Args = ["area":"cookie", "operation":"clear", "confirm":true, "prefix":"cookie/demo-"]
        #expect(try wire(clear, using:mixed) == .object(clear))
        #expect(throws: ToolFailure.self) { try wire(clear, using:policy("cookie/demo-*", origin:"http://qa.example")) }
        for denied: Args in [
            ["area":"local", "operation":"clear", "confirm":true],
            ["area":"local", "operation":"list", "prefix":"other:"],
            ["area":"local", "operation":"import", "prefix":"demo:", "values":["other":"bad"]],
            ["area":"indexedDB", "operation":"get", "prefix":"demo:", "key":"idb/demo/items"],
            ["area":"session", "operation":"set", "key":"demo:", "value":"empty"],
            ["area":"session", "operation":"get", "key":"demo2:record"],
            ["area":"local", "operation":"remove", "key":"Demo:a"],
            ["area":"local", "operation":"import", "values":["demo:a":"ok","other":"bad"]],
            ["area":"state", "operation":"export", "keys":["demo:a","cookie/demo-a"]],
        ] {
            #expect(throws: ToolFailure.self) { try wire(denied, using:narrow) }
        }
        let state: Args = ["area":"state", "operation":"verify", "state":[
            "origin":"https://qa.example", "session":["demo:test":"1"], "cookie":["cookie/demo-test":"abc"], "local":[:]
        ]]
        #expect(try wire(state, using:mixed) == .object(state))
        let keys: Args = ["area":"session", "operation":"import", "values":["demo:a":"test"]]
        #expect(try wire(keys, using:narrow) == .object(keys))
    }

    @Test func paginationIsScopedAndNeverPartiallyClears() throws {
        for invalid: Args in [
            ["area":"local", "operation":"clear", "prefix":"demo:", "confirm":true, "limit":1],
            ["area":"cookie", "operation":"list", "prefix":"demo:"],
            ["area":"session", "operation":"list", "prefix":"demo:", "offset":-1],
            ["area":"local", "operation":"get", "prefix":"demo:", "limit":33],
            ["area":"local", "operation":"get", "prefix":"demo:", "key":"other"],
            ["area":"session", "operation":"import", "prefix":"demo:", "values":["hidden":"secret"]],
            ["area":"local", "operation":"export", "prefix":"demo:", "keys":["other"]],
            ["area":"cookie", "operation":"set", "prefix":"cookie/demo-", "key":"cookie/other", "value":"x"],
            ["area":"indexedDB", "operation":"get", "key":"idb/demo/sample/1", "offset":1],
            ["area":"indexedDB", "operation":"get", "key":"idb/demo/sample", "offset":1000001],
            ["area":"state", "operation":"export", "keys":["demo:x"], "prefix":"demo:"],
        ] {
            #expect(throws: Invalid.self) { try DeveloperTools.validate("site_storage", invalid) }
        }
    }

    @Test func listingDatabaseNamesGivesNoRecordAccess() throws {
        let list: Args = ["area":"indexedDB", "operation":"list", "offset":5, "limit":10]
        let catalog = try policy("idb/catalog")
        #expect(try wire(list, using:catalog) == .object(list.merging(["catalog":true]) { $1 }))
        let page: Args = ["area":"indexedDB", "operation":"get", "key":"idb/demo/items", "offset":50]
        #expect(throws: ToolFailure.self) { try wire(page, using:catalog) }
        #expect(throws: ToolFailure.self) { try wire(page, using:policy("idb/demo/items/x")) }
        let store = try policy("idb/demo/items")
        #expect(try wire(page, using:store) == .object(page))
        #expect(try wire(list, using:store) == .object(list.merging(["databases":["demo"]]) { $1 }))
    }

    @Test func scopedStateAndSelectiveClearCheckEveryGrant() throws {
        let grants = try policy("theme,demo:*,cookie/demo-*")
        let state: Args = ["area":"state","operation":"export","prefix":"demo:","limit":2,"offset":3]
        let clear: Args = ["area":"local","operation":"clear","confirm":true,"keys":["demo:cart","theme"]]
        let set: Args = ["area":"cookie","operation":"set","key":"cookie/demo-view","value":"test","sameSite":"Lax"]
        for request in [state, clear, set] {
            #expect(try wire(request, using:grants) == .object(request))
        }
        #expect(throws: ToolFailure.self) { try wire(clear, using:policy("theme")) }
        #expect(throws: ToolFailure.self) { try wire(state, using:policy("demo:cart")) }
        #expect(throws: ToolFailure.self) {
            try wire(["area":"state","operation":"export","prefix":"cookie/demo-"],
                     using:policy("cookie/demo-*", origin:"http://qa.example"))
        }
        for request: Args in [
            state.merging(["limit":33]) { $1 }, state.merging(["keys":["theme"]]) { $1 },
            set.merging(["sameSite":"Lax; Domain=qa.example"]) { $1 },
            clear.merging(["sameSite":"Strict"]) { $1 }, clear.merging(["confirm":false]) { $1 },
            clear.merging(["keys":["theme","theme"]]) { $1 }
        ] {
            #expect(throws: Invalid.self) { try DeveloperTools.validate("site_storage", request) }
        }
    }
}
