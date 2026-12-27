import Foundation
import MCP
import Testing
@testable import MCPSafari

struct DeveloperToolsTests {
    let base = ["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_ORIGINS": "https://qa.example"]
    typealias Invalid = SafariMCPServer.ToolInputError

    @Test func mockLifetimeIsScopedToTheFixture() throws {
        let route: [String: Value] = ["path":"/api/cart?view=summary", "status":503, "body":#"{"error":"busy"}"#]
        let fixture: [String: Value] = ["operation":"mock", "seconds":30, "tabId":"p0t5"]
        let single = fixture.merging(route) { $1 }
        let multiple = fixture.merging(["routes": .array([.object(route)])]) { $1 }
        for args in [single, multiple] {
            for lifetime in [1, 30, 300] {
                let valid = args.merging(["seconds": .int(lifetime)]) { $1 }
                try SafariMCPServer.preflight(tool: "page_fixture", arguments: valid)
                let params = try DeveloperTools.parameters("page_fixture", valid)
                #expect(params["seconds"]?.doubleValue == Double(lifetime))
            }
            for seconds: Value in [0, 301, 1.5, "30"] {
                let invalid = args.merging(["seconds": seconds]) { $1 }
                #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool: "page_fixture", arguments: invalid) }
            }
        }
        let nested = route.merging(["seconds": 30]) { $1 }
        for args in [single.merging(["delayMs": 10]) { $1 },
                     fixture.merging(["routes": .array([.object(nested)])]) { $1 }] {
            #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool: "page_fixture", arguments: args) }
        }
    }

    @Test func developmentRequiresExplicitOwnedOriginsAndAlwaysAudits() throws {
        let dev = base.merging(["MCP_SAFARI_DEV": "1"]) { $1 }
        for config in [
            ["MCP_SAFARI_DEV": "1"], ["MCP_SAFARI_DEV": "1", "MCP_SAFARI_MODE": "owned"],
            dev.merging(["MCP_SAFARI_MODE": "adopted"]) { $1 },
            dev.merging(["MCP_SAFARI_ORIGINS": "https://a.test,https://*.test"]) { $1 },
            dev.merging(["MCP_SAFARI_ORIGINS": "https://a.test,https://b.test", "MCP_SAFARI_QA": "1"]) { $1 },
            dev.merging(["MCP_SAFARI_INACTIVE": "1"]) { $1 },
            dev.merging(["MCP_SAFARI_CATALOG": "inspect"]) { $1 },
            dev.merging(["MCP_SAFARI_DEV": "true"]) { $1 },
        ] {
            #expect(throws: Invalid.self) { try ClientPolicy(environment: config) }
        }
        for config in [[:], base, base.merging(["MCP_SAFARI_QA": "1"]) { $1 }] {
            #expect(try !ClientPolicy(environment: config).allowed.contains("dev_probe"))
        }
        let policy = try ClientPolicy(environment: dev.merging(["MCP_SAFARI_AUDIT": "0"]) { $1 })
        #expect(policy.development && policy.audit)
        #expect(policy.allowed.isSuperset(of: ["dev_probe", "javascript_tool", "page_fixture"]))
        #expect(policy.allowed.isDisjoint(with: ["site_storage", "download", "clipboard"]))
        #expect(throws: ToolFailure.self) { try policy.authorize("javascript_tool", ["frameId": 1]) }
        let multi = try ClientPolicy(environment: dev.merging(["MCP_SAFARI_ORIGINS": "https://a.test, https://b.test:8443"]) { $1 })
        #expect(multi.origins == ["https://a.test", "https://b.test:8443"])
        try multi.authorize("tabs_create", ["url": "https://b.test:8443/cart"])
        #expect(throws: ToolFailure.self) { try multi.authorize("tabs_create", ["url": "https://b.test/cart"]) }
        let narrow = try ClientPolicy(environment: dev.merging(["MCP_SAFARI_TOOLS": "dev_probe,status"]) { $1 })
        #expect(narrow.allowed == ["dev_probe", "status"])
        #expect(throws: ToolFailure.self) { try narrow.authorize("javascript_tool", [:]) }
        for id in ["", "#cart", "a b", String(repeating: "a", count: 129)] {
            #expect(throws: Invalid.self) { try DeveloperTools.validate("dev_probe", ["elementId": .string(id)]) }
        }
        let params = try DeveloperTools.parameters("dev_probe", ["elementId": "cart:total"])
        #expect(params["elementId"]?.value as? String == "cart:total")
    }

    @Test func qaIsOptInAndNarrowedForEveryStep() throws {
        let qa = base.merging(["MCP_SAFARI_QA": "1"]) { $1 }
        for config in [[:], base, ["MCP_SAFARI_TOOLS": "site_storage,page_fixture,download"]] {
            #expect(try ClientPolicy(environment: config).allowed.isDisjoint(with: DeveloperTools.names))
        }
        for config in [
            ["MCP_SAFARI_QA": "1"], ["MCP_SAFARI_STORAGE_KEYS": "test"],
            qa.merging(["MCP_SAFARI_ORIGINS": "https://a.test,https://b.test"]) { $1 },
            qa.merging(["MCP_SAFARI_STORAGE_KEYS": "idb/no-store"]) { $1 },
            qa.merging(["MCP_SAFARI_INACTIVE": "1"]) { $1 },
        ] {
            #expect(throws: Invalid.self) { try ClientPolicy(environment: config) }
        }
        let fixture = try ClientPolicy(environment: qa)
        #expect(fixture.allowed.intersection(DeveloperTools.names) == ["page_fixture"])
        let policy = try ClientPolicy(environment: qa.merging(["MCP_SAFARI_STORAGE_KEYS": "note,idb/demo/items/n,cookie/theme"]) { $1 })
        try policy.authorize("site_storage", ["key": "note"])
        let load: [String:Value] = ["operation":"import","area":"local","values":["note":"ok"]]
        try policy.authorize("site_storage", load)
        #expect(try DeveloperTools.parameters("site_storage",load)["values"]?.value as? [String:String] == ["note":"ok"])
        #expect(throws: ToolFailure.self) {
            try policy.authorize("site_storage", ["operation":"export","area":"session","keys":["note","other"]])
        }
        #expect(throws: ToolFailure.self) {
            try policy.authorize("site_storage", ["operation":"import","area":"local","values":["note":"ok","other":"no"]])
        }
        try policy.authorize("site_storage", ["area": "indexedDB", "operation":"list"])
        #expect(DeveloperTools.databaseNames(policy.storageKeys) == ["demo"])
        #expect(throws: Invalid.self) {
            try DeveloperTools.validate("site_storage", ["area":"local","operation":"list","key":"unapproved"])
        }
        #expect(throws: ToolFailure.self) { try policy.authorize("site_storage", ["key": "Note"]) }
        #expect(throws: ToolFailure.self) {
            try policy.authorize("run_steps", ["steps": [["tool": "site_storage", "arguments": ["key": "cookie/other"]]]])
        }
    }

    @Test func storageKeysCannotChangeAreaOrExceedByteLimits() throws {
        let plan = try RunStepsPlan(arguments: ["tabId":"p0t1", "steps":[
            ["tool":"site_storage", "arguments":["area":"indexedDB","key":"idb/demo/items/n","operation":"get"]],
            ["tool":"site_storage", "arguments":["area":"cookie","key":"cookie/theme","operation":"set","value":"dark"]],
            ["tool":"read_page", "arguments":["format":"images"]],
            ["tool":"find", "arguments":["text":"Test"]],
        ]])
        #expect(plan.steps[2].arguments["maxChars"] == 20000)
        let params = try DeveloperTools.parameters("site_storage", plan.steps[0].arguments.merging(["_batchDeadline": 7]) { $1 })
        #expect(Set(params.keys) == ["area","operation","key","qaDeadlineMs"])
        #expect(params["qaDeadlineMs"]?.doubleValue != nil)
        for args: [String:Value] in [
            ["area":"indexedDB","key":"idb/demo/items/n","operation":"remove"],
            ["area":"local","key":"cookie/theme","operation":"remove"],
            ["area":"cookie","key":"theme","operation":"get"],
            ["area":"session","key":"theme","operation":"set","value":.string(String(repeating:"é", count:4097))],
        ] {
            #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool:"site_storage", arguments:args.merging(["tabId":"p0t1"]) { $1 }) }
        }
        for args: Value in [["format":"snapshot"], ["maxChars":20001], ["format":"frames","frameId":0]] {
            #expect(throws: RunStepsInputError.self) {
                try RunStepsPlan(arguments:["steps":[["tool":"read_page","arguments":args]]])
            }
        }
    }

    @Test func qaRejectsInvalidLaterStepsBeforeAnyMutation() throws {
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_MODE":"owned","MCP_SAFARI_ORIGINS":"http://qa.example",
                                                   "MCP_SAFARI_QA":"1","MCP_SAFARI_STORAGE_KEYS":"note,cookie/theme"])
        let write: Value = ["tool":"site_storage", "arguments":["area":"local","operation":"set","key":"note","value":"first"]]
        let cookie: Value = ["tool":"site_storage", "arguments":["area":"cookie","operation":"remove","key":"cookie/theme"]]
        #expect(throws: ToolFailure.self) {
            try policy.authorize("run_steps", ["tabId":"p0t1","steps":.array([write, cookie])])
        }
        for invalid: Value in [
            ["area":"session","operation":"set","key":"note","value":.string(String(repeating:"é", count:4097))],
            ["area":"session","operation":"export","keys":["note"]],
            ["area":"session","operation":"import","values":["note":"second"]],
            ["area":"local","operation":"set","key":"cookie/theme","value":"second"],
        ] {
            let bad: Value = ["tool":"site_storage","arguments":invalid]
            #expect(throws: RunStepsInputError.self) {
                try RunStepsPlan(arguments:["tabId":"p0t1","steps":.array([write, bad])])
            }
        }
        for args: [String:Value] in [
            ["operation":"PRIVATE_FIXTURE"], ["operation":"status","PRIVATE_FIXTURE":"sensitive"],
        ] {
            do {
                try SafariMCPServer.preflight(tool:"page_fixture",arguments:args.merging(["tabId":"p0t1"]) { $1 })
                Issue.record("Expected rejection")
            } catch {
                #expect(!String(describing:error).contains("PRIVATE_FIXTURE"))
            }
        }
    }

    @Test func qaPayloadsPreserveTypedCollectionsAndOmitInternalFields() throws {
        let policy = try ClientPolicy(environment: base.merging(["MCP_SAFARI_QA":"1",
            "MCP_SAFARI_STORAGE_KEYS":"note,other,idb/demo/items/n,idb/demo/items/x,cookie/theme"]) { $1 })
        try ClientPolicy.$current.withValue(policy) {
            for (args, expected): ([String: Value], Value) in [
                (["area":"session","operation":"import","values":["other":"🌿","note":""]],
                 ["area":"session","operation":"import","values":["other":"🌿","note":""]]),
                (["area":"local","operation":"export","keys":["other","note"]],
                 ["area":"local","operation":"export","keys":["other","note"]]),
                (["area":"indexedDB","operation":"list"],["area":"indexedDB","operation":"list","databases":["demo"]]),
            ] {
                try policy.authorize("site_storage", args)
                let params = try DeveloperTools.parameters("site_storage", args.merging(["tabId":"p0t1","unknown":"hidden"]) { $1 })
                #expect(try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(params)) == expected)
            }
            let location: [String: Value] = ["operation":"location","latitude":0,"longitude":-12.5,"seconds":1]
            let params = try DeveloperTools.parameters("page_fixture", location)
            #expect(try JSONDecoder().decode(Value.self, from: JSONEncoder().encode(params)) == .object(location))
        }
    }

    @Test func inactiveRequiresAHiddenTabAndDismissesUnsupportedWorkBeforeDispatch() throws {
        #expect(throws: Invalid.self) { try ClientPolicy(environment: ["MCP_SAFARI_INACTIVE":"1"]) }
        let policy = try ClientPolicy(environment: base.merging(["MCP_SAFARI_INACTIVE":"1"]) { $1 })
        #expect(policy.bridgeOptions["requireHidden"]?.boolValue == true)
        try policy.authorize("tabs_create", ["url":"https://qa.example/demo","background":true])
        try policy.authorize("click", ["uid":"f0e1"])
        #expect(throws: ToolFailure.self) { try policy.authorize("tabs_create", ["url":"https://qa.example"]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("read_page", ["format":"frames"]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("click", ["uid":"f0e1","native":true]) }
        #expect(throws: ToolFailure.self) { try policy.authorize("run_steps", ["steps":[["tool":"click","arguments":["selector":"#go"]]]]) }
    }

    @Test func authorizedScriptIsImmutableAndUsesTheInlineHandler() throws {
        let manager = FileManager.default
        let file = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".js")
        defer { try? manager.removeItem(at: file) }
        try Data("1+2".utf8).write(to:file)
        let setting = String(decoding: try JSONEncoder().encode(["sum":file.path]), as: UTF8.self)
        let policy = try ClientPolicy(environment:["MCP_SAFARI_SCRIPTS":setting])
        #expect(throws: Invalid.self) { try ClientPolicy(environment: ["MCP_SAFARI_MODE":"read-only","MCP_SAFARI_SCRIPTS":setting]) }
        try Data("1+3".utf8).write(to:file)
        let schema = policy.advertisedTools().first { $0.name == "javascript_tool" }?.inputSchema.objectValue
        #expect(schema?["properties"]?.objectValue?["script"]?.objectValue?["enum"] == ["sum"])
        let call = try policy.canonicalCall(.init(name:"javascript_tool",arguments:["script":"sum"]))
        #expect(call.arguments == ["code":"1+2"])
        #expect(throws: Invalid.self) { try policy.canonicalCall(.init(name:"javascript_tool",arguments:["script":.string(file.path)])) }
        #expect(throws: Invalid.self) { try policy.canonicalCall(.init(name:"javascript_tool",arguments:["script":"sum","code":"4"])) }
        #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool:"navigate",arguments:["action":"back","bypassCache":true]) }
        #expect(try SafariMCPServer.navigateParams(["action":"reload","bypassCache":true])["bypassCache"]?.boolValue == true)
    }

    @Test func invalidFixturesFailBeforeDispatch() throws {
        for args: [String:Value] in [
            ["operation":"location","latitude":91,"longitude":0], ["operation":"reset","seconds":2],
            ["operation":"mock","body":"{}","status":204,"path":"/"], ["operation":"mock","body":"bad","path":"/"],
            ["operation":"delay","delayMs":5001,"path":"/"], ["operation":"offline","path":"//other.example"],
            ["operation":"offline","path":"/file#ignored"], ["operation":"offline","path":"/ok","seconds":301],
        ] {
            #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool:"page_fixture", arguments:args.merging(["tabId":"p0t1"]) { $1 }) }
        }
    }

    @Test func downloadIsExclusiveAndVerifiedBeforePublication() throws {
        let manager = FileManager.default
        let root = manager.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? manager.removeItem(at: root) }
        let policy = try ClientPolicy(environment: base.merging(["MCP_SAFARI_QA":"1","MCP_SAFARI_ARTIFACT_ROOT":root.path]) { $1 })
        try ClientPolicy.$current.withValue(policy) {
            let payload = AnyCodable(#"{"base64":"aGVsbG8=","bytes":5}"#)
            var args: [String:Value] = ["tabId":"p0t1","path":"/hello","filename":"../hello.txt"]
            #expect(throws: Invalid.self) { try SafariMCPServer.preflight(tool:"download", arguments:args) }
            args["filename"] = "hello.txt"
            args["sha256"] = .string(String(repeating:"0", count:64))
            #expect(throws: ToolFailure.self) { try DeveloperTools.save(payload, args) }
            #expect(throws: ToolFailure.self) { try DeveloperTools.save(AnyCodable(#"{"base64":"YQ==","bytes":5}"#), args) }
            args["sha256"] = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
            let params = try DeveloperTools.parameters("download", args)
            #expect(Set(params.keys) == ["path"])
            let receipt = try DeveloperTools.save(payload, args)
            #expect(receipt.structuredContent?.objectValue?["result"]?.objectValue?["sha256"] == args["sha256"])
            #expect(throws: Invalid.self) { try DeveloperTools.save(payload, args) }
            let file = root.appendingPathComponent("hello.txt")
            #expect(try Data(contentsOf:file) == Data("hello".utf8))
            #expect(try manager.attributesOfItem(atPath:file.path)[.posixPermissions] as? Int == 0o600)
        }
    }
}
