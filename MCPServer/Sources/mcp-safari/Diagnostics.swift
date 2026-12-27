import Darwin
import Foundation
import Logging

enum CLICommand: Equatable {
    case serve(
        port: UInt16,
        portCount: UInt16 = WebSocketBridge.defaultPortCount,
        logLevel: Logger.Level,
        name: String? = nil,
        profile: String? = nil
    )
    case setup([String: String])
    case daemon(UInt16, [String: String])
    case profile(LaunchProfiles.Command)
    case safariProfile(SafariProfileAliases.Command)
    case doctor(port: UInt16, portCount: UInt16 = WebSocketBridge.defaultPortCount, json: Bool)
    case repairExtension
    case help
    case version
}

/// Routine lifecycle chatter is not worth surfacing by default: stderr is the
/// only channel a stdio server has, and MCP clients show it to the user.
/// Warnings and errors still come through; `--log-level info` brings the rest back.
let defaultLogLevel: Logger.Level = .notice

struct CLIError: Error, CustomStringConvertible {
    let description: String
}

func parseCommand(
    arguments: [String],
    environment: [String: String] = ProcessInfo.processInfo.environment
) throws -> CLICommand {
    // Both win over everything else on the line, including a bad argument next to
    // them: someone reaching for --help is asking what the arguments are.
    if arguments.contains(where: { $0 == "--help" || $0 == "-h" }) { return .help }
    if arguments.contains(where: { $0 == "--version" || $0 == "-V" }) { return .version }

    if arguments.first == "setup" || arguments.first == "daemon" {
        let daemon = arguments.first == "daemon"
        let origins = arguments.dropFirst(daemon ? 2 : 1)
        guard !origins.isEmpty, origins.allSatisfy({ !$0.contains(",") }) else {
            throw CLIError(description: "Supply one or more exact origins, for example https://example.org.")
        }
        var settings = ["MCP_SAFARI_MODE": "owned", "MCP_SAFARI_ORIGINS": origins.joined(separator: ","),
                        "MCP_SAFARI_CATALOG": "core", "MCP_SAFARI_READ_RESULTS": "structured"]
        if daemon {
            // Keep the owned/core baseline and explicit origins. Never merge the
            // whole environment into a shared server or forward its bearer token.
            for key in [SafariProfileAliases.restrictionVariable, "MCP_SAFARI_TOOLS",
                        "MCP_SAFARI_INACTIVE", "MCP_SAFARI_BACKGROUND_ONLY",
                        "MCP_SAFARI_AUDIT", "MCP_SAFARI_AUDIT_DIR"] {
                settings[key] = environment[key]
            }
        }
        _ = try ClientPolicy(environment: settings)
        if !daemon { return .setup(settings) }
        guard let port = UInt16(arguments[1]), port == 0 || port >= 1024 else {
            throw CLIError(description: "Use daemon PORT ORIGIN... with a port from 1024 to 65535 or 0.")
        }
        return .daemon(port, settings)
    }

    if arguments == ["repair-extension"] { return .repairExtension }

    if arguments.first == "profile" {
        if arguments == ["profile", "list"] { return .profile(.list) }
        if arguments.count == 3 {
            let name = try LaunchProfiles.name(arguments[2])
            if arguments[1] == "save" { return .profile(.save(name)) }
            if arguments[1] == "show" { return .profile(.show(name)) }
        }
        throw CLIError(description: "Use profile list, profile save NAME or profile show NAME.")
    }

    if arguments.first == "safari-profile" {
        if arguments == ["safari-profile", "list"] { return .safariProfile(.list) }
        if arguments.count == 4, arguments[1] == "alias" {
            return .safariProfile(.alias(id: try SafariProfileAliases.id(arguments[2]),
                                         name: try SafariProfileAliases.name(arguments[3])))
        }
        if arguments.count == 3, arguments[1] == "remove" { return .safariProfile(.remove(arguments[2])) }
        throw CLIError(description: "Use safari-profile list, safari-profile alias ID NAME or safari-profile remove NAME.")
    }

    let doctorMode = arguments.first == "doctor"
    let options = doctorMode ? Array(arguments.dropFirst()) : arguments
    var port: UInt16 = 8089
    var explicitPortCount: (value: UInt16, source: String)?
    var logLevel: Logger.Level?
    var verbose = false
    var json = false
    var name: String?
    var profile: String?
    var index = 0

    while index < options.count {
        switch options[index] {
        case "--port", "-p":
            // 0 asks the system for a free port. Anything from 1 to 1023 is a port the
            // extension never dials (it ignores them), so a server there would run and
            // never be found.
            guard index + 1 < options.count, let parsed = UInt16(options[index + 1]),
                  parsed == 0 || parsed >= WebSocketBridge.minPort
            else {
                throw CLIError(
                    description: "--port requires 0 (any free port) or a value from \(WebSocketBridge.minPort) through 65535"
                )
            }
            port = parsed
            index += 2
        case "--port-range":
            guard index + 1 < options.count, let parsed = portCount(from: options[index + 1]) else {
                throw CLIError(description: "--port-range requires \(portCountUsage)")
            }
            explicitPortCount = (parsed, "--port-range")
            index += 2
        case "--log-level" where !doctorMode:
            guard index + 1 < options.count else {
                throw CLIError(description: logLevelUsage)
            }
            guard let parsed = Logger.Level(rawValue: options[index + 1].lowercased()) else {
                throw CLIError(description: "Unknown log level: \(options[index + 1]). \(logLevelUsage)")
            }
            logLevel = parsed
            index += 2
        case "--verbose" where !doctorMode:
            verbose = true
            index += 1
        case "--profile" where !doctorMode:
            guard profile == nil, index + 1 < options.count else {
                throw CLIError(description: "Supply --profile once with one saved profile name.")
            }
            profile = try LaunchProfiles.name(options[index + 1])
            index += 2
        case "--name" where !doctorMode:
            guard index + 1 < options.count, options[index + 1] != "--profile" else { throw CLIError(description: InstanceIdentity.nameUsage) }
            name = try InstanceIdentity.validatedName(options[index + 1])
            index += 2
        case "--json" where doctorMode:
            json = true
            index += 1
        default:
            throw CLIError(description: "Unknown argument: \(options[index])")
        }
    }

    // The flag beats the environment, as with the log level. A value that was asked
    // for and cannot be honoured is an error rather than a quiet fallback to ten:
    // the user would find out when the extension missed a server.
    if explicitPortCount == nil, let text = environment[portRangeEnvironmentVariable]?
        .trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        guard let parsed = portCount(from: text) else {
            throw CLIError(description: "\(portRangeEnvironmentVariable) must be \(portCountUsage), not \(text)")
        }
        explicitPortCount = (parsed, portRangeEnvironmentVariable)
    }
    if let text = environment[WebSocketBridge.tokenRootEnvironmentVariable]?
        .trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty, !text.hasPrefix("/") {
        throw CLIError(description: "\(WebSocketBridge.tokenRootEnvironmentVariable) must be an absolute path, not \(text)")
    }
    // Only an explicit count is held to this. The default has always shortened
    // itself near the top of the port space, and refusing it would stop a
    // `--port 65535` that works today.
    if let (count, source) = explicitPortCount, UInt32(port) + UInt32(count) - 1 > UInt32(UInt16.max) {
        throw CLIError(
            description: "--port \(port) with a range of \(count) ports (set by \(source)) runs past port 65535. "
                + "Lower the port or the range."
        )
    }
    let portCount = explicitPortCount?.value ?? WebSocketBridge.defaultPortCount

    if doctorMode { return .doctor(port: port, portCount: portCount, json: json) }

    // An explicit flag beats --verbose, which beats the environment. MCP client
    // configs can set env but not always argv, so both need to work. A value
    // that would be used and is not a level is an error, as for the flag: it
    // used to run the server at the default level, and the user had no way to
    // tell their setting was being ignored.
    if logLevel == nil, !verbose, let text = environment[logLevelEnvironmentVariable]?
        .trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        guard let parsed = Logger.Level(rawValue: text.lowercased()) else {
            throw CLIError(description: "Unknown log level in \(logLevelEnvironmentVariable): \(text). \(logLevelUsage)")
        }
        logLevel = parsed
    }
    let resolved = logLevel ?? (verbose ? .debug : nil) ?? defaultLogLevel

    // The flag beats the environment here too. A value that is set and unusable
    // is an error, for the same reason as the port range: the user would
    // otherwise find out in Safari's popup, under a name they did not choose.
    if name == nil, let text = environment[InstanceIdentity.nameEnvironmentVariable], !text.isEmpty {
        name = try InstanceIdentity.validatedName(text)
    }
    return .serve(port: port, portCount: portCount, logLevel: resolved, name: name, profile: profile)
}

/// A whole number of ports from one through `WebSocketBridge.maxPortCount`, or nil.
private func portCount(from text: String) -> UInt16? {
    guard let parsed = UInt16(text), (1...WebSocketBridge.maxPortCount).contains(parsed) else { return nil }
    return parsed
}

let portRangeEnvironmentVariable = "MCP_SAFARI_PORT_RANGE"
let logLevelEnvironmentVariable = "MCP_SAFARI_LOG_LEVEL"
let portCountUsage = "a whole number of ports from 1 through \(WebSocketBridge.maxPortCount)"
let logLevelUsage = "Use trace, debug, info, notice, warning, error, or critical."

let usageText = """
    mcp-safari \(MCPSafariProduct.version)
    Safari browser automation over the Model Context Protocol.

    USAGE:
      mcp-safari [options]          Serve MCP over stdio
      mcp-safari setup ORIGIN...   Check installation and print an owned-tab MCP entry
      mcp-safari daemon PORT ORIGIN...  Share a loopback HTTP listener (set MCP_SAFARI_HTTP_TOKEN)
      mcp-safari doctor [options]   Report on the installation and exit
      mcp-safari repair-extension   Register a missing Safari extension from /Applications
      mcp-safari profile save NAME  Save managed settings from the environment with exact origins
      mcp-safari profile list       List saved launch profiles
      mcp-safari profile show NAME  Print the saved settings
      mcp-safari safari-profile alias ID NAME  Name one of Safari's own profiles (ids are in the status tool)
      mcp-safari safari-profile list           List named Safari profiles
      mcp-safari safari-profile remove NAME    Forget a name

    OPTIONS:
      -p, --port <n>        WebSocket port the Safari extension connects to, 1024 through 65535,
                            or 0 for any free port (default: 8089)
          --port-range <n>  Ports to try from --port when one is taken, 1 through 64 (default: 10)
          --log-level <l>   trace, debug, info, notice, warning, error, critical (default: notice)
          --verbose         Shorthand for --log-level debug
          --profile <name>  Apply a saved launch policy. Conflicting environment values fail.
          --name <name>     What MCPSafari's toolbar popup calls this server, up to 64 characters
                            (default: the last part of the folder the server was started in)
      -h, --help            Show this help and exit
      -V, --version         Show the version and exit

    DOCTOR OPTIONS:
      -p, --port <n>        First port whose token file to check, or 0 for a token at any port
                            (default: 8089)
          --port-range <n>  Ports to check from --port, 1 through 64 (default: 10)
          --json            Emit the report as JSON

    ENVIRONMENT:
      MCP_SAFARI_BROWSER_PROFILE  Safari profile ID or alias for stdio or every daemon session
      MCP_SAFARI_MODE        personal (default), read-only, owned or adopted
      MCP_SAFARI_TOOLS       Comma-separated tool allowlist within the selected mode
      MCP_SAFARI_ORIGINS     Comma-separated exact HTTP(S) origins in managed modes
      MCP_SAFARI_CATALOG     full (default), compact, core or inspect
      MCP_SAFARI_READ_RESULTS both (default) or structured
      MCP_SAFARI_OUTPUT_SCHEMAS 1 advertises result envelopes
      MCP_SAFARI_INACTIVE    1 restricts owned sessions to inactive tabs on configured origins
      MCP_SAFARI_BACKGROUND_ONLY 1 enables passive reads only
      MCP_SAFARI_QA          1 enables page fixtures in owned mode on one test origin
      MCP_SAFARI_CONFIRMED_STORAGE Exact HTTPS QA origin for locally approved Web Storage
      MCP_SAFARI_FIXTURE_STORAGE Exact disposable loopback origin for full QA Web Storage
      MCP_SAFARI_STORAGE_KEYS QA keys or scoped test namespaces such as demo:*
      MCP_SAFARI_CONFIRM_ADOPTION 1 requires local approval before adopting a tab
      MCP_SAFARI_AUDIT_DIR   Dedicated private directory for rotated audit events
      MCP_SAFARI_APPLE       1 also starts a separate Apple developer session on discovery
      MCP_SAFARI_APPLE_TOOLS Optional allowlist of original Apple names
      MCP_SAFARI_WORKSPACE   Private UUID for sequential owned runs in one Safari session
      MCP_SAFARI_MAINTENANCE 1 isolates status and a single operator-confirmed extension reload
      MCP_SAFARI_CLIPBOARD   1 enables locally confirmed plain-text clipboard calls in personal mode
      MCP_SAFARI_SCRIPT_ROOT Dedicated directory for client-selected .js leaf filenames
      MCP_SAFARI_SCRIPTS     JSON object mapping script names to approved absolute .js files
      MCP_SAFARI_UPLOAD_ROOT Restrict attachments to one directory
      MCP_SAFARI_ARTIFACT_ROOT Restrict saved captures and enable bounded QA downloads here
      MCP_SAFARI_AUDIT       1 logs content-free tool events at notice level
      MCP_SAFARI_LOG_LEVEL   Log level used when --log-level and --verbose are absent
      MCP_SAFARI_PORT_RANGE  Port count used when --port-range is absent
      MCP_SAFARI_NAME        Name used when --name is absent
      MCP_SAFARI_TOKEN_ROOT  Absolute path to write the token files under instead of
                             ~/Library/Application Support/MCPSafari. For tests: the Safari
                             extension reads only the standard location, so it cannot find a
                             server started with this set.

    The Safari extension finds a server through its token file, so the port range needs no
    matching setting there.

    Logs go to stderr. stdout carries the MCP stdio transport, so nothing else writes there.
    https://github.com/Epistates/MCPSafari
    """

enum MCPSafariProduct {
    static let version = "0.7.0"
    static let bridgeProtocolVersion = 3
    static let extensionBundleIdentifier = "com.epistates.MCPSafari.Extension"
}

enum DiagnosticStatus: String, Codable {
    case ok
    case warning
    case error
}

struct DiagnosticCheck: Codable, Equatable {
    let code: String
    let status: DiagnosticStatus
    let message: String
    let recovery: String?
}

struct DoctorReport: Codable, Equatable {
    let serverVersion: String
    let appVersion: String?
    let extensionVersion: String?
    let extensionRegistered: Bool?
    let extensionEnabled: String
    let overall: DiagnosticStatus
    let checks: [DiagnosticCheck]

    var exitCode: Int32 { overall == .error ? 1 : 0 }

    enum CodingKeys: String, CodingKey {
        case serverVersion
        case appVersion
        case extensionVersion
        case extensionRegistered
        case extensionEnabled
        case overall
        case checks
    }

    func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(serverVersion, forKey: .serverVersion)
        try container.encodeIfPresent(appVersion, forKey: .appVersion)
        if appVersion == nil { try container.encodeNil(forKey: .appVersion) }
        try container.encodeIfPresent(extensionVersion, forKey: .extensionVersion)
        if extensionVersion == nil { try container.encodeNil(forKey: .extensionVersion) }
        try container.encodeIfPresent(extensionRegistered, forKey: .extensionRegistered)
        if extensionRegistered == nil { try container.encodeNil(forKey: .extensionRegistered) }
        try container.encode(extensionEnabled, forKey: .extensionEnabled)
        try container.encode(overall, forKey: .overall)
        try container.encode(checks, forKey: .checks)
    }
}

struct DoctorPaths {
    let executableURL: URL
    let appURL: URL
    let tokenDirectoryURL: URL

    /// argv[0] is whatever the parent process handed to `exec`, so it can be a bare
    /// name, a relative path, or something unrelated. Invoked through `$PATH` it
    /// carries no directory at all, and `URL(fileURLWithPath:)` then resolves it
    /// against the working directory: `doctor` run from `/tmp` went looking for
    /// `/private/tmp/mcp-safari` and called a healthy install broken. SE-0513 adds
    /// `CommandLine.executablePath` for exactly this, but it is not in the toolchain
    /// yet, and Foundation already knows the real path.
    static func resolveExecutableURL(
        bundlePath: String? = Bundle.main.executablePath,
        argv0: String = CommandLine.arguments[0]
    ) -> URL {
        URL(fileURLWithPath: bundlePath ?? argv0).resolvingSymlinksInPath()
    }

    var extensionURL: URL {
        appURL.appendingPathComponent("Contents/PlugIns/MCPSafari Extension.appex")
    }

    static var system: DoctorPaths {
        DoctorPaths(
            executableURL: resolveExecutableURL(),
            appURL: URL(fileURLWithPath: "/Applications/MCPSafari.app"),
            tokenDirectoryURL: WebSocketBridge.tokenDirectoryURL
        )
    }
}

/// What PlugInKit says about the Safari extension.
///
/// One value rather than a `Bool?` alongside a `String?`. That pair admits a
/// state that cannot exist, not registered yet here is its path, and filling it
/// in took two `pluginkit` readings that were free to disagree with each other.
enum ExtensionRegistration: Equatable, Sendable {
    /// PlugInKit could not be asked, which is not the same as an answer of no.
    case unknown
    case notRegistered
    /// Registered, with where it was loaded from when that could be read.
    case registered(bundlePath: String?)

    /// The shape the JSON report has always carried.
    var isRegistered: Bool? {
        switch self {
        case .unknown: nil
        case .notRegistered: false
        case .registered: true
        }
    }

    var bundlePath: String? {
        guard case .registered(let path) = self else { return nil }
        return path
    }
}

enum Doctor {
    static func inspect(
        paths: DoctorPaths = .system,
        port: UInt16 = 8089,
        portCount: UInt16 = WebSocketBridge.defaultPortCount,
        registration: ExtensionRegistration = .unknown,
        registeredCopies: [String]? = nil,
        tokenRootOverride: String? = WebSocketBridge.tokenRootOverride()
    ) -> DoctorReport {
        let extensionRegistered = registration.isRegistered
        let registeredExtensionPath = registration.bundlePath
        let fileManager = FileManager.default
        var checks: [DiagnosticCheck] = []

        checks.append(check(
            code: "server_executable",
            passes: fileManager.isExecutableFile(atPath: paths.executableURL.path),
            success: "Server executable is available at \(paths.executableURL.path).",
            failure: "Server executable is missing or not executable at \(paths.executableURL.path).",
            recovery: "Reinstall the mcp-safari formula."
        ))

        let appInstalled = fileManager.fileExists(atPath: paths.appURL.path)
        checks.append(check(
            code: "app_installed",
            passes: appInstalled,
            success: "MCPSafari.app is installed.",
            failure: "MCPSafari.app is not installed at \(paths.appURL.path).",
            recovery: "Install MCPSafari.app in /Applications."
        ))

        let appVersion = bundleVersion(at: paths.appURL)
        if appInstalled {
            checks.append(versionCheck(code: "app_version", label: "App", version: appVersion))
        }

        let extensionURL = paths.extensionURL
        let extensionInstalled = fileManager.fileExists(atPath: extensionURL.path)
        checks.append(check(
            code: "extension_installed",
            passes: extensionInstalled,
            success: "Safari extension bundle is installed.",
            failure: "Safari extension bundle is missing from MCPSafari.app.",
            recovery: "Reinstall MCPSafari.app."
        ))

        // Safari runs whichever bundle PlugInKit registered, and that is not
        // always the one inside the installed app. Reading the version from the
        // installed copy reports a match while Safari runs something else, which
        // is how a stale build stays invisible: every check passes and the wrong
        // extension is driving. Ask the bundle Safari actually loaded.
        let runningExtensionURL = registeredExtensionPath.map(URL.init(fileURLWithPath:)) ?? extensionURL
        let extensionVersion = bundleVersion(at: runningExtensionURL)
        if extensionInstalled {
            checks.append(versionCheck(
                code: "extension_version",
                label: "Extension",
                version: extensionVersion
            ))
        }

        switch extensionRegistered {
        case true:
            checks.append(.init(
                code: "extension_registered",
                status: .ok,
                message: "Safari extension is registered with PlugInKit.",
                recovery: nil
            ))
        case false:
            // Quarantine flags are a troubleshooting hint, not a Gatekeeper verdict.
            if appInstalled && extensionInstalled,
               let hint = appQuarantineCheck(appURL: paths.appURL, extensionURL: extensionURL) {
                checks.append(hint)
            }
            checks.append(.init(
                code: "extension_registered",
                status: .error,
                message: "Safari extension is not registered with PlugInKit.",
                recovery: extensionInstalled
                    ? "Open /Applications/MCPSafari.app once. If still missing, run mcp-safari repair-extension and reopen Safari."
                    : "Install MCPSafari.app in /Applications before checking registration again."
            ))
        case nil:
            checks.append(.init(
                code: "extension_registered",
                status: .warning,
                message: "Safari extension registration was not checked.",
                recovery: "Run mcp-safari doctor from Terminal for a PlugInKit check."
            ))
        }

        // Safari's own Uninstall button deletes MCPSafari.app outright. On a
        // machine with an Xcode checkout, PlugInKit then falls back to whatever
        // debug build is sitting in DerivedData, and because neighbouring
        // versions share a bridge protocol the handshake accepts it. The result
        // is an old extension driving a current server with nothing to say so.
        //
        // Only when an app is actually installed where we expect one. Someone
        // running MCPSafari.app from somewhere else entirely is already being
        // told that by `app_installed`, and a second warning saying the same
        // thing in different words helps nobody. The case worth flagging is the
        // confusing one: the app is installed, and Safari is running something
        // else anyway.
        if appInstalled, let registeredExtensionPath, !registeredExtensionPath.isEmpty {
            let isInstalledCopy = registeredExtensionPath.hasPrefix(paths.appURL.path + "/")
            checks.append(.init(
                code: "extension_location",
                status: isInstalledCopy ? .ok : .warning,
                message: isInstalledCopy
                    ? "Safari is using the installed extension."
                    : "MCPSafari.app is installed, but Safari is running the extension from "
                      + "\(registeredExtensionPath) instead.",
                recovery: isInstalledCopy
                    ? nil
                    : "That build can be any version. Open \(paths.appURL.path) once so PlugInKit "
                      + "re-registers it, then reopen Safari."
            ))
        }

        // Safari can run every copy PlugInKit has registered, not just the one it
        // names first. Xcode registers each app it builds, so a build left in
        // DerivedData beside the installed app puts a second copy in every
        // profile. Each copy numbers tabs its own way and both connect as the
        // same profile, so a server's tab handles change from one call to the
        // next and calls fail as if the tab had closed. A copy stops running once
        // it is unregistered.
        if let registeredCopies, !registeredCopies.isEmpty {
            checks.append(extensionCopiesCheck(registeredCopies, installedApp: paths.appURL))
        }

        // A server on port 0 writes its token under whichever port the system gave
        // it, so for 0 a token at any port the extension dials will do.
        checks.append(tokenFileCheck(
            in: paths.tokenDirectoryURL,
            ports: port == 0
                ? WebSocketBridge.minPort...UInt16.max
                : port...WebSocketBridge.lastPort(from: port, count: portCount)
        ))

        checks.append(tokenPathCheck(for: paths.tokenDirectoryURL))

        // After the two checks above, which report on wherever the tokens are looked
        // for: this says why that is not the place the extension looks.
        if let tokenRootOverride {
            checks.append(.init(
                code: "token_root_override",
                status: .warning,
                message: "\(WebSocketBridge.tokenRootEnvironmentVariable) is set, so token files are read from "
                    + "\(tokenRootOverride) instead of the standard location. "
                    + "The Safari extension reads only the standard location, so it cannot see a server started with this set.",
                recovery: "Unset \(WebSocketBridge.tokenRootEnvironmentVariable) unless this is a test run."
            ))
        }

        let overall: DiagnosticStatus = checks.contains { $0.status == .error }
            ? .error
            : checks.contains { $0.status == .warning } ? .warning : .ok
        return DoctorReport(
            serverVersion: MCPSafariProduct.version,
            appVersion: appVersion,
            extensionVersion: extensionVersion,
            extensionRegistered: extensionRegistered,
            extensionEnabled: "unknown",
            overall: overall,
            checks: checks
        )
    }

    /// Asks PlugInKit once. `-v` appends the bundle path to each match, which is
    /// how the extension Safari actually loaded gets identified, and that is not
    /// always the one inside the installed app.
    static func extensionRegistration() -> ExtensionRegistration {
        extensionRegistration(using: pluginkitOutput)
    }

    private static func extensionRegistration(using run: ([String]) -> String?) -> ExtensionRegistration {
        guard let output = run(["-m", "-v", "-i", MCPSafariProduct.extensionBundleIdentifier]) else {
            return .unknown
        }
        guard output.contains(MCPSafariProduct.extensionBundleIdentifier) else {
            return .notRegistered
        }
        return .registered(bundlePath: parseExtensionPath(from: output))
    }

    /// Explicit maintenance only. Neither diagnostics nor server startup registers anything.
    static func repairExtension(
        paths: DoctorPaths = .system,
        run: ([String]) -> String? = pluginkitOutput
    ) throws -> String {
        let installed = paths.extensionURL
        guard installed.resolvingSymlinksInPath().path == installed.standardizedFileURL.path,
              Bundle(url: paths.appURL)?.bundleIdentifier == "com.epistates.MCPSafari",
              Bundle(url: installed)?.bundleIdentifier == MCPSafariProduct.extensionBundleIdentifier,
              bundleVersion(at: paths.appURL) == MCPSafariProduct.version,
              bundleVersion(at: installed) == MCPSafariProduct.version else {
            throw CLIError(description: "Install matching copies of MCPSafari.app and the server in the standard locations before repairing registration.")
        }

        func registered() throws -> Bool {
            switch extensionRegistration(using: run) {
            case .notRegistered: return false
            case .unknown: throw CLIError(description: "Could not query PlugInKit. Run mcp-safari doctor in your macOS login session.")
            case .registered(let path):
                guard path == installed.path else {
                    throw CLIError(description: "Could not confirm the registered copy is the installed extension. Check mcp-safari doctor for other copies.")
                }
                return true
            }
        }

        if try registered() {
            return "The installed extension is already registered. Check Safari Settings > Extensions."
        }
        guard run(["-a", installed.path]) != nil else {
            throw CLIError(description: "PlugInKit could not register the installed extension. Check the app installation and run mcp-safari doctor.")
        }
        guard try registered() else {
            throw CLIError(description: "PlugInKit has not confirmed registration. Reopen Safari and run mcp-safari doctor.")
        }
        return "Registered the installed extension. Reopen Safari and enable MCPSafari Extension in Settings > Extensions."
    }

    /// Every copy of the extension PlugInKit knows of. Without `-A` and `-D` it
    /// answers with one copy, the newest, and a second copy of the same version
    /// stays out of sight. nil when PlugInKit could not be asked.
    static func registeredExtensionCopies() -> [String]? {
        pluginkitOutput(["-m", "-A", "-D", "-v", "-i", MCPSafariProduct.extensionBundleIdentifier])
            .map(parseExtensionPaths(from:))
    }

    /// The path is the tail of the line, after the date, and can contain spaces
    /// ("MCPSafari Extension.appex"), so it is taken from the first path
    /// separator rather than by splitting on whitespace.
    static func parseExtensionPath(from output: String) -> String? {
        parseExtensionPaths(from: output).first
    }

    static func parseExtensionPaths(from output: String) -> [String] {
        output.split(separator: "\n").compactMap { line in
            guard line.contains(MCPSafariProduct.extensionBundleIdentifier),
                  let start = line.firstIndex(of: "/")
            else { return nil }
            let path = line[start...].trimmingCharacters(in: .whitespacesAndNewlines)
            return path.isEmpty ? nil : path
        }
    }

    static let launchServicesRegister =
        "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

    static func extensionCopiesCheck(_ copies: [String], installedApp: URL) -> DiagnosticCheck {
        guard copies.count > 1 else {
            return .init(
                code: "extension_copies",
                status: .ok,
                message: "One copy of the Safari extension is registered.",
                recovery: nil
            )
        }
        let installedPrefix = installedApp.path + "/"
        let installedIsRegistered = copies.contains { $0.hasPrefix(installedPrefix) }
        // With the installed copy among them, the rest are the extras. Without
        // it there's no telling which one is wanted, so each gets its command.
        let extras = installedIsRegistered ? copies.filter { !$0.hasPrefix(installedPrefix) } : copies
        let commands = extras.map { "\(launchServicesRegister) -u \(shellQuoted(containingApp(of: $0)))" }
        return .init(
            code: "extension_copies",
            status: .warning,
            message: "\(copies.count) copies of the Safari extension are registered: "
                + copies.joined(separator: ", ")
                + ". Safari can run each of them, so tab handles change between calls and calls fail "
                + "as if the tab had closed.",
            recovery: (installedIsRegistered
                ? "Unregister the copies outside \(installedApp.path): "
                : "Keep the copy you use and unregister the others: ")
                + commands.joined(separator: " ; ")
        )
    }

    /// The app holding an extension, which is what Launch Services registered.
    private static func containingApp(of extensionPath: String) -> String {
        let suffix = "/Contents/PlugIns/MCPSafari Extension.appex"
        return extensionPath.hasSuffix(suffix) ? String(extensionPath.dropLast(suffix.count)) : extensionPath
    }

    private static func shellQuoted(_ path: String) -> String {
        "'" + path.replacingOccurrences(of: "'", with: #"'\''"#) + "'"
    }

    private static let quarantineUserApprovedMask: UInt32 = 0x0040

    /// Reads `com.apple.quarantine` from a path, returning nil when the
    /// attribute is absent or unreadable.
    static func quarantineAttribute(at url: URL) -> String? {
        let path = url.path
        let size = getxattr(path, "com.apple.quarantine", nil, 0, 0, 0)
        guard (1...4096).contains(size) else { return nil }
        var buffer = [UInt8](repeating: 0, count: size)
        let read = getxattr(path, "com.apple.quarantine", &buffer, size, 0, 0)
        guard read > 0 else { return nil }
        return String(decoding: buffer.prefix(read), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func unapprovedQuarantineFlags(from value: String) -> String? {
        guard let firstField = value.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first,
              (1...8).contains(firstField.count), firstField.allSatisfy(\.isHexDigit),
              let flags = UInt32(firstField, radix: 16),
              flags != 0,
              (flags & quarantineUserApprovedMask) == 0
        else { return nil }
        return String(firstField)
    }

    static func appQuarantineCheck(appURL: URL, extensionURL: URL) -> DiagnosticCheck? {
        let flags = [appURL, extensionURL].lazy.compactMap { url -> String? in
            guard let raw = quarantineAttribute(at: url) else { return nil }
            return unapprovedQuarantineFlags(from: raw)
        }.first
        guard let flags else { return nil }

        return .init(
            code: "app_quarantine",
            status: .warning,
            message: "The app or extension has quarantine flags \(flags). Check whether macOS verification is complete.",
            recovery: "Open MCPSafari.app in Finder and follow macOS verification prompts. If verification fails, reinstall from a trusted source. Keep Gatekeeper enabled."
        )
    }

    private static func pluginkitOutput(_ arguments: [String]) -> String? {
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/pluginkit")
        process.arguments = arguments
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice

        do {
            try process.run()
            let data = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return nil }
            return String(decoding: data, as: UTF8.self)
        } catch {
            return nil
        }
    }

    static func json(_ report: DoctorReport) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return String(decoding: try encoder.encode(report), as: UTF8.self)
    }

    static func humanReadable(_ report: DoctorReport) -> String {
        var lines = [
            "MCPSafari doctor: \(report.overall.rawValue)",
            "Extension enabled: \(report.extensionEnabled)",
        ]
        for check in report.checks {
            lines.append("[\(check.status.rawValue)] \(check.code): \(check.message)")
            if let recovery = check.recovery {
                lines.append("  Recovery: \(recovery)")
            }
        }
        return lines.joined(separator: "\n")
    }

    /// Looks for the token a server leaves for the extension, anywhere in the range
    /// that server was told to use. A server whose first port was taken binds a
    /// later one and writes its token there, so checking only the first port
    /// called a working install broken.
    ///
    /// The directory is listed once rather than asked about each port, so the cost
    /// does not grow with the range.
    static func tokenFileCheck(in tokenDirectoryURL: URL, ports: ClosedRange<UInt16>) -> DiagnosticCheck {
        let fileManager = FileManager.default
        let names = (try? fileManager.contentsOfDirectory(atPath: tokenDirectoryURL.path)) ?? []
        let present = names
            .compactMap { name -> UInt16? in
                // A token is named by its bare port; the owner records beside it end in .pid.
                guard let port = UInt16(name), String(port) == name, ports.contains(port) else { return nil }
                return port
            }
            .sorted()
            .map { tokenDirectoryURL.appendingPathComponent(String($0)) }
        let insecure = present.filter { url in
            let permissions = (try? fileManager.attributesOfItem(atPath: url.path)[.posixPermissions] as? NSNumber)?.intValue
            return permissions != 0o600
        }

        guard !present.isEmpty else {
            let scanned = ports.lowerBound == ports.upperBound
                ? "at \(tokenDirectoryURL.appendingPathComponent(String(ports.lowerBound)).path)"
                : "for ports \(ports.lowerBound)-\(ports.upperBound) in \(tokenDirectoryURL.path)"
            return .init(
                code: "token_file",
                status: .warning,
                message: "No authentication token file exists \(scanned).",
                recovery: "Start an MCP client configured to run mcp-safari."
            )
        }
        guard insecure.isEmpty else {
            return .init(
                code: "token_file",
                status: .warning,
                message: "Authentication token file exists at \(insecure.map(\.path).joined(separator: ", ")), "
                    + "but its permissions are not 0600.",
                recovery: "Restart mcp-safari to recreate the token file securely."
            )
        }
        let located = present.count == 1
            ? "at \(present[0].path)"
            : "for ports \(present.map(\.lastPathComponent).joined(separator: ", ")) in \(tokenDirectoryURL.path)"
        return .init(
            code: "token_file",
            status: .ok,
            message: "Authentication token file exists with mode 0600 \(located).",
            recovery: nil
        )
    }

    /// The extension reads tokens through a sandbox exception granted on a
    /// literal home-relative path, which the sandbox evaluates against the
    /// resolved path. A symlink anywhere in the token directory puts the real
    /// file outside that grant: the server writes it, the extension cannot read
    /// it, and nothing else in the system reports why.
    static func tokenPathCheck(for tokenDirectoryURL: URL) -> DiagnosticCheck {
        let literal = tokenDirectoryURL.standardizedFileURL.path
        let resolved = tokenDirectoryURL.resolvingSymlinksInPath().standardizedFileURL.path

        guard literal != resolved else {
            return .init(
                code: "token_path",
                status: .ok,
                message: "Token directory is a real path the extension sandbox can read.",
                recovery: nil
            )
        }

        return .init(
            code: "token_path",
            status: .warning,
            message: "Token directory \(literal) resolves to \(resolved). "
                + "The Safari extension is sandboxed and can only read the unresolved path, "
                + "so it will not find the token and will stay disconnected.",
            recovery: "Replace the symlink with a real directory, "
                + "or symlink the sibling directories you manage instead of the parent."
        )
    }

    private static func check(
        code: String,
        passes: Bool,
        success: String,
        failure: String,
        recovery: String
    ) -> DiagnosticCheck {
        DiagnosticCheck(
            code: code,
            status: passes ? .ok : .error,
            message: passes ? success : failure,
            recovery: passes ? nil : recovery
        )
    }

    private static func versionCheck(code: String, label: String, version: String?) -> DiagnosticCheck {
        guard let version else {
            return .init(
                code: code,
                status: .warning,
                message: "\(label) version could not be read.",
                recovery: "Reinstall MCPSafari.app."
            )
        }
        guard version == MCPSafariProduct.version else {
            return .init(
                code: code,
                status: .error,
                message: "\(label) version \(version) does not match server \(MCPSafariProduct.version).",
                recovery: "Upgrade the mcp-safari cask and formula together, then restart the MCP client."
            )
        }
        return .init(
            code: code,
            status: .ok,
            message: "\(label) version \(version) matches the server.",
            recovery: nil
        )
    }

    private static func bundleVersion(at bundleURL: URL) -> String? {
        guard let bundle = Bundle(url: bundleURL) else { return nil }
        return bundle.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }
}
