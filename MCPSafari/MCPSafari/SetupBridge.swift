import Cocoa
import Darwin
import WebKit

/// Only the bundled page can edit the app's presets or copy a preview.
/// The server retains its own profile store and validates every launch.
final class SetupBridge: NSObject, WKScriptMessageHandlerWithReply {
    private let key = "clientSetups.v1"
    private static let quarantineUserApprovedMask: UInt32 = 0x0040

    static func bundled(_ message: WKScriptMessage) -> Bool {
        guard message.frameInfo.isMainFrame, let url = message.frameInfo.request.url,
              let page = Bundle.main.url(forResource: "Main", withExtension: "html") else { return false }
        return url.standardizedFileURL == page.standardizedFileURL
    }

    private static func quarantineAttribute(at url: URL) -> String? {
        let path = url.path
        let size = getxattr(path, "com.apple.quarantine", nil, 0, 0, 0)
        guard size > 0 else { return nil }
        var buffer = [UInt8](repeating: 0, count: size)
        let read = getxattr(path, "com.apple.quarantine", &buffer, size, 0, 0)
        guard read > 0 else { return nil }
        return String(decoding: buffer.prefix(read), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func unapprovedQuarantineFlags(for bundleURL: URL) -> String? {
        let extensionURL = bundleURL
            .appendingPathComponent("Contents/PlugIns")
            .appendingPathComponent("MCPSafari Extension.appex")
        for url in [bundleURL, extensionURL] {
            guard let raw = quarantineAttribute(at: url),
                  let firstField = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false).first,
                  !firstField.isEmpty,
                  let flags = UInt32(firstField, radix: 16),
                  flags != 0,
                  (flags & quarantineUserApprovedMask) == 0
            else { continue }
            return String(firstField)
        }
        return nil
    }

    private static func installDiagnostics() -> [String: Any] {
        let bundleURL = Bundle.main.bundleURL.standardizedFileURL
        let appPath = bundleURL.path
        let inApplications = appPath.hasPrefix("/Applications/")
        let quarantineFlags = unapprovedQuarantineFlags(for: bundleURL) ?? ""
        return [
            "appPath": appPath,
            "inApplications": inApplications,
            "quarantineFlags": quarantineFlags,
        ]
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor (Any?, String?) -> Void) {
        guard Self.bundled(message), let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            replyHandler(nil, "Unexpected request.")
            return
        }
        if action == "copy" {
            guard let text = body["text"] as? String, (1...65536).contains(text.utf8.count) else {
                replyHandler(nil, "Invalid preview.")
                return
            }
            let pasteboard = NSPasteboard.general
            pasteboard.clearContents()
            if pasteboard.setString(text, forType: .string) { replyHandler(true, nil) }
            else { replyHandler(nil, "Could not copy. Select the preview and press Command-C.") }
            return
        }
        if action == "diagnostics" {
            replyHandler(Self.installDiagnostics(), nil)
            return
        }

        let defaults = UserDefaults.standard
        guard var setups = (defaults.object(forKey: key) ?? [String: String]()) as? [String: String] else {
            replyHandler(nil, "Saved setups could not be read. Existing data was left in place.")
            return
        }
        if action == "load" {
            let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/mcp-safari")
            let available = FileManager.default.isExecutableFile(atPath: helper.path)
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
            let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
            var response: [String: Any] = [
                "setups": setups,
                "version": version,
                "build": build,
                "command": available ? helper.path : "mcp-safari",
                "bundledServer": available,
            ]
            for (k, v) in Self.installDiagnostics() { response[k] = v }
            replyHandler(response, nil)
            return
        }
        guard let name = body["name"] as? String, name.range(of: #"^[a-z0-9][a-z0-9_-]{0,47}\z"#,
            options: .regularExpression) != nil else {
            replyHandler(nil, "Invalid setup name.")
            return
        }
        // Avoid overwriting changes made since the user opened this setup.
        guard setups[name] == body["previous"] as? String else {
            replyHandler(nil, "That setup already exists or has changed. Choose a new name or reopen the app.")
            return
        }
        switch action {
        case "save":
            guard let value = body["value"] as? String, value.utf8.count <= 8192,
                  setups.count < 50 || setups[name] != nil else {
                replyHandler(nil, "Keep up to 50 setups of 8 KB each.")
                return
            }
            setups[name] = value
        case "delete":
            setups.removeValue(forKey: name)
        default:
            replyHandler(nil, "Unknown setup action.")
            return
        }
        defaults.set(setups, forKey: key)
        replyHandler(true, nil)
    }
}
