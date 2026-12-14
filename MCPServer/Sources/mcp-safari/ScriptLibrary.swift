import Darwin
import Foundation
import MCP

/// Freeze named sources at launch. Optional directory reads are single-leaf
/// requests, frozen during preflight so a batch never reopens the file.
struct ScriptLibrary: Sendable {
    private let sources: [String: String]

    private let root: String?

    init(_ setting: String?, allowed: Bool, root: String? = nil) throws {
        guard root == nil || allowed else { throw Self.invalid }
        self.root = root
        guard let setting else { sources = [:]; return }
        guard allowed, let paths = try? JSONDecoder().decode([String:String].self, from: Data(setting.utf8)),
              (1...16).contains(paths.count) else {
            throw SafariMCPServer.ToolInputError("MCP_SAFARI_SCRIPTS requires javascript_tool and a JSON object of 1 to 16 script names and absolute .js paths")
        }
        var library = [String:String]()
        for (name, path) in paths {
            guard DeveloperTools.validKey(name), path.hasPrefix("/"), path.hasSuffix(".js"),
                  ProtectedPaths.canonicalPath(path).hasSuffix(".js") else { throw Self.invalid }
            do {
                let files = try FileAttachmentLoader.open(paths: [path], mimeTypeOverride: "text/javascript", root: nil)
                defer { FileAttachmentLoader.close(files) }
                guard let file = files.first, (1...262144).contains(file.size) else { throw Self.invalid }
                var info = stat()
                guard fstat(file.descriptor, &info) == 0, info.st_nlink == 1 else { throw Self.invalid }
                let data = try FileAttachmentLoader.chunk(of: file, at: 0)
                try FileAttachmentLoader.confirmUnchanged(file)
                guard let source = String(data: data, encoding: .utf8) else { throw Self.invalid }
                library[name] = source
            } catch { throw Self.invalid }
        }
        sources = library
    }

    private static var invalid: SafariMCPServer.ToolInputError {
        .init("Each approved script must have a simple name and a readable single-link UTF-8 .js file of 1 to 262144 bytes")
    }

    func resolve(_ call: CallTool.Parameters) throws -> CallTool.Parameters {
        var args = call.arguments ?? [:]
        if let value = args.removeValue(forKey: "filePath") {
            guard args["code"] == nil, args["script"] == nil, let name = value.stringValue,
                  let root, DeveloperTools.validKey(name), !name.hasPrefix("."), !name.contains(":"),
                  name.hasSuffix(".js") else { throw Self.invalid }
            let path = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent(name).path
            do {
                let files = try FileAttachmentLoader.open(paths: [path], mimeTypeOverride: "text/javascript", root: root)
                defer { FileAttachmentLoader.close(files) }
                guard let file = files.first, (1...262144).contains(file.size) else { throw Self.invalid }
                var info = stat(), viaName = stat()
                guard lstat(path, &viaName) == 0, viaName.st_mode & S_IFMT == S_IFREG,
                      fstat(file.descriptor, &info) == 0, info.st_ino == viaName.st_ino,
                      info.st_dev == viaName.st_dev else { throw Self.invalid }
                let data = try FileAttachmentLoader.chunk(of: file, at: 0)
                try FileAttachmentLoader.confirmUnchanged(file)
                guard let source = String(data: data, encoding: .utf8) else { throw Self.invalid }
                args["code"] = .string(source)
            } catch { throw Self.invalid }
            return .init(name: call.name, arguments: args, meta: call._meta)
        }
        guard let script = args.removeValue(forKey: "script") else { return call }
        guard args["code"] == nil, let key = script.stringValue, let code = sources[key] else {
            throw SafariMCPServer.ToolInputError("Use code or one approved script name from tools/list")
        }
        args["code"] = .string(code)
        return .init(name: call.name, arguments: args, meta: call._meta)
    }

    func definition(_ original: Tool) -> Tool {
        guard root != nil || !sources.isEmpty, var schema = original.inputSchema.objectValue,
              var fields = schema["properties"]?.objectValue else { return original }
        var choices: [Value] = [["required":["code"]]]
        if !sources.isEmpty {
            fields["script"] = ["type":"string", "enum": .array(sources.keys.sorted().map(Value.string)),
                                "description":"Approved script loaded by the server at startup. Omit code."]
            choices.append(["required":["script"]])
        }
        if root != nil {
            fields["filePath"] = ["type":"string", "description":"One .js filename under the launcher-approved script directory. Omit code and script."]
            choices.append(["required":["filePath"]])
        }
        schema.removeValue(forKey: "required")
        schema["oneOf"] = .array(choices)
        schema["properties"] = .object(fields)
        return Tool(name: original.name, description: original.description, inputSchema: .object(schema),
                    annotations: original.annotations)
    }
}
