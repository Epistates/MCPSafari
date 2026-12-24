import Darwin
import Foundation
import MCP

/// Launch settings belong to the process supervisor. MCP arguments, client
/// names and Safari profile numbers never grant capabilities.
struct ClientPolicy: Sendable {
    enum Mode: String, Sendable { case personal, readOnly = "read-only", owned, adopted }
    @TaskLocal static var current: ClientPolicy?

    let origins: [String]?
    let uploadRoot: String?
    let artifactRoot: String?
    let mode: Mode
    let allowed: Set<String>
    let development: Bool
    let audit: Bool
    let auditLog: PrivateAuditLog?
    let confirmAdoption: Bool
    enum Catalog: String, Sendable { case full, compact, core, inspect }
    let catalog: Catalog
    let structuredReads: Bool
    let outputSchemas: Bool
    let backgroundOnly: Bool
    let requireHidden: Bool
    let workspace: OwnedWorkspace?
    let scripts: ScriptLibrary
    let fixtureOrigin: String?
    let storageKeys: Set<String>
    let storagePrefixes: Set<String>
    let appleEnabled: Bool
    let appleTools: Set<String>?

    init(environment: [String: String]) throws {
        guard let mode = Mode(rawValue: environment["MCP_SAFARI_MODE"] ?? "personal") else {
            throw SafariMCPServer.ToolInputError("Invalid MCP_SAFARI_MODE. Use personal, read-only, owned or adopted.")
        }
        self.mode = mode
        guard let catalog = Catalog(rawValue: environment["MCP_SAFARI_CATALOG"] ?? "full") else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_CATALOG must be full, compact, core or inspect")
        }
        self.catalog = catalog
        let reads = environment["MCP_SAFARI_READ_RESULTS"] ?? "both"
        guard ["both", "structured"].contains(reads) else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_READ_RESULTS must be both or structured")
        }
        structuredReads = reads == "structured"
        let schemas = environment["MCP_SAFARI_OUTPUT_SCHEMAS"] ?? "0"
        guard ["0", "1"].contains(schemas) else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_OUTPUT_SCHEMAS must be 0 or 1")
        }
        outputSchemas = schemas == "1"
        let background = environment["MCP_SAFARI_BACKGROUND_ONLY"] ?? "0"
        guard ["0", "1"].contains(background) else { throw SafariMCPServer.ToolInputError("MCP_SAFARI_BACKGROUND_ONLY must be 0 or 1") }
        backgroundOnly = background == "1"
        if backgroundOnly && (mode == .owned || mode == .adopted) {
            throw SafariMCPServer.ToolInputError("Background-only sessions cannot create or adopt tabs. Choose personal or read-only mode.")
        }
        let apple = environment["MCP_SAFARI_APPLE"] ?? "0"
        guard ["0", "1"].contains(apple) else { throw SafariMCPServer.ToolInputError("MCP_SAFARI_APPLE must be 0 or 1") }
        appleEnabled = apple == "1"
        if let names = environment["MCP_SAFARI_APPLE_TOOLS"] {
            let selected = Set(names.components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) })
            guard appleEnabled, selected.allSatisfy(AppleSafariSession.validName) else {
                throw SafariMCPServer.ToolInputError("MCP_SAFARI_APPLE_TOOLS requires Apple mode and original Apple tool names")
            }
            appleTools = selected
        } else { appleTools = nil }
        if appleEnabled && (catalog == .core || catalog == .inspect || backgroundOnly || mode != .personal || environment["MCP_SAFARI_TOOLS"] != nil ||
            environment["MCP_SAFARI_UPLOAD_ROOT"] != nil || environment["MCP_SAFARI_ARTIFACT_ROOT"] != nil) {
            throw SafariMCPServer.ToolInputError("The independent Apple session requires unrestricted personal mode. Use MCP_SAFARI_APPLE_TOOLS to limit Apple tools.")
        }
        uploadRoot = try Self.directory(environment["MCP_SAFARI_UPLOAD_ROOT"])
        artifactRoot = try Self.directory(environment["MCP_SAFARI_ARTIFACT_ROOT"])
        if let raw = environment["MCP_SAFARI_ORIGINS"] {
            guard mode != .personal else { throw SafariMCPServer.ToolInputError("MCP_SAFARI_ORIGINS requires read-only, owned or adopted mode") }
            let entries = raw.components(separatedBy: ",")
            guard entries.count <= 100 else { throw SafariMCPServer.ToolInputError("Too many origins") }
            origins = try entries.map { entry in
                let origin = entry.trimmingCharacters(in: .whitespaces)
                guard let url = URL(string: origin), let host = url.host, !host.isEmpty,
                      let scheme = url.scheme, ["https", "http"].contains(scheme),
                      origin == scheme + "://" + host + (url.port.map { ":" + String($0) } ?? ""),
                      !host.contains("*") else {
                    throw SafariMCPServer.ToolInputError("Use an exact HTTP(S) origin with no trailing slash, path or credentials")
                }
                return origin
            }
        } else { origins = nil }
        func flag(_ name: String) throws -> Bool {
            switch environment[name] {
            case nil, "0": return false
            case "1": return true
            default: throw SafariMCPServer.ToolInputError("\(name) must be 0 or 1")
            }
        }
        requireHidden = try flag("MCP_SAFARI_INACTIVE")
        guard !requireHidden || (mode == .owned && origins != nil) else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_INACTIVE requires owned mode and explicit MCP_SAFARI_ORIGINS")
        }
        development = try flag("MCP_SAFARI_DEV")
        if development {
            guard mode == .owned, origins != nil, !requireHidden, catalog == .full || catalog == .compact else {
                throw SafariMCPServer.ToolInputError("MCP_SAFARI_DEV requires owned mode, explicit MCP_SAFARI_ORIGINS and the full or compact catalog")
            }
        }
        audit = try flag("MCP_SAFARI_AUDIT") || development
        confirmAdoption = try flag("MCP_SAFARI_CONFIRM_ADOPTION")
        guard !confirmAdoption || mode == .adopted else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_CONFIRM_ADOPTION requires adopted mode")
        }
        if let path = environment["MCP_SAFARI_AUDIT_DIR"] {
            do { auditLog = try PrivateAuditLog(path: path) }
            catch {
                throw SafariMCPServer.ToolInputError("MCP_SAFARI_AUDIT_DIR requires a dedicated, existing absolute directory owned by this account with mode 0700")
            }
        } else { auditLog = nil }
        let all = Set(SafariMCPServer.toolDefinitions.map(\.name))
        var tools = all.subtracting(DeveloperTools.names).subtracting(["clipboard", "reload_extension"])
        if try flag("MCP_SAFARI_CLIPBOARD") {
            guard mode == .personal, !backgroundOnly, catalog == .full || catalog == .compact else {
                throw SafariMCPServer.ToolInputError("MCP_SAFARI_CLIPBOARD requires personal mode with full or compact discovery and interactive access")
            }
            tools.insert("clipboard")
        }
        if let keys = environment["MCP_SAFARI_STORAGE_KEYS"] {
            let selected = keys.components(separatedBy: ",")
            guard selected.count <= 32, selected.allSatisfy({ key in
                if key.hasSuffix("*") { return DeveloperTools.validStoragePrefix(String(key.dropLast())) }
                return DeveloperTools.validStorageKey(key) || key == "idb/catalog"
            }) else {
                throw SafariMCPServer.ToolInputError("Use 1 to 32 explicit test keys or scoped namespaces such as demo:*")
            }
            storageKeys = Set(selected.filter { !$0.hasSuffix("*") })
            storagePrefixes = Set(selected.filter { $0.hasSuffix("*") }.map { String($0.dropLast()) })
        } else {
            storageKeys = []
            storagePrefixes = []
        }
        let loopback = environment["MCP_SAFARI_FIXTURE_STORAGE"]
        let confirmed = environment["MCP_SAFARI_CONFIRMED_STORAGE"]
        fixtureOrigin = loopback ?? confirmed
        if let site = fixtureOrigin {
            guard loopback == nil || confirmed == nil, origins == [site], storageKeys.isEmpty, storagePrefixes.isEmpty,
                  loopback != nil ? FixtureStorage.validOrigin(site) : FixtureStorage.confirmedOrigin(site) else {
                throw SafariMCPServer.ToolInputError("Choose one exact QA origin and no key grants. FIXTURE_STORAGE requires 127.0.0.1 on port 49152–65535. CONFIRMED_STORAGE requires a canonical HTTPS domain.")
            }
        }
        let storageEnabled = fixtureOrigin != nil || !storageKeys.isEmpty || !storagePrefixes.isEmpty
        if try flag("MCP_SAFARI_QA") {
            guard mode == .owned, origins?.count == 1, !requireHidden else {
                throw SafariMCPServer.ToolInputError("QA tools require owned mode with one exact origin")
            }
            tools.insert("page_fixture")
            if storageEnabled { tools.insert("site_storage") }
            if artifactRoot != nil { tools.insert("download") }
        } else if storageEnabled {
            throw SafariMCPServer.ToolInputError("Storage keys require MCP_SAFARI_QA=1")
        }
        switch mode {
        case .personal: break
        case .readOnly: tools = SafariMCPServer.readOnlyTools
        case .owned, .adopted:
            // These can reach outside a single leased tab or write local data.
            tools.subtract(["javascript_tool", "resize_window", "clear_cookies", "screenshot", "upload_file", "drop_file"])
        }
        if development {
            tools.formUnion(["dev_probe", "page_fixture", "javascript_tool"])
        }
        if origins != nil {
            // A dialog policy can affect a later interaction outside the target document.
            tools.remove("handle_dialog")
        }
        switch catalog {
        case .full, .compact: break
        case .inspect: tools.formIntersection(SafariMCPServer.readOnlyTools)
        case .core:
            tools.formIntersection(SafariMCPServer.readOnlyTools.union([
                "tabs_create", "select_tab", "close_tab", "navigate", "click", "type_text",
                "form_input", "select_option", "press_key", "scroll", "run_steps"
            ]))
        }
        if backgroundOnly {
            tools.formIntersection(SafariMCPServer.readOnlyTools.union(["select_tab", "read_console", "read_network"]))
        }
        if requireHidden {
            tools.formIntersection(SafariMCPServer.readOnlyTools.union(["tabs_create", "close_tab", "click", "type_text", "select_option", "run_steps"]))
        }
        let maintenance = try flag("MCP_SAFARI_MAINTENANCE")
        if maintenance {
            guard mode == .personal, !backgroundOnly, !appleEnabled, !tools.contains("clipboard"),
                  catalog == .full || catalog == .compact else {
                throw SafariMCPServer.ToolInputError("Maintenance requires an isolated personal launch without Apple, clipboard or background-only access")
            }
            tools = ["status", "reload_extension"]
        }
        if let names = environment["MCP_SAFARI_TOOLS"] {
            let requested = Set(names.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) })
            guard !maintenance || requested == tools else {
                throw SafariMCPServer.ToolInputError("Maintenance requires exactly status and reload_extension")
            }
            guard requested.isSubset(of: all) else {
                throw SafariMCPServer.ToolInputError("Unknown tool in MCP_SAFARI_TOOLS")
            }
            tools.formIntersection(requested)
        }
        scripts = try ScriptLibrary(environment["MCP_SAFARI_SCRIPTS"], allowed: tools.contains("javascript_tool"),
                                    root: try Self.directory(environment["MCP_SAFARI_SCRIPT_ROOT"]))
        if let id = environment["MCP_SAFARI_WORKSPACE"] {
            guard mode == .owned else { throw SafariMCPServer.ToolInputError("Workspace resume requires owned mode") }
            workspace = try OwnedWorkspace(id: id)
        } else { workspace = nil }
        allowed = tools
    }

    var bridgeOptions: [String: AnyCodable] {
        var options: [String: AnyCodable] = [:]
        if let workspace { options["workspaceLease"] = AnyCodable(workspace.identity) }
        if requireHidden { options["requireHidden"] = true }
        if backgroundOnly { options["backgroundOnly"] = AnyCodable(true) }
        guard mode != .personal else { return options }
        options["managed"] = AnyCodable(true)
        options["ownedOnly"] = AnyCodable(mode == .owned)
        if mode == .adopted { options["adoptedOnly"] = AnyCodable(true) }
        if let origins { options["permittedOrigins"] = AnyCodable(origins) }
        return options
    }

    // A namespace authorizes only valid test keys in its own area. The
    // launcher supplies the delimiter, e.g. "demo:" never matches "demo2:".
    func allowsStorageKey(_ key: String) -> Bool {
        DeveloperTools.validStorageKey(key) && (storageKeys.contains(key) ||
            storagePrefixes.contains { key.hasPrefix($0) && key != $0 })
    }

    var canExportReads: Bool {
        artifactRoot != nil && mode == .personal && !backgroundOnly && catalog != .inspect
    }

    func authorize(_ tool: String, _ args: [String: Value]) throws {
        guard allowed.contains(tool) else { throw Self.denied }
        if args["toFile"] == true && !canExportReads { throw Self.denied }
        if tool == "screenshot", args["renderDOM"] == true, origins != nil { throw Self.denied }
        if development, tool == "javascript_tool", args["frameId"] != nil { throw Self.denied }
        if tool == "site_storage", fixtureOrigin != nil || args["fixtureOrigin"] != nil || args["fixturePage"] != nil {
            guard let fixtureOrigin, args["fixtureOrigin"] == .string(fixtureOrigin) else { throw Self.denied }
            _ = try FixtureStorage(args)
            return
        }
        if tool == "site_storage", args["area"] == "cookie", origins?.first?.hasPrefix("https://") != true {
            // Reject the entire plan before any preceding storage write can run.
            throw Self.denied
        }
        if tool == "site_storage", args["allApproved"] != nil {
            _ = try DeveloperTools.approvedPage(args, policy:self)
        } else if tool == "site_storage", args["area"] == "state" {
            guard try TestStorageState(args).allowed(by: self) else { throw Self.denied }
        } else if tool == "site_storage", let prefix = args["prefix"] {
            guard let prefix = prefix.stringValue, storagePrefixes.contains(prefix),
                  args["key"] == nil, args["keys"] == nil, args["values"] == nil else { throw Self.denied }
        } else if tool == "site_storage", args["operation"] == "export" || args["operation"] == "import" ||
                    (args["operation"] == "clear" && args["keys"] != nil) {
            guard try DeveloperTools.webKeys(args).allSatisfy(allowsStorageKey) else { throw Self.denied }
        } else if tool == "site_storage", args["key"] == nil,
                  ["get", "list", "clear"].contains(args["operation"]?.stringValue) {
            let catalog = args["area"] == "indexedDB" && args["operation"] == "list" && storageKeys.contains("idb/catalog")
            guard catalog || !DeveloperTools.approvedKeys(storageKeys, area: args["area"]).isEmpty else { throw Self.denied }
        } else if tool == "site_storage" {
            guard let key = args["key"]?.stringValue, allowsStorageKey(key) else { throw Self.denied }
        }
        if tool == "read_page" && args["format"]?.stringValue == "frames" && (backgroundOnly || origins != nil) { throw Self.denied }
        if tool == "press_key", args["axSetValue"] == true, mode != .personal || !allowed.contains("type_text") { throw Self.denied }
        if tool == "upload_file", args["nativePicker"] == true,
           mode != .personal || !allowed.isSuperset(of: ["press_key", "click"]) { throw Self.denied }
        if tool == "form_input", args["submit"]?.boolValue == true, !allowed.contains("click") { throw Self.denied }
        if tool == "type_text", args["perKey"]?.boolValue == true, requireHidden { throw Self.denied }
        if tool == "type_text", args["editor"]?.stringValue != nil,
           mode != .personal || !allowed.contains("javascript_tool") { throw Self.denied }
        if tool == "select_option", args["reactSelect"]?.boolValue == true,
           mode != .personal || !allowed.contains("javascript_tool") { throw Self.denied }
        if backgroundOnly {
            if tool == "select_tab" && (args["bringToFront"]?.boolValue != false || args["release"]?.boolValue == true ||
                                         args["adopt"]?.boolValue == true) { throw Self.denied }
            if args["clear"]?.boolValue == true || args["headerSeconds"] != nil || ["newTab", "responsePattern", "networkIdleMs", "urlContains"].contains(where: { args[$0] != nil }) {
                throw Self.denied
            }
        }
        if requireHidden {
            if tool == "tabs_create" && args["background"]?.boolValue != true { throw Self.denied }
            if ["click", "type_text", "select_option"].contains(tool) {
                guard args["uid"]?.stringValue != nil, args["force"]?.boolValue != true,
                      args["aria"]?.boolValue != true, args["submitKey"] == nil, args["actionTimeout"] == nil, args["scope"] == nil,
                      args["doubleClick"]?.boolValue != true, args["contextClick"]?.boolValue != true, args["settle"]?.stringValue != "navigation" else {
                    throw Self.denied
                }
            }
        }
        if mode != .personal && (args["native"]?.boolValue == true || args["trace"]?.boolValue == true) {
            throw Self.denied
        }
        if args["adopt"]?.boolValue == true && mode != .adopted { throw Self.denied }
        if (args["networkIdleMs"] != nil || args["responsePattern"] != nil || args["expectResponsePattern"] != nil) && !allowed.contains("read_network") { throw Self.denied }
        if tool == "select_tab", args["newTab"] != nil, !allowed.contains("wait") { throw Self.denied }
        if (args["newTab"] != nil || args["expectNewTab"] != nil) && (!allowed.contains("tabs_context") || mode == .owned || mode == .adopted || origins != nil) { throw Self.denied }
        if let origins {
            if args["urlContains"] != nil { throw Self.denied }
            if tool == "select_tab" && args["bringToFront"]?.boolValue != false { throw Self.denied }
            if tool == "navigate" || tool == "tabs_create" {
                guard (args["action"]?.stringValue ?? "goto") == "goto",
                      let target = args["url"]?.stringValue, !target.contains("\\"),
                      let url = URL(string: target), url.user == nil, url.password == nil,
                      let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
                      origins.contains(scheme + "://" + host + (url.port.map { ":" + String($0) } ?? "")) else {
                    throw Self.denied
                }
            }
        }
        if (args["includeSnapshot"]?.boolValue == true || args["snapshotRevision"] != nil) && !allowed.contains("snapshot") { throw Self.denied }
        if (args["waitForSelector"] != nil || args["waitForText"] != nil) && !allowed.contains("wait") { throw Self.denied }
        if tool == "run_steps", let steps = args["steps"]?.arrayValue {
            for step in steps {
                guard let name = step.objectValue?["tool"]?.stringValue,
                      RunStepsPlan.allowedTools.contains(name) else { continue }
                try authorize(name, step.objectValue?["arguments"]?.objectValue ?? [:])
            }
        }
    }

    private static func directory(_ value: String?) throws -> String? {
        guard let value else { return nil }
        var info = stat()
        let resolved = ProtectedPaths.canonicalPath(value)
        guard value.hasPrefix("/"), resolved != "/", stat(resolved, &info) == 0,
              info.st_mode & S_IFMT == S_IFDIR, !ProtectedPaths.isProtected(resolved) else {
            throw SafariMCPServer.ToolInputError("A file policy root must be an existing absolute directory outside protected paths")
        }
        return resolved
    }

    static func checkPath(_ path: String, under root: String?) throws {
        if let root, !ProtectedPaths.canonicalPath(path).hasPrefix(root + "/") {
            throw FileAttachmentError("Path is outside the configured directory")
        }
    }

    static func checkDescriptor(_ fd: Int32, under root: String?, allowDirectory: Bool = false) throws {
        guard let root else { return }
        var info = stat()
        var buffer = [CChar](repeating: 0, count: Int(MAXPATHLEN))
        guard fstat(fd, &info) == 0, allowDirectory || info.st_nlink == 1,
              fcntl(fd, F_GETPATH, &buffer) != -1,
              let name = buffer.withUnsafeBufferPointer({ String(validatingCString: $0.baseAddress!) }),
              (allowDirectory && name == root) || name.hasPrefix(root + "/") else {
            throw FileAttachmentError("Could not verify the file within the configured directory")
        }
    }

    private static var denied: ToolFailure {
        ToolFailure(code: "policy_denied", message: "This operation is outside the server's launch policy.",
                    retryable: false, recoveryAction: "ask_user")
    }
}
