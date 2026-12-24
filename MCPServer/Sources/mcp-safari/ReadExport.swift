import Darwin
import Foundation
import MCP

extension SafariMCPServer {
    /// Only the launcher chooses the directory. Never interpret page data as a path.
    static func exportRead(_ response: BridgeResponse, key: String, root: String, plain: Bool) throws -> CallTool.Result {
        guard let value = response.data else { throw ToolInputError("Missing read result") }
        let bytes: Data
        if plain, let text = value.stringValue {
            bytes = Data(text.utf8)
        } else {
            bytes = try JSONEncoder().encode(structuredPayload(value))
        }
        let name = "mcpsafari-\(key)-\(UUID().uuidString)." + (plain ? "txt" : "json")
        let directory = open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard directory >= 0 else { throw ToolInputError("Cannot open artifact directory") }
        defer { close(directory) }
        try ClientPolicy.checkDescriptor(directory, under: root, allowDirectory: true)
        let fd = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw ToolInputError("Cannot create private export") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        do {
            try ClientPolicy.checkDescriptor(fd, under: root)
            try file.write(contentsOf: bytes)
            try file.close()
        } catch {
            unlinkat(directory, name, 0)
            throw ToolInputError("Cannot save private export")
        }
        let path = root + "/" + name
        let receipt: Value = ["filePath": .string(path), "byteCount": .int(bytes.count),
                              "mimeType": .string(plain ? "text/plain" : "application/json")]
        return CallTool.Result(content: [textContent("Saved \(bytes.count) bytes to \(path)")],
                               structuredContent: .object([key: receipt]))
    }
}
