import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import MCP

// MARK: - Native Input

/// Real keyboard and mouse events, for the `native: true` paths of
/// `type_text`, `press_key`, `click`, `hover` and `drag`.
///
/// Synthetic DOM events cannot reach anything outside the page, so a native
/// path exists for the cases that need the real input stream. That takes over
/// the user's keyboard and mouse, which is why every entry point here checks
/// Accessibility permission and that Safari is frontmost before posting.
///
/// Every function is `nonisolated static`: none of it reads actor state, and
/// the keyboard-layout calls must not be serialized on the actor. The handlers
/// that drive it stay with the other tool handlers and reach it through the
/// internal entry points below.
extension SafariMCPServer {
    // What is internal here rather than private is exactly what the tool handlers
    // call from the main file. Everything else stays private, so the internal
    // declarations are the whole surface the rest of the server can reach.
    struct NativeInputError: Error {
        let failure: ToolFailure
    }

    struct NativeInputPlan {
        let text: String
        let clearFirst: Bool
        /// Where the active layout puts `a`, resolved up front so a layout that
        /// has no such key refuses the call before anything is sent. Present
        /// exactly when `clearFirst` is.
        let selectAllKeyCode: CGKeyCode?
        let submitKey: String?
        let submitKeyCode: CGKeyCode?
    }

    /// The layouts and the permission check are parameters so the plan can be
    /// tested without a particular keyboard layout or an Accessibility grant.
    nonisolated static func nativeInputPlan(
        _ args: [String: Value],
        layouts: KeyboardLayouts = .live,
        permission: () throws -> Void = ensureNativeInputPermission
    ) throws -> NativeInputPlan {
        guard let text = args["text"]?.stringValue else {
            throw ToolInputError("text is required")
        }
        if let clearFirst = args["clearFirst"], clearFirst.boolValue == nil {
            throw ToolInputError("clearFirst must be a boolean")
        }
        if let submitKey = args["submitKey"], submitKey.stringValue == nil {
            throw ToolInputError("submitKey must be a string")
        }

        let characterCount = text.count
        guard characterCount <= maxNativeTextCharacters else {
            throw ToolInputError("Native type_text types at most \(maxNativeTextCharacters) characters and this text has \(characterCount). Use type_text without native for longer text: native typing is for short input that synthetic typing cannot enter.")
        }

        let submitKey = args["submitKey"]?.stringValue
        let submitKeyCode = try nativeSubmitKeyCode(for: submitKey)
        let clearFirst = args["clearFirst"]?.boolValue == true
        let selectAllKeyCode = try clearFirst ? resolveSelectAllKeyCode(layouts: layouts) : nil
        try permission()

        return NativeInputPlan(
            text: text,
            clearFirst: clearFirst,
            selectAllKeyCode: selectAllKeyCode,
            submitKey: submitKey,
            submitKeyCode: submitKeyCode
        )
    }

    /// Command plus the key macOS reads as `a` in a shortcut. Keycode 0 is `a`
    /// on QWERTY and `q` on AZERTY, so a constant here sends Command-Q, which
    /// quits Safari, to a French or Belgian user. A layout with no unshifted `a`
    /// is refused rather than guessed at, and never falls back to keycode 0.
    private nonisolated static func resolveSelectAllKeyCode(layouts: KeyboardLayouts) throws -> CGKeyCode {
        guard let resolved = layouts.shortcut("a"), !resolved.needsShift else {
            let layout = currentKeyboardLayoutName().map { " on \($0)" } ?? ""
            throw ToolInputError("Native type_text cannot select the field's text first because there is no plain a key\(layout). Switch the keyboard layout, or omit clearFirst and clear the field another way.")
        }
        return resolved.keyCode
    }

    nonisolated static func checkNativeDeadline(_ deadline: Double?) throws {
        guard let deadline, ProcessInfo.processInfo.systemUptime >= deadline else { return }
        throw NativeInputError(failure: ToolFailure(
            code: "batch_timeout",
            message: "run_steps reached its deadline during native input. Input may be partial.",
            retryable: false,
            recoveryAction: "inspect_batch_result"
        ))
    }

    /// What native typing needs from the machine, so the loop below can be
    /// driven by a fake in tests without keystrokes reaching the real keyboard.
    struct NativeKeyboard: Sendable {
        let screenIsLocked: @Sendable () -> Bool
        let safariIsFrontmost: @Sendable () -> Bool
        /// Where Accessibility finds the keyboard. Safari being frontmost does
        /// not say: Command-L, or a key the page does not take, leaves the
        /// address bar or the find bar holding it, and a click in another tab or
        /// window moves it to another page.
        let keyboardPlace: @Sendable () -> KeyboardPlace
        /// Seconds since the last pointer event. Typing posts none, so one
        /// newer than the typing is a person reaching for the mouse.
        let secondsSincePointerInput: @Sendable () -> Double
        let postText: @Sendable (String) throws -> Void
        let postKey: @Sendable (CGKeyCode, CGEventFlags) throws -> Void

        init(
            screenIsLocked: @escaping @Sendable () -> Bool = { false },
            safariIsFrontmost: @escaping @Sendable () -> Bool,
            keyboardPlace: @escaping @Sendable () -> KeyboardPlace = { .unknown },
            secondsSincePointerInput: @escaping @Sendable () -> Double = { .infinity },
            postText: @escaping @Sendable (String) throws -> Void,
            postKey: @escaping @Sendable (CGKeyCode, CGEventFlags) throws -> Void
        ) {
            self.screenIsLocked = screenIsLocked
            self.safariIsFrontmost = safariIsFrontmost
            self.keyboardPlace = keyboardPlace
            self.secondsSincePointerInput = secondsSincePointerInput
            self.postText = postText
            self.postKey = postKey
        }

        static func live() throws -> NativeKeyboard {
            guard let source = CGEventSource(stateID: .hidSystemState) else {
                throw nativeInputUnavailable("macOS could not create a native keyboard event.")
            }
            let box = EventSourceBox(source)
            return NativeKeyboard(
                screenIsLocked: { SafariMCPServer.screenIsLocked() },
                safariIsFrontmost: { SafariMCPServer.safariIsActive() },
                keyboardPlace: { SafariMCPServer.keyboardPlace() },
                secondsSincePointerInput: { UserActivity.secondsSincePointerInput() },
                postText: { try SafariMCPServer.postText($0, source: box.source) },
                postKey: { try SafariMCPServer.postKey(code: $0, flags: $1, source: box.source) }
            )
        }

        /// Why native input may not go on, or nil if it may, and the page that
        /// holds the keyboard when Accessibility can say which. A locked screen
        /// or Safari not being in front is checked first and is the clearer
        /// cause; a focus that is somewhere Accessibility can place outside the
        /// page is the next; a keyboard in a page other than `page`, where the
        /// text began, is the last. Unknown focus is unsafe for OS input.
        func focusProblem(stayingIn page: PageIdentity? = nil) -> (problem: NativeFocusProblem?, page: PageIdentity?) {
            if let problem = frontProblem() { return (problem, nil) }
            switch keyboardPlace() {
            case .outsidePage:
                return (.focusOutsidePage, nil)
            case .page(let current):
                if page != nil && current == nil { return (.unverified, nil) }
                if let page, let current, current != page { return (.focusInAnotherPage, current) }
                return (nil, current)
            case .unknown:
                return (.unverified, nil)
            }
        }

        /// The screen locked or Safari not in front, without asking where the
        /// keyboard is.
        func frontProblem() -> NativeFocusProblem? {
            SafariMCPServer.frontProblem(screenIsLocked: screenIsLocked, safariIsFrontmost: safariIsFrontmost)
        }
    }

    /// Why no native event may go out, whatever holds the keyboard, or nil if
    /// one may. A locked screen comes first: whether Safari still counts as in
    /// front behind the lock screen or not, the lock is what the user has to
    /// undo, and nothing posted then is meant for the page.
    private nonisolated static func frontProblem(
        screenIsLocked: () -> Bool,
        safariIsFrontmost: () -> Bool
    ) -> NativeFocusProblem? {
        if screenIsLocked() { return .screenLocked }
        return safariIsFrontmost() ? nil : .safariNotFrontmost
    }

    enum NativeFocusProblem {
        case screenLocked
        case safariNotFrontmost
        case unverified
        case focusOutsidePage
        case focusInAnotherPage
    }

    /// Where Accessibility finds the keyboard.
    enum KeyboardPlace: Sendable {
        /// In a web page: the outermost web area above the focused element, so
        /// a field in a frame belongs to its tab's page. Nil when Accessibility
        /// stopped answering on the way up and can't say which page.
        case page(PageIdentity?)
        /// Somewhere Accessibility can place outside any page, such as the
        /// address bar or the find bar.
        case outsidePage
        /// Accessibility can't say: it is refused, it timed out, or nothing
        /// reports focus.
        case unknown
    }

    /// One web page as Accessibility shows it. Two are the same page when they
    /// are the same element.
    struct PageIdentity: Equatable, @unchecked Sendable {
        let element: AnyObject

        static func == (lhs: PageIdentity, rhs: PageIdentity) -> Bool {
            CFEqual(lhs.element, rhs.element)
        }
    }

    /// The source is only ever used by one task at a time, one event after
    /// another, which is all `CGEventSource` asks of its caller.
    private final class EventSourceBox: @unchecked Sendable {
        let source: CGEventSource

        init(_ source: CGEventSource) {
            self.source = source
        }
    }

    /// Native typing is for short input that synthetic typing cannot enter. The
    /// cap keeps one call from holding the user's keyboard for minutes.
    nonisolated static let maxNativeTextCharacters = 1000

    /// Types one character at a time, off the actor and yielding between
    /// characters. The posting is synchronous, so running it on the actor would
    /// stall every other tool call for as long as the text takes to type.
    nonisolated static func typeNativeText(
        _ input: NativeInputPlan,
        deadline: Double? = nil,
        keyboard: NativeKeyboard? = nil
    ) async throws -> String {
        let keyboard = try keyboard ?? NativeKeyboard.live()
        let characters = Array(input.text)
        var delivered = 0

        try checkNativeDeadline(deadline)
        let (problem, startingPage) = keyboard.focusProblem()
        if let problem {
            throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: false, problem: problem))
        }

        guard startingPage != nil else {
            throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: false, problem: .unverified))
        }

        /// A key that moved focus mid-text, such as Command-L, sends what follows
        /// into the address bar, and a click in another tab or window sends it
        /// into that page, so the keyboard is asked again wherever the loop would
        /// otherwise carry on blind. After a submit key the page may have
        /// navigated, which can make it a new page to Accessibility, so only the
        /// checks before it compare pages.
        let typingStarted = ProcessInfo.processInfo.systemUptime
        /// Someone reaching for the mouse is usually about to click somewhere
        /// else, which moves the keyboard, so typing stops before their click
        /// rather than at the focus check after it.
        func ensureNoPointerInput() throws {
            if keyboard.secondsSincePointerInput() < ProcessInfo.processInfo.systemUptime - typingStarted {
                throw UserActivity.pointerUsedWhileTyping(delivered: delivered, of: characters.count)
            }
        }

        func ensureFocus(samePage: Bool = true) throws {
            if let problem = keyboard.focusProblem(stayingIn: samePage ? startingPage : nil).problem {
                throw NativeInputError(failure: nativeFocusFailure(
                    eventsAlreadySent: true,
                    delivered: (delivered, characters.count),
                    problem: problem
                ))
            }
        }

        do {
            if let selectAllKeyCode = input.selectAllKeyCode {
                try checkNativeDeadline(deadline)
                try keyboard.postKey(selectAllKeyCode, .maskCommand)
                try await nativeKeystrokePause()
                try checkNativeDeadline(deadline)
                try ensureFocus()
                try ensureNoPointerInput()
                try keyboard.postKey(51, [])
                try await nativeKeystrokePause()
            }
            for (index, character) in characters.enumerated() {
                try Task.checkCancellation()
                try checkNativeDeadline(deadline)
                if index > 0 || input.selectAllKeyCode != nil { try ensureFocus() }
                try ensureNoPointerInput()
                try keyboard.postText(String(character))
                delivered += 1
                try await nativeKeystrokePause()
            }
            if let submitKeyCode = input.submitKeyCode {
                try checkNativeDeadline(deadline)
                try ensureFocus()
                try ensureNoPointerInput()
                try keyboard.postKey(submitKeyCode, [])
                try await nativeKeystrokePause()
            }
        } catch is CancellationError {
            throw NativeInputError(failure: ToolFailure(
                code: "native_input_cancelled",
                message: "The call was cancelled after \(delivered) of \(characters.count) characters were delivered with native input.",
                retryable: false,
                recoveryAction: "inspect_error"
            ))
        }

        try ensureFocus(samePage: input.submitKeyCode == nil)

        let suffix = input.submitKey.map { " then pressed \($0)" } ?? ""
        return "Typed \(input.text.count) character(s) with native input\(suffix)"
    }

    /// The gap that lets the receiving app take each keystroke before the next.
    /// A suspension rather than a sleep, so the thread is free for other work
    /// and a cancelled call stops here.
    private nonisolated static func nativeKeystrokePause() async throws {
        try await Task.sleep(for: .milliseconds(5))
    }

    private nonisolated static func nativeSubmitKeyCode(for key: String?) throws -> CGKeyCode? {
        guard let key else { return nil }
        switch key.lowercased() {
        case "enter", "return": return 36
        case "tab": return 48
        default: throw ToolInputError("Native submitKey does not support \(key). Use Enter, Return, or Tab.")
        }
    }

    /// What losing Safari's focus means, which depends entirely on whether
    /// anything has been delivered yet.
    ///
    /// `eventsAlreadySent` rather than `afterTyping`: the guard runs after
    /// `press_key`, `hover`, and `drag` too, and in every case the question is
    /// the same one. Nothing sent is a clean refusal the caller can retry.
    /// Something sent is not retryable, because a retry is not a recovery, it is
    /// a second stream of input into whatever is frontmost now.
    ///
    /// `delivered` is how much of a typed text went out before focus was lost,
    /// so the caller knows what the page and the other application each received.
    nonisolated static func nativeFocusFailure(
        eventsAlreadySent: Bool,
        delivered: (sent: Int, total: Int)? = nil,
        problem: NativeFocusProblem = .safariNotFrontmost
    ) -> ToolFailure {
        let progress = delivered.map { " Delivered \($0.sent) of \($0.total) characters before that." } ?? ""
        let message: String
        switch (problem, eventsAlreadySent) {
        case (.unverified, true):
            message = "Accessibility lost the identity of the focused page. Input stopped.\(progress) Inspect the page before retrying."
        case (.unverified, false):
            message = "Accessibility could not verify the focused page. Nothing was sent. Use synthetic input or focus the target page."
        case (.screenLocked, true):
            message = "The screen locked during native input, so some events may have gone to the lock screen instead of the page.\(progress) Tell the user before retrying: a retry sends the whole input again."
        case (.screenLocked, false):
            message = "The screen is locked, so nothing was sent. Native input posts real keyboard and pointer events, which could go to the lock screen rather than the page. Ask the user to unlock the Mac before retrying, or omit native to use synthetic input, which does not need focus."
        case (.safariNotFrontmost, true):
            message = "Safari lost focus during native input, so some events may have gone to another application.\(progress) Tell the user before retrying: a retry sends the whole input again."
        case (.safariNotFrontmost, false):
            message = "Safari is not the frontmost application, so nothing was sent. Native input takes over the user's keyboard and mouse, so ask the user before bringing Safari to the front unless they have already allowed it, or omit native to use synthetic input, which does not need focus."
        case (.focusOutsidePage, true):
            message = "Keyboard focus left the page during native input, into Safari's address bar, find bar or another control outside it, so some events may have gone there instead.\(progress) Tell the user before retrying: a retry sends the whole input again."
        case (.focusOutsidePage, false):
            message = "Keyboard focus is not in the page, but in Safari's address bar, find bar or another control outside it, so nothing was sent. Native keys go wherever the keyboard focus is. Ask the user to click into the page, or omit native to use synthetic input, which does not depend on keyboard focus."
        case (.focusInAnotherPage, true):
            message = "Keyboard focus moved to another page during native input, such as another tab or window, so some events may have gone there instead.\(progress) Tell the user before retrying: a retry sends the whole input again."
        case (.focusInAnotherPage, false):
            message = "Keyboard focus is in a page other than the one this call is for, so nothing was sent. Ask the user to click into the agent's page, or omit native to use synthetic input, which does not depend on keyboard focus."
        }
        return ToolFailure(
            code: "native_input_focus_lost",
            message: message,
            retryable: !eventsAlreadySent,
            recoveryAction: "ask_user"
        )
    }

    /// Whether the element holding keyboard focus is part of the web page, by
    /// Accessibility: it has an `AXWebArea` among its ancestors. Nil when
    /// Accessibility cannot say, because it is refused, the answer times out, or
    /// nothing reports focus; callers then go on as they did before this check.
    nonisolated static func focusedElementIsInWebArea() -> Bool? {
        switch keyboardPlace() {
        case .page: true
        case .outsidePage: false
        case .unknown: nil
        }
    }

    /// Where the keyboard is, by Accessibility: in a page when the focused
    /// element has an `AXWebArea` among its ancestors, and which page by the
    /// outermost of them.
    nonisolated static func keyboardPlace() -> KeyboardPlace {
        guard AXIsProcessTrusted() else { return .unknown }
        let system = AXUIElementCreateSystemWide()
        // A busy Safari must not hold up a keystroke for the default six seconds.
        AXUIElementSetMessagingTimeout(system, 1)

        var focused: CFTypeRef?
        guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID()
        else { return .unknown }
        var element = unsafeDowncast(focused, to: AXUIElement.self)
        var page: AXUIElement?

        // The page sits a few levels down from the window, and a frame's page a
        // few more below it; a bound keeps a cyclic or runaway tree from looping.
        for _ in 0..<64 {
            var role: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success else {
                return page == nil ? .unknown : .page(nil)
            }
            if (role as? String) == "AXWebArea" { page = element }

            var parent: CFTypeRef?
            switch AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &parent) {
            case .success:
                guard let parent, CFGetTypeID(parent) == AXUIElementGetTypeID() else {
                    return page == nil ? .unknown : .page(nil)
                }
                element = unsafeDowncast(parent, to: AXUIElement.self)
            case .noValue, .attributeUnsupported:
                // The top of the tree.
                return page.map { .page(PageIdentity(element: $0)) } ?? .outsidePage
            default:
                return page == nil ? .unknown : .page(nil)
            }
        }
        return page == nil ? .unknown : .page(nil)
    }

    /// Refuses before a bridge request is made when native input cannot work: no
    /// Accessibility, a locked screen, or Safari not in front. The extension's
    /// prepare step focuses an element and may scroll to it, which is not worth
    /// doing for keys that will not be sent. The screen can still lock, and
    /// Safari lose the front, between this and the events, which each posting
    /// path checks again.
    nonisolated static func ensureNativeInputReady(
        permission: () throws -> Void = ensureNativeInputPermission,
        screenIsLocked: () -> Bool = { SafariMCPServer.screenIsLocked() },
        safariIsFrontmost: () -> Bool = safariIsActive
    ) throws {
        try permission()
        if let problem = frontProblem(screenIsLocked: screenIsLocked, safariIsFrontmost: safariIsFrontmost) {
            throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: false, problem: problem))
        }
    }

    /// Whether the Mac's screen is locked, from the login session's own
    /// dictionary. macOS puts `CGSSessionScreenIsLocked` there while the lock
    /// screen is up and takes it out again on unlock. The key isn't documented,
    /// so a dictionary without it, or no dictionary, such as for a process
    /// outside the user's login session, reads as unlocked: native input then
    /// goes on as it did before this check.
    nonisolated static func screenIsLocked(
        session: [String: Any]? = CGSessionCopyCurrentDictionary() as? [String: Any]
    ) -> Bool {
        (session?["CGSSessionScreenIsLocked"] as? Bool) == true
    }

    private nonisolated static func safariIsActive() -> Bool {
        // NSWorkspace.frontmostApplication freezes at first touch in this
        // run-loop-less process; a fresh fetch reads current state.
        NSRunningApplication
            .runningApplications(withBundleIdentifier: "com.apple.Safari")
            .contains { $0.isActive }
    }

    private nonisolated static func nativeInputUnavailable(_ message: String) -> NativeInputError {
        NativeInputError(failure: ToolFailure(
            code: "native_input_unavailable",
            message: message,
            retryable: false,
            recoveryAction: "inspect_error"
        ))
    }

    nonisolated static func ensureNativeInputPermission() throws {
        guard AXIsProcessTrusted() else {
            throw NativeInputError(failure: ToolFailure(
                code: "native_input_permission_required",
                message: "Native input requires Accessibility permission for the app running mcp-safari (Codex, Claude, or your terminal). Enable that app in System Settings > Privacy & Security > Accessibility. Standard input works without this permission.",
                retryable: false,
                recoveryAction: "grant_accessibility_to_mcp_client"
            ))
        }
    }

    /// The key-down and key-up pair that types `text`, not yet posted.
    nonisolated static func textKeyEvents(
        _ text: String,
        source: CGEventSource
    ) throws -> (down: CGEvent, up: CGEvent) {
        let utf16 = Array(text.utf16)
        guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
              let keyUp = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        else {
            throw nativeInputUnavailable("macOS could not create a native keyboard event.")
        }
        utf16.withUnsafeBufferPointer { buffer in
            keyDown.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
            keyUp.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
        }
        // A `.hidSystemState` source reports the modifiers that are physically
        // down, so a key the user is holding would turn typed text into a
        // shortcut: "q" with Command held is Command-Q. Typed text is never one.
        keyDown.flags = []
        keyUp.flags = []
        return (keyDown, keyUp)
    }

    private nonisolated static func postText(_ text: String, source: CGEventSource) throws {
        let events = try textKeyEvents(text, source: source)
        events.down.post(tap: .cgSessionEventTap)
        events.up.post(tap: .cgSessionEventTap)
    }

    private nonisolated static func postKey(
        code: CGKeyCode,
        flags: CGEventFlags = [],
        source: CGEventSource
    ) throws {
        guard let keyDown = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true),
              let keyUp = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
        else {
            throw nativeInputUnavailable("macOS could not create a native keyboard event.")
        }
        keyDown.flags = flags
        keyUp.flags = flags
        keyDown.post(tap: .cgSessionEventTap)
        keyUp.post(tap: .cgSessionEventTap)
    }

    struct NativeKeyCombo: Equatable, Sendable {
        let keyCode: CGKeyCode
        let flags: CGEventFlags
        let label: String
    }

    // Virtual keycodes name a physical key position, not a character, so these
    // are the same on every layout.
    nonisolated static let namedKeyCodes: [String: CGKeyCode] = [
        "enter": 36, "return": 36, "tab": 48, "space": 49, "spacebar": 49,
        " ": 49, "backspace": 51, "escape": 53, "esc": 53,
        "delete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]

    struct ResolvedCharacter: Equatable, Sendable {
        let keyCode: CGKeyCode
        let needsShift: Bool
    }

    /// The two keyboards a native key press has to ask.
    ///
    /// Typed characters and Option or Control combinations follow the layout in
    /// use. A Command shortcut does not: macOS reads it from the ASCII-capable
    /// layout, so Command+C is Copy on a Russian layout as well, where the key
    /// that types `с` is the one that sits where `c` does on QWERTY. Asking the
    /// layout in use for `c` there finds no such key, or a different one, and the
    /// shortcut that was meant is not the one posted.
    struct KeyboardLayouts {
        /// Where the layout in use puts a character.
        let typed: (String) -> ResolvedCharacter?
        /// Where a Command shortcut finds a character.
        let shortcut: (String) -> ResolvedCharacter?
        /// The unshifted character a Command shortcut reads from a key: the
        /// reverse of `shortcut`, which says what a posted keycode will mean.
        let shortcutCharacter: (CGKeyCode) -> String?

        static var live: KeyboardLayouts {
            KeyboardLayouts(
                typed: currentLayoutKeyCode(for:),
                shortcut: shortcutLayoutKeyCode(for:),
                shortcutCharacter: shortcutLayoutCharacter(forKeyCode:)
            )
        }
    }

    /// Which physical key produces `character` on the keyboard layout that is
    /// active right now.
    ///
    /// A character key cannot be a fixed keycode. Keycode 0 is `a` on QWERTY but
    /// `q` on AZERTY, so a hardcoded table turns `Meta+a` into Command-Q — Quit
    /// Safari — for a French or Belgian user. Ask the layout instead.
    nonisolated static func currentLayoutKeyCode(for character: String) -> ResolvedCharacter? {
        guard let layout = keyboardLayout(.current) else { return nil }
        return keyCode(for: character, layout: layout.data, command: false)
    }

    /// Which physical key a Command shortcut reads as `character`: the key that
    /// types it on the ASCII-capable layout, with Command held, as macOS does.
    nonisolated static func shortcutLayoutKeyCode(for character: String) -> ResolvedCharacter? {
        guard let layout = keyboardLayout(.asciiCapable) else { return nil }
        return keyCode(for: character, layout: layout.data, command: true)
    }

    /// What Command plus `code` reads as in a shortcut, unshifted.
    nonisolated static func shortcutLayoutCharacter(forKeyCode code: CGKeyCode) -> String? {
        guard let layout = keyboardLayout(.asciiCapable) else { return nil }
        return character(forKeyCode: code, shifted: false, command: true, layout: layout.data)
    }

    private nonisolated static func keyCode(for character: String, layout: Data, command: Bool) -> ResolvedCharacter? {
        for shifted in [false, true] {
            // Ascending, so the main block wins over the numeric keypad, which
            // produces the same digits from a different position.
            for code in CGKeyCode(0)...CGKeyCode(127)
            where self.character(forKeyCode: code, shifted: shifted, command: command, layout: layout) == character {
                return ResolvedCharacter(keyCode: code, needsShift: shifted)
            }
        }
        return nil
    }

    nonisolated static func currentKeyboardLayoutName() -> String? {
        keyboardLayout(.current)?.name
    }

    /// HIToolbox aborts the whole process if the Text Input Sources API is
    /// entered from two threads at once, and it offers no main-thread shortcut
    /// for a non-UI tool like this one. Tool calls run on the concurrency pool
    /// and several clients can be served at the same time, so every TIS call
    /// goes through this lock.
    private nonisolated static let keyboardLayoutLock = NSLock()

    private enum LayoutKind {
        case current
        /// The layout in use when it can type ASCII, otherwise the one macOS
        /// falls back to for shortcuts.
        case asciiCapable
    }

    private nonisolated static func keyboardLayout(_ kind: LayoutKind) -> (data: Data, name: String)? {
        keyboardLayoutLock.lock()
        defer { keyboardLayoutLock.unlock() }

        let copy = kind == .current
            ? TISCopyCurrentKeyboardLayoutInputSource()
            : TISCopyCurrentASCIICapableKeyboardLayoutInputSource()
        guard let source = copy?.takeRetainedValue(),
              let dataPointer = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
        else { return nil }

        // Copied, not referenced: the layout outlives the input source it came from.
        let data = Data(Unmanaged<CFData>.fromOpaque(dataPointer).takeUnretainedValue() as Data)
        let name = TISGetInputSourceProperty(source, kTISPropertyLocalizedName).map {
            Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String
        }
        return (data, name ?? "the active keyboard layout")
    }

    /// `command` translates with Command held, which a layout such as Dvorak -
    /// QWERTY answers with the QWERTY letter and most others answer as usual.
    private nonisolated static func character(
        forKeyCode code: CGKeyCode,
        shifted: Bool,
        command: Bool = false,
        layout: Data
    ) -> String? {
        let capacity = 4
        var characters = [UniChar](repeating: 0, count: capacity)
        var length = 0
        var deadKeyState: UInt32 = 0
        let modifiers = (shifted ? shiftKey : 0) | (command ? cmdKey : 0)
        let status = layout.withUnsafeBytes { raw -> OSStatus in
            guard let base = raw.baseAddress else { return OSStatus(-1) }
            return UCKeyTranslate(
                base.assumingMemoryBound(to: UCKeyboardLayout.self),
                UInt16(code),
                UInt16(kUCKeyActionDown),
                UInt32(modifiers >> 8),
                UInt32(LMGetKbdType()),
                OptionBits(kUCKeyTranslateNoDeadKeysBit),
                &deadKeyState,
                capacity,
                &length,
                &characters
            )
        }
        guard status == noErr, length > 0 else { return nil }
        return String(utf16CodeUnits: characters, count: length)
    }

    /// The parts of a key combination, the key last. A `+` separates two parts
    /// only once there is a part before it, as Playwright reads a combination,
    /// so `+` alone and the last `+` of `Meta++` are the key, and a trailing
    /// one leaves an empty key. The extension's `press_key` reads it the same
    /// way, so a combination means one thing with or without `native`.
    private nonisolated static func keyComboParts(_ keyString: String) -> [String] {
        var parts: [String] = []
        var building = ""
        for character in keyString {
            if character == "+", !building.isEmpty {
                parts.append(building)
                building = ""
            } else {
                building.append(character)
            }
        }
        parts.append(building)
        return parts
    }

    nonisolated static func nativeKeyCombo(
        _ keyString: String,
        layouts: KeyboardLayouts = .live
    ) throws -> NativeKeyCombo {
        var parts = keyComboParts(keyString)
        guard let key = parts.popLast(), !key.isEmpty else {
            throw ToolInputError("press_key requires a non-empty key such as Enter, Tab, or Meta+a")
        }
        var flags = CGEventFlags()
        for modifier in parts {
            switch modifier.lowercased() {
            case "control", "ctrl": flags.insert(.maskControl)
            case "shift": flags.insert(.maskShift)
            case "alt", "option": flags.insert(.maskAlternate)
            case "meta", "command", "cmd": flags.insert(.maskCommand)
            default:
                throw ToolInputError("Unknown modifier \(modifier). Use Control, Shift, Alt, or Meta.")
            }
        }

        let normalized = key.lowercased()
        if let code = namedKeyCodes[normalized] {
            try refuseBlockedCombo(identities: [namedKeyIdentity(code: code)], flags: flags, label: keyString)
            return NativeKeyCombo(keyCode: code, flags: flags, label: keyString)
        }

        guard normalized.count == 1 else {
            throw ToolInputError("Native press_key does not support \(key). Use Enter, Tab, Escape, Space, Backspace, Delete, arrows, Home, End, PageUp, PageDown, F1-F12, or a single character.")
        }
        // Judged on the character the caller asked for first: Meta+q on AZERTY is
        // keycode 0, and still Command-Q.
        try refuseBlockedCombo(identities: [normalized], flags: flags, label: keyString)

        // A Command shortcut is read from the ASCII-capable layout, and the
        // others from the layout in use.
        let commandHeld = flags.contains(.maskCommand)
        guard let resolved = (commandHeld ? layouts.shortcut : layouts.typed)(normalized) else {
            let layout = currentKeyboardLayoutName().map { " on \($0)" } ?? ""
            throw ToolInputError("Native press_key cannot type \(key)\(layout). Switch the keyboard layout, or use a named key such as Enter, Tab, or the arrows.")
        }
        if resolved.needsShift { flags.insert(.maskShift) }

        // And again on the key that will actually be posted, with the modifiers
        // that will actually be held. The character the caller named is not what
        // macOS acts on, the keycode is: `Meta+й` on a Russian layout resolves
        // to the key that is Q, and Shift added for `#` makes Command+Shift+3.
        let landed = commandHeld ? layouts.shortcutCharacter(resolved.keyCode) : nil
        try refuseBlockedCombo(identities: [landed], flags: flags, label: keyString)
        return NativeKeyCombo(keyCode: resolved.keyCode, flags: flags, label: keyString)
    }

    /// A shortcut that native `press_key` will not send. The modifiers are the
    /// ones it requires, so adding Shift or Option to a blocked combination does
    /// not get past it: Command+Shift+Q and Command+Option+Shift+Q are still Q
    /// with Command held.
    struct BlockedNativeCombo: Equatable, Sendable {
        let modifiers: CGEventFlags
        let key: String
        let name: String
    }

    /// Everything here accesses the clipboard, ends the session, takes Safari away from the caller, or
    /// opens something outside the page: quit, close, hide, minimize, switch
    /// application, window or Space, go full screen, show the desktop, take a
    /// screenshot, log out, lock, force quit, empty the Trash, raise the open,
    /// save or print sheet, open Settings, turn Dock hiding, full keyboard
    /// access, VoiceOver or Zoom on or off, change how Tab moves focus, or move
    /// the keyboard into the menus, the toolbar or another window, where one
    /// key per call could reach an item whose own shortcut is here. A real key event cannot be told apart from the user's
    /// own, so unlike a synthetic one there is no page to contain it. Kept short
    /// on purpose; documented in docs/tools.md.
    nonisolated static let blockedNativeCombos: [BlockedNativeCombo] = [
        .init(modifiers: .maskCommand, key: "c", name: "Command+C"),
        .init(modifiers: .maskCommand, key: "v", name: "Command+V"),
        .init(modifiers: .maskCommand, key: "x", name: "Command+X"),
        .init(modifiers: .maskCommand, key: "q", name: "Command+Q"),
        .init(modifiers: .maskCommand, key: "w", name: "Command+W"),
        .init(modifiers: .maskCommand, key: "h", name: "Command+H"),
        .init(modifiers: .maskCommand, key: "m", name: "Command+M"),
        .init(modifiers: .maskCommand, key: "o", name: "Command+O"),
        .init(modifiers: .maskCommand, key: "s", name: "Command+S"),
        .init(modifiers: .maskCommand, key: "p", name: "Command+P"),
        .init(modifiers: .maskCommand, key: "tab", name: "Command+Tab"),
        .init(modifiers: .maskCommand, key: "space", name: "Command+Space"),
        .init(modifiers: .maskControl, key: "space", name: "Control+Space"),
        .init(modifiers: .maskControl, key: "arrowleft", name: "Control+ArrowLeft"),
        .init(modifiers: .maskControl, key: "arrowright", name: "Control+ArrowRight"),
        .init(modifiers: .maskControl, key: "arrowup", name: "Control+ArrowUp"),
        .init(modifiers: .maskControl, key: "arrowdown", name: "Control+ArrowDown"),
        .init(modifiers: [.maskCommand, .maskAlternate], key: "escape", name: "Command+Option+Escape"),
        .init(modifiers: [.maskCommand, .maskShift], key: "delete", name: "Command+Shift+Delete"),
        .init(modifiers: [.maskCommand, .maskShift], key: "3", name: "Command+Shift+3"),
        .init(modifiers: [.maskCommand, .maskShift], key: "4", name: "Command+Shift+4"),
        .init(modifiers: [.maskCommand, .maskShift], key: "5", name: "Command+Shift+5"),
        .init(modifiers: [], key: "f3", name: "F3"),
        .init(modifiers: [], key: "f11", name: "F11"),
        .init(modifiers: [.maskCommand, .maskAlternate], key: "d", name: "Command+Option+D"),
        .init(modifiers: .maskControl, key: "f1", name: "Control+F1"),
        .init(modifiers: [.maskControl, .maskCommand], key: "f", name: "Control+Command+F"),
        .init(modifiers: .maskCommand, key: "`", name: "Command+`"),
        .init(modifiers: .maskCommand, key: ",", name: "Command+,"),
        .init(modifiers: [.maskCommand, .maskShift], key: "/", name: "Command+Shift+/"),
        .init(modifiers: .maskControl, key: "f2", name: "Control+F2"),
        .init(modifiers: .maskControl, key: "f4", name: "Control+F4"),
        .init(modifiers: .maskControl, key: "f5", name: "Control+F5"),
        .init(modifiers: .maskControl, key: "f6", name: "Control+F6"),
        .init(modifiers: .maskControl, key: "f8", name: "Control+F8"),
        .init(modifiers: .maskCommand, key: "f5", name: "Command+F5"),
        .init(modifiers: .maskControl, key: "f7", name: "Control+F7"),
        .init(modifiers: [.maskCommand, .maskAlternate], key: "8", name: "Command+Option+8"),
    ]

    private nonisolated static func namedKeyIdentity(code: CGKeyCode) -> String? {
        switch code {
        case 48: "tab"
        case 49: "space"
        case 53: "escape"
        case 51, 117: "delete" // Backspace and forward delete are both "Delete" to Finder.
        case 123: "arrowleft"
        case 124: "arrowright"
        case 125: "arrowdown"
        case 126: "arrowup"
        case 122: "f1" // With Control, full keyboard access
        case 120: "f2" // With Control, the menu bar
        case 99: "f3" // Mission Control
        case 118: "f4" // With Control, the next window
        case 96: "f5" // With Control, the toolbar; with Command, VoiceOver
        case 97: "f6" // With Control, a floating window
        case 98: "f7" // With Control, how Tab moves focus
        case 100: "f8" // With Control, the status menus
        case 103: "f11" // Show Desktop
        default: nil
        }
    }

    /// Refuses when any of the identities a key can be known by is blocked with
    /// the modifiers held: the character the caller named, and the one the
    /// posted keycode reads as.
    private nonisolated static func refuseBlockedCombo(identities: [String?], flags: CGEventFlags, label: String) throws {
        guard let blocked = blockedNativeCombos.first(where: { combo in
            identities.contains { $0 == combo.key } && flags.isSuperset(of: combo.modifiers)
        }) else { return }
        let reason = "Native press_key does not send \(label): it includes \(blocked.name)."
        if ["c", "v", "x"].contains(blocked.key) {
            throw ToolInputError("\(reason) Use the opt-in clipboard tool with local approval for clipboard access.")
        }
        throw ToolInputError("\(reason) A real key event cannot be contained to the page. Use close_tab to close a tab, or omit native to send the key to the page only.")
    }

    /// Off the actor like the typing loop: the pause is a suspension, so the
    /// caller's executor is free while it lasts.
    ///
    /// Where the keyboard is gets asked before the key, as it is before typing:
    /// with the address bar, the find bar or a menu holding it, the key would
    /// act there, and one key per call can walk a menu to an item whose own
    /// shortcut is refused. Only Safari being in front is asked after, because
    /// a key that moves the keyboard out of the page, such as Tab on the last
    /// field or Command+L, is what native `press_key` is for.
    nonisolated static func pressNativeKey(
        _ combo: NativeKeyCombo,
        deadline: Double? = nil,
        keyboard: NativeKeyboard? = nil
    ) async throws -> String {
        try checkNativeDeadline(deadline)
        let keyboard = try keyboard ?? NativeKeyboard.live()
        if let problem = keyboard.focusProblem().problem {
            throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: false, problem: problem))
        }
        try keyboard.postKey(combo.keyCode, combo.flags)
        try await nativeKeystrokePause()
        if let problem = keyboard.frontProblem() {
            throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: true, problem: problem))
        }
        return "Pressed \(combo.label) with native input"
    }

    // Bridge payloads cross as JSON strings (background.js stringifies
    // non-string data), so decode from the raw string.
    private struct NativePointerPayload: Decodable {
        struct Point: Decodable {
            let x: Double
            let y: Double
            /// Where the point is on the page, scroll included. An extension
            /// older than 0.4.1 (44) sends none.
            let pageX: Double?
            let pageY: Double?
            var page: CGPoint? { pageX.flatMap { x in pageY.map { CGPoint(x: x, y: $0) } } }
        }
        let from: Point
        let to: Point?
        /// The page's whole width in CSS pixels, including any part scrolled
        /// out of view, from which its zoom is worked out. An extension older
        /// than 0.4.3 (52) sends none.
        let pageWidth: Double?
        let nativeTarget: NativeTarget?
    }

    /// Internal, not private: `click`, `hover` and `drag` build one of these to hand back
    /// to the pointer code below. `from` and `to` are the extension's own guess
    /// at screen points, which is off on a second display (see
    /// `placedPointerTargets`); the page points and the window are what place them.
    struct NativePointerTargets: Sendable {
        let from: CGPoint
        let to: CGPoint?
        var pageFrom: CGPoint? = nil
        var pageTo: CGPoint? = nil
        var target: NativeTarget? = nil
        /// The page's width in CSS pixels, against which its width on screen
        /// gives its zoom (see `pageZoom`).
        var pageWidth: Double? = nil

        /// The window to place the page points in through Accessibility. Nil
        /// when an older extension sent no window, or no page point for an end,
        /// and the points are then used as they came.
        var placementTarget: NativeTarget? {
            guard pageFrom != nil, to == nil || pageTo != nil else { return nil }
            return target
        }
    }

    nonisolated static func nativePointerTargets(from data: AnyCodable?) throws -> NativePointerTargets {
        guard let raw = data?.stringValue,
              let payload = try? JSONDecoder().decode(NativePointerPayload.self, from: Data(raw.utf8))
        else {
            throw nativeInputUnavailable("The extension did not return pointer coordinates.")
        }
        return NativePointerTargets(
            from: CGPoint(x: payload.from.x, y: payload.from.y),
            to: payload.to.map { CGPoint(x: $0.x, y: $0.y) },
            pageFrom: payload.from.page,
            pageTo: payload.to?.page,
            target: payload.nativeTarget,
            pageWidth: payload.pageWidth
        )
    }

    /// What native pointer movement needs from the machine, so the paths below
    /// can be driven by a fake in tests without the pointer moving.
    struct NativePointer: Sendable {
        var screenIsLocked: @Sendable () -> Bool = { false }
        let safariIsFrontmost: @Sendable () -> Bool
        let safariProcessIDs: @Sendable () -> Set<pid_t>
        /// Where the pointer is now, when macOS will say.
        let location: @Sendable () -> CGPoint?
        let post: @Sendable (CGEventType, CGPoint) throws -> Void
        /// A button event that is part of a click, carrying which click of a
        /// run it is (1, then 2 for a double click). A page counts clicks by
        /// that number, not by timing.
        let press: @Sendable (CGEventType, CGPoint, Int64) throws -> Void

        static func live() throws -> NativePointer {
            guard let source = CGEventSource(stateID: .hidSystemState) else {
                throw nativeInputUnavailable("macOS could not create a native input event.")
            }
            let box = EventSourceBox(source)
            return NativePointer(
                screenIsLocked: { SafariMCPServer.screenIsLocked() },
                safariIsFrontmost: { SafariMCPServer.safariIsActive() },
                safariProcessIDs: {
                    Set(NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Safari").map(\.processIdentifier))
                },
                location: { CGEvent(source: nil)?.location },
                post: { try SafariMCPServer.postMouse(type: $0, at: $1, source: box.source) },
                press: { try SafariMCPServer.postMouse(type: $0, at: $1, clickCount: $2, source: box.source) }
            )
        }

        /// Refuses when the screen is locked or Safari is not in front, saying
        /// whether any of this call's events have gone out already.
        func ensureInFront(eventsAlreadySent: Bool) throws {
            if let problem = SafariMCPServer.frontProblem(screenIsLocked: screenIsLocked, safariIsFrontmost: safariIsFrontmost) {
                throw NativeInputError(failure: nativeFocusFailure(eventsAlreadySent: eventsAlreadySent, problem: problem))
            }
        }
    }

    /// One on-screen window as the window server reports it. `bounds` are in
    /// global display coordinates with the origin at the top left, which is the
    /// same space the pointer events are posted in.
    struct NativeWindowInfo: Equatable, Sendable {
        let ownerProcessID: pid_t
        let ownerName: String
        let bounds: CGRect
        let layer: Int
        let alpha: Double
    }

    /// Every on-screen window, front to back, across all layers. Overridable so
    /// the pointer guard can be tested against a made-up desktop.
    typealias NativeWindowLister = @Sendable () -> [NativeWindowInfo]

    nonisolated static let liveNativeWindows: NativeWindowLister = {
        guard let list = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] else { return [] }
        return list.compactMap { entry in
            guard let pid = entry[kCGWindowOwnerPID as String] as? Int,
                  let boundsDictionary = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDictionary)
            else { return nil }
            return NativeWindowInfo(
                ownerProcessID: pid_t(pid),
                ownerName: entry[kCGWindowOwnerName as String] as? String ?? "another application",
                bounds: bounds,
                layer: entry[kCGWindowLayer as String] as? Int ?? 0,
                alpha: entry[kCGWindowAlpha as String] as? Double ?? 1
            )
        }
    }

    /// Whether the window at the top of the stack under `point` is Safari's.
    ///
    /// The frontmost check says Safari is the active application, which says
    /// nothing about what is drawn at a given point: a window of another app can
    /// sit over part of Safari, and so can the Dock or the menu bar. A pointer
    /// event goes to whatever is topmost there, so a click aimed at a page
    /// element would land in another app. Windows of every layer count, because
    /// the Dock (layer 20) and the menu bar (layer 24) take pointer events just
    /// as an ordinary window does. The two exceptions are fully transparent
    /// windows, which take none, and the window server's own cursor window,
    /// which follows the pointer and so is always under it.
    ///
    /// With `agentWindow`, the frame of the window holding the agent's tab, the
    /// window on top must be that one: another Safari window there, such as the
    /// user's own, would take the click just as another app's would.
    nonisolated static func ensurePointerIsOverSafari(
        at point: CGPoint,
        windows: [NativeWindowInfo],
        safariProcessIDs: Set<pid_t>,
        agentWindow: CGRect? = nil
    ) throws {
        let cursorLayer = Int(CGWindowLevelForKey(.cursorWindow))
        let topmost = windows.first { window in
            window.bounds.contains(point) && window.alpha > 0 && window.layer < cursorLayer
        }
        guard let topmost, safariProcessIDs.contains(topmost.ownerProcessID) else {
            throw NativeInputError(failure: nativePointerObscuredFailure(at: point, by: topmost?.ownerName))
        }
        if let agentWindow, !sameFrame(topmost.bounds, agentWindow) {
            throw NativeInputError(failure: nativePointerObscuredFailure(at: point, by: nil, anotherSafariWindow: true))
        }
    }

    private nonisolated static func sameFrame(_ a: CGRect, _ b: CGRect) -> Bool {
        let tolerance = windowFrameTolerance
        return abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance
            && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
    }

    /// The refusal for a pointer target that Safari is not showing. The same
    /// family as losing focus before anything was sent: nothing went out, so the
    /// call can be retried once the window is out of the way.
    nonisolated static func nativePointerObscuredFailure(
        at point: CGPoint,
        by owner: String?,
        anotherSafariWindow: Bool = false
    ) -> ToolFailure {
        let spot = "(\(Int(point.x)), \(Int(point.y)))"
        let cause = anotherSafariWindow
            ? "another Safari window, not the one holding the agent's tab, is on top of"
            : owner.map { "a window of \($0) is on top of" } ?? "no window is at"
        return ToolFailure(
            code: "native_input_focus_lost",
            message: "Safari is not showing the point \(spot) because \(cause) it, so nothing was sent. Native input posts a real pointer event at that spot, which would go to whatever is there instead. Ask the user to bring the Safari window to the front or move the other window, or omit native to use synthetic input, which does not depend on what is on screen.",
            retryable: true,
            recoveryAction: "ask_user"
        )
    }

    private nonisolated static func ensurePointersAreOverSafari(
        _ points: [CGPoint],
        windows: NativeWindowLister,
        pointer: NativePointer,
        agentWindow: CGRect?
    ) throws {
        let windows = windows()
        let safariProcessIDs = pointer.safariProcessIDs()
        for point in points {
            try ensurePointerIsOverSafari(
                at: point, windows: windows, safariProcessIDs: safariProcessIDs, agentWindow: agentWindow
            )
        }
    }

    /// The deadline, then the screen being unlocked and Safari being in front,
    /// then the pointer. Every native pointer path starts here.
    private nonisolated static func startNativePointer(
        deadline: Double?,
        pointer: NativePointer?
    ) throws -> NativePointer {
        try checkNativeDeadline(deadline)
        let pointer = try pointer ?? NativePointer.live()
        try pointer.ensureInFront(eventsAlreadySent: false)
        return pointer
    }

    /// Both move and drag run off the actor, like the typing loop: a drag takes
    /// about six tenths of a second of waiting, which blocking would have spent
    /// holding every other call on the server.
    nonisolated static func moveNativePointer(
        to target: CGPoint,
        deadline: Double? = nil,
        windows: NativeWindowLister = liveNativeWindows,
        agentWindow: CGRect? = nil,
        pointer: NativePointer? = nil
    ) async throws -> String {
        let pointer = try startNativePointer(deadline: deadline, pointer: pointer)
        try ensurePointersAreOverSafari([target], windows: windows, pointer: pointer, agentWindow: agentWindow)
        let start = pointer.location() ?? target
        try await postPointerPath(from: start, to: target, mouseType: .mouseMoved, pointer: pointer)
        try pointer.ensureInFront(eventsAlreadySent: true)
        return "Moved pointer to (\(Int(target.x)), \(Int(target.y))) with native input"
    }

    nonisolated static func dragNativePointer(
        from start: CGPoint,
        to target: CGPoint,
        deadline: Double? = nil,
        windows: NativeWindowLister = liveNativeWindows,
        agentWindow: CGRect? = nil,
        pointer: NativePointer? = nil
    ) async throws -> String {
        let pointer = try startNativePointer(deadline: deadline, pointer: pointer)
        // Both ends up front: a drag refused at its destination would otherwise
        // already have the button down at its source.
        try ensurePointersAreOverSafari([start, target], windows: windows, pointer: pointer, agentWindow: agentWindow)
        try pointer.post(.mouseMoved, start)
        try await nativePointerPause(0.05)
        try checkNativeDeadline(deadline)
        try pointer.ensureInFront(eventsAlreadySent: true)
        try ensurePointersAreOverSafari([start, target], windows: windows, pointer: pointer, agentWindow: agentWindow)
        try pointer.post(.leftMouseDown, start)
        do {
            // Pointer-sensor drag libraries arm on a delay or distance after
            // mousedown; moving immediately can start a text selection instead.
            try await nativePointerPause(0.15)
            try checkNativeDeadline(deadline)
            try await postPointerPath(
                from: start, to: target, mouseType: .leftMouseDragged,
                pointer: pointer, maxSteps: 16, interval: 0.02
            )
            try await nativePointerPause(0.05)
        } catch {
            // Never leave the OS button down, including when the call is cancelled.
            try? pointer.post(.leftMouseUp, start)
            throw error
        }
        try pointer.post(.leftMouseUp, target)
        try pointer.ensureInFront(eventsAlreadySent: true)
        return "Dragged from (\(Int(start.x)), \(Int(start.y))) to (\(Int(target.x)), \(Int(target.y))) with native input"
    }

    /// Moves the pointer to the point the way `hover` does, then presses and
    /// releases the left button there, `clickCount` times. The point is checked
    /// again just before the press, because the move takes long enough for a
    /// window to open over it or for the user to switch apps.
    nonisolated static func clickNativePointer(
        at target: CGPoint,
        clickCount: Int = 1,
        deadline: Double? = nil,
        windows: NativeWindowLister = liveNativeWindows,
        agentWindow: CGRect? = nil,
        pointer: NativePointer? = nil
    ) async throws -> String {
        let pointer = try startNativePointer(deadline: deadline, pointer: pointer)
        try ensurePointersAreOverSafari([target], windows: windows, pointer: pointer, agentWindow: agentWindow)
        let start = pointer.location() ?? target
        try await postPointerPath(from: start, to: target, mouseType: .mouseMoved, pointer: pointer)
        try await nativePointerPause(0.05)
        for click in 1...max(1, clickCount) {
            if click > 1 { try await nativePointerPause(0.08) }
            try checkNativeDeadline(deadline)
            try pointer.ensureInFront(eventsAlreadySent: true)
            do {
                try ensurePointersAreOverSafari([target], windows: windows, pointer: pointer, agentWindow: agentWindow)
            } catch where click > 1 {
                throw NativeInputError(failure: ToolFailure(
                    code: "native_input_focus_lost",
                    message: "The first click was delivered. The target window changed before the second click. Inspect the page.",
                    retryable: false, recoveryAction: "inspect_error"
                ))
            }
            try pointer.press(.leftMouseDown, target, Int64(click))
            do {
                try await nativePointerPause(0.06)
            } catch {
                // Never leave the OS button down, including when the call is cancelled.
                try? pointer.press(.leftMouseUp, target, Int64(click))
                throw error
            }
            try pointer.press(.leftMouseUp, target, Int64(click))
        }
        try pointer.ensureInFront(eventsAlreadySent: true)
        let verb = clickCount > 1 ? "Double-clicked" : "Clicked"
        return "\(verb) at (\(Int(target.x)), \(Int(target.y))) with native input"
    }

    private nonisolated static func nativePointerPause(_ seconds: Double) async throws {
        try await Task.sleep(for: .seconds(seconds))
    }

    /// A mouse event, not yet posted.
    nonisolated static func mouseEvent(
        type: CGEventType,
        at point: CGPoint,
        clickCount: Int64? = nil,
        source: CGEventSource
    ) throws -> CGEvent {
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: type,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw nativeInputUnavailable("macOS could not create a native mouse event.")
        }
        // A `.hidSystemState` source reports the modifiers that are physically
        // down, as it does for keys: a held Command would turn a drag into a
        // copy, or a hover into a Command-click on a link. Pointer input the
        // caller asked for carries none.
        event.flags = []
        if let clickCount {
            event.setIntegerValueField(.mouseEventClickState, value: clickCount)
        }
        return event
    }

    private nonisolated static func postMouse(
        type: CGEventType,
        at point: CGPoint,
        clickCount: Int64? = nil,
        source: CGEventSource
    ) throws {
        try mouseEvent(type: type, at: point, clickCount: clickCount, source: source).post(tap: .cgSessionEventTap)
    }

    // Interpolated so boundary events (mouseout/mouseleave, dragenter/dragover)
    // fire for elements along the path, matching a real pointer's reachability.
    private nonisolated static func postPointerPath(
        from start: CGPoint,
        to target: CGPoint,
        mouseType: CGEventType,
        pointer: NativePointer,
        maxSteps: Int = 10,
        interval: TimeInterval = 0.015
    ) async throws {
        let distance = hypot(target.x - start.x, target.y - start.y)
        let count = max(1, min(maxSteps, Int(distance / 8)))
        for step in 1...count {
            let t = Double(step) / Double(count)
            let point = CGPoint(
                x: start.x + (target.x - start.x) * t,
                y: start.y + (target.y - start.y) * t
            )
            try pointer.post(mouseType, point)
            try await nativePointerPause(interval)
        }
    }
}
