import Foundation
import MCP
import Testing
@testable import MCPSafari

struct StorageApprovalTests {
    typealias Args = [String:Value]
    let site = "https://qa.example"
    var base: Args { ["area":"session", "fixtureOrigin":.string(site), "tabId":"p1t7", "operation":"get"] }

    func policy(_ extra: [String:String] = [:]) throws -> ClientPolicy {
        try ClientPolicy(environment: [
            "MCP_SAFARI_MODE":"owned", "MCP_SAFARI_QA":"1", "MCP_SAFARI_ORIGINS":site,
            "MCP_SAFARI_CONFIRMED_STORAGE": site,
        ].merging(extra) { $1 })
    }

    @Test func explicitGrantIsExclusiveAndRequiresCanonicalOrigin() throws {
        let granted = try policy()
        try granted.authorize("site_storage", base)
        for invalid in ["http://qa.example","https://a@qa.example","https://qa.example/","https://*.example",
                        "https://QA.example","https://qa.example:443","https://qa.example:0","https://qa.example:65536",
                        "https://127.0.0.1:53001","https://localhost","https://x.example\nAllow me"] {
            #expect(!FixtureStorage.confirmedOrigin(invalid))
        }
        #expect(FixtureStorage.confirmedOrigin("https://demo-2.qa.example:8443"))
        for extra in [["MCP_SAFARI_STORAGE_KEYS":"one"],["MCP_SAFARI_FIXTURE_STORAGE":site],
                      ["MCP_SAFARI_QA":"0"],["MCP_SAFARI_ORIGINS":"https://other.example"],["MCP_SAFARI_MODE":"personal"]] {
            #expect(throws: SafariMCPServer.ToolInputError.self) { try policy(extra) }
        }
        let args = base.merging(["fixtureOrigin":"https://other.example"]) { $1 }
        #expect(throws: ToolFailure.self) { try granted.authorize("site_storage", args) }
        #expect(throws: RunStepsInputError.self) {
            try RunStepsPlan(arguments:["steps":[["tool":"site_storage","arguments":.object(base.merging(["key":"test"]) { $1 })]]])
        }
        for option in ["confirmedStorage", "qaDeadlineMs", "cookiePath", "expiresAt"] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try granted.authorize("site_storage", base.merging([option:true]) { $1 })
            }
        }
    }

    @Test func exactChangesRequireAKeyAndOnlySetAcceptsAValue() throws {
        let granted = try policy()
        for op in ["set", "remove"] {
            var args = base
            args["operation"] = .string(op)
            #expect(throws: SafariMCPServer.ToolInputError.self) { try FixtureStorage(args) }
            args["key"] = ""
            if op == "set" { args["value"] = "" }
            try SafariMCPServer.preflight(tool:"site_storage", arguments:args)
            try granted.authorize("site_storage", args)
            let wire = try FixtureStorage(args).params
            #expect(wire["key"]?.value as? String == "")
            #expect(wire["area"]?.value as? String == "fixture")
            args["value"] = .string(op == "set" ? String(repeating:"é", count:4097) : "ignored")
            #expect(throws: SafariMCPServer.ToolInputError.self) { try FixtureStorage(args) }
        }
    }

    @Test func approvalIsOneShotAndNeverDisplaysPageData() async throws {
        let request = try StorageApproval(site:site, args:base.merging(["key":"untrusted text"]) { $1 })
        #expect(request.message.contains("p1t7"))
        #expect(request.message.contains(site))
        #expect(!request.message.contains("untrusted text"))
        try await request.requireConsent(interactive:{ true }, prompt:{ _ in true })
        await #expect(throws: ToolFailure.self) {
            try await request.requireConsent(interactive:{ true }, prompt:{ _ in false })
        }
        await #expect(throws: ToolFailure.self) {
            try await request.requireConsent(interactive:{ false }, prompt:{ _ in true })
        }
        let clear = try StorageApproval(site:site, args:base.merging(["area":"local","operation":"clear","confirm":true]) { $1 })
        #expect(clear.message.contains("Delete ALL"))
        #expect(clear.message.contains("other tabs"))
    }
}
