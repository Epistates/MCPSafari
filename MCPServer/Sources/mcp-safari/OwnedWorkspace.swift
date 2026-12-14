import CryptoKit
import Darwin
import Foundation

/// An optional supervisor-chosen identity for owned tabs within one Safari
/// session. Reuse only the tab lease, never selection, receipts or cursors.
final class OwnedWorkspace: Sendable {
    let identity: String
    private let descriptor: Int32

    init(id: String, root: URL = WebSocketBridge.applicationSupportDirectoryURL) throws {
        guard let uuid = UUID(uuidString: id), uuid.uuidString != "00000000-0000-0000-0000-000000000000" else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_WORKSPACE requires a unique launcher-generated UUID")
        }
        func digest(_ value: String) -> String {
            SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
        }
        identity = digest("MCPSafari workspace v1 " + uuid.uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = root.appendingPathComponent("workspace-" + digest(identity) + ".lock")
        let fd = open(file.path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0o600)
        var info = stat()
        guard fd >= 0, fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0, info.st_uid == geteuid(), info.st_nlink == 1,
              flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            if fd >= 0 { close(fd) }
            throw SafariMCPServer.ToolInputError("Workspace busy or unavailable. Stop its previous server before resuming.")
        }
        descriptor = fd
    }

    deinit { close(descriptor) }
}
