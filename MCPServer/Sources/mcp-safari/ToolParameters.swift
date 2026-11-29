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
    nonisolated static let allowedPageFormats: Set<String> = ["text", "html", "snapshot"]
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
        case "run_steps":
            _ = try traceOptions(args)
            _ = try optionalBool("includeSnapshot", in: args)
        case "type_text":
            // The permission is not checked here: whether this process holds
            // Accessibility is a fact about the machine, not about the arguments.
            if try optionalBool("native", in: args) == true { _ = try nativeInputPlan(args, permission: {}) }
        case "press_key":
            if try optionalBool("native", in: args) == true { _ = try nativeKeyCombo(requiredKey(args)) }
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
            _ = try capturePadding(args)
            _ = try captureScale(args)
            if let path = try optionalString("filePath", in: args) {
                do {
                    _ = try captureDestination(path)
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
        if let url = try optionalString("url", in: args) {
            params["url"] = AnyCodable(try validatedNavigationURL(url))
        }
        // Sent only when asked for, so a call without it reaches the extension
        // exactly as before.
        if try optionalBool("newWindow", in: args) == true {
            params["newWindow"] = AnyCodable(true)
        }
        return params
    }

    nonisolated static func selectTabParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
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
        var params: [String: AnyCodable] = [:]
        if let format = try optionalString("format", in: args) {
            guard allowedPageFormats.contains(format) else {
                throw ToolInputError("Invalid page format: \(format). Use text, html, or snapshot.")
            }
            params["format"] = AnyCodable(format)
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
        var params: [String: AnyCodable] = [:]
        if let maxNodes = try optionalPositiveInt("maxNodes", in: args, maximum: maxSnapshotNodes) {
            params["maxNodes"] = AnyCodable(maxNodes)
        }
        return params
    }

    nonisolated static func findParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        for key in ["selector", "text", "role"] {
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

    nonisolated static func readNetworkParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        if let type = try optionalString("type", in: args) {
            guard allowedNetworkTypes.contains(type) else {
                throw ToolInputError("Invalid network type: \(type). Use all, xhr, fetch, or resource.")
            }
            params["type"] = AnyCodable(type)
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

    nonisolated static func resizeWindowParams(_ args: [String: Value]) throws -> [String: AnyCodable] {
        var params: [String: AnyCodable] = [:]
        for key in ["width", "height"] {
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
        guard let raw = try optionalString("domain", in: args) else {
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
        return ["domain": AnyCodable(domain)]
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
