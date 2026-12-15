import Foundation
import MCP
import Testing

/// Clients send objects under `capabilities.experimental`, which swift-sdk 0.12
/// could not decode, so their `initialize` failed with -32603 and they never
/// connected. 1.0 types the field `[String: Value]`; these keep the shapes that
/// broke in view.
struct ClientCapabilitiesDecodingTests {
    private func capabilities(_ json: String) throws -> Client.Capabilities {
        try JSONDecoder().decode(Initialize.Parameters.self, from: Data(json.utf8)).capabilities
    }

    /// Codex CLI 0.154.0.
    @Test func codexEmptyObjectCapabilityDecodes() throws {
        let capabilities = try capabilities(
            """
            {"protocolVersion":"2025-06-18",\
            "capabilities":{"experimental":{"codex/auth-change":{}}},\
            "clientInfo":{"name":"codex","version":"0.154.0"}}
            """
        )
        #expect(capabilities.experimental?["codex/auth-change"] == .object([:]))
    }

    /// ChatGPT, and swift-sdk#262.
    @Test func populatedObjectCapabilityDecodes() throws {
        let capabilities = try capabilities(
            """
            {"protocolVersion":"2025-06-18",\
            "capabilities":{"roots":{"listChanged":true},\
            "experimental":{"openai/visibility":{"enabled":true},"b/two":"kept"}},\
            "clientInfo":{"name":"chatgpt","version":"1.0"}}
            """
        )
        #expect(capabilities.experimental?["openai/visibility"] == .object(["enabled": .bool(true)]))
        #expect(capabilities.experimental?["b/two"] == .string("kept"))
        #expect(capabilities.roots?.listChanged == true)
    }
}
