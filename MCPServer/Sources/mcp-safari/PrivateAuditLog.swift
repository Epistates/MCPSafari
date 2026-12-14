import Darwin
import Foundation

/// The only data accepted by the file sink. Unknown RPC names, arguments,
/// client names, addresses, error text and page content never become fields.
struct AuditEntry: Encodable, Sendable {
    enum Outcome: String, Encodable, Sendable { case refused, cancelled, failure, success }
    let v = 1
    let unixMilliseconds = Int64(Date().timeIntervalSince1970 * 1000)
    let run: UUID
    let action: UUID
    let mode: String
    let tool: String
    let outcome: Outcome
    let ms: Int

    init(run: UUID, action: UUID, mode: ClientPolicy.Mode, name: String,
         apple: Bool, outcome: Outcome, ms: Int) {
        self.run = run
        self.action = action
        self.mode = mode.rawValue
        self.tool = SafariMCPServer.declaresTool(name) ? name : (apple ? "apple" : "unknown")
        self.outcome = outcome
        self.ms = ms
    }
}

/// One owner-only directory shared by cooperating MCPSafari runs. Every
/// rotation and append is relative to the verified directory descriptor.
struct PrivateAuditLog: Sendable {
    private static let files = ["mcpsafari.jsonl", "mcpsafari.1.jsonl", "mcpsafari.2.jsonl", "mcpsafari.3.jsonl"]
    private enum Failure: Error { case unsafe, unavailable }
    let directory: String
    private let device: dev_t
    private let inode: ino_t
    private let byteLimit: Int

    init(path: String, byteLimit: Int = 1_048_576) throws {
        guard path.hasPrefix("/"), !path.utf8.contains(0) else { throw Failure.unsafe }
        var path = path
        while path.count > 1 && path.last == "/" { path.removeLast() }
        let resolved = ProtectedPaths.canonicalPath(path)
        var info = stat()
        guard resolved != "/",
              !ProtectedPaths.isProtected(resolved),
              lstat(path, &info) == 0, Self.privateDirectory(info) else { throw Failure.unsafe }
        directory = resolved
        device = info.st_dev
        inode = info.st_ino
        self.byteLimit = byteLimit
        try withDirectory { fd in
            let names = try FileManager.default.contentsOfDirectory(atPath: resolved)
            guard Set(names).isSubset(of: Self.files) else { throw Failure.unsafe }
            for name in Self.files { _ = try existing(fd, name) }
        }
    }

    func append(_ entry: AuditEntry) throws {
        var line = try JSONEncoder().encode(entry)
        line.append(0x0a)
        guard line.count <= byteLimit else { throw Failure.unavailable }
        try withDirectory { fd in
            let files = Self.files
            if let active = try existing(fd, files[0]), active.st_size > byteLimit - line.count {
                for name in files.dropFirst() { _ = try existing(fd, name) }
                for index in (1..<files.count).reversed() {
                    if renameat(fd, files[index - 1], fd, files[index]) != 0 && errno != ENOENT {
                        throw Failure.unavailable
                    }
                }
            }
            let file = openat(fd, files[0], O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0o600)
            guard file >= 0 else { throw Failure.unavailable }
            defer { close(file) }
            var info = stat()
            guard fstat(file, &info) == 0, Self.privateFile(info),
                  info.st_size <= byteLimit - line.count else { throw Failure.unsafe }
            try line.withUnsafeBytes { data in
                var offset = 0
                while offset < data.count {
                    let written = Darwin.write(file, data.baseAddress! + offset, data.count - offset)
                    if written < 0, errno == EINTR { continue }
                    guard written > 0 else { throw Failure.unavailable }
                    offset += written
                }
            }
        }
    }

    private func withDirectory(_ body: (Int32) throws -> Void) throws {
        let fd = Darwin.open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw Failure.unavailable }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, Self.privateDirectory(info),
              info.st_dev == device, info.st_ino == inode else { throw Failure.unsafe }
        // Another host may be rotating. Keep a stalled peer from blocking MCP.
        let end = ContinuousClock.now.advanced(by: .milliseconds(100))
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            guard errno == EWOULDBLOCK || errno == EINTR, ContinuousClock.now < end else { throw Failure.unavailable }
            usleep(1_000)
        }
        defer { flock(fd, LOCK_UN) }
        try body(fd)
    }

    private func existing(_ fd: Int32, _ name: String) throws -> stat? {
        var info = stat()
        if fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) != 0 {
            if errno == ENOENT { return nil }
            throw Failure.unavailable
        }
        guard Self.privateFile(info), info.st_size <= byteLimit else { throw Failure.unsafe }
        return info
    }

    private static func privateDirectory(_ info: stat) -> Bool {
        info.st_uid == geteuid() && info.st_mode & S_IFMT == S_IFDIR && info.st_mode & 0o7777 == 0o700
    }

    private static func privateFile(_ info: stat) -> Bool {
        info.st_uid == geteuid() && info.st_nlink == 1 && info.st_mode & S_IFMT == S_IFREG
            && info.st_mode & 0o7777 == 0o600
    }
}
