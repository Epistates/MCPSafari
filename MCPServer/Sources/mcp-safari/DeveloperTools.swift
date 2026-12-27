import CryptoKit
import Foundation
import MCP

enum DeveloperTools {
    static let names: Set<String> = ["page_fixture", "site_storage", "download", "dev_probe"]

    // CSS test sizes compatible with the reference fixture names. The
    // measured result still reflects desktop Safari's window limits.
    static let deviceSizes = SafariMCPServer.viewportSizes.merging([
        "iphone-14": (390, 844), "iphone-14-pro-max": (430, 932), "iphone-16": (393, 852),
        "iphone-17": (402, 874), "iphone-17e": (390, 844), "iphone-air": (420, 912),
        "iphone-18-pro": (402, 874), "iphone-18-pro-max": (440, 956),
        "ipad": (820, 1180), "ipad-air-11": (820, 1180), "ipad-air-13": (1024, 1366),
        "ipad-pro": (1024, 1366), "ipad-pro-11": (834, 1210), "ipad-pro-13": (1032, 1376),
        "pixel-7": (412, 915), "galaxy-s24": (412, 915)
    ]) { original, _ in original }

    private static let mockMethods = ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]
    private static let mockTypes = ["application/json", "text/plain", "text/html"]
    private static let mockFields: [String: Value] = [
        "path": ["type": "string", "description": "Absolute same-origin path."],
        "body": ["type": "string", "description": "Mock response, JSON by default. Omit for HEAD or status 204, 205 or 304."],
        "pathMatch": ["type": "string", "enum": ["exact", "prefix", "template"],
                      "description": "Default exact with query. Prefix ends in /. Mock templates use /orders/:id."],
        "method": ["type": "string", "enum": .array(mockMethods.map(Value.string)),
                   "description": "Mock only, default GET. A write route blocks unmatched writes through the wrappers until reset or expiry."],
        "contentType": ["type": "string", "enum": .array(mockTypes.map(Value.string))],
        "status": ["type": "integer", "minimum": 200, "maximum": 599],
    ]

    static let definitions: [Tool] = [
        declaration("site_storage", "Manage explicitly approved test keys. Use only synthetic data. Import can partially apply on a browser error.",
                    ["area", "operation"], [
            "area": ["type": "string", "enum": ["local", "session", "cookie", "indexedDB", "state"]],
            "operation": ["type": "string", "enum": ["get", "set", "remove", "list", "export", "import", "clear", "verify"], "description": "Use area=state for origin-bound export, import or verify across approved test areas. Otherwise list names or get values for approved keys only. For IndexedDB list databases or get one record or a store sample."],
            "state": TestStorageState.schema,
            "allApproved": ["type":"boolean","description":"Set true with state export or cookie get to page across all matching launch grants, including namespaces. Use limit and offset. Excludes IndexedDB. Select one cookiePath (default /)."],
            "fixtureOrigin": ["type":"string", "description":"Dedicated loopback or locally approved HTTPS test launch only. Repeat the exact disposable origin to page, export, verify, merge or clear the entire local or session area."],
            "fixturePage": FixtureStorage.schema,
            "keys": ["type":"array", "items":["type":"string"], "maxItems":32, "description":"For export or confirmed clear. Select 1–32 approved local, session or synthetic cookie keys."],
            "values": ["type":"object", "additionalProperties":["type":"string"], "description":"For import only. Merge approved local, session or synthetic cookie keys."],
            "confirm": ["type":"boolean","description":"Required true for clear. Removes only approved keys in this area."],
            "prefix": ["type":"string","description":"Approved namespace such as demo: or cookie/demo- for list, get, export or confirmed clear. Omit key and keys."],
            "limit": ["type":"integer","minimum":1,"maximum":50,"description":"Read a page of an approved namespace (1–32) or IndexedDB store or database list (1–50)."],
            "offset": ["type":"integer","minimum":0,"maximum":1000000,"description":"Resume a read page using nextOffset. Changes between calls can shift entries."],
            "sameSite": ["type":"string","enum":["Strict","Lax","None"],"description":"Synthetic HTTPS cookie set or import. Defaults to Strict. None permits cross-site use subject to browser policy."],
            "cookiePath": ["type":"string","maxLength":256,"description":"Path for synthetic HTTPS cookies, including allApproved reads and mixed state export. State import and verify use the path inside state. Use the same path for set, get and remove on a matching page. Non-root paths have a separate namespace."],
            "expiresAt": ["type":["integer","string"],"description":"Synthetic HTTPS cookie set or import. Unix seconds or an HTTP date in GMT within the next 24 hours. Omit maxAge."],
            "maxAge": ["type":"integer","minimum":1,"maximum":86400,"description":"For cookie set or import. Lifetime in seconds, otherwise session."],
            "key": ["type": "string", "description": "Exact approved key. Use cookie/name for an HTTPS test cookie, idb/database/store/key for a read-only IndexedDB string."], "value": ["type": "string", "maxLength": 8192],
        ]),
        declaration("dev_probe", "Inspect a unique top-level element by exact HTML id. Return layout, overflow, computed styles and the app's data-test-state marker. Works without string evaluation.",
                    ["elementId"], [
            "elementId": ["type": "string", "maxLength": 128, "description": "HTML id without # (letters, digits, dot, underscore, colon or hyphen)."],
        ]),
        declaration("page_fixture", "Set one temporary QA override. Mock same-origin fetch and new async XHR. Delay and offline affect GET fetch. Never rely on page wrappers for isolation. Device requires a dedicated new window. Reset after testing.",
                    ["operation"], [
            "operation": ["type": "string", "enum": ["mock", "delay", "offline", "location", "device", "status", "reset"]],
            "routes": ["type": "array", "minItems": 1, "maxItems": 8,
                       "description": "Use instead of single mock fields. First matching route wins. Total response budget 32768 UTF-8 bytes.",
                       "items": ["type": "object", "properties": .object(mockFields), "required": ["path"], "additionalProperties": false]],
            "accuracy": ["type": "number", "description": "Geolocation accuracy in meters, 0–100000."],
            "profile": ["type": "string", "enum": ["slow-3g", "fast-3g", "4g"], "description": "For delay instead of delayMs."],
            "downloadKbps": ["type": "integer", "minimum": 1, "maximum": 1000000, "description": "Estimate transfer delay using Content-Length, capped at five seconds."],
            "device": ["type": "string", "enum": .array(deviceSizes.keys.sorted().map(Value.string))],
            "userAgent": ["type": "string", "description": "Optional JavaScript-only userAgent for the device fixture."],
            "viewportWidth": ["type": "integer"], "viewportHeight": ["type": "integer"],
            "delayMs": ["type": "integer", "minimum": 1, "maximum": 5000],
            "latitude": ["type": "number"], "longitude": ["type": "number"],
            "seconds": ["type": "integer", "minimum": 1, "maximum": 300, "description": "Lifetime, default 60"],
        ].merging(mockFields) { _, rule in rule }),
        declaration("download", "Save a same-origin GET of up to 4 MiB to a new file under the configured artifact root. Returns size and SHA-256. No redirects.",
                    ["path", "filename"], [
            "path": ["type": "string", "description": "Absolute path on the current origin beginning with /"],
            "filename": ["type": "string", "description": "New leaf filename ending in .bin, .txt, .json, .pdf or .png"],
            "sha256": ["type": "string", "description": "Expected lowercase SHA-256. A mismatch prevents publication."],
        ]),
    ]

    private static func declaration(_ name: String, _ description: String, _ keys: [String], _ fields: [String: Value]) -> Tool {
        var properties = fields
        properties["tabId"] = ["type": "string", "description": "Owned tab handle"]
        return Tool(name: name, description: description, inputSchema: [
            "type": "object", "properties": .object(properties), "required": .array((["tabId"] + keys).map(Value.string)),
            "additionalProperties": false,
        ], annotations: .init(readOnlyHint: false, destructiveHint: true))
    }

    static func validKey(_ key: String) -> Bool {
        !key.isEmpty && key.utf8.count <= 100 &&
            key.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || ".:_-".contains($0)) }
    }

    static func validStorageKey(_ key: String) -> Bool {
        storageArea(key) != nil
    }

    static func validStoragePrefix(_ prefix: String) -> Bool {
        guard prefix.utf8.count <= 106, prefix.allSatisfy(\.isASCII) else { return false }
        return prefix.wholeMatch(of: /[a-zA-Z0-9][a-zA-Z0-9._:-]{1,97}:/) != nil ||
            prefix.wholeMatch(of: /cookie\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,97}-/) != nil
    }

    // Normalize once per request boundary. Keep wire expiry numeric so an
    // older extension cannot interpret an unfamiliar date as a session write.
    static func cookieExpiry(_ args: [String:Value]) throws -> Int? {
        guard let text = args["expiresAt"]?.stringValue else {
            return try SafariMCPServer.optionalInt("expiresAt", in: args)
        }
        let invalid = Invalid("Use a GMT HTTP date such as Wed, 21 Oct 2015 07:28:00 GMT, with a future time within 24 hours.")
        guard text.utf8.count == 29 else { throw invalid }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        guard let date = formatter.date(from: text), formatter.string(from: date) == text else { throw invalid }
        return Int(date.timeIntervalSince1970)
    }

    static func validCookiePath(_ path: String) -> Bool {
        guard path.hasPrefix("/"), path.utf8.count <= 256, !path.contains("//") else { return false }
        return path.split(separator: "/").allSatisfy { segment in
            segment != "." && segment != ".." && segment.allSatisfy {
                $0.isASCII && ($0.isLetter || $0.isNumber || "._~-".contains($0))
            }
        }
    }

    static func databaseNames(_ keys: Set<String>) -> [String] {
        Set(keys.filter { storageArea($0) == "indexedDB" }.map { $0.components(separatedBy: "/")[1] }).sorted()
    }

    private static func storageArea(_ key: String) -> String? {
        let parts = key.components(separatedBy: "/")
        guard parts.allSatisfy(validKey) else { return nil }
        switch (parts.count, parts.first) {
        case (1, _): return "web"
        case (2, "cookie") where !parts[1].contains(":"): return "cookie"
        case (3, "idb"), (4, "idb"): return "indexedDB"
        default: return nil
        }
    }

    static func approvedKeys(_ allowed: Set<String>, area: Value?) -> [String] {
        switch area {
        case "indexedDB": return databaseNames(allowed)
        case "session", "local": return allowed.filter { storageArea($0) == "web" }.sorted()
        case "cookie": return allowed.filter { storageArea($0) == "cookie" }.sorted()
        default: return []
        }
    }

    static func webKeys(_ args: [String: Value]) throws -> [String] {
        let cookies = args["area"] == "cookie"
        guard cookies || args["area"] == "session" || args["area"] == "local", args["key"] == nil, args["value"] == nil else {
            throw Invalid("Export and import support local, session or synthetic cookie data. Omit key and value.")
        }
        let keys: [String]
        if args["operation"] == "export" || args["operation"] == "clear" {
            guard let requested = args["keys"]?.arrayValue, args["values"] == nil else {
                throw Invalid("Supply keys for export or selective clear")
            }
            keys = requested.map { $0.stringValue ?? "" }
        } else {
            guard let values = args["values"]?.objectValue, args["keys"] == nil,
                  values.values.allSatisfy({ ($0.stringValue?.utf8.count ?? Int.max) <= (cookies ? 1024 : 8192) }) else {
                throw Invalid("Use string values up to 1024 UTF-8 bytes for cookies or 8192 for Web Storage")
            }
            keys = values.keys.sorted()
        }
        guard (1...32).contains(keys.count), Set(keys).count == keys.count, keys.allSatisfy({ storageArea($0) == (cookies ? "cookie" : "web") }) else {
            throw Invalid("Specify 1 to 32 distinct approved keys in this area")
        }
        return keys
    }

    /// Construct the grant list here. MCP arguments never supply wire grants.
    static func approvedPage(_ args: [String:Value], policy: ClientPolicy?) throws -> [String:AnyCodable] {
        let allowed: Set<String> = ["tabId","operation","area","allApproved","limit","offset","cookiePath"]
        let limit = try SafariMCPServer.optionalInt("limit", in: args) ?? 32
        let offset = try SafariMCPServer.optionalInt("offset", in: args) ?? 0
        guard args["cookiePath"] == nil || args["cookiePath"]?.stringValue.map(validCookiePath) == true,
              args["allApproved"] == true, Set(args.keys).isSubset(of: allowed),
              let area = args["area"]?.stringValue,
              (area == "state" && args["operation"] == "export") || (area == "cookie" && args["operation"] == "get"),
              (1...32).contains(limit), (0...1_000_000).contains(offset) else {
            throw Invalid("Use allApproved=true only for state export or cookie get with optional cookiePath, limit and offset")
        }
        guard let policy else { return [:] } // Schema preflight only.
        let exact = policy.storageKeys.filter {
            storageArea($0) == "cookie" || (area == "state" && storageArea($0) == "web")
        }.sorted()
        let prefixes = policy.storagePrefixes.filter { area == "state" || $0.hasPrefix("cookie/") }.sorted()
        guard policy.fixtureOrigin == nil, !exact.isEmpty || !prefixes.isEmpty,
              args["cookiePath"] == nil || (exact + prefixes).contains(where: { $0.hasPrefix("cookie/") }),
              policy.origins?.first?.hasPrefix("https://") == true ||
                !(exact + prefixes).contains(where: { $0.hasPrefix("cookie/") }) else {
            throw Invalid("No applicable test grants or cookie access requires HTTPS")
        }
        return ["area":AnyCodable("approvedPage"), "store":AnyCodable(area), "keys":AnyCodable(exact),
                "prefixes":AnyCodable(prefixes), "limit":AnyCodable(limit), "offset":AnyCodable(offset)]
    }

    typealias Invalid = SafariMCPServer.ToolInputError
    static func validate(_ name: String, _ args: [String: Value]) throws {
        guard names.contains(name) else { throw Invalid("Unknown QA operation") }
        if name == "dev_probe" {
            guard args["elementId"]?.stringValue?.wholeMatch(of: /[A-Za-z0-9._:-]{1,128}/) != nil else {
                throw Invalid("Provide one HTML elementId of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens")
            }
            return
        }
        let operation = args["operation"]?.stringValue
        if name == "site_storage" {
            if args["allApproved"] != nil {
                _ = try approvedPage(args, policy:nil)
                return
            }
            if (args["cookiePath"] != nil && args["area"] != "state") || args["expiresAt"] != nil {
                guard args["area"] == "cookie", args["fixtureOrigin"] == nil, args["fixturePage"] == nil,
                      (["get","set","remove"].contains(operation) && args["key"]?.stringValue != nil) ||
                        (["export","import"].contains(operation) && args["prefix"] == nil) else {
                    throw Invalid("Cookie options require explicit cookie keys")
                }
                if let path = args["cookiePath"] {
                    guard let path = path.stringValue, validCookiePath(path) else {
                        throw Invalid("Use an absolute cookie path up to 256 ASCII characters without dot segments, empty segments, escapes or query")
                    }
                }
                if args["expiresAt"] != nil {
                    let now = Int(Date().timeIntervalSince1970)
                    guard ["set","import"].contains(operation), args["maxAge"] == nil,
                          let expiry = try cookieExpiry(args),
                          expiry > now, expiry <= now + 86400 else {
                        throw Invalid("Use expiresAt for cookie set or import with Unix seconds or a GMT HTTP date in the next 24 hours and no maxAge")
                    }
                }
            }
            if args["fixtureOrigin"] != nil || args["fixturePage"] != nil {
                _ = try FixtureStorage(args)
                return
            }
            let area = args["area"]?.stringValue
            if let sameSite = args["sameSite"] {
                guard area == "cookie", ["set","import"].contains(operation), ["Strict","Lax","None"].contains(sameSite.stringValue) else {
                    throw Invalid("sameSite requires cookie set or import and Strict, Lax or None")
                }
            }
            if area == "state" {
                _ = try TestStorageState(args)
                return
            }
            guard args["state"] == nil else { throw Invalid("Use state only with area=state") }
            if let age = args["maxAge"] {
                guard area == "cookie", ["set","import"].contains(operation), let n = age.intValue, (1...86400).contains(n)
                else { throw Invalid("maxAge requires cookie set or import and 1 to 86400 seconds") }
            }
            if operation == "clear" ? args["confirm"] != true : args["confirm"] != nil {
                throw Invalid("Supply confirm=true only for clear")
            }
            if args["limit"] != nil || args["offset"] != nil {
                let namespace = args["prefix"] != nil && operation != "clear"
                let database = area == "indexedDB" && (operation == "list" ||
                    (operation == "get" && args["key"]?.stringValue?.components(separatedBy: "/").count == 3))
                let limit = try SafariMCPServer.optionalInt("limit", in: args) ?? 1
                let offset = try SafariMCPServer.optionalInt("offset", in: args) ?? 0
                guard namespace || database, (1...(namespace ? 32 : 50)).contains(limit),
                      (0...1_000_000).contains(offset) else {
                    throw Invalid("Use limit and offset only for namespace or IndexedDB pages. Limit is 1 to 32 for namespaces or 1 to 50 for IndexedDB. Offset is 0 to 1000000.")
                }
            }
            if let prefix = args["prefix"] {
                guard let prefix = prefix.stringValue, validStoragePrefix(prefix),
                      prefix.hasPrefix("cookie/") ? area == "cookie" : (area == "local" || area == "session"),
                      ["list", "get", "export", "clear"].contains(operation),
                      ["key", "keys", "value", "values"].allSatisfy({ args[$0] == nil }) else {
                    throw Invalid("Use an approved area prefix alone for list, get, export or confirmed clear")
                }
                return
            }
            if operation == "export" || operation == "import" || (operation == "clear" && args["keys"] != nil) {
                _ = try webKeys(args)
                return
            }
            guard args["keys"] == nil, args["values"] == nil else { throw Invalid("Use keys for export or confirmed clear, values for import") }
            if operation == "list" || operation == "clear" || (operation == "get" && args["key"] == nil) {
                guard let area, ["local", "session", "cookie"].contains(area) || (area == "indexedDB" && operation == "list"),
                      args["key"] == nil, args["value"] == nil else {
                    throw Invalid("Omit key and value for list or clear. IndexedDB get needs an exact key.")
                }
                return
            }
            guard let operation, ["set", "get", "remove"].contains(operation),
                  let scope = storageArea(args["key"]?.stringValue ?? ""),
                  scope == "web" ? (area == "session" || area == "local") : scope == area,
                  scope != "indexedDB" || operation == "get",
                  scope != "cookie" || (args["value"]?.stringValue?.utf8.count ?? 0) <= 1024,
                  (operation == "set") == (args["value"]?.stringValue != nil),
                  (args["value"]?.stringValue?.utf8.count ?? 0) <= 8192 else {
                throw Invalid("Match the approved key to its area. IndexedDB is get only. Supply value only for set, up to 1024 UTF-8 bytes for cookies or 8192 for Web Storage")
            }
            return
        }
        if name == "page_fixture" {
            let extras = Set(args.filter { $0.value != .null }.keys).subtracting(["tabId", "operation"])
            switch operation {
            case "status", "reset":
                guard extras.isEmpty else { throw Invalid("status and reset accept no override fields") }
                return
            default: break
            }
            let seconds = try SafariMCPServer.optionalInt("seconds", in: args) ?? 60
            guard (1...300).contains(seconds) else { throw Invalid("Use a lifetime of 1 to 300 seconds") }
            switch operation {
            case "device":
                guard extras.isSubset(of: ["device", "seconds", "viewportWidth", "viewportHeight", "userAgent"]),
                      let device = args["device"]?.stringValue, deviceSizes[device] != nil,
                      extras.contains("viewportWidth") == extras.contains("viewportHeight") else {
                    throw Invalid("Supply a device preset and optionally both viewport dimensions")
                }
                for key in ["viewportWidth", "viewportHeight"] where extras.contains(key) {
                    guard let size = try SafariMCPServer.optionalInt(key, in: args), (1...10000).contains(size)
                    else { throw Invalid("Use dimensions from 1 to 10000 CSS pixels") }
                }
                if let ua = args["userAgent"]?.stringValue,
                   !(1...512).contains(ua.utf8.count) || !ua.utf8.allSatisfy({ (32...126).contains($0) }) {
                    throw Invalid("Use a printable ASCII user agent of 1 to 512 bytes")
                }
                return
            case "location":
                guard extras.isSubset(of: ["latitude", "longitude", "accuracy", "seconds"]),
                      (0...100000).contains(SafariMCPServer.numberValue(args["accuracy"]) ?? 10),
                      let lat = SafariMCPServer.numberValue(args["latitude"]), (-90...90).contains(lat),
                      let lon = SafariMCPServer.numberValue(args["longitude"]), (-180...180).contains(lon) else {
                    throw Invalid("Use a valid latitude and longitude")
                }
                return
            case "mock":
                if let routes = args["routes"]?.arrayValue {
                    guard extras.isSubset(of: ["routes", "seconds"]), (1...8).contains(routes.count) else {
                        throw Invalid("Provide one to eight routes without top-level mock fields")
                    }
                    var bytes = 0
                    for route in routes {
                        guard let fields = route.objectValue else { throw Invalid("Each route must be an object") }
                        bytes += try validateMock(fields)
                        guard bytes <= 32768 else { throw Invalid("Combined mock responses exceed 32768 bytes") }
                    }
                } else {
                    _ = try validateMock(args.filter { $0.key != "seconds" && extras.contains($0.key) })
                }
                return
            case "delay":
                guard extras.isSubset(of: ["path", "pathMatch", "seconds", "delayMs", "downloadKbps", "profile"]),
                      extras.contains("profile") != extras.contains("delayMs"),
                      (1...1000000).contains(try SafariMCPServer.optionalInt("downloadKbps", in: args) ?? 1),
                      (1...5000).contains(try SafariMCPServer.optionalInt("delayMs", in: args) ?? 1)
                else { throw Invalid("delay needs one preset profile or 1 to 5000 delayMs and optional downloadKbps") }
            case "offline":
                guard extras.isSubset(of: ["path", "pathMatch", "seconds"]) else { throw Invalid("offline takes path, pathMatch and seconds") }
            default: throw Invalid("Unknown override operation")
            }
            try validateMatch(args, allowTemplate: false)
        } else {
            _ = try destination(args)
            if let digest = args["sha256"]?.stringValue, digest.count != 64 || !digest.allSatisfy({ $0.isHexDigit && $0.isASCII && !$0.isUppercase }) {
                throw Invalid("sha256 must be 64 lowercase hexadecimal digits")
            }
        }
        try validatePath(args)
    }

    private static func validateMock(_ fields: [String: Value]) throws -> Int {
        guard fields.keys.allSatisfy(mockFields.keys.contains) else { throw Invalid("Unknown mock route field") }
        try validatePath(fields)
        try validateMatch(fields, allowTemplate: true)
        let method = try SafariMCPServer.optionalString("method", in: fields) ?? "GET"
        let type = try SafariMCPServer.optionalString("contentType", in: fields) ?? "application/json"
        let status = try SafariMCPServer.optionalInt("status", in: fields) ?? 200
        guard mockMethods.contains(method), mockTypes.contains(type), (200...599).contains(status) else {
            throw Invalid("Invalid mock method, content type or status")
        }
        let body = try SafariMCPServer.optionalString("body", in: fields)
        if method == "HEAD" || [204, 205, 304].contains(status) {
            guard body == nil else { throw Invalid("Omit body for HEAD or status 204, 205 or 304") }
            return 0
        }
        guard let body, body.utf8.count <= 32768,
              type != "application/json" || (try? JSONSerialization.jsonObject(with: Data(body.utf8), options: [.fragmentsAllowed])) != nil
        else { throw Invalid("Supply a valid mock response up to 32768 UTF-8 bytes") }
        return body.utf8.count
    }

    private static func validateMatch(_ args: [String: Value], allowTemplate: Bool) throws {
        let kind = try SafariMCPServer.optionalString("pathMatch", in: args) ?? "exact"
        guard kind != "exact" else { return }
        guard let path = args["path"]?.stringValue else { throw Invalid("Supply a path") }
        if kind == "prefix", path.hasSuffix("/"), !path.contains("?"), !path.contains("%"),
           !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) { return }
        if allowTemplate, kind == "template", path.utf8.count <= 512 {
            let parts = path.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
            let params = parts.filter { $0.hasPrefix(":") }
            if parts.count <= 32, parts.first?.hasPrefix(":") == false, (1...8).contains(params.count),
               Set(params).count == params.count, parts.allSatisfy({ segment in
                   if segment.hasPrefix(":") { return segment.wholeMatch(of: /:[A-Za-z][A-Za-z0-9_]{0,31}/) != nil }
                   return segment != "." && segment != ".." && segment.wholeMatch(of: /[A-Za-z0-9._~-]+/) != nil
               }) { return }
        }
        throw Invalid("Use an exact path, literal directory prefix ending in / or mock template like /orders/:id")
    }

    private static func validatePath(_ args: [String: Value]) throws {
        guard let path = args["path"]?.stringValue, path.hasPrefix("/"), !path.hasPrefix("//"),
              path.utf8.count <= 2048, !path.contains("\\"), !path.contains("#"),
              !path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else { throw Invalid("Use an absolute same-origin path without a fragment") }
    }

    static func parameters(_ name: String, _ args: [String: Value]) throws -> [String: AnyCodable] {
        try validate(name, args)
        var params: [String: AnyCodable] = [:]
        if name == "site_storage", args["allApproved"] != nil {
            guard let policy = ClientPolicy.current else { throw Invalid("Storage grants unavailable") }
            params = try approvedPage(args, policy:policy)
        } else if name == "site_storage", args["fixtureOrigin"] != nil {
            let fixture = try FixtureStorage(args)
            guard ClientPolicy.current?.fixtureOrigin == fixture.origin else { throw Invalid("Fixture origin is not enabled") }
            params = fixture.params
        } else if name == "site_storage", args["area"] == "state" {
            let state = try TestStorageState(args)
            guard let policy = ClientPolicy.current, state.allowed(by: policy) else {
                throw Invalid("State must match the configured origin and approved keys")
            }
            if let path = state.cookiePath {
                params["area"] = AnyCodable("scopedState")
                params["cookiePath"] = AnyCodable(path)
            }
            if let prefix = state.prefix { params["prefix"] = AnyCodable(prefix) }
            else if let body = state.body { params["state"] = AnyCodable(body) }
            else { params["keys"] = AnyCodable(state.keys.sorted()) }
        } else if name == "site_storage", let prefix = args["prefix"]?.stringValue {
            guard ClientPolicy.current?.storagePrefixes.contains(prefix) == true else {
                throw Invalid("No approved namespace for this request")
            }
            params["prefix"] = AnyCodable(prefix)
            if args["operation"] == "clear" { params["confirm"] = AnyCodable(true) }
        } else if name == "site_storage", args["operation"] == "export" || (args["operation"] == "clear" && args["keys"] != nil) {
            params["keys"] = AnyCodable(try webKeys(args))
            if args["operation"] == "clear" { params["confirm"] = AnyCodable(true) }
        }
        if name == "site_storage", let values = args["values"]?.objectValue {
            params["values"] = AnyCodable(values.compactMapValues(\.stringValue))
        }
        if name == "site_storage", args["fixtureOrigin"] == nil, args["allApproved"] == nil, args["key"] == nil, args["keys"] == nil, args["prefix"] == nil,
           ["list", "get", "clear"].contains(args["operation"]?.stringValue) {
            let grants = ClientPolicy.current?.storageKeys ?? []
            if args["area"] == "indexedDB", grants.contains("idb/catalog") {
                params["catalog"] = AnyCodable(true)
            } else {
                let keys = approvedKeys(grants, area: args["area"])
                guard !keys.isEmpty else { throw Invalid("No approved keys in this area") }
                params[args["area"] == "indexedDB" ? "databases" : "keys"] = AnyCodable(keys)
            }
            if args["operation"] == "clear" { params["confirm"] = AnyCodable(true) }
        }
        // Only these fields cross the bridge. In particular, never forward a
        // file destination, expected digest, batch metadata or launch policy.
        // Older listeners must refuse these options instead of writing a root session cookie.
        if name == "site_storage", params["area"] == nil, args["cookiePath"] != nil || args["expiresAt"] != nil ||
            (args["operation"] == "import" && (args["sameSite"] != nil || args["maxAge"] != nil)) {
            params["area"] = AnyCodable("cookieOptions")
        }
        if name == "site_storage", let expiry = try cookieExpiry(args) {
            params["expiresAt"] = AnyCodable(expiry)
        }
        let fields = name == "site_storage" ? ["area", "operation", "key", "value", "limit", "offset", "maxAge", "sameSite", "cookiePath"]
            : name == "dev_probe" ? ["elementId"]
            : name == "download" ? ["path"] : ["operation", "path", "body", "latitude", "longitude", "status", "delayMs", "seconds",
                "accuracy", "contentType", "profile", "downloadKbps", "method", "pathMatch", "device", "userAgent",
                "viewportWidth", "viewportHeight"]
        for key in fields where params[key] == nil {
            guard let value = args[key] else { continue }
            if let s = value.stringValue { params[key] = AnyCodable(s) }
            else if let n = SafariMCPServer.numberValue(value) { params[key] = AnyCodable(n) }
        }
        if name == "page_fixture", args["operation"] == "mock" {
            if let routes = args["routes"]?.arrayValue {
                params["routes"] = AnyCodable(routes.map { item in
                    AnyCodable((item.objectValue ?? [:]).compactMapValues { value -> AnyCodable? in
                        if let text = value.stringValue { return AnyCodable(text) }
                        if let number = SafariMCPServer.numberValue(value) { return AnyCodable(number) }
                        return nil
                    })
                })
            } else if params["method"] != nil || args["pathMatch"] == "template" {
                // Older extensions require a top-level path and would
                // silently treat a write rule as a GET. Make them refuse it.
                let route = params.filter { mockFields[$0.key] != nil }
                for key in route.keys { params.removeValue(forKey: key) }
                params["routes"] = AnyCodable([AnyCodable(route)])
            }
        }
        if name == "page_fixture", args["operation"] == "device", params["viewportWidth"] == nil,
           let device = args["device"]?.stringValue, let size = deviceSizes[device] {
            params["viewportWidth"] = AnyCodable(size.width)
            params["viewportHeight"] = AnyCodable(size.height)
        }
        applyDeadline(args, to: &params)
        return params
    }

    static func applyDeadline(_ args: [String: Value], to params: inout [String: AnyCodable]) {
        if let deadline = SafariMCPServer.numberValue(args["_batchDeadline"]) {
            let remaining = max(0, deadline - ProcessInfo.processInfo.systemUptime)
            params["qaDeadlineMs"] = AnyCodable((Date().timeIntervalSince1970 + remaining) * 1000)
        }
    }

    private static func destination(_ args: [String: Value]) throws -> URL {
        guard let root = ClientPolicy.current?.artifactRoot, let file = args["filename"]?.stringValue,
              validKey(file), !file.hasPrefix("."), !file.contains(":"),
              ["txt", "bin", "json", "png", "pdf"].contains((file as NSString).pathExtension) else {
            throw Invalid("Use a simple artifact filename ending in .txt, .bin, .json, .png or .pdf")
        }
        let url = URL(fileURLWithPath: root, isDirectory: true).appendingPathComponent(file)
        var info = stat()
        guard lstat(url.path, &info) != 0, errno == ENOENT else { throw Invalid("Download destination must be new") }
        return url
    }

    static func save(_ payload: AnyCodable?, _ args: [String: Value]) throws -> CallTool.Result {
        let result = SafariMCPServer.structuredPayload(payload).objectValue
        guard let encoded = result?["base64"]?.stringValue, encoded.utf8.count <= 5_592_408,
              let data = Data(base64Encoded: encoded), data.count <= 4_194_304,
              data.count == result?["bytes"]?.intValue, data.base64EncodedString() == encoded else {
            throw ToolFailure(code: "download_invalid", message: "Incomplete download", retryable: false, recoveryAction: "inspect_error")
        }
        let digest = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
        if let expected = args["sha256"]?.stringValue, expected != digest {
            throw ToolFailure(code: "digest_mismatch", message: "Download discarded before publication", retryable: false, recoveryAction: "inspect_error")
        }
        try Task.checkCancellation()
        let url = try destination(args)
        try SafariMCPServer.writeAtomically(data, to: url, mode: 0o600, exclusive: true, protectedRoots: ProtectedPaths.defaultRoots)
        let receipt: Value = ["filename": .string(url.lastPathComponent), "bytes": .int(data.count), "sha256": .string(digest)]
        return CallTool.Result(content: [SafariMCPServer.textContent("Saved \(url.lastPathComponent) (\(data.count) bytes, SHA-256 \(digest))")],
                               structuredContent: .object(["result": receipt]))
    }
}
