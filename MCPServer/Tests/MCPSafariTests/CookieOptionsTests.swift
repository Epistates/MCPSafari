import Foundation
import MCP
import Testing
@testable import MCPSafari

extension StorageGrantTests {
    @Test func cookieOptionsRequireAnUpgradedExtensionAndAnHTTPSGrant() throws {
        let grant = try policy("cookie/theme")
        let set: Args = ["area":"cookie", "key":"cookie/theme", "operation":"set", "value":"blue"]
        #expect(try wire(set, using: grant) == .object(set))
        let expiry = Value.int(Int(Date().timeIntervalSince1970) + 3600)
        for options: Args in [
            ["cookiePath":"/cart"], ["expiresAt":expiry], ["cookiePath":"/cart/", "expiresAt":expiry],
            ["cookiePath":"/", "maxAge":120, "sameSite":"Lax"],
        ] {
            let args = set.merging(options) { $1 }
            let expected = args.merging(["area":"cookieOptions"]) { $1 }
            #expect(try wire(args, using: grant) == .object(expected))
            #expect(throws: ToolFailure.self) { try wire(args, using: policy("cookie/other")) }
            #expect(throws: ToolFailure.self) { try wire(args, using: policy("cookie/theme", origin:"http://qa.example")) }
        }
        for operation: Value in ["get", "remove"] {
            let args: Args = ["area":"cookie", "operation":operation, "key":"cookie/theme", "cookiePath":"/cart"]
            #expect(try wire(args, using: grant) == .object(args.merging(["area":"cookieOptions"]) { $1 }))
        }
    }

    @Test func cookieOptionsRejectAmbiguousPathsAndMixedScopes() throws {
        let now = Int(Date().timeIntervalSince1970)
        let set: Args = ["area":"cookie", "key":"cookie/theme", "operation":"set", "value":"blue"]
        for path in ["", "cart", "//", "/a//b", "/a/../b", "/.", "/%2f", "/a;b", "/a#b", "/a?b", "/a\n",
                     "/" + String(repeating: "a", count: 256)] {
            let args = set.merging(["cookiePath":.string(path)]) { $1 }
            #expect(throws: Invalid.self) { try DeveloperTools.validate("site_storage", args) }
        }
        for options: Args in [
            ["expiresAt":.int(now)], ["expiresAt":.int(now + 90000)], ["expiresAt":"tomorrow"],
            ["expiresAt":.int(now + 600), "maxAge":60], ["cookiePath":"/", "operation":"list"],
            ["cookiePath":"/", "area":"local"], ["cookiePath":"/", "fixtureOrigin":"https://qa.example"],
            ["expiresAt":.int(now + 600), "fixtureOrigin":"https://qa.example"],
        ] {
            let args = set.merging(options) { $1 }
            #expect(throws: Invalid.self) { try DeveloperTools.validate("site_storage", args) }
        }
    }
}

extension StorageGrantTests {
    @Test func httpExpiryNormalizesToUnixSecondsAndRejectsInvalidDates() throws {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier:"en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT:0)
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss 'GMT'"
        let expiry = Int(Date().timeIntervalSince1970) + 600
        let date = formatter.string(from: Date(timeIntervalSince1970:Double(expiry)))
        let args: Args = ["area":"cookie","operation":"set","key":"cookie/theme","value":"blue","expiresAt":.string(date)]
        let request = try wire(args, using:policy("cookie/theme")).objectValue
        #expect(request?["expiresAt"] == .int(expiry))
        #expect(request?["area"] == "cookieOptions")
        for invalid in ["Sun, 31 Feb 2030 12:00:00 GMT","Tue, 21 Oct 2015 07:28:00 GMT", date + " ", date.dropLast(3) + "PST"] {
            #expect(throws: Invalid.self) { try DeveloperTools.cookieExpiry(["expiresAt":.string(invalid)]) }
        }
    }
}
