import MCP
import Testing
@testable import MCPSafari

/// The annotations are what the focus lock is decided by, so they have to be
/// honest: a tool that can change something must not call itself read-only.
struct ToolCatalogTests {
    private func properties(of tool: Tool) -> [String: Value] {
        tool.inputSchema.objectValue?["properties"]?.objectValue ?? [:]
    }

    @Test func theReadOnlyToolsAreTheOnesThatOnlyRead() {
        #expect(SafariMCPServer.readOnlyTools == ["status", "tabs_context", "snapshot", "read_page", "find", "wait"])
    }

    /// Another server's native typing waits for none of the others, so a tool
    /// missing here could take the keyboard from under its text.
    @Test func theToolsThatCanMoveSafarisKeyboardAreDeclaredAndNotReadOnly() {
        let names = Set(SafariMCPServer.toolDefinitions.map(\.name))
        #expect(SafariMCPServer.focusMovingTools.isSuperset(of: ["tabs_create", "select_tab", "close_tab", "screenshot", "click", "navigate", "type_text", "javascript_tool"]))
        #expect(SafariMCPServer.focusMovingTools.isSuperset(of: DeveloperTools.names))
        #expect(SafariMCPServer.focusMovingTools.isSubset(of: names))
        #expect(SafariMCPServer.focusMovingTools.isDisjoint(with: SafariMCPServer.readOnlyTools))
    }

    // read_console and read_network are readOnlyHint true until `clear` was noticed
    // to empty the buffer they read.
    @Test func noReadOnlyToolTakesAnArgumentThatClearsOrChangesAnything() {
        let mutating: Set<String> = ["clear", "bringToFront", "force", "native", "filePath", "filePaths", "text", "key"]
        for tool in SafariMCPServer.toolDefinitions where SafariMCPServer.readOnlyTools.contains(tool.name) {
            let offending = Set(properties(of: tool).keys).intersection(mutating)
            // `text` is a match filter for find and wait, not input.
            let real = offending.subtracting(["text"])
            #expect(real.isEmpty, "\(tool.name) is read-only but takes \(real.sorted())")
        }
    }

    @Test func toolsWithAClearArgumentAreNotReadOnly() {
        for name in ["read_console", "read_network"] {
            let tool = SafariMCPServer.toolDefinitions.first { $0.name == name }
            #expect(tool?.annotations.readOnlyHint == false, "\(name) clears a buffer")
            #expect(properties(of: tool!)["clear"] != nil)
        }
    }

    // `native` was missing from `click`, so a site that ignores synthetic events
    // could be read and typed into but not clicked.
    @Test func everyToolWithARealPointerOrKeyboardPathOffersNative() {
        for name in ["click", "hover", "drag", "press_key", "type_text"] {
            let tool = SafariMCPServer.toolDefinitions.first { $0.name == name }
            let native = tool.flatMap { properties(of: $0)["native"]?.objectValue }
            #expect(native?["type"]?.stringValue == "boolean", "\(name) should declare native")
        }
    }

    /// A tool that leaves out `destructiveHint` is read by clients as destructive,
    /// which can mean a prompt for every call. These lose nothing a person had:
    /// they open, show, scroll, point at or resize, or empty MCPSafari's own
    /// capture buffers. Every other tool that acts can submit, delete, overwrite a
    /// file or navigate away, and keeps the default.
    @Test func theToolsThatLoseNothingSaySo() {
        let acting = SafariMCPServer.toolDefinitions.filter { $0.annotations.readOnlyHint != true }
        let notDestructive = Set(acting.filter { $0.annotations.destructiveHint == false }.map(\.name))
        #expect(notDestructive == [
            "tabs_create", "select_tab", "scroll", "hover", "resize_window", "read_console", "read_network",
        ])
        let idempotent = Set(acting.filter { $0.annotations.idempotentHint == true }.map(\.name))
        #expect(idempotent == ["select_tab", "resize_window"])
    }

    // It removes what cannot be put back, so it runs under the focus lock and
    // says it is destructive.
    @Test func clearCookiesIsDestructiveAndNeedsOneScope() {
        let tool = SafariMCPServer.toolDefinitions.first { $0.name == "clear_cookies" }
        #expect(tool?.annotations.readOnlyHint == false)
        #expect(tool?.annotations.destructiveHint == true)
        #expect(tool?.inputSchema.objectValue?["oneOf"] == [["required": ["domain"]], ["required": ["target"]], ["required": ["host"]]])
    }

    @Test func everyToolIsDefinedOnce() {
        let names = SafariMCPServer.toolDefinitions.map(\.name)
        #expect(names.count == Set(names).count)
        #expect(SafariMCPServer.readOnlyTools.isSubset(of: Set(names)))
    }
}
