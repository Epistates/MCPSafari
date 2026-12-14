import MCP

/// One origin-bound snapshot of the launcher's synthetic test data. The
/// schema deliberately has no IndexedDB records or browser session cookies.
struct TestStorageState {
    static let schema: Value = [
        "type":"object", "required":["origin","local","session","cookie"], "additionalProperties":false,
        "description":"For state import or verify, pass the export result's state object. Imports merge present entries and leave missing keys untouched.",
        "properties":[
            "origin":["type":"string"],
            "cookiePath":["type":"string","maxLength":256],
            "local":["type":"object","additionalProperties":["type":"string"]],
            "session":["type":"object","additionalProperties":["type":"string"]],
            "cookie":["type":"object","additionalProperties":["type":"string"]]
        ]
    ]

    let cookiePath: String?
    let prefix: String?
    let keys: Set<String>
    let origin: String?
    let body: [String: AnyCodable]?

    init(_ args: [String: Value]) throws {
        typealias Invalid = SafariMCPServer.ToolInputError
        let exporting = args["operation"] == "export"
        let path = exporting ? args["cookiePath"] : args["state"]?.objectValue?["cookiePath"]
        guard exporting || args["cookiePath"] == nil,
              path == nil || path?.stringValue.map(DeveloperTools.validCookiePath) == true else {
            throw Invalid("Provide a valid cookiePath on export. Import and verify use the exported state path.")
        }
        cookiePath = path?.stringValue
        prefix = args["prefix"]?.stringValue
        if let prefix {
            let limit = try SafariMCPServer.optionalInt("limit", in: args) ?? 32
            let offset = try SafariMCPServer.optionalInt("offset", in: args) ?? 0
            guard args["area"] == "state", args["operation"] == "export",
                  DeveloperTools.validStoragePrefix(prefix), cookiePath == nil || prefix.hasPrefix("cookie/"), (1...32).contains(limit), (0...1_000_000).contains(offset),
                  ["key","keys","state","value","values","maxAge","sameSite","confirm"].allSatisfy({ args[$0] == nil }) else {
                throw Invalid("Export a single approved namespace with limit 1–32 and offset 0–1000000")
            }
            keys = []
            origin = nil
            body = nil
            return
        }
        guard args["area"] == "state",
              ["key","value","values","maxAge","sameSite","limit","offset","prefix","confirm"].allSatisfy({ args[$0] == nil }) else {
            throw Invalid("For area=state supply only keys for export or state for import and verify")
        }
        if args["operation"] == "export" {
            guard args["state"] == nil, let selected = args["keys"]?.arrayValue, (1...32).contains(selected.count) else {
                throw Invalid("Specify 1 to 32 approved local, session or synthetic cookie keys")
            }
            let names = Set(selected.compactMap(\.stringValue))
            guard names.count == selected.count, cookiePath == nil || names.contains(where: { $0.hasPrefix("cookie/") }), names.allSatisfy({
                DeveloperTools.validKey($0) || ($0.hasPrefix("cookie/") && DeveloperTools.validStorageKey($0))
            }) else { throw Invalid("Use distinct approved keys. State excludes IndexedDB.") }
            keys = names
            origin = nil
            body = nil
            return
        }
        guard args["operation"] == "import" || args["operation"] == "verify", args["keys"] == nil,
              let state = args["state"]?.objectValue, state.count == (cookiePath == nil ? 4 : 5),
              let source = state["origin"]?.stringValue, !source.isEmpty else {
            throw Invalid("Supply the exported state object for import or verify")
        }
        var names = Set<String>()
        var payload: [String:AnyCodable] = ["origin": AnyCodable(source)]
        for area in ["local","session","cookie"] {
            guard let values = state[area]?.objectValue, values.count <= 32 else {
                throw Invalid("State needs local, session and cookie maps with at most 32 entries each")
            }
            if !values.isEmpty {
                names.formUnion(try DeveloperTools.webKeys(["area":.string(area), "operation":"import", "values":.object(values)]))
            }
            payload[area] = AnyCodable(values.compactMapValues(\.stringValue))
        }
        guard (1...32).contains(names.count) else { throw Invalid("Use 1 to 32 distinct approved keys across the state") }
        keys = names
        origin = source
        body = payload
    }

    func allowed(by policy: ClientPolicy) -> Bool {
        guard let site = policy.origins?.first, origin == nil || origin == site,
              site.hasPrefix("https://") || (cookiePath == nil && !keys.contains(where: { $0.hasPrefix("cookie/") })) else { return false }
        if let prefix {
            return policy.storagePrefixes.contains(prefix) && (!prefix.hasPrefix("cookie/") || site.hasPrefix("https://"))
        }
        return keys.allSatisfy(policy.allowsStorageKey)
    }
}
