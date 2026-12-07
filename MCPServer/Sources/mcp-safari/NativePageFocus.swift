import AppKit
import ApplicationServices
import CryptoKit
import Foundation

// MARK: - Giving the page the keyboard

/// Native input goes wherever macOS sends the keyboard and pointer, and Safari
/// often leaves its own keyboard focus outside the page: a new window and a
/// navigation both tend to leave it in the address bar. Page script cannot take
/// it back from Safari's controls, and bringing the window forward hands the
/// keyboard to whatever held it in that window, so the extension refuses with
/// `native_input_focus_failed` and nothing is sent.
///
/// A person clicks into the page. This does what Tab or VoiceOver does instead:
/// it asks Safari, through Accessibility, to focus the web area of the window in
/// front. The page sees its window gain focus and no mouse or DOM events. That
/// happens only after Accessibility confirms the window in front is the one
/// holding the agent's tab, so the keyboard never moves into a page the user has
/// in front instead.
extension SafariMCPServer {
    /// The agent's tab and its window, as the extension saw them when it
    /// refused. Screen points with the origin at the top left, as Accessibility
    /// measures windows.
    struct NativeTarget: Decodable, Equatable, Sendable {
        let left: Double
        let top: Double
        let width: Double
        let height: Double
        /// The tab's title, which Safari also shows as its window's title.
        let title: String?
        /// SHA-256, in hex, of the tab's address without its fragment. A digest
        /// rather than the address, so a secret in it never crosses the bridge.
        let urlDigest: String?
    }

    /// A Safari window as Accessibility reports it.
    struct NativeWindowSummary: Equatable, Sendable {
        let frame: CGRect
        let title: String?
        /// The address its page shows, from the page's own web area.
        var url: String? = nil
        /// Where its page is on screen: the web area's frame, which covers the
        /// whole document, so its origin moves up as the page scrolls.
        var page: CGRect? = nil
    }

    /// Who has the keyboard when it isn't the page.
    enum KeyboardHolder: Equatable, Sendable {
        /// The page has it after all, so the refusal was about something else,
        /// such as a field that wouldn't take focus.
        case page
        case otherApplication(String?)
        case addressBar
        case findBar
        case otherSafariWindow(title: String?)
        /// Another control of Safari's, named as Accessibility describes it.
        case safariControl(String)
        case unknown
    }

    /// What the focused element looks like to Accessibility, for working out
    /// which of Safari's controls it is.
    struct FocusedElementSummary: Equatable, Sendable {
        var applicationIsSafari: Bool
        var applicationName: String?
        var role: String?
        var subrole: String?
        var description: String?
        var identifier: String?
        var placeholder: String?
        var title: String?
        /// The focused element's window, when Accessibility names one.
        var window: NativeWindowSummary?
        /// Whether it sits inside a web area: the page, rather than Safari's own controls.
        var inPage = false
    }

    /// The machine side, so the decisions below can be tested with fakes.
    struct NativePageFocus: Sendable {
        /// Safari's focused window, or nil when Accessibility can't say. Its
        /// page and address are read only if it could be the target's window
        /// (see `windowSummary(frame:title:lookingFor:page:)`).
        let frontWindow: @Sendable (NativeTarget) -> NativeWindowSummary?
        /// Every Safari window, to make sure only one of them is the target's,
        /// with the page and address read only for those that could be.
        let windows: @Sendable (NativeTarget) -> [NativeWindowSummary]
        /// Asks Safari to focus the web area of its focused window. False when
        /// there was no web area to ask, or Safari refused.
        let focusPage: @Sendable () -> Bool
        /// The element holding the keyboard, or nil when Accessibility can't say.
        let focusedElement: @Sendable () -> FocusedElementSummary?
        /// A moment for Safari to catch up before it is asked again: to move the
        /// focus into the page, or to show Accessibility a window it has just
        /// opened.
        let settle: @Sendable () async -> Void

        static let live = NativePageFocus(
            frontWindow: { target in
                SafariMCPServer.safariFocusedWindow().map { SafariMCPServer.windowSummary($0, lookingFor: target) }
            },
            windows: { target in
                SafariMCPServer.safariWindows().map { SafariMCPServer.windowSummary($0, lookingFor: target) }
            },
            focusPage: { SafariMCPServer.focusSafariWebArea() },
            focusedElement: { SafariMCPServer.focusedElementSummary() },
            settle: { try? await Task.sleep(nanoseconds: 150_000_000) }
        )
    }

    /// How far a window's frame may be from the extension's report of it and
    /// still count as the same window. The two round differently.
    nonisolated static let windowFrameTolerance: Double = 2

    /// Whether a window is the agent's: the same size, the same title when the
    /// tab has one, and the same address. The title and the address are the
    /// selected tab's, so they also say the agent's tab is the one showing. Two
    /// windows can still agree on all three, such as two maximized windows on the
    /// same page, which is why the caller also checks that only one does.
    ///
    /// The position isn't compared. Safari measures a window's top from the top
    /// of the display it's on, so on a second display that isn't level with the
    /// main one the extension's position and Accessibility's never agree.
    nonisolated static func windowIsTarget(_ window: NativeWindowSummary, _ target: NativeTarget) -> Bool {
        guard windowMayBeTarget(window, target) else { return false }
        if let digest = target.urlDigest, !digest.isEmpty {
            guard let url = window.url, urlDigest(url) == digest else { return false }
        }
        return true
    }

    /// Whether a window could be the agent's by what Accessibility gives without
    /// walking its tree: the same size, and the same title when the tab has one.
    nonisolated static func windowMayBeTarget(_ window: NativeWindowSummary, _ target: NativeTarget) -> Bool {
        let frame = window.frame
        let sameSize = abs(frame.width - target.width) <= windowFrameTolerance
            && abs(frame.height - target.height) <= windowFrameTolerance
        guard sameSize else { return false }
        if let title = target.title, !title.isEmpty, !windowTitle(window.title, shows: title) { return false }
        return true
    }

    /// Native pointer points placed on screen, and the window they're in.
    struct PlacedPointerTargets: Equatable, Sendable {
        let from: CGPoint
        let to: CGPoint?
        /// The agent's window, which must be the one on top at each point. Nil
        /// for an older extension, whose points are placed by its own guess and
        /// checked only against Safari's windows as a whole.
        let window: CGRect?
    }

    /// Places the extension's page points on screen from where Accessibility
    /// shows the agent's page. Safari measures a window's top from the top of
    /// its own display, so the extension's own screen guess is off on a second
    /// display that isn't level with the main one, by as much as that display
    /// sits above or below it; a click there landed in another window.
    /// Accessibility gives the page's frame in the same global space the events
    /// are posted in, so the page point plus its origin is right on every display.
    nonisolated static func placedPointerTargets(
        _ targets: NativePointerTargets,
        windows: [NativeWindowSummary]
    ) throws -> PlacedPointerTargets {
        guard let target = targets.placementTarget, let pageFrom = targets.pageFrom else {
            return PlacedPointerTargets(from: targets.from, to: targets.to, window: nil)
        }
        let window: NativeWindowSummary
        let page: CGRect
        switch agentWindow(in: windows, target) {
        case .ambiguous: throw NativeInputError(failure: ambiguousWindowFailure())
        case .missing: throw NativeInputError(failure: pointerWindowFailure())
        case .found(let found, let foundPage): (window, page) = (found, foundPage)
        }
        let zoom = pageZoom(page: page, cssWidth: targets.pageWidth)
        let place = { (point: CGPoint) in CGPoint(x: page.minX + point.x * zoom, y: page.minY + point.y * zoom) }
        return PlacedPointerTargets(from: place(pageFrom), to: targets.pageTo.map(place), window: window.frame)
    }

    /// How many screen points one of the page's CSS pixels covers. Safari
    /// zooms a page, and remembers the zoom for each website, by drawing its
    /// CSS pixels larger or smaller, while the page points are in CSS pixels:
    /// at 200% a point 180 pixels into the page is 360 points in. The page's
    /// frame in Accessibility covers the whole document, and so does the width
    /// the extension measures, so the one over the other is the zoom. 1 when an
    /// older extension sent no width, which places the points as before.
    nonisolated static func pageZoom(page: CGRect, cssWidth: Double?) -> Double {
        guard let cssWidth, cssWidth > 0, page.width > 0 else { return 1 }
        let zoom = page.width / cssWidth
        // The extension's width is a whole number of pixels, so at 100% the two
        // can differ by a fraction of one, which would still move a point far
        // down a long page. Safari zooms in much larger steps than this.
        return abs(zoom - 1) < pageZoomTolerance ? 1 : zoom
    }

    /// How far from 1 the measured zoom may be and still be read as 100%.
    nonisolated static let pageZoomTolerance = 0.01

    /// `placedPointerTargets(_:windows:)` with Safari's windows read through
    /// Accessibility, and read again while none of them is the agent's or the
    /// agent's shows no page, since a window Safari has just opened can reach
    /// Accessibility after the extension sees it (see `readingWindows`).
    /// Never read again when more than one could be the agent's: waiting
    /// doesn't tell them apart.
    nonisolated static func placedPointerTargets(
        _ targets: NativePointerTargets,
        pageFocus: NativePageFocus
    ) async throws -> PlacedPointerTargets {
        guard let target = targets.placementTarget else { return try placedPointerTargets(targets, windows: []) }
        let windows = await readingWindows(pageFocus, until: { agentWindow(in: $0, target) != .missing }) {
            pageFocus.windows(target)
        }
        return try placedPointerTargets(targets, windows: windows)
    }

    /// The agent's window among Safari's, as one read of Accessibility shows them.
    enum AgentWindow: Equatable, Sendable {
        /// The one window that is the agent's, and where its page is on screen.
        case found(NativeWindowSummary, page: CGRect)
        /// No window is the agent's, or the one that is shows no page.
        case missing
        /// More than one window could be the agent's.
        case ambiguous
    }

    nonisolated static func agentWindow(in windows: [NativeWindowSummary], _ target: NativeTarget) -> AgentWindow {
        let matches = windows.filter { windowIsTarget($0, target) }
        guard matches.count <= 1 else { return .ambiguous }
        guard let window = matches.first, let page = window.page else { return .missing }
        return .found(window, page: page)
    }

    nonisolated static func pointerWindowFailure() -> ToolFailure {
        ToolFailure(
            code: "native_input_focus_failed",
            message: "MCPSafari couldn't find the window holding the agent's tab, or its page, through Accessibility, so it can't tell where the point is on screen and nothing was sent. Bring the agent's tab forward with select_tab and bringToFront, then retry.",
            retryable: true,
            recoveryAction: "ask_user"
        )
    }

    /// Whether a window's title is its tab's. A window of a Safari profile other
    /// than the default one puts the profile's name first, as in
    /// "Work \u{2014} Example Domain", so the tab's title may follow it.
    nonisolated static func windowTitle(_ windowTitle: String?, shows tabTitle: String) -> Bool {
        guard let windowTitle else { return false }
        return windowTitle == tabTitle || windowTitle.hasSuffix(" \u{2014} " + tabTitle)
    }

    /// The digest the extension sends for a tab's address, made the same way:
    /// SHA-256 of everything before the first `#`, in lowercase hex.
    nonisolated static func urlDigest(_ url: String) -> String {
        let page = url.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? url
        return SHA256.hash(data: Data(page.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Which control has the keyboard, in the terms a person would use.
    nonisolated static func keyboardHolder(_ element: FocusedElementSummary?, target: NativeTarget) -> KeyboardHolder {
        guard let element else { return .unknown }
        guard element.applicationIsSafari else { return .otherApplication(element.applicationName) }
        if let window = element.window, !windowIsTarget(window, target) {
            return .otherSafariWindow(title: window.title)
        }
        if element.inPage { return .page }
        let words = [element.description, element.identifier, element.placeholder, element.title]
            .compactMap { $0?.lowercased() }
            .joined(separator: " ")
        let isTextField = ["AXTextField", "AXSearchField", "AXComboBox"].contains(element.role ?? "")
            || element.subrole == "AXSearchField"
        if isTextField, ["address", "smart search", "website name", "url"].contains(where: words.contains) {
            return .addressBar
        }
        if isTextField, words.contains("find") {
            return .findBar
        }
        let name = element.description ?? element.title ?? element.role
        return name.map { .safariControl($0) } ?? .unknown
    }

    /// The refusal once the page could not be given the keyboard, saying where
    /// the keyboard is so the user can be told exactly where to click.
    nonisolated static func pageFocusFailure(_ holder: KeyboardHolder, keyboard: Bool) -> ToolFailure {
        let place: String
        let fix: String
        switch holder {
        case .page, .unknown:
            place = "The page doesn't have the keyboard, and Accessibility can't say what does"
            fix = "Ask the user to click in the page, then retry."
        case .otherApplication(let name):
            place = "\(name ?? "Another application") has the keyboard, not Safari"
            fix = "Ask the user to bring Safari to the front and click in the page, then retry."
        case .addressBar:
            place = "Safari's address bar has the keyboard, not the page"
            fix = "Ask the user to click in the page, then retry."
        case .findBar:
            place = "Safari's find bar has the keyboard, not the page"
            fix = "Ask the user to close the find bar with Escape or click in the page, then retry."
        case .otherSafariWindow(let title):
            let named = title.flatMap { $0.isEmpty ? nil : " (\"\($0)\")" } ?? ""
            place = "Another Safari window\(named) has the keyboard, not the agent's tab"
            fix = "Bring the agent's tab forward with select_tab and bringToFront, or ask the user to click in its page, then retry."
        case .safariControl(let name):
            place = "Safari's \(name) has the keyboard, not the page"
            fix = "Ask the user to click in the page, then retry."
        }
        let field = keyboard
            ? " To type into a field, click it first with click and native: true, which focuses it the way a person's click does."
            : ""
        return ToolFailure(
            code: "native_input_focus_failed",
            message: "\(place), so nothing was sent. \(fix)\(field)",
            retryable: true,
            recoveryAction: "ask_user"
        )
    }

    /// The refusal when more than one window could be the agent's. Focusing the
    /// wrong one would hand the keyboard to a page the user has open.
    nonisolated static func ambiguousWindowFailure() -> ToolFailure {
        ToolFailure(
            code: "native_input_focus_failed",
            message: "More than one Safari window shows the agent's page at the same size, so MCPSafari can't tell which one is the agent's. Nothing was moved or sent. Ask the user to close or resize the other window, then retry. For typing, the user clicking in the agent's page also works.",
            retryable: true,
            recoveryAction: "ask_user"
        )
    }

    /// The refusal when the window in front isn't the agent's. Focusing the page
    /// in front then would hand the keyboard to whatever the user has open.
    nonisolated static func wrongWindowFailure(_ window: NativeWindowSummary?) -> ToolFailure {
        let shown = window?.title.flatMap { $0.isEmpty ? nil : " (it shows \"\($0)\")" } ?? ""
        return ToolFailure(
            code: "native_input_focus_failed",
            message: "The Safari window in front isn't the one holding the agent's tab\(shown), so MCPSafari didn't move the keyboard and nothing was sent. Bring the agent's tab forward with select_tab and bringToFront, or ask the user to, then retry.",
            retryable: true,
            recoveryAction: "ask_user"
        )
    }

    /// The target the extension attached to its refusal, if it did. An older
    /// extension attaches none, and the refusal then stands as it was.
    nonisolated static func nativeTarget(from response: BridgeResponse) -> NativeTarget? {
        guard response.errorCode == "native_input_focus_failed",
              let raw = response.data?.stringValue,
              let payload = try? JSONDecoder().decode(NativeTargetPayload.self, from: Data(raw.utf8))
        else { return nil }
        return payload.nativeTarget
    }

    private struct NativeTargetPayload: Decodable {
        let nativeTarget: NativeTarget
    }

    /// Prepares native input, giving the page the keyboard first when the
    /// extension refuses because it doesn't have it.
    ///
    /// `prepare` asks the extension; its argument says the window was confirmed
    /// to be the agent's, which lets a pointer action go on without keyboard
    /// focus, since the click itself gives the page focus. Keys never go on
    /// without it. Returns the extension's answer, success or a refusal of some
    /// other kind, and throws when the keyboard couldn't be moved into the page.
    static func prepareNativeInput(
        pointer: Bool,
        pageFocus: NativePageFocus,
        isolation: isolated (any Actor)? = #isolation,
        prepare: (_ windowVerified: Bool) async throws -> BridgeResponse
    ) async throws -> BridgeResponse {
        var last = try await prepare(false)
        guard !last.success, let target = nativeTarget(from: last) else { return last }

        // Read again while it isn't the agent's, which may still be reaching
        // Accessibility, but not when several are: waiting won't single one out.
        let front = await readingWindows(pageFocus, until: { $0.map { windowIsTarget($0, target) } == true }) {
            pageFocus.frontWindow(target)
        }
        guard let front, windowIsTarget(front, target) else {
            throw NativeInputError(failure: wrongWindowFailure(front))
        }
        let matches = await readingWindows(pageFocus, until: { $0 > 0 }) {
            pageFocus.windows(target).filter { windowIsTarget($0, target) }.count
        }
        guard matches == 1 else {
            throw NativeInputError(failure: ambiguousWindowFailure())
        }

        if await offActor({ pageFocus.focusPage() }) {
            await pageFocus.settle()
            last = try await prepare(false)
            if last.success || nativeTarget(from: last) == nil { return last }
        }

        if pointer {
            // The window is the agent's and in front, so a click lands in its page.
            last = try await prepare(true)
            if last.success || nativeTarget(from: last) == nil { return last }
        }

        let holder = keyboardHolder(await offActor { pageFocus.focusedElement() }, target: target)
        // The page holds the keyboard, so the extension refused for its own
        // reason, and that refusal says it better.
        if holder == .page { return last }
        throw NativeInputError(failure: pageFocusFailure(holder, keyboard: !pointer))
    }

    // MARK: Accessibility

    /// Runs Accessibility work off the actor, as the pointer paths run theirs.
    /// Every message to Safari can wait out the timeout, and finding a page
    /// takes many, so on the actor a busy Safari would hold up every other call
    /// to the server, the read-only ones included.
    nonisolated static func offActor<Answer: Sendable>(_ work: @Sendable () -> Answer) async -> Answer {
        work()
    }

    /// How many more times Safari's windows are read when Accessibility doesn't
    /// show the agent's yet, with `NativePageFocus.settle` between reads: about
    /// a second in all.
    nonisolated static let windowRereads = 6

    /// Reads Safari's windows through `read`, off the actor, until `found`
    /// accepts what it shows, reading again up to `windowRereads` times, and
    /// returns the last read. A window Safari has just opened, or a page that
    /// Accessibility hasn't been asked about before, can reach Accessibility a
    /// moment after the extension reports it: the window not there yet, or
    /// there without its page or the page's address. The first native click on
    /// a new window failed about half the time, and the next one worked.
    nonisolated static func readingWindows<Answer: Sendable>(
        _ pageFocus: NativePageFocus,
        until found: @Sendable (Answer) -> Bool,
        _ read: @Sendable () -> Answer
    ) async -> Answer {
        var answer = read()
        var rereads = 0
        while !found(answer), rereads < windowRereads, !Task.isCancelled {
            await pageFocus.settle()
            rereads += 1
            answer = read()
        }
        return answer
    }

    private nonisolated static func safariApplication() -> AXUIElement? {
        guard AXIsProcessTrusted(),
              let safari = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.Safari").first
        else { return nil }
        // A busy Safari must not hold up the call for the default six seconds.
        // Set on the system-wide element, the timeout holds for every element
        // this process asks (AXUIElement.h). Set on the application, it held
        // for that element alone, and every window and page found below it
        // still waited six seconds.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1)
        return AXUIElementCreateApplication(safari.processIdentifier)
    }

    private nonisolated static func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value
    }

    private nonisolated static func element(_ value: CFTypeRef?) -> AXUIElement? {
        guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return unsafeDowncast(value, to: AXUIElement.self)
    }

    private nonisolated static func string(_ element: AXUIElement, _ name: String) -> String? {
        attribute(element, name) as? String
    }

    private nonisolated static func frame(of element: AXUIElement) -> CGRect? {
        var origin = CGPoint.zero
        var size = CGSize.zero
        guard let position = attribute(element, kAXPositionAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(),
              AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &origin),
              let extent = attribute(element, kAXSizeAttribute),
              CFGetTypeID(extent) == AXValueGetTypeID(),
              AXValueGetValue(unsafeDowncast(extent, to: AXValue.self), .cgSize, &size)
        else { return nil }
        return CGRect(origin: origin, size: size)
    }

    nonisolated static func safariFocusedWindow() -> AXUIElement? {
        guard let app = safariApplication() else { return nil }
        return element(attribute(app, kAXFocusedWindowAttribute))
    }

    nonisolated static func safariWindows() -> [AXUIElement] {
        guard let app = safariApplication(),
              let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement]
        else { return [] }
        return windows
    }

    nonisolated static func windowSummary(_ window: AXUIElement, lookingFor target: NativeTarget? = nil) -> NativeWindowSummary {
        windowSummary(frame: frame(of: window) ?? .null, title: string(window, kAXTitleAttribute), lookingFor: target) {
            let page = largestWebArea(in: window)
            let url = page.flatMap { attribute($0, kAXURLAttribute) as? URL }
            return (url: url?.absoluteString, frame: page.flatMap(frame(of:)))
        }
    }

    /// A window from its frame and title, and from `page`, which finds its
    /// page and the address the page shows. Finding the page means walking the
    /// window's tree, which is most of the cost of reading a window, so when
    /// the window is wanted only to find `target`'s, a window whose size or
    /// title already rules it out isn't walked: the address could no longer
    /// make it the target's.
    nonisolated static func windowSummary(
        frame: CGRect,
        title: String?,
        lookingFor target: NativeTarget? = nil,
        page: () -> (url: String?, frame: CGRect?)
    ) -> NativeWindowSummary {
        var summary = NativeWindowSummary(frame: frame, title: title)
        if let target, !windowMayBeTarget(summary, target) { return summary }
        (summary.url, summary.page) = page()
        return summary
    }

    /// Asks Safari to focus the page of its focused window.
    nonisolated static func focusSafariWebArea() -> Bool {
        guard let window = safariFocusedWindow(), let page = largestWebArea(in: window) else { return false }
        return AXUIElementSetAttributeValue(page, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success
    }

    private nonisolated static func largestWebArea(in window: AXUIElement) -> AXUIElement? {
        largestWebArea(
            in: window,
            role: { string($0, kAXRoleAttribute) },
            area: { frame(of: $0).map { $0.width * $0.height } ?? 0 },
            children: { attribute($0, kAXChildrenAttribute) as? [AXUIElement] ?? [] }
        )
    }

    /// How many levels below the window the walk for its page goes. The page
    /// sits a few levels down; the bound keeps a cyclic or runaway tree from
    /// looping.
    nonisolated static let webAreaSearchDepth = 12

    /// How many elements the walk for a window's page asks about at most, each
    /// a message to Safari. The depth alone let it go through every element of
    /// Safari's toolbar, tab bar, sidebar and favourites down to that depth.
    /// The walk goes a level at a time and the page sits a few levels down, so
    /// only controls running to thousands of elements above the page's level
    /// would keep it from the page, and then the call fails rather than wait
    /// on them.
    nonisolated static let webAreaSearchNodeLimit = 2_000

    /// Roles whose children are rows of Safari's own controls, such as the
    /// sidebar's bookmarks or reading list, which can run to thousands and never
    /// hold a page. The walk doesn't go into them, so they can't use it up.
    nonisolated static let rowContainerRoles: Set<String> = ["AXOutline", "AXTable", "AXList", "AXBrowser", "AXGrid"]

    /// A window's page: its largest web area, since the window can also hold
    /// small ones, such as an extension's popover. A web area's own contents
    /// aren't walked, so a frame inside the page is never taken for it, and
    /// neither are lists of Safari's controls. The tree is read through the
    /// three functions, so a made-up one can stand in for Safari's.
    nonisolated static func largestWebArea<Element>(
        in window: Element,
        role: (Element) -> String?,
        area: (Element) -> CGFloat,
        children: (Element) -> [Element]
    ) -> Element? {
        var largest: (element: Element, area: CGFloat)?
        var level = [window]
        var asked = 0
        walk: for _ in 0..<webAreaSearchDepth where !level.isEmpty {
            var next: [Element] = []
            for node in level {
                guard asked < webAreaSearchNodeLimit else { break walk }
                asked += 1
                let nodeRole = role(node)
                if nodeRole == "AXWebArea" {
                    let size = area(node)
                    if size > (largest?.area ?? -1) { largest = (node, size) }
                    continue
                }
                if let nodeRole, rowContainerRoles.contains(nodeRole) { continue }
                next.append(contentsOf: children(node))
            }
            level = next
        }
        return largest?.element
    }

    nonisolated static func focusedElementSummary() -> FocusedElementSummary? {
        guard AXIsProcessTrusted() else { return nil }
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 1)
        guard let app = element(attribute(system, kAXFocusedApplicationAttribute)) else { return nil }
        var pid: pid_t = 0
        AXUIElementGetPid(app, &pid)
        let running = NSRunningApplication(processIdentifier: pid)
        var summary = FocusedElementSummary(
            applicationIsSafari: running?.bundleIdentifier == "com.apple.Safari",
            applicationName: running?.localizedName
        )
        guard let focused = element(attribute(app, kAXFocusedUIElementAttribute)) else { return summary }
        summary.role = string(focused, kAXRoleAttribute)
        summary.subrole = string(focused, kAXSubroleAttribute)
        summary.description = string(focused, kAXDescriptionAttribute)
        summary.identifier = string(focused, kAXIdentifierAttribute)
        summary.placeholder = string(focused, kAXPlaceholderValueAttribute)
        summary.title = string(focused, kAXTitleAttribute)
        summary.window = element(attribute(focused, kAXWindowAttribute)).map { windowSummary($0) }
        summary.inPage = focusedElementIsInWebArea() == true
        return summary
    }
}
