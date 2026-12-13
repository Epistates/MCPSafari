import Foundation
import Testing
import MCP
@testable import MCPSafari

struct WorkspaceTests {
    @Test func stableAcrossSequentialRunsAndExclusiveWhileHeld() throws {
        let id = UUID().uuidString
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(id)
        defer { try? FileManager.default.removeItem(at: root) }
        var first: OwnedWorkspace? = try OwnedWorkspace(id: id, root: root)
        let identity = first?.identity
        #expect(identity?.count == 64)
        #expect(throws: SafariMCPServer.ToolInputError.self) { try OwnedWorkspace(id: id.lowercased(), root: root) }
        first = nil
        #expect(try OwnedWorkspace(id: id.lowercased(), root: root).identity == identity)
        #expect(try OwnedWorkspace(id: UUID().uuidString, root: root).identity != identity)
        #expect(throws: SafariMCPServer.ToolInputError.self) { try ClientPolicy(environment:["MCP_SAFARI_WORKSPACE":id]) }
    }
}

extension WorkspaceTests {
    @Test func batchesBindOnlyConfirmedTabsAndFreezeApprovedScripts() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let uploads = root.appendingPathComponent("uploads")
        let scripts = root.appendingPathComponent("scripts")
        let manager = FileManager.default
        defer { try? manager.removeItem(at: root) }
        for dir in [uploads, scripts] { try manager.createDirectory(at: dir, withIntermediateDirectories: true) }
        let file = scripts.appendingPathComponent("test.js")
        try "document.title".write(to: file, atomically: true, encoding: .utf8)
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_SCRIPT_ROOT": scripts.path, "MCP_SAFARI_UPLOAD_ROOT": uploads.path])
        try ClientPolicy.$current.withValue(policy) {
            let create: Value = ["tool":"tabs_create"]
            let script: Value = ["tool":"javascript_tool","arguments":["filePath":"test.js"]]
            let close: Value = ["tool":"close_tab"]
            let good: [String: Value] = ["tabId":"p0t7","steps":.array([create, script, close])]
            try policy.authorize("run_steps", good)
            let plan = try RunStepsPlan(arguments: good)
            try "changed".write(to: file, atomically: true, encoding: .utf8)
            #expect(plan.steps[0].arguments["tabId"] == "p0t7")
            #expect(plan.steps[1].arguments == ["code":"document.title"])
            #expect(plan.steps[2].arguments["tabId"] == nil)
            #expect(throws: FileAttachmentError.self) { try FileAttachmentLoader.validate(paths:[file.path]) }
            try manager.createSymbolicLink(at: scripts.appendingPathComponent("link.js"), withDestinationURL: file)
            for path in ["../test.js", file.path, "link.js", ".hidden.js", "bad.txt"] {
                #expect(throws: SafariMCPServer.ToolInputError.self) {
                    try policy.scripts.resolve(.init(name:"javascript_tool", arguments:["filePath":.string(path)]))
                }
            }
            for bad: [String:Value] in [
                ["steps":.array([script, create])], ["steps":.array([create, close, script])],
                ["steps":.array([create, close]),"includeSnapshot":true],
                ["steps":.array([create]),"trace":true],
                ["steps":.array([script]),"tabId":.null],
                ["steps":[["tool":"click","arguments":["tabId":.null,"selector":"a"]]],"tabId":"p0t7"]
            ] {
                #expect(throws: RunStepsInputError.self) { try RunStepsPlan(arguments: bad) }
            }
        }
    }

    @Test func popupSelectionRequiresObservationAuthority() throws {
        let params: [String:Value] = ["tabId":"p0t7","newTab":true,"timeout":2,"popupUrlContains":"landing.example"]
        try SafariMCPServer.preflight(tool:"select_tab", arguments:params)
        let restricted = try ClientPolicy(environment:["MCP_SAFARI_TOOLS":"tabs_context,select_tab"])
        #expect(throws: ToolFailure.self) { try restricted.authorize("select_tab", params) }
        for extra: [String:Value] in [["adopt":true],["release":true],["timeout":31],["newTab":false],["popupUrlContains":""]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool:"select_tab", arguments:params.merging(extra) { $1 })
            }
        }
    }

    @Test func storagePermissionsNeverExpandFromOneRecordToItsStore() throws {
        let policy = try ClientPolicy(environment:["MCP_SAFARI_QA":"1","MCP_SAFARI_MODE":"owned",
            "MCP_SAFARI_ORIGINS":"https://qa.example","MCP_SAFARI_STORAGE_KEYS":"note,cookie/theme,idb/demo/items/n,idb/demo/sample"])
        try ClientPolicy.$current.withValue(policy) {
            for (area, keys) in [("local", ["note"]), ("session", ["note"]), ("cookie", ["cookie/theme"])] {
                let clear: [String:Value] = ["area":.string(area),"operation":"clear","confirm":true,"tabId":"p0t7"]
                try policy.authorize("site_storage", clear)
                try SafariMCPServer.preflight(tool:"site_storage",arguments:clear)
                #expect(try DeveloperTools.parameters("site_storage",clear)["keys"]?.value as? [String] == keys)
            }
            try policy.authorize("site_storage",["area":"cookie","operation":"import","values":["cookie/theme":"test"]])
            try policy.authorize("site_storage",["area":"indexedDB","operation":"get","key":"idb/demo/sample"])
            #expect(throws: ToolFailure.self) {
                try policy.authorize("site_storage",["area":"indexedDB","operation":"get","key":"idb/demo/items"])
            }
            for bad: [String:Value] in [
                ["area":"local","operation":"clear"],["area":"local","operation":"clear","confirm":true,"keys":[]],
                ["area":"session","operation":"list","keys":["note"]],["area":"session","operation":"get","confirm":true],
                ["area":"cookie","operation":"export","keys":["note"]],
                ["area":"cookie","operation":"set","key":"cookie/theme","value":"a","maxAge":86401],
                ["area":"indexedDB","operation":"get","key":"idb/demo/items/n","limit":1],
                ["area":"indexedDB","operation":"get","key":"idb/demo/sample","limit":51]
            ] {
                #expect(throws: SafariMCPServer.ToolInputError.self) { try DeveloperTools.validate("site_storage",bad) }
            }
        }
    }
}
