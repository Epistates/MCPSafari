import CoreFoundation
import CoreGraphics
import Darwin
import Foundation

/// A separate local decision for one identified tab. The prompt contains
/// only numeric identifiers and a position reported by Safari. A page title
/// or a caller-supplied client name cannot write instructions into the alert.
struct AdoptionApproval: Sendable, Equatable {
    let handle: TabHandle
    let window: Int
    let position: Int
    let bringToFront: Bool

    private struct Entry: Decodable {
        let id: Int
        let windowId: Int?
        let index: Int?
        let owned: Bool?
    }

    init(handle: TabHandle, listing: String?, bringToFront: Bool) throws {
        guard let listing, let rows = try? JSONDecoder().decode([Entry].self, from: Data(listing.utf8)),
              let row = rows.first(where: { $0.id == handle.tabID }), row.owned != false,
              let window = row.windowId, window >= 0, let index = row.index, index >= 0, index < Int.max else {
            throw Self.denied
        }
        self.handle = handle
        self.window = window
        self.position = index + 1
        self.bringToFront = bringToFront
    }

    var message: String {
        "Allow this MCPSafari server run to read and control Safari tab \(handle) "
            + "(tab \(position) in window \(window)), including after navigation? "
            + (bringToFront ? "Safari will be asked to bring it forward. " : "")
            + "The lease can last until release, tab closure or the end of this Safari session. "
            + "Deny if you cannot verify the tab or did not request this."
    }

    static var denied: ToolFailure {
        ToolFailure(code: "adoption_not_approved", message: "Tab adoption requires local confirmation. No tab was adopted.",
                    retryable: false, recoveryAction: "ask_user")
    }

    func requireConsent(
        recheck: @Sendable () async throws -> AdoptionApproval,
        interactive: @Sendable () -> Bool = NativeApproval.interactiveSession,
        prompt: (@Sendable (String) async -> Bool)? = nil
    ) async throws {
        try await NativeApproval.adoption.requireConsent(message, denied: Self.denied, interactive: interactive, prompt: prompt)
        guard try await recheck() == self else { throw Self.denied }
        try Task.checkCancellation()
    }
}

enum NativeApproval: String, Sendable {
    case adoption = "MCPSafari tab access"
    case storage = "MCPSafari test site storage"
    case clipboard = "MCPSafari clipboard access"

    func requireConsent(
        _ message: String, denied: ToolFailure, interactive: @Sendable () -> Bool,
        prompt: (@Sendable (String) async -> Bool)?
    ) async throws {
        try Task.checkCancellation()
        guard interactive() else { throw denied }
        let allowed = if let prompt { await prompt(message) } else { await confirm(message) }
        try Task.checkCancellation()
        guard allowed, interactive() else { throw denied }
    }

    static func interactiveSession() -> Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return session[kCGSessionOnConsoleKey as String] as? Bool == true
            && session[kCGSessionLoginDoneKey as String] as? Bool == true
            && (session[kCGSessionUserIDKey as String] as? NSNumber)?.uint32Value == geteuid()
            && session["CGSSessionScreenIsLocked"] as? Bool != true
    }

    private func confirm(_ message: String) async -> Bool {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                var button = CFOptionFlags(kCFUserNotificationCancelResponse)
                let result = CFUserNotificationDisplayAlert(
                    30, CFOptionFlags(kCFUserNotificationCautionAlertLevel), nil, nil, nil,
                    self.rawValue as CFString, message as CFString,
                    "Deny" as CFString, "Allow" as CFString, nil, &button
                )
                continuation.resume(returning: result == 0 && button == CFOptionFlags(kCFUserNotificationAlternateResponse))
            }
        }
    }
}
