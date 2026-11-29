import Foundation
import Logging
import MCP
import Testing

@testable import MCPSafari

/// Tool results carry the answer twice, as prose and as data. Until now only
/// failures carried the data half, so a caller got something parseable only when
/// something went wrong.
struct StructuredOutputTests {

    @Test func aJsonListingBecomesDataRatherThanAStringOfData() throws {
        let listing = #"[{"uid":"f0e6","tag":"h1"},{"uid":"f3e2","tag":"input"}]"#

        let payload = SafariMCPServer.structuredPayload(AnyCodable(listing))

        // The point of the structured half: an array a caller can index, not a
        // string they have to parse a second time.
        let matches = try #require(payload.arrayValue)
        #expect(matches.count == 2)
        #expect(matches[1].objectValue?["uid"]?.stringValue == "f3e2")
    }

    @Test func aJsonObjectSurvivesWithItsNesting() throws {
        let tree = #"{"uid":"f0e1","tag":"body","children":[{"uid":"f0e6","tag":"h1"}]}"#

        let payload = SafariMCPServer.structuredPayload(AnyCodable(tree))

        let root = try #require(payload.objectValue)
        #expect(root["tag"]?.stringValue == "body")
        #expect(root["children"]?.arrayValue?.first?.objectValue?["uid"]?.stringValue == "f0e6")
    }

    /// `find` that searched every frame sends the list alone, and one that left
    /// frames out sends the list with the frames it missed. Either way a caller
    /// reads the list at `matches`, and the missed frames sit beside it.
    @Test func findKeepsMatchesAtTheTopWhetherOrNotFramesWereMissed() throws {
        let complete = SafariMCPServer.findStructuredContent(AnyCodable(#"[{"uid":"f0e6"}]"#))
        let completeObject = try #require(complete.objectValue)
        #expect(completeObject["matches"]?.arrayValue?.first?.objectValue?["uid"]?.stringValue == "f0e6")
        #expect(completeObject["unreachableFrames"] == nil)

        let partial = SafariMCPServer.findStructuredContent(AnyCodable(
            #"{"matches":[{"uid":"f0e6"}],"unreachableFrames":[{"frameId":5,"origin":"https://ads.example"}]}"#
        ))
        let partialObject = try #require(partial.objectValue)
        #expect(partialObject["matches"]?.arrayValue?.first?.objectValue?["uid"]?.stringValue == "f0e6")
        #expect(partialObject["matches"]?.objectValue == nil)
        #expect(partialObject["unreachableFrames"]?.arrayValue?.first?.objectValue?["frameId"] == .int(5))
    }

    /// `read_page` with `format: "text"` returns whatever the page says, and a
    /// page is free to say something that parses as JSON.
    @Test func pageTextStaysText() {
        for prose in ["Example Domain", "  ", "Hello, world"] {
            #expect(SafariMCPServer.structuredPayload(AnyCodable(prose)) == .string(prose))
        }
    }

    /// The sharp case. `true`, `null` and `42` are all valid JSON documents, so a
    /// parser alone would turn a page that says "42" into the number 42 and a
    /// page that says "null" into an absent value.
    @Test func proseThatHappensToParseAsJsonIsNotRetyped() {
        for ambiguous in ["42", "true", "false", "null", "3.14", #""quoted""#] {
            let payload = SafariMCPServer.structuredPayload(AnyCodable(ambiguous))
            #expect(payload == .string(ambiguous), "\(ambiguous) should have stayed text")
        }
    }

    @Test func anAbsentPayloadIsNull() {
        #expect(SafariMCPServer.structuredPayload(nil) == .null)
    }

    /// Malformed JSON is page text too, not an error worth failing the call over.
    @Test func unparseableTextStaysText() {
        let broken = #"{"uid":"f0e1","#
        #expect(SafariMCPServer.structuredPayload(AnyCodable(broken)) == .string(broken))
    }

    /// The extension stringifies before sending, so a non-string payload is the
    /// uncommon path rather than the impossible one.
    @Test func aPayloadThatArrivedUnstringifiedIsStillCarried() {
        #expect(SafariMCPServer.structuredPayload(AnyCodable(7)) == .int(7))
        #expect(SafariMCPServer.structuredPayload(AnyCodable(true)) == .bool(true))
    }
    @Test func textFormatNeverSniffsJsonContainersOrPrimitives() {
        for text in ["{}", "[]", #"{"a":1}"#, "42", "true", "null", #""quoted""#] {
            #expect(SafariMCPServer.structuredPayload(AnyCodable(text), decoding: .text) == .string(text))
        }
    }

    @Test func explicitJsonResultsPreservePrimitiveTypes() {
        #expect(SafariMCPServer.structuredPayload(AnyCodable("42"), decoding: .json) == .int(42))
        #expect(SafariMCPServer.structuredPayload(AnyCodable("true"), decoding: .json) == .bool(true))
        #expect(SafariMCPServer.structuredPayload(AnyCodable("null"), decoding: .json) == .null)
        #expect(SafariMCPServer.structuredPayload(AnyCodable(#""hello""#), decoding: .json) == .string("hello"))
    }

    /// A call the client cancelled has no result at all. The SDK sends no
    /// response only when the handler throws `CancellationError`, and a failure
    /// result in its place answered a request the client had given up on, as an
    /// `internal_error`. The server is never started: a `wait` for seconds needs
    /// no bridge.
    @Test func aCancelledCallThrowsRatherThanAnswering() async throws {
        let server = try SafariMCPServer(logger: Logger(label: "tests") { _ in SwiftLogNoOpLogHandler() })
        let call = Task {
            try await server.handleToolCall(CallTool.Parameters(name: "wait", arguments: ["seconds": .int(60)]))
        }
        call.cancel()
        await #expect(throws: CancellationError.self) { try await call.value }
    }
}
