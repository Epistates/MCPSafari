import Foundation
import MCP

/// Explicit whole-area access for a disposable test site. A distinct
/// wire area ensures extensions without this mode cannot run a scoped operation.
struct FixtureStorage {
    typealias Invalid = SafariMCPServer.ToolInputError
    static let schema: Value = [
        "type":"object", "required":["origin","area","entries"], "additionalProperties":false,
        "description":"Use the fixturePage from a disposable Web Storage export to import or verify that page.",
        "properties":[
            "origin":["type":"string"], "area":["type":"string","enum":["local","session"]],
            "entries":["type":"array","maxItems":32,"items":[
                "type":"object","required":["key","value"],"additionalProperties":false,
                "properties":["key":["type":"string"],"value":["type":"string"]]
            ]]
        ]
    ]
    static func validOrigin(_ origin: String) -> Bool {
        guard let url = URL(string: origin), let port = url.port, (49152...65535).contains(port),
              let scheme = url.scheme, ["http","https"].contains(scheme) else { return false }
        return origin == "\(scheme)://127.0.0.1:\(port)"
    }

    // Only canonical HTTPS DNS origins may be displayed in the consent alert.
    // Never derive the displayed site from page content or a client-supplied URL.
    static func confirmedOrigin(_ site: String) -> Bool {
        guard site.utf8.count <= 253, site.utf8.allSatisfy({ $0 < 128 }),
              let url = URL(string: site), url.scheme == "https", let host = url.host,
              site == "https://" + host + (url.port.map { ":" + String($0) } ?? ""),
              host == host.lowercased(), url.port != 443, (1...65535).contains(url.port ?? 443) else { return false }
        let labels = host.components(separatedBy: ".")
        return labels.count >= 2 && labels.last?.first?.isLetter == true && labels.allSatisfy {
            (1...63).contains($0.utf8.count) && !$0.hasPrefix("-") && !$0.hasSuffix("-") &&
            $0.allSatisfy { $0.isLetter || $0.isNumber || $0 == "-" }
        }
    }

    let origin: String
    let params: [String: AnyCodable]

    init(_ args: [String: Value]) throws {
        guard let site = args["fixtureOrigin"]?.stringValue, Self.validOrigin(site) || Self.confirmedOrigin(site),
              let area = args["area"]?.stringValue, ["local","session"].contains(area),
              let op = args["operation"]?.stringValue else {
            throw Invalid("Use local or session with the configured disposable fixtureOrigin")
        }
        origin = site
        var wire = ["area":AnyCodable("fixture"), "store":AnyCodable(area),
                    "fixtureOrigin":AnyCodable(site), "operation":AnyCodable(op)]
        var allowed: Set<String> = ["area","fixtureOrigin","operation","tabId","_batchDeadline"]
        switch op {
        case "set", "remove":
            guard let key = args["key"]?.stringValue, key.utf8.count <= 1024 else {
                throw Invalid("Supply one exact fixture key up to 1024 bytes")
            }
            allowed.insert("key")
            wire["key"] = AnyCodable(key)
            if op == "set" {
                guard let value = args["value"]?.stringValue, value.utf8.count <= 8192 else {
                    throw Invalid("Supply a string value up to 8192 UTF-8 bytes")
                }
                allowed.insert("value")
                wire["value"] = AnyCodable(value)
            }
        case "clear":
            guard args["confirm"] == true else { throw Invalid("Clearing the entire fixture area requires confirm=true") }
            allowed.insert("confirm")
            wire["confirm"] = AnyCodable(true)
        case "get", "list", "export":
            if op == "get", let key = args["key"]?.stringValue {
                guard key.utf8.count <= 1024 else { throw Invalid("Fixture keys must fit in 1024 bytes") }
                allowed.insert("key")
                wire["key"] = AnyCodable(key)
            } else {
                let limit = try SafariMCPServer.optionalInt("limit", in: args) ?? 32
                let offset = try SafariMCPServer.optionalInt("offset", in: args) ?? 0
                guard (1...32).contains(limit), (0...4096).contains(offset) else {
                    throw Invalid("Fixture pages require limit 1–32 and offset 0–4096")
                }
                allowed.formUnion(["limit","offset"])
                wire["limit"] = AnyCodable(limit)
                wire["offset"] = AnyCodable(offset)
            }
        case "import", "verify":
            allowed.insert("fixturePage")
            guard let page = args["fixturePage"]?.objectValue, page.count == 3,
                  page["origin"] == .string(site), page["area"] == .string(area),
                  let entries = page["entries"]?.arrayValue, (1...32).contains(entries.count) else {
                throw Invalid("Pass one nonempty fixturePage from this exact origin and area")
            }
            // JS storage compares exact keys. Swift String equality folds canonical equivalents.
            var names = Set<Data>()
            let items = try entries.map { entry -> AnyCodable in
                guard let pair = entry.objectValue, pair.count == 2,
                      let key = pair["key"]?.stringValue, key.utf8.count <= 1024,
                      let value = pair["value"]?.stringValue, value.utf8.count <= 8192,
                      names.insert(Data(key.utf8)).inserted else {
                    throw Invalid("Fixture entries require distinct keys up to 1024 bytes and values up to 8192 bytes")
                }
                return AnyCodable(["key":key,"value":value])
            }
            wire["fixturePage"] = AnyCodable(["origin":AnyCodable(site),"area":AnyCodable(area),"entries":AnyCodable(items)])
        default: throw Invalid("Use list, get, set, remove, export, import, verify or confirmed clear on a disposable fixture")
        }
        guard Set(args.keys).isSubset(of: allowed) else { throw Invalid("Unexpected fixture storage arguments") }
        params = wire
    }
}
