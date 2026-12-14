import Foundation
import MCP
import Testing
@testable import MCPSafari

struct FixtureStorageTests {
    typealias Args = [String:Value]
    let origin = "http://127.0.0.1:53001"
    func launch(_ site: String, extra: [String:String] = [:]) throws -> ClientPolicy {
        try ClientPolicy(environment: ["MCP_SAFARI_ORIGINS":site, "MCP_SAFARI_MODE":"owned",
            "MCP_SAFARI_QA":"1", "MCP_SAFARI_FIXTURE_STORAGE":site].merging(extra) { $1 })
    }

    @Test func fixtureLaunchIsExclusiveAndExplicit() throws {
        for denied in ["http://127.0.0.1:80", "https://qa.example:53001", "http://localhost:53001", "http://127.0.0.1:65536"] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try launch(denied) }
        }
        for extra in [["MCP_SAFARI_QA":"0"],["MCP_SAFARI_MODE":"personal"],["MCP_SAFARI_STORAGE_KEYS":"theme"],
                      ["MCP_SAFARI_ORIGINS":"http://127.0.0.1:53002"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try launch(origin,extra:extra) }
        }
        let policy = try launch(origin)
        let tool = try #require(policy.advertisedTools().first { $0.name == "site_storage" })
        let props = try #require(tool.inputSchema.objectValue?["properties"]?.objectValue)
        #expect(props["fixtureOrigin"]?.objectValue?["const"] == .string(origin))
        #expect(props["sameSite"] == nil)
        #expect(throws: ToolFailure.self) { try policy.authorize("site_storage", ["operation":"clear","area":"local","confirm":true]) }
    }

    @Test func pagesCannotChangeOriginAreaOrCarryConflictingGrants() throws {
        let policy = try launch(origin)
        let page: Value = ["origin":.string(origin),"area":"local","entries":[["key":"key/one","value":"ok"]]]
        let base: Args = ["tabId":"p0t3","area":"local","fixtureOrigin":.string(origin)]
        func wire(_ fields: Args) throws -> Args {
            try ClientPolicy.$current.withValue(policy) {
                let args = base.merging(fields) { $1 }
                try policy.authorize("site_storage",args)
                try SafariMCPServer.preflight(tool:"site_storage",arguments:args)
                let params = try DeveloperTools.parameters("site_storage",args)
                return try JSONDecoder().decode(Args.self,from:JSONEncoder().encode(params))
            }
        }
        let list = try wire(["operation":"export"])
        #expect(list["area"] == "fixture" && list["store"] == "local" && list["limit"] == 32)
        #expect(try wire(["operation":"clear","confirm":true])["confirm"] == true)
        #expect(try wire(["operation":"import","fixturePage":page])["fixturePage"] == page)
        for fields: Args in [
            ["operation":"clear"], ["operation":"clear","confirm":true,"keys":["key"]],
            ["operation":"export","area":"cookie"], ["operation":"export","limit":33],
            ["operation":"verify","area":"session","fixturePage":page],
            ["operation":"import","fixturePage":["origin":"http://127.0.0.1:53002","area":"local","entries":[]]],
            ["operation":"get","key":"test","offset":0]
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try wire(fields) }
        }
    }

    @Test func assistedFilePickerIsExplicitAndStandalone() throws {
        let input: Args = ["userPicker":true,"selector":"#file","filePath":.string(#filePath),"tabId":"p0t7"]
        try SafariMCPServer.preflight(tool:"upload_file", arguments:input)
        for extra: Args in [["tabId":.null],["verifyPreview":true],["previewSelector":"img"],["frameId":1],["trace":true]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool:"upload_file", arguments:input.merging(extra) { $1 })
            }
        }
        #expect(throws: RunStepsInputError.self) {
            try RunStepsPlan(arguments:["steps":[["tool":"upload_file","arguments":.object(input)]]])
        }
    }
}
