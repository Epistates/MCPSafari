import Darwin
import Foundation

/// Names the user gives Safari's own profiles.
///
/// Safari tells an extension a profile's opaque id and never its name, and the
/// `p0` handle follows connection order, so neither says "Work" and the second
/// can change with every server start. This file maps ids to names the user
/// chose. It is unrelated to `LaunchProfiles`, which holds server settings.
///
/// Read again on every use, so naming a profile needs no server restart.
struct SafariProfileAliases {
    enum Command: Equatable {
        case alias(id: String, name: String), remove(String), list
    }

    /// Launch setting that keeps a server to one Safari profile.
    static let restrictionVariable = "MCP_SAFARI_BROWSER_PROFILE"

    let file: URL
    init(root: URL = WebSocketBridge.applicationSupportDirectoryURL) {
        file = root.appendingPathComponent("safari-profiles.json", isDirectory: false)
    }

    private static let limit = 64 * 1024

    /// Lowercase like a launch profile's name, so it is typed one way, and never
    /// something that reads as a handle or as the id Safari's default can have.
    static func name(_ value: String) throws -> String {
        let looksLikeHandle = value.first == "p" && value.dropFirst().first.map { $0.isASCII && $0.isNumber } == true
        guard (try? LaunchProfiles.name(value)) != nil, !looksLikeHandle, value != WebSocketBridge.defaultProfileID else {
            throw CLIError(description: "Use a Safari profile name of 1–48 lowercase ASCII letters, digits, - or _, "
                + "starting with a letter or digit. It cannot be \"default\" or look like a handle such as p0.")
        }
        return value
    }

    static func id(_ value: String) throws -> String {
        guard !value.isEmpty, BridgeHandshake.normalizedProfileID(value) == value else {
            throw CLIError(description: "\"\(value.prefix(80))\" is not a Safari profile id. Copy an id from the status tool's profiles list.")
        }
        return value
    }

    /// Ids to names. Empty when nothing has been named. A file that cannot be
    /// trusted is an error rather than an empty map: routing by name must refuse
    /// to guess.
    func load() throws -> [String: String] {
        let fd = open(file.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        guard fd >= 0 else {
            if errno == ENOENT { return [:] }
            throw unreadable
        }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == geteuid(),
              info.st_mode & 0o077 == 0, (1...Int64(Self.limit)).contains(info.st_size),
              let data = try? FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: Self.limit + 1),
              let names = try? JSONDecoder().decode([String: String].self, from: data),
              Set(names.values).count == names.count,
              names.allSatisfy({ (try? Self.id($0.key)) != nil && (try? Self.name($0.value)) != nil })
        else { throw unreadable }
        return names
    }

    private var unreadable: CLIError {
        CLIError(description: "Cannot read Safari profile names from \(file.path). It must be a valid file of yours with mode 0600.")
    }

    private func save(_ names: [String: String]) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(names)
        guard data.count <= Self.limit else { throw CLIError(description: "Too many Safari profile names.") }
        let directory = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.posixPermissions: 0o700])
        // Written beside the file and renamed over it, so a running server reads
        // the old names or the new ones and never half of either.
        let temporary = directory.appendingPathComponent(".safari-profiles.\(UUID().uuidString)", isDirectory: false)
        let fd = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { throw CLIError(description: "Could not save Safari profile names.") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            try handle.write(contentsOf: data)
            try handle.close()
            guard rename(temporary.path, file.path) == 0 else { throw CocoaError(.fileWriteUnknown) }
        } catch {
            unlink(temporary.path)
            throw CLIError(description: "Could not save Safari profile names.")
        }
    }

    func launchRestriction(in environment: [String: String]) throws -> String? {
        try environment[Self.restrictionVariable].map {
            try resolve($0.trimmingCharacters(in: .whitespaces))
        }
    }

    /// The id a caller means by a name, or by the id itself.
    func resolve(_ text: String) throws -> String {
        let names = try load()
        if let match = names.first(where: { $0.value == text }) { return match.key }
        if names[text] != nil || text == WebSocketBridge.defaultProfileID || UUID(uuidString: text) != nil { return text }
        let known = names.values.sorted().joined(separator: ", ")
        throw CLIError(description: "No Safari profile is named \"\(text.prefix(80))\". "
            + (known.isEmpty ? "None has been named yet. " : "Named profiles: \(known). ")
            + "Name one with: mcp-safari safari-profile alias ID NAME")
    }

    func run(_ command: Command) throws -> String {
        var names = try load()
        switch command {
        case .list:
            guard !names.isEmpty else { return "No named Safari profiles." }
            return names.sorted { $0.value < $1.value }.map { "\($0.value)\t\($0.key)" }.joined(separator: "\n")
        case let .alias(id, name):
            if let other = names.first(where: { $0.value == name && $0.key != id }) {
                throw CLIError(description: "\(name) already names \(other.key). Remove it first with: mcp-safari safari-profile remove \(name)")
            }
            names[id] = name
            try save(names)
            return "Safari profile \(id) is now \(name)."
        case let .remove(text):
            guard let id = names.first(where: { $0.value == text || $0.key == text })?.key else {
                throw CLIError(description: "No Safari profile is named \"\(text.prefix(80))\".")
            }
            names[id] = nil
            try save(names)
            return "Removed the name of Safari profile \(id)."
        }
    }
}
