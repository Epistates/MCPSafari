import Darwin
import Foundation

/// Launcher-owned presets. Never interpret a profile name as a path, a Safari
/// profile number or a workspace identity. No implicit default profile.
struct LaunchProfiles {
    enum Command: Equatable {
        case save(String), show(String), list
    }

    let directory: URL
    init(root: URL = WebSocketBridge.standardApplicationSupportDirectoryURL) {
        directory = root.appendingPathComponent("profiles", isDirectory: true)
    }

    static func name(_ value: String) throws -> String {
        guard (1...48).contains(value.utf8.count), value.first != "-", value.first != "_",
              value.utf8.allSatisfy({ (97...122).contains($0) || (48...57).contains($0) || $0 == 45 || $0 == 95 })
        else { throw CLIError(description: "Use a profile name of 1–48 lowercase ASCII letters, digits, - or _, starting with a letter or digit.") }
        return value
    }

    private static let keys: Set<String> = [
        "MCP_SAFARI_MODE", "MCP_SAFARI_ORIGINS", "MCP_SAFARI_BACKGROUND_ONLY", "MCP_SAFARI_INACTIVE",
        "MCP_SAFARI_CONFIRM_ADOPTION", "MCP_SAFARI_TOOLS", "MCP_SAFARI_CATALOG", "MCP_SAFARI_AUDIT",
        "MCP_SAFARI_OUTPUT_SCHEMAS", "MCP_SAFARI_READ_RESULTS",
    ]
    // These affect the launcher itself and are deliberately never persisted.
    private static let transient: Set<String> = [
        "MCP_SAFARI_NAME", "MCP_SAFARI_PORT_RANGE", "MCP_SAFARI_LOG_LEVEL", "MCP_SAFARI_TOKEN_ROOT",
    ]
    private static let limit = 64 * 1024

    private static func validate(_ settings: [String: String]) throws {
        guard settings.keys.allSatisfy(keys.contains), settings["MCP_SAFARI_ORIGINS"] != nil,
              settings["MCP_SAFARI_MODE"] != nil else {
            throw CLIError(description: "Profiles require a managed MCP_SAFARI_MODE, exact MCP_SAFARI_ORIGINS and supported policy settings only.")
        }
        _ = try ClientPolicy(environment: settings)
    }

    private func openDirectory(create: Bool) throws -> Int32 {
        if create {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        }
        let fd = open(directory.path, O_DIRECTORY | O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
        var info = stat()
        guard fd >= 0, fstat(fd, &info) == 0, info.st_uid == geteuid(), info.st_mode & 0o077 == 0 else {
            if fd >= 0 { close(fd) }
            throw CLIError(description: "Cannot open profiles. Save a profile first and check that your profiles directory has mode 0700.")
        }
        return fd
    }

    func save(_ name: String, environment: [String: String]) throws {
        let file = try Self.name(name) + ".json"
        let settings = environment.filter { $0.key.hasPrefix("MCP_SAFARI_") && !Self.transient.contains($0.key) }
        if let unsupported = settings.keys.sorted().first(where: { !Self.keys.contains($0) }) {
            throw CLIError(description: "Cannot save \(unsupported) in a launch profile. Supply it separately at launch.")
        }
        try Self.validate(settings)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(settings)
        guard data.count <= Self.limit else { throw CLIError(description: "Profile exceeds 64 KiB.") }
        let dir = try openDirectory(create: true)
        defer { close(dir) }
        let fd = openat(dir, file, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            throw CLIError(description: errno == EEXIST ? "Profile already exists. Choose a new name." : "Could not create profile.")
        }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            try handle.write(contentsOf: data)
            try handle.close()
        } catch {
            unlinkat(dir, file, 0)
            throw CLIError(description: "Could not finish saving the profile.")
        }
    }

    func load(_ name: String) throws -> [String: String] {
        let file = try Self.name(name) + ".json"
        let dir = try openDirectory(create: false)
        defer { close(dir) }
        let fd = openat(dir, file, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else { throw CLIError(description: "Cannot open profile \(name). Check profile list.") }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
              info.st_uid == geteuid(), info.st_mode & 0o077 == 0, (1...Int64(Self.limit)).contains(info.st_size),
              let data = try FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: Self.limit + 1),
              data.count == info.st_size,
              let settings = try? JSONDecoder().decode([String: String].self, from: data) else {
            throw CLIError(description: "Expected a private JSON profile owned by this account with mode 0600, up to 64 KiB.")
        }
        try Self.validate(settings)
        return settings
    }

    func applying(_ name: String?, to environment: [String: String]) throws -> [String: String] {
        guard let name else { return environment }
        var merged = environment
        for (key, value) in try load(name) {
            if let launch = environment[key], launch != value {
                throw CLIError(description: "Profile \(name) conflicts with \(key). Choose one value.")
            }
            merged[key] = value
        }
        return merged
    }

    func run(_ command: Command, environment: [String: String]) throws -> String {
        switch command {
        case .list:
            guard FileManager.default.fileExists(atPath: directory.path) else { return "No saved launch profiles." }
            let dir = try openDirectory(create: false)
            defer { close(dir) }
            let files = try FileManager.default.contentsOfDirectory(atPath: directory.path)
            let names = files.compactMap { file in
                file.hasSuffix(".json") ? try? Self.name(String(file.dropLast(5))) : nil
            }.sorted()
            return names.isEmpty ? "No saved launch profiles." : names.joined(separator: "\n")
        case let .show(name):
            let data = try JSONSerialization.data(withJSONObject: load(name), options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
            return String(decoding: data, as: UTF8.self)
        case let .save(name):
            try save(name, environment: environment)
            return "Saved \(name). Start with --profile \(name)."
        }
    }
}
