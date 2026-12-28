import Foundation
import MCP

// MARK: - Tool Parameters

/// What each tool sends the extension, validated.
///
/// Every function here is pure: it reads the caller's arguments and returns the
/// bridge parameters, or throws `ToolInputError` for the first thing wrong. The
/// handlers call them to build their request, and `preflight` calls the same
/// ones before a handler runs, so there is one definition of "valid" for a tool
/// and a bad argument is refused before any step of the call has acted.
extension SafariMCPServer {
    // MARK: Allowed values

    nonisolated static let allowedURLSchemes: Set<String> = ["http", "https", "about", "file"]
    nonisolated static let allowedNavActions: Set<String> = ["goto", "back", "forward", "reload"]
    nonisolated static let allowedPageFormats: Set<String> = ["text", "text_page", "html", "snapshot", "links", "tables", "metadata", "analysis", "forms", "style", "viewport", "performance", "storage", "compatibility", "options", "images", "frames", "pwa", "css"]
    nonisolated static let allowedConsoleLevels: Set<String> = ["all", "log", "warn", "error", "info", "debug"]
    nonisolated static let allowedNetworkTypes: Set<String> = ["all", "xhr", "fetch", "resource"]

    /// The most a caller can ask for in one result. Each sits an order of
    /// magnitude or so above the default, which is the point of raising a limit,
    /// and well inside what the 32 MiB bridge message and the client's own output
    /// limit can carry. Asking for more gets the maximum.
    nonisolated static let maxPageChars = 1_000_000 // default 100,000
    nonisolated static let maxSnapshotNodes = 10_000 // default 2,000
    nonisolated static let maxNetworkResults = 1_000 // the buffers hold 500 requests

    /// Safari clamps a window to the screen anyway; this only turns a typo such
    /// as an extra zero into a refusal rather than a request for the whole desktop.
    nonisolated static let maxWindowDimension = 10_000

    // MARK: Preflight

    /// Runs the validation for `tool` without sending anything. Called before
    /// the handler for every direct call, and by `run_steps` over each step while
    /// it plans, so a bad argument in step 7 is refused before step 1 acts.
    nonisolated static func preflight(tool: String, arguments args: [String: Value]) throws {
        do {
            _ = try TabHandle.resolve(args["tabId"])
        } catch let error as TabHandleError {
            throw ToolInputError(error.description)
        }
        if actionTools.contains(tool) {
            _ = try postActionWait(args)
            _ = try traceOptions(args)
            _ = try optionalBool("includeSnapshot", in: args)
        }
        switch tool {
        case "clipboard": _ = try ClipboardRequest(args)
        case "reload_extension": _ = try ExtensionReload(args)
        case "status":
            _ = try optionalBool("capabilities", in: args)
            if let id = try optionalString("operationId", in: args), UUID(uuidString: id) == nil {
                throw ToolInputError("operationId must be a request UUID from a timeout or outcome_unknown")
            }
        case "run_steps":
            _ = try traceOptions(args)
            _ = try optionalBool("includeSnapshot", in: args)
        case "type_text":
            // The permission is not checked here: whether this process holds
            // Accessibility is a fact about the machine, not about the arguments.
            if try optionalBool("native", in: args) == true, args["axSetValue"]?.boolValue != true {
                _ = try nativeInputPlan(args, permission: {})
            }
        case "press_key":
            if args["axSetValue"] == true {
                _ = try AXTextEdit(keyPress: args)
            } else {
                guard ["uid", "axExpectedValue", "axSelectionStart", "axSelectionEnd"].allSatisfy({ args[$0] == nil }) else {
                    throw ToolInputError("press_key targeting and selection checks require axSetValue=true.")
                }
                if try optionalBool("native", in: args) == true { _ = try nativeKeyCombo(requiredKey(args)) }
            }
        case "upload_file", "drop_file":
            let inputs = try fileAttachmentInputs(args)
            // The files are opened and checked now, so a missing or protected one
            // is found before the call, or the first step of a batch, acts.
            do {
                try FileAttachmentLoader.validate(paths: inputs.paths)
            } catch let error as FileAttachmentError {
                throw ToolInputError(error.description)
            }
        case "click", "hover":
            try requireCoordinatePair(args)
        case "handle_dialog": try requireDialogActionForPromptText(args)
        case "form_input": _ = try formInputFields(args)
        case "close_tab": _ = try requiredTabHandle(args, tool: tool)
        case "screenshot":
            let format = try captureFormat(args)
            if try optionalBool("renderDOM", in: args) == true, args["uid"] != nil || args["padding"] != nil {
                throw ToolInputError("renderDOM supports selector or fullPage, without uid or padding")
            }
            if try optionalBool("fullPage", in: args) == true,
               ["uid", "selector", "padding"].contains(where: { args[$0] != nil }) {
                throw ToolInputError("fullPage cannot be combined with uid, selector or padding")
            }
            _ = try capturePadding(args)
            _ = try captureScale(args)
            if let path = try optionalString("filePath", in: args) {
                do {
                    _ = try captureDestination(path, format: format)
                } catch let error as FileAttachmentError {
                    throw ToolInputError(error.description)
                }
            }
        case "tabs_create": _ = try tabsCreateParams(args)
        case "select_tab":
            _ = try requiredTabHandle(args, tool: tool)
            _ = try selectTabParams(args)
        case "navigate": _ = try navigateParams(args)
        case "read_page": _ = try readPageParams(args)
        case "snapshot": _ = try snapshotParams(args)
        case "find": _ = try findParams(args)
        case "javascript_tool": _ = try javaScriptParams(args)
        case "read_console": _ = try readConsoleParams(args)
        case "read_network": _ = try readNetworkParams(args)
        case "resize_window": _ = try resizeWindowParams(args)
        case "clear_cookies": _ = try clearCookiesParams(args)
        case "wait": _ = try waitRequest(args)
        default: break
        }
        try validateAgainstSchema(tool: tool, arguments: args)
        if DeveloperTools.names.contains(tool) { try DeveloperTools.validate(tool, args) }
        try validateCombinations(tool, args)
    }

    /// Check alternatives after schema types so a mistyped target is diagnosed
    /// as such. This is shared by direct calls and every step of a batch.
    private nonisolated static func validateCombinations(_ tool: String, _ args: [String: Value]) throws {
        func present(_ key: String) -> Bool { args[key] != nil && args[key] != .null }
        func requireOne(_ keys: [String]) throws {
            guard keys.filter(present).count == 1 else {
                throw ToolInputError("\(tool) requires exactly one of \(keys.joined(separator: ", "))")
            }
        }
        if present("snapshotRevision") && args["includeSnapshot"]?.boolValue != true {
            throw ToolInputError("snapshotRevision requires includeSnapshot=true")
        }
        for key in ["snapshotRevision", "revision"] {
            if let revision = args[key]?.stringValue, revision.isEmpty || revision.utf8.count > 128 {
                throw ToolInputError("A snapshot revision must be between 1 and 128 bytes")
            }
        }
        if ["expectName", "expectRole", "expectOrigin"].contains(where: present),
           !present("uid") || args["native"]?.boolValue == true {
            throw ToolInputError("Target verification requires a synthetic action with uid")
        }
        if present("settle") && args["native"]?.boolValue == true {
            throw ToolInputError("settle applies to synthetic actions only")
        }
        var nonempty = ["previewSelector", "submitSelector", "uid", "selector", "fromSelector", "toSelector", "fromUid", "toUid", "urlContains", "label", "key", "submitKey", "waitForSelector", "waitForText"]
        if ["click", "hover", "wait", "find"].contains(tool) { nonempty.append("text") }
        if tool == "site_storage" && present("fixtureOrigin") { nonempty.removeAll { $0 == "key" } }
        for key in nonempty where args[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true {
            throw ToolInputError("\(key) must not be empty")
        }
        if let frame = args["frameId"], frame != .null {
            guard let n = numberValue(frame), n >= 0, n <= Double(Int32.max) else { throw ToolInputError("Invalid frameId") }
        }
        if ["click", "hover", "type_text", "select_option"].contains(tool) {
            for key in ["role", "scope"] where args[key]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true {
                throw ToolInputError("\(key) must not be empty")
            }
            if present("name") && !present("role") { throw ToolInputError("name requires role") }
            if let timeout = try optionalNumber("actionTimeout", in: args), timeout <= 0 || timeout > 15 {
                throw ToolInputError("actionTimeout must be positive and at most 15 seconds")
            }
            if present("frameId") && (args["native"]?.boolValue == true || present("uid")) {
                throw ToolInputError("A UID already names its frame. Native actions require the top frame.")
            }
            if present("actionTimeout") || present("role") || present("scope") {
                try requireOne(["uid", "selector", "role"])
                guard args["native"]?.boolValue != true, args["force"]?.boolValue != true, !present("x"),
                      tool == "type_text" || !present("text"), !(present("scope") && present("uid")) else {
                    throw ToolInputError("Use a synthetic UID, selector or role for readiness checks. Scope requires selector or role.")
                }
            }
        }
        if ["expectNewTab", "expectResponsePattern", "expectResponseStatus", "expectTimeout"].contains(where: present) {
            try requireOne(["expectNewTab", "expectResponsePattern"])
            guard !present("expectNewTab") || args["expectNewTab"]?.boolValue == true,
                  args["native"]?.boolValue != true, (try optionalInt("frameId", in: args) ?? 0) == 0,
                  args["uid"]?.stringValue.map({ $0.hasPrefix("f0e") }) ?? true else {
                throw ToolInputError("Event confirmation requires a top-frame synthetic action. Use expectNewTab=true or expectResponsePattern.")
            }
            if let pattern = args["expectResponsePattern"]?.stringValue {
                guard !pattern.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    throw ToolInputError("expectResponsePattern must not be empty")
                }
                _ = try validatedFilterPattern(pattern, name: "expectResponsePattern")
            }
            if let status = try optionalInt("expectResponseStatus", in: args),
               !present("expectResponsePattern") || !(0...599).contains(status) {
                throw ToolInputError("expectResponseStatus requires a response pattern and a status from 0 to 599")
            }
            if let timeout = try optionalNumber("expectTimeout", in: args), timeout <= 0 || timeout > 20 {
                throw ToolInputError("expectTimeout must be positive and at most 20 seconds")
            }
        }
        if args["axPress"]?.boolValue == true || args["axSetValue"]?.boolValue == true {
            let selector = tool == "click" && args["axPress"] == true &&
                (1...1024).contains(args["selector"]?.stringValue?.utf16.count ?? 0)
            let point = tool == "click" && args["axPress"] == true && !present("uid") &&
                AXPressPoint.requested(args) != nil
            let uid = args["uid"]?.stringValue ?? ""
            let topFrame = uid.hasPrefix("f0e") && uid.count > 3 &&
                uid.dropFirst(3).allSatisfy { $0.isASCII && $0.isNumber }
            guard args["native"]?.boolValue == true, present("tabId"), topFrame || point || selector else {
                throw ToolInputError("Direct Accessibility actions require native=true, tabId and a top-frame UID or, for axPress, a unique selector up to 1024 UTF-16 units or a viewport point.")
            }
        }
        switch tool {
        case "find":
            if present("name") && (!present("role") || present("selector") || present("text")) {
                throw ToolInputError("name requires role alone")
            }
            if !["selector", "role", "text"].contains(where: present) { throw ToolInputError("find requires selector, role or text") }
        case "click", "hover":
            try requireOne(["uid", "selector", "role", "text", "x"])
            if args["axPress"]?.boolValue == true, args["doubleClick"]?.boolValue == true || args["force"]?.boolValue == true {
                throw ToolInputError("Use one Accessibility press without force.")
            }
            if args["contextClick"]?.boolValue == true &&
                (args["doubleClick"]?.boolValue == true || args["native"]?.boolValue == true) {
                throw ToolInputError("contextClick requires a single synthetic click")
            }
        case "drag":
            if let from = args["fromUid"]?.stringValue, let to = args["toUid"]?.stringValue,
               from.split(separator: "e").first != to.split(separator: "e").first {
                throw ToolInputError("Both drag targets must belong to the same frame")
            }
            try requireOne(["fromUid", "fromSelector", "fromX"])
            try requireOne(["toUid", "toSelector", "toX"])
            if ["fromX","fromY","toX","toY"].contains(where: present) {
                guard present("fromX") == present("fromY"), present("toX") == present("toY"),
                      args["native"]?.boolValue != true, args["force"]?.boolValue != true,
                      ["fromUid","toUid"].allSatisfy({ args[$0]?.stringValue?.hasPrefix("f0e") ?? true }) else {
                    throw ToolInputError("Coordinate drags require synthetic top-frame targets, paired coordinates and no force")
                }
                for key in ["fromX","fromY","toX","toY"] where present(key) {
                    guard let n = numberValue(args[key]), n >= 0, n.isFinite else { throw ToolInputError("Use nonnegative viewport coordinates") }
                }
            }
        case "form_input":
            if present("submitSelector") && args["submit"]?.boolValue != true {
                throw ToolInputError("submitSelector requires submit=true")
            }
            if args["submit"]?.boolValue == true, args["strict"]?.boolValue == false || present("expectNewTab") || present("expectResponsePattern") {
                throw ToolInputError("Form submission requires strict verification and separate event checks")
            }
        case "select_option":
            try requireOne(["uid", "selector", "role"])
            if args["reactSelect"]?.boolValue == true {
                let incompatible = ["scope", "actionTimeout", "settle", "expectNewTab", "expectResponsePattern"]
                guard present("selector"), (try optionalInt("frameId", in: args) ?? 0) == 0,
                      !incompatible.contains(where: present),
                      !["aria", "open", "traverse"].contains(where: { args[$0]?.boolValue == true }),
                      !(present("label") && present("value")),
                      (args["label"]?.stringValue?.utf16.count ?? 0) <= 256,
                      (args["value"]?.stringValue?.utf16.count ?? 0) <= 256 else {
                    throw ToolInputError("Use reactSelect with a top-frame selector alone to list or one label or value up to 256 UTF-16 units. Omit ARIA, readiness and event options.")
                }
                break
            }
            let listOptions = args["open"]?.boolValue == true || args["traverse"]?.boolValue == true
            if listOptions {
                guard args["aria"]?.boolValue == true, !present("value") else { throw ToolInputError("open and traverse require aria=true and no value") }
            } else { try requireOne(["value", "label"]) }
            if args["aria"]?.boolValue == true {
                let incompatible = ["role", "uid", "scope", "actionTimeout", "expectNewTab", "expectResponsePattern"]
                guard present("selector"), (listOptions || present("label")), !incompatible.contains(where: present),
                      args["settle"]?.stringValue != "navigation",
                      (args["label"]?.stringValue?.utf16.count ?? 0) <= 256 else {
                    throw ToolInputError("Use an ARIA selector, a label of up to 256 characters or open/traverse for listing. Omit readiness, event and navigation options.")
                }
            }
        case "upload_file", "drop_file":
            try requireOne(["uid", "selector"])
            if args["nativePicker"] == true {
                guard let path = args["filePath"]?.stringValue, path.hasPrefix("/"),
                      !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
                      path == path.trimmingCharacters(in: .whitespacesAndNewlines),
                      !["filePaths","userPicker","mimeType","includeSnapshot"].contains(where: present) else {
                    throw ToolInputError("nativePicker accepts one absolute filePath. Omit filePaths, userPicker, mimeType and includeSnapshot.")
                }
            }
            if args["userPicker"] == true || args["nativePicker"] == true {
                guard tool == "upload_file", present("tabId"), (try optionalInt("frameId", in: args) ?? 0) == 0,
                      args["uid"]?.stringValue.map({ uid in
                          uid.hasPrefix("f0e") && uid.count > 3 && uid.dropFirst(3).allSatisfy { $0.isASCII && $0.isNumber }
                      }) ?? true,
                      !["previewSelector", "verifyPreview", "trace", "expectNewTab", "expectResponsePattern",
                        "actionTimeout", "settle", "_batchDeadline"].contains(where: present) else {
                    throw ToolInputError("A file picker requires tabId and a top-frame file input. Omit preview, trace, event, batch and settle options.")
                }
            }
        case "navigate":
            if (args["action"]?.stringValue ?? "goto") == "goto" {
                guard present("url") else { throw ToolInputError("navigate needs url for goto") }
            } else if present("url") { throw ToolInputError("url is only valid with goto") }
        case "scroll":
            if present("uid") && present("selector") { throw ToolInputError("Choose uid or selector") }
            if present("uid") && present("frameId") { throw ToolInputError("A UID already names its frame") }
            if !present("findText") && (present("itemSelector") || present("maxSteps")) {
                throw ToolInputError("itemSelector and maxSteps require findText")
            }
            if present("intoView") || present("findText") {
                try requireOne(["intoView", "findText"])
                guard !["direction", "amount", "x", "y"].contains(where: present) else {
                    throw ToolInputError("Targeted scrolling cannot use direction, amount, x or y")
                }
                if present("intoView") {
                    guard args["intoView"]?.boolValue == true else { throw ToolInputError("intoView must be true") }
                    try requireOne(["uid", "selector"])
                } else {
                    for key in ["findText", "itemSelector"] {
                        guard let text = args[key]?.stringValue, text.utf8.count <= 1024,
                              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                            throw ToolInputError("List search requires nonempty findText and itemSelector up to 1024 bytes each")
                        }
                    }
                    if let count = try optionalInt("maxSteps", in: args), !(1...30).contains(count) {
                        throw ToolInputError("maxSteps must be between 1 and 30")
                    }
                }
                break
            }
            if present("block") { throw ToolInputError("block requires intoView or findText") }
            try requireCoordinatePair(args)
            if present("x") {
                if present("direction") || present("amount") {
                    throw ToolInputError("Absolute scroll uses x and y without direction or amount")
                }
            } else if !present("direction") {
                throw ToolInputError("direction is required")
            }
        case "type_text", "screenshot":
            if args["axSetValue"]?.boolValue == true {
                if present("submitKey") { throw ToolInputError("Omit submitKey with axSetValue.") }
                _ = try AXTextEdit(args)
            } else if present("axExpectedValue") || present("axSelectionStart") || present("axSelectionEnd") {
                throw ToolInputError("Accessibility value and selection checks require axSetValue=true")
            }
            if present("expectEditorText") && !present("editor") {
                throw ToolInputError("expectEditorText requires editor")
            }
            if args["verifyOnly"]?.boolValue == true && (!present("editor") || present("expectEditorText") || present("clearFirst")) {
                throw ToolInputError("verifyOnly requires editor and text without clearFirst or expectEditorText")
            }
            if args["perKey"]?.boolValue == true {
                let incompatible = ["editor","role","scope","actionTimeout","submitKey","settle","expectNewTab","expectResponsePattern"]
                guard present("uid") || present("selector"), !incompatible.contains(where: present),
                      args["native"]?.boolValue != true, args["strict"]?.boolValue != false,
                      let text = args["text"]?.stringValue, (1...512).contains(text.utf16.count),
                      !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
                else { throw ToolInputError("perKey requires a UID or selector and 1 to 512 printable UTF-16 units, without native, submit, readiness or event options") }
            }
            if present("editor") {
                let incompatible = ["uid", "role", "name", "scope", "actionTimeout", "submitKey", "settle",
                                    "expectNewTab", "expectResponsePattern", "expectResponseStatus", "expectTimeout"]
                guard present("selector"), (args["clearFirst"]?.boolValue == true || args["verifyOnly"]?.boolValue == true),
                      args["native"]?.boolValue != true, args["requireHidden"]?.boolValue != true,
                      (try optionalInt("frameId", in: args) ?? 0) == 0, !incompatible.contains(where: present) else {
                    throw ToolInputError("Editor replacement requires clearFirst=true and a top-frame CSS selector alone. Native, hidden, readiness, submit and event options are unavailable.")
                }
            }
            if present("uid") && present("selector") { throw ToolInputError("Choose uid or selector") }
            if args["strict"]?.boolValue == true && args["native"]?.boolValue == true {
                throw ToolInputError("Strict text verification requires synthetic typing")
            }
        case "wait":
            try requireOne(["seconds", "selector", "text", "urlContains", "responsePattern", "networkIdleMs", "newTab"])
            if let idle = try optionalInt("networkIdleMs", in: args) {
                let timeout = try optionalNumber("timeout", in: args) ?? 10
                guard (100...10_000).contains(idle), Double(idle) < timeout * 1000 else {
                    throw ToolInputError("networkIdleMs must be 100 to 10000 milliseconds and shorter than timeout")
                }
            }
            if present("newTab") && args["newTab"]?.boolValue != true { throw ToolInputError("newTab must be true") }
            if present("frameId") && !present("selector") && !present("text") {
                throw ToolInputError("frameId requires selector or text")
            }
            if let pattern = args["responsePattern"]?.stringValue {
                guard !pattern.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    throw ToolInputError("responsePattern must not be empty")
                }
                _ = try validatedFilterPattern(pattern, name: "responsePattern")
                if let status = try optionalInt("responseStatus", in: args), !(0...599).contains(status) {
                    throw ToolInputError("responseStatus must be between 0 and 599")
                }
                if let after = args["after"]?.stringValue { try validateNetworkCursor(after, resource: false) }
            } else if present("responseStatus") || present("after") {
                throw ToolInputError("responseStatus and after require responsePattern")
            }
            if present("state") && !present("selector") { throw ToolInputError("state requires selector") }
            if selectorAssertions.contains(where: present) {
                try requireOne(selectorAssertions)
                guard present("selector"), !present("state") else {
                    throw ToolInputError("A selector assertion requires selector and replaces state")
                }
                if let count = try optionalInt("expectCount", in: args), !(0...10_000).contains(count) {
                    throw ToolInputError("expectCount must be between 0 and 10000")
                }
            }
        default: break
        }
    }

    /// `close_tab` and `select_tab` act on one named tab and have no selected-tab
    /// fallback.
    nonisolated static func requiredTabHandle(_ args: [String: Value], tool: String) throws -> TabHandle {
        let handle: TabHandle?
        do {
            handle = try TabHandle.resolve(args["tabId"])
        } catch let error as TabHandleError {
            throw ToolInputError(error.description)
        }
        guard let handle else {
            throw ToolInputError("\(tool) requires tabId, a handle from tabs_context such as p0t5")
        }
        return handle
    }

    /// A viewport point is two numbers. With one, the extension falls back to the
    /// element arguments, or to an error, and the point the caller gave is lost.
    private nonisolated static func requireCoordinatePair(_ args: [String: Value]) throws {
        let x = try optionalNumber("x", in: args)
        let y = try optionalNumber("y", in: args)
        guard (x == nil) == (y == nil) else {
            throw ToolInputError("x and y must be given together: a viewport point needs both")
        }
    }

    /// `handle_dialog` without `action` only reads, so a `promptText` on it would
    /// be dropped, and the caller who meant to arm the prompt would find it
    /// answered natively.
    private nonisolated static func requireDialogActionForPromptText(_ args: [String: Value]) throws {
        guard try optionalString("promptText", in: args) != nil,
              try optionalString("action", in: args) == nil
        else { return }
        throw ToolInputError(
            "promptText is what an armed prompt is answered with, so it needs action: accept. Without action the call only reads."
        )
    }

    // MARK: Files

    struct FileAttachmentInputs: Equatable {
        let paths: [String]
        let mimeType: String?
    }

    /// The paths and MIME type named by `upload_file` or `drop_file`, checked for
    /// shape and count. Nothing is read here; `FileAttachmentLoader` does that.
    nonisolated static func fileAttachmentInputs(_ args: [String: Value]) throws -> FileAttachmentInputs {
        var paths: [String] = []
        if let filePath = args["filePath"] {
            guard let path = filePath.stringValue else { throw ToolInputError("filePath must be a string") }
            paths.append(path)
        }
        if let filePaths = args["filePaths"] {
            guard let values = filePaths.arrayValue else { throw ToolInputError("filePaths must be an array of strings") }
            for value in values {
                guard let path = value.stringValue else { throw ToolInputError("filePaths must be an array of strings") }
                paths.append(path)
            }
        }
        do {
            try FileAttachmentLoader.validateCount(of: paths)
        } catch let error as FileAttachmentError {
            throw ToolInputError(error.description)
        }
        let mimeType = try optionalString("mimeType", in: args)
        return FileAttachmentInputs(paths: paths, mimeType: mimeType)
    }

    // MARK: Form fields

    /// The selector-to-text map `form_input` fills. Numbers and booleans are
    /// entered as their text, which is how a checkbox's `"true"` arrives. The
    /// object may also arrive as JSON text, since some clients serialize nested
    /// objects that way.
    nonisolated static func formInputFields(_ args: [String: Value]) throws -> [String: String] {
        let empty = ToolInputError("fields must contain at least one CSS selector and value")
        guard let raw = args["fields"], raw != .null else { throw empty }

        let object: [String: Value]
        if let fields = raw.objectValue {
            object = fields
        } else if let text = raw.stringValue,
                  let parsed = try? JSONDecoder().decode(Value.self, from: Data(text.utf8)),
                  let fields = parsed.objectValue {
            object = fields
        } else {
            throw ToolInputError("fields must be an object mapping CSS selectors to values")
        }
        guard !object.isEmpty else { throw empty }

        var fields: [String: String] = [:]
        for (selector, value) in object {
            guard !selector.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw ToolInputError("fields contains an empty selector")
            }
            if let string = value.stringValue { fields[selector] = string }
            else if let int = value.intValue { fields[selector] = String(int) }
            else if let double = value.doubleValue { fields[selector] = String(double) }
            else if let bool = value.boolValue { fields[selector] = String(bool) }
            else { throw ToolInputError("fields[\"\(selector)\"] must be a string, number or boolean") }
        }
        return fields
    }

    // MARK: Native input

    /// The key for a native `press_key`, which the schema requires.
    nonisolated static func requiredKey(_ args: [String: Value]) throws -> String {
        guard let key = try optionalString("key", in: args), !key.isEmpty else {
            throw ToolInputError("key is required")
        }
        return key
    }

    // MARK: Tabs and navigation

    nonisolated static func tabsCreateParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        // The handle already names a profile. Picking one of two answers would
        // open the tab somewhere the caller said not to.
        if let profile = try optionalString("profile", in: args) {
            guard !profile.isEmpty, args["tabId"] == nil else {
                throw ToolInputError("Name a profile or a tabId, not both")
            }
        }
        if let url = try optionalString("url", in: args) {
            params["url"] = AnyCodable(try validatedNavigationURL(url))
        }
        // Sent only when asked for, so a call without it reaches the extension
        // exactly as before.
        if try optionalBool("newWindow", in: args) == true {
            params["newWindow"] = AnyCodable(true)
        }
        if try optionalBool("background", in: args) == true {
            guard params["newWindow"] == nil else { throw ToolInputError("background and newWindow cannot be combined") }
            params["background"] = true
        }
        return params
    }

    nonisolated static func selectTabParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let popup = try optionalBool("newTab", in: args) {
            let timeout = try optionalNumber("timeout", in: args) ?? 10
            guard popup, timeout.isFinite, timeout > 0, timeout <= 30,
                  args["adopt"] == nil, args["release"] == nil else {
                throw ToolInputError("Use newTab=true with a 0–30 second positive timeout and no adoption or release")
            }
            params["timeout"] = AnyCodable(timeout)
            if let url = try optionalString("popupUrlContains", in: args) {
                guard (1...512).contains(url.utf8.count) else { throw ToolInputError("Use a popup URL substring of 1–512 bytes") }
                params["popupUrlContains"] = AnyCodable(url)
            }
        } else if args["popupUrlContains"] != nil || args["timeout"] != nil {
            throw ToolInputError("popupUrlContains and timeout require newTab=true")
        }
        if try optionalBool("adopt", in: args) == true { params["adopt"] = AnyCodable(true) }
        if try optionalBool("release", in: args) == true {
            guard params["adopt"] == nil else { throw ToolInputError("Choose adopt or release") }
            params["release"] = AnyCodable(true)
        }
        if let bringToFront = try optionalBool("bringToFront", in: args) {
            params["bringToFront"] = AnyCodable(bringToFront)
        }
        return params
    }

    nonisolated static func navigateParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let url = try optionalString("url", in: args) {
            params["url"] = AnyCodable(try validatedNavigationURL(url))
        }
        if let bypass = try optionalBool("bypassCache", in: args) {
            guard args["action"]?.stringValue == "reload" else { throw ToolInputError("bypassCache requires reload") }
            params["bypassCache"] = AnyCodable(bypass)
        }
        if let action = try optionalString("action", in: args) {
            guard allowedNavActions.contains(action) else {
                throw ToolInputError("Invalid navigation action: \(action). Use goto, back, forward, or reload.")
            }
            params["action"] = AnyCodable(action)
        }
        return params
    }

    // MARK: Page reading

    nonisolated static func readPageParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        _ = try optionalBool("toFile", in: args)
        var params: [String: AnyCodable] = [:]
        if let format = try optionalString("format", in: args) {
            guard allowedPageFormats.contains(format) else {
                throw ToolInputError("Invalid page format: \(format). Use \(allowedPageFormats.sorted().joined(separator: ", ")).")
            }
            if format == "frames", try optionalInt("frameId", in: args) != nil {
                throw ToolInputError("frames describes the entire tab")
            }
            params["format"] = AnyCodable(format)
        }
        if let details = try optionalBool("details", in: args) {
            guard ["metadata", "frames", "css", "style"].contains(args["format"]?.stringValue ?? "") else {
                throw ToolInputError("details requires metadata, frames, css or style")
            }
            params["details"] = AnyCodable(details)
        }
        if let raw = args["properties"], raw != .null {
            guard args["format"] == "style", args["details"] != true, let items = raw.arrayValue, (1...32).contains(items.count) else {
                throw ToolInputError("Use 1 to 32 CSS properties with format style and omit details")
            }
            let names = items.compactMap(\.stringValue)
            guard names.count == items.count, Set(names).count == names.count, names.allSatisfy({
                !$0.isEmpty && $0.utf8.count <= 80 && !$0.hasPrefix("--") && $0.lowercased() != "content"
                    && $0.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
            }) else { throw ToolInputError("Use distinct CSS property names. Custom properties and generated content are unavailable.") }
            params["properties"] = AnyCodable(names)
        }
        if let filter = try optionalString("filter", in: args) {
            guard args["format"] == "links", (1...256).contains(filter.utf8.count) else {
                throw ToolInputError("filter requires links and 1 to 256 UTF-8 bytes")
            }
            params["filter"] = AnyCodable(filter)
        }
        let selector = try optionalString("selector", in: args)
        if let format = args["format"]?.stringValue, ["style", "options"].contains(format) {
            guard let selector, !selector.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                throw ToolInputError("\(format) requires selector")
            }
            params["selector"] = AnyCodable(selector)
        } else if ["text", "html", "text_page"].contains(args["format"]?.stringValue ?? "text") {
            if let selector {
                guard !selector.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    throw ToolInputError("Use a nonempty read_page selector")
                }
                params["selector"] = AnyCodable(selector)
            }
        } else if selector != nil {
            throw ToolInputError("read_page selector requires format text, html, text_page, style or options")
        }
        let cursor = try optionalString("cursor", in: args)
        let start = try optionalString("startAt", in: args)
        if cursor != nil || start != nil {
            guard args["format"] == "text_page", cursor == nil || start == nil else {
                throw ToolInputError("Use cursor or startAt only with text_page, never both")
            }
            if let cursor {
                guard cursor.wholeMatch(of: /text-[0-9a-f]{32}/) != nil else {
                    throw ToolInputError("Use the nextCursor returned by text_page")
                }
                params["cursor"] = AnyCodable(cursor)
            }
            if let start {
                guard (1...256).contains(start.utf8.count) else {
                    throw ToolInputError("startAt requires 1 to 256 UTF-8 bytes")
                }
                params["startAt"] = AnyCodable(start)
            }
        }
        if args["format"] == "text_page", (try optionalInt("maxChars", in: args)) == 1 {
            throw ToolInputError("text_page requires maxChars of at least 2")
        }
        if let maxChars = try optionalPositiveInt("maxChars", in: args, maximum: maxPageChars) {
            params["maxChars"] = AnyCodable(maxChars)
        }
        if let maxNodes = try optionalPositiveInt("maxNodes", in: args, maximum: maxSnapshotNodes) {
            params["maxNodes"] = AnyCodable(maxNodes)
        }
        return params
    }

    nonisolated static func snapshotParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        _ = try optionalBool("toFile", in: args)
        var params: [String: AnyCodable] = [:]
        if let interactive = args["interactive"]?.boolValue { params["interactive"] = AnyCodable(interactive) }
        for key in ["selector", "revision"] {
            if let value = try optionalString(key, in: args) { params[key] = AnyCodable(value) }
        }
        if let maxNodes = try optionalPositiveInt("maxNodes", in: args, maximum: maxSnapshotNodes) {
            params["maxNodes"] = AnyCodable(maxNodes)
        }
        return params
    }

    nonisolated static func findParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let unique = args["unique"]?.boolValue { params["unique"] = AnyCodable(unique) }
        if let details = try optionalBool("details", in: args) { params["details"] = AnyCodable(details) }
        if let limit = try optionalInt("limit", in: args) {
            guard (1...50).contains(limit), args["unique"] != true else {
                throw ToolInputError("Use a limit of 1 to 50 or require a unique match")
            }
            params["limit"] = AnyCodable(limit)
        }
        for key in ["selector", "text", "role", "name"] {
            if let value = try optionalString(key, in: args) { params[key] = AnyCodable(value) }
        }
        return params
    }

    nonisolated static func javaScriptParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let code = try optionalString("code", in: args) { params["code"] = AnyCodable(code) }
        return params
    }

    // MARK: Debugging

    nonisolated static func readConsoleParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let after = try optionalString("after", in: args) { params["after"] = AnyCodable(after) }
        if let count = try optionalPositiveInt("maxResults", in: args, maximum: 1000) { params["maxResults"] = AnyCodable(count) }
        if let level = try optionalString("level", in: args) {
            guard allowedConsoleLevels.contains(level) else {
                throw ToolInputError("Invalid console level: \(level). Use all, log, warn, error, info, or debug.")
            }
            params["level"] = AnyCodable(level)
        }
        if let clear = try optionalBool("clear", in: args) { params["clear"] = AnyCodable(clear) }
        if let pattern = try optionalString("pattern", in: args) {
            params["pattern"] = AnyCodable(try validatedFilterPattern(pattern, name: "pattern"))
        }
        return params
    }

    private nonisolated static func validateNetworkCursor(_ after: String, resource: Bool) throws {
        if after == "start" || after == "latest" { return }
        let stream = resource ? "r" : "n"
        guard after.utf8.count <= 52,
              after.range(of: "^[a-z0-9]{1,32}\\.\(stream)\\.[0-9]{1,16}\\z", options: .regularExpression) != nil else {
            throw ToolInputError("after must be start, latest or a cursor for this network stream")
        }
    }

    nonisolated static func readNetworkParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let seconds = try optionalInt("headerSeconds", in: args) {
            guard (0...300).contains(seconds), args["after"] == "latest",
                  ["requestId","type","clear","maxResults","urlPattern","status","details"].allSatisfy({ args[$0] == nil }) else {
                throw ToolInputError("Use headerSeconds from 0 to 300 with after=latest, without filters or read options")
            }
            params["headerSeconds"] = AnyCodable(seconds)
        }
        if let details = try optionalBool("details", in: args) { params["details"] = AnyCodable(details) }
        if let id = try optionalString("requestId", in: args) {
            let resource = id.contains(".r.")
            try validateNetworkCursor(id, resource: resource)
            guard let dot = id.lastIndex(of: "."), let number = Int(id[id.index(after:dot)...]),
                  (1...9_007_199_254_740_991).contains(number), String(number) == id[id.index(after:dot)...],
                  ["after","type","clear","maxResults","urlPattern","status"].allSatisfy({ args[$0] == nil }),
                  args["details"] != false else {
                throw ToolInputError("Use one record cursor as requestId without other network filters")
            }
            // Resume from the immediate predecessor. A gap or older worker
            // can return a different row, so verify the exact ID on receipt.
            params["after"] = AnyCodable(String(id[...dot]) + String(number - 1))
            params["type"] = AnyCodable(resource ? "resource" : "all")
            params["maxResults"] = AnyCodable(1)
            params["details"] = AnyCodable(true)
            return params
        }
        if let type = try optionalString("type", in: args) {
            guard allowedNetworkTypes.contains(type) else {
                throw ToolInputError("Invalid network type: \(type). Use all, xhr, fetch, or resource.")
            }
            params["type"] = AnyCodable(type)
        }
        if let after = try optionalString("after", in: args) {
            try validateNetworkCursor(after, resource: args["type"]?.stringValue == "resource")
            guard args["clear"]?.boolValue != true else { throw ToolInputError("Cursor reads cannot clear network history") }
            params["after"] = AnyCodable(after)
        }
        if let urlPattern = try optionalString("urlPattern", in: args) {
            params["urlPattern"] = AnyCodable(try validatedFilterPattern(urlPattern, name: "urlPattern"))
        }
        if let status = try optionalInt("status", in: args) {
            guard (0...599).contains(status) else {
                throw ToolInputError("Invalid status: \(status). Use an HTTP status code (0-599; 0 means network error).")
            }
            params["status"] = AnyCodable(status)
        }
        if let maxResults = try optionalPositiveInt("maxResults", in: args, maximum: maxNetworkResults) {
            params["maxResults"] = AnyCodable(maxResults)
        }
        if let clear = try optionalBool("clear", in: args) { params["clear"] = AnyCodable(clear) }
        return params
    }

    // MARK: Window

    nonisolated static let viewportSizes: [String: (width: Int, height: Int)] = [
        "phone": (390, 844), "tablet": (768, 1024), "desktop": (1280, 720),
    ]

    nonisolated static func resizeWindowParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        let device = try optionalString("device", in: args)
        let outer = ["width", "height"]
        let viewport = ["viewportWidth", "viewportHeight"]
        let hasOuter = outer.contains { args[$0] != nil && args[$0] != .null }
        let hasViewport = viewport.contains { args[$0] != nil && args[$0] != .null }
        if let restore = try optionalBool("restore", in: args) {
            guard restore, !hasOuter, !hasViewport, device == nil, args["measureInsets"] == nil else {
                throw ToolInputError("Use restore=true without dimensions, device or measureInsets")
            }
            return ["restore": AnyCodable(true)]
        }
        if let insets = try optionalBool("measureInsets", in: args) {
            guard insets, !hasOuter, !hasViewport, device == nil else {
                throw ToolInputError("Use measureInsets=true without dimensions or device")
            }
            return ["measureInsets": AnyCodable(true)]
        }
        guard [hasOuter, hasViewport, device != nil].filter({ $0 }).count <= 1 else {
            throw ToolInputError("Use width and height, viewportWidth and viewportHeight, or a device preset separately.")
        }
        if let device {
            guard let size = viewportSizes[device] else {
                throw ToolInputError("Unknown device. Choose phone, tablet or desktop.")
            }
            return ["viewportWidth": AnyCodable(size.width), "viewportHeight": AnyCodable(size.height),
                    "device": AnyCodable(device)]
        }
        var params: [String: AnyCodable] = [:]
        for key in hasViewport ? viewport : outer {
            guard let size = try optionalInt(key, in: args) else {
                throw ToolInputError("\(key) is required: a positive integer of at most \(maxWindowDimension)")
            }
            guard (1...maxWindowDimension).contains(size) else {
                throw ToolInputError("Invalid \(key): \(size). Use a positive integer of at most \(maxWindowDimension).")
            }
            params[key] = AnyCodable(size)
        }
        return params
    }

    // MARK: Cookies

    /// The domain `clear_cookies` removes cookies for: a bare hostname, lowercased.
    /// A single label is refused, except `localhost`, so a public suffix such as
    /// `com` cannot clear every site under it.
    nonisolated static func clearCookiesParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        guard Set(args.keys).isSubset(of: ["domain", "target", "host", "tabId"]) else {
            throw ToolInputError("Choose domain, host or target, with optional tabId.")
        }
        let host = args["host"]?.objectValue
        if args["host"] != nil {
            guard args["domain"] == nil, args["target"] == nil, let host,
                  Set(host.keys).isSubset(of: ["domain", "confirm", "pageRoot"]),
                  host["pageRoot"] == nil || host["pageRoot"] == true, host["confirm"]?.boolValue == true else {
                throw ToolInputError("Use host alone with domain and confirm=true to expire host-only cookies.")
            }
        }
        let target = args["target"]?.objectValue
        if args["target"] != nil {
            guard args["domain"] == nil, let target,
                  Set(target.keys) == ["domain", "name", "path", "hostOnly", "confirm"],
                  target["confirm"]?.boolValue == true else {
                throw ToolInputError("Use target alone with domain, name, path, hostOnly and confirm=true.")
            }
        }
        guard let raw = try optionalString("domain", in: host ?? target ?? args) else {
            throw ToolInputError("domain is required: a bare hostname such as idp.example.com")
        }
        let domain = raw.lowercased()
        let labels = domain.split(separator: ".", omittingEmptySubsequences: false)
        let isLabel: (Substring) -> Bool = { label in
            (1...63).contains(label.count)
                && label.first != "-" && label.last != "-"
                && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
        }
        guard domain.count <= 253,
              labels.allSatisfy(isLabel),
              labels.count > 1 || domain == "localhost"
        else {
            throw ToolInputError("Invalid domain: \(raw). Use a bare hostname such as idp.example.com, with no scheme, port, path or leading dot.")
        }
        if host != nil {
            guard raw.utf8.allSatisfy({ $0 < 128 }) else { throw ToolInputError("Use an ASCII hostname.") }
            var fields = ["domain": AnyCodable(domain), "confirm": AnyCodable(true)]
            if host?["pageRoot"] == true { fields["pageRoot"] = AnyCodable(true) }
            return ["host": AnyCodable(fields)]
        }
        guard let target else { return ["domain": AnyCodable(domain)] }
        func valid(_ value: String, extra: String) -> Bool {
            value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || extra.contains($0)) }
        }
        guard raw.utf8.allSatisfy({ $0 < 128 }),
              let name = target["name"]?.stringValue, (1...256).contains(name.utf8.count),
              valid(name, extra: "!#$%&'*+-.^_`|~"),
              let path = target["path"]?.stringValue, path.hasPrefix("/"), path.utf8.count <= 1024,
              valid(path, extra: "/._~!$&'()*+,=:@-"), !path.contains("//"),
              !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }),
              let hostOnly = target["hostOnly"]?.boolValue else {
            throw ToolInputError("Use an ASCII cookie name, literal absolute cookie path and boolean hostOnly.")
        }
        // An older extension requires a top-level domain. Never send one for an exact request.
        return ["target": AnyCodable([
            "domain": AnyCodable(domain), "name": AnyCodable(name), "path": AnyCodable(path),
            "hostOnly": AnyCodable(hostOnly), "confirm": AnyCodable(true),
        ])]
    }

    // MARK: Action options

    /// The tools that declare the post-action steps: the optional wait, trace and
    /// snapshot that run after the action succeeded. `handle_dialog` goes through
    /// the same result path but declares none of them, so a caller who passes it
    /// one is told it takes none.
    nonisolated static let actionTools: Set<String> = [
        "navigate", "click", "type_text", "form_input", "select_option", "scroll",
        "press_key", "hover", "drag", "upload_file", "drop_file",
    ]

    struct PostActionWait: Equatable {
        let selector: String?
        let text: String?
        let timeout: Double
    }

    /// The wait to run after an action, or nil when none was asked for.
    ///
    /// Read before the action is sent, never after. These arguments used to be
    /// checked only once the action had already run, so a caller who fixed a bad
    /// `waitForSelector` and retried submitted the form a second time.
    nonisolated static func postActionWait(_ args: [String: Value]) throws -> PostActionWait? {
        let selector = try optionalString("waitForSelector", in: args)
        let text = try optionalString("waitForText", in: args)
        let timeout = try optionalNumber("waitTimeout", in: args)
        if selector?.isEmpty == true { throw ToolInputError("waitForSelector must not be empty") }
        if text?.isEmpty == true { throw ToolInputError("waitForText must not be empty") }
        guard selector != nil || text != nil else { return nil }
        return PostActionWait(selector: selector, text: text, timeout: cappedWaitTimeout(timeout))
    }

    struct TraceOptions: Equatable {
        let eventTypes: [String]?
        let duration: Double
    }

    nonisolated static let maxTraceSeconds: Double = 30

    /// The trace to capture around an action, or nil when `trace` is not set.
    /// Like the wait, it is read before anything is sent: `start_trace` used to go
    /// out first and a bad `traceDuration` was found afterwards, leaving a trace
    /// running that nothing would stop.
    nonisolated static func traceOptions(_ args: [String: Value]) throws -> TraceOptions? {
        let enabled = try optionalBool("trace", in: args)
        let duration = try optionalNumber("traceDuration", in: args)
        var eventTypes: [String]?
        if let value = args["eventTypes"], value != .null {
            guard let values = value.arrayValue,
                  values.allSatisfy({ $0.stringValue?.isEmpty == false })
            else { throw ToolInputError("eventTypes must be an array of non-empty strings") }
            eventTypes = values.compactMap(\.stringValue)
        }
        guard enabled == true else { return nil }
        return TraceOptions(eventTypes: eventTypes, duration: max(0, min(duration ?? 2, maxTraceSeconds)))
    }

    // MARK: Waiting

    nonisolated static let selectorAssertions = [
        "expectCount", "expectText", "expectValue", "expectChecked", "expectEnabled", "expectVisible"
    ]

    /// The two things `wait` can do: sleep, or poll for a condition.
    enum WaitRequest: Equatable {
        case duration(seconds: Double)
        case condition(selector: String?, text: String?, timeout: Double)
    }

    nonisolated static func waitRequest(_ args: [String: Value]) throws -> WaitRequest {
        let seconds = try optionalNumber("seconds", in: args)
        let selector = try optionalString("selector", in: args)
        let text = try optionalString("text", in: args)
        let timeout = try optionalNumber("timeout", in: args)
        if let seconds, selector == nil, text == nil {
            return .duration(seconds: max(0, min(seconds, maxWaitSeconds)))
        }
        return .condition(selector: selector, text: text, timeout: cappedWaitTimeout(timeout))
    }

    nonisolated static let maxWaitSeconds: Double = 300 // 5-minute cap

    nonisolated static func cappedWaitTimeout(_ value: Double?) -> Double {
        max(0.1, min(value ?? 10, maxWaitSeconds))
    }

    // MARK: Validators

    /// The URL a tool may send the browser to, as the browser will read it.
    /// Shared by `navigate` and `tabs_create`.
    ///
    /// The scheme is judged on the string a browser parses, not on what
    /// Foundation makes of the raw one. WebKit drops leading and trailing control
    /// characters and spaces and deletes every tab and newline before it looks
    /// for the scheme, so `" javascript:alert(1)"` and `"jav\tascript:alert(1)"`
    /// are `javascript:` URLs to Safari whatever `URL(string:)` thinks. Judging
    /// the same normalized string, and sending it, means the scheme that was
    /// checked is the scheme that runs.
    ///
    /// A `file:` URL is held to more, in `validatedFileURL`, because it can point
    /// Safari at the bridge token.
    nonisolated static func validatedNavigationURL(
        _ url: String,
        protectedRoots: [String] = ProtectedPaths.defaultRoots
    ) throws -> String {
        let normalized = browserNormalizedURL(url)
        guard let scheme = urlScheme(of: normalized),
              allowedURLSchemes.contains(scheme.lowercased())
        else {
            throw ToolInputError("Invalid URL or disallowed scheme. Only http, https, about, and file are allowed.")
        }
        if scheme.lowercased() == "file" {
            if let policy = ClientPolicy.current, policy.mode != .personal || policy.uploadRoot != nil || policy.artifactRoot != nil {
                throw ToolInputError("File navigation is disabled by the launch policy")
            }
            return try validatedFileURL(normalized, protectedRoots: protectedRoots)
        }
        guard URL(string: normalized) != nil else {
            throw ToolInputError("Invalid URL or disallowed scheme. Only http, https, about, and file are allowed.")
        }
        return normalized
    }

    /// A `file:` URL that does not lead to the directories the bridge token lives
    /// in, rebuilt from the path that was checked. Safari would render the token
    /// as text, and `read_page` would hand it to the caller, or to whatever a page
    /// script could then do with a valid token.
    ///
    /// Foundation and WebKit do not parse every `file:` URL alike. Foundation
    /// reads `file:Users/...`, with no slashes, as a path relative to the server's
    /// working directory, and WebKit reads it as absolute; WebKit reads a
    /// backslash as a slash, and Foundation does not. So only the plain absolute
    /// forms are taken, a backslash in the path is refused, literal or as `%5C`,
    /// and what is sent is the checked path written out again, with no dot
    /// segments or doubled slashes, rather than the caller's string. Safari then
    /// parses exactly the path the check saw.
    ///
    /// A file that exists is also opened and asked as a descriptor, which is what
    /// catches a hard link to the token made outside the directories.
    private nonisolated static func validatedFileURL(_ url: String, protectedRoots: [String]) throws -> String {
        let rawPath = url.prefix { $0 != "?" && $0 != "#" }
        guard !rawPath.contains("\\"), !rawPath.uppercased().contains("%5C") else {
            throw ToolInputError("Refusing to open a file: URL with a backslash in its path. Safari reads a backslash there as a slash, so the path cannot be checked against the directories MCPSafari protects; write it with slashes.")
        }
        let lowered = rawPath.lowercased()
        guard lowered.hasPrefix("file:///") || lowered.hasPrefix("file://localhost/"),
              let parsed = URL(string: url), parsed.path.hasPrefix("/")
        else {
            throw ToolInputError("Refusing to open \(url): write a file: URL as file:/// and an absolute path, with no host, so the file Safari opens is the one MCPSafari checks.")
        }
        var segments: [Substring] = []
        for segment in parsed.path.split(separator: "/") where segment != "." {
            if segment == ".." { _ = segments.popLast() } else { segments.append(segment) }
        }
        let path = "/" + segments.joined(separator: "/")
        guard !ProtectedPaths.isProtectedTarget(path, roots: protectedRoots) else {
            throw ToolInputError("Refusing to open \(path): it is in a directory where MCPSafari keeps its bridge token")
        }
        guard let encoded = path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else {
            throw ToolInputError("Refusing to open \(url): its path cannot be written as a URL")
        }
        let directorySlash = rawPath.hasSuffix("/") && path != "/" ? "/" : ""
        return "file://" + encoded + directorySlash + url.dropFirst(rawPath.count)
    }

    private nonisolated static func browserNormalizedURL(_ url: String) -> String {
        let scalars = Array(url.unicodeScalars)
        // C0 controls and space at either end; tab, LF and CR anywhere.
        let isStrippable: (Unicode.Scalar) -> Bool = { $0.value <= 0x20 }
        guard let first = scalars.firstIndex(where: { !isStrippable($0) }),
              let last = scalars.lastIndex(where: { !isStrippable($0) })
        else { return "" }
        var normalized = String.UnicodeScalarView()
        normalized.append(contentsOf: scalars[first...last].filter { ![0x09, 0x0A, 0x0D].contains($0.value) })
        return String(normalized)
    }

    /// The scheme of an absolute URL: an ASCII letter, then letters, digits,
    /// `+`, `-` or `.`, then `:`. Nil for a relative reference such as `//host`.
    private nonisolated static func urlScheme(of url: String) -> String? {
        var scheme = ""
        for (offset, scalar) in url.unicodeScalars.enumerated() {
            if scalar == ":" { return scheme.isEmpty ? nil : scheme }
            let isLetter = ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar)
            let isContinuation = isLetter || ("0"..."9").contains(scalar) || "+-.".unicodeScalars.contains(scalar)
            guard offset == 0 ? isLetter : isContinuation else { return nil }
            scheme.unicodeScalars.append(scalar)
        }
        return nil
    }

    /// The longest pattern `read_console` and `read_network` accept, in UTF-16
    /// code units, which is how the page-world filters count it.
    nonisolated static let maxFilterPatternLength = 200

    /// A regex for `read_console` and `read_network`, held to the same bounded
    /// subset the page-world filters in console-interceptor.js and
    /// network-interceptor.js enforce: at most 200 UTF-16 code units, none of
    /// `( ) * + ? { }` outside an escape, and no backreference. Those are the
    /// constructs that let matching work grow faster than pattern times input.
    ///
    /// The server is the gate rather than the page, because a page can replace
    /// the page-side check along with everything else it can rewrite there, and
    /// the call then costs nothing to refuse before the extension sees it.
    nonisolated static func validatedFilterPattern(_ pattern: String, name: String) throws -> String {
        let length = pattern.utf16.count
        guard length <= maxFilterPatternLength else {
            throw ToolInputError("\(name) is too long: \(length) UTF-16 code units, max \(maxFilterPatternLength)")
        }
        guard isBoundedFilterSubset(pattern) else {
            throw ToolInputError("Unsupported \(name): use literals, dots, anchors, character classes, or alternation; no repetition, groups, or backreferences.")
        }
        guard (try? NSRegularExpression(pattern: pattern)) != nil else {
            throw ToolInputError("Invalid regex \(name): \(pattern)")
        }
        return pattern
    }

    /// The same two tests the page-world filters make, in the same order of
    /// operations. A backreference is a backslash and `1`-`9` or `k` found
    /// anywhere in the raw pattern. Quantifiers and groups are looked for only
    /// after every backslash and the character after it are dropped, as
    /// `/\\./g` does there, which leaves a line terminator after a backslash in
    /// place exactly as it does in JavaScript, where `.` does not match one.
    private nonisolated static func isBoundedFilterSubset(_ pattern: String) -> Bool {
        let units = Array(pattern.utf16)
        let backslash: UInt16 = 0x5C
        let backreferenceMarkers = Set("123456789k".utf16)
        for (index, unit) in units.enumerated() where unit == backslash && index + 1 < units.count {
            if backreferenceMarkers.contains(units[index + 1]) { return false }
        }

        let lineTerminators: Set<UInt16> = [0x0A, 0x0D, 0x2028, 0x2029]
        let quantifiersAndGroups = Set("()*+?{}".utf16)
        var index = 0
        while index < units.count {
            if units[index] == backslash, index + 1 < units.count, !lineTerminators.contains(units[index + 1]) {
                index += 2
                continue
            }
            if quantifiersAndGroups.contains(units[index]) { return false }
            index += 1
        }
        return true
    }
}
