import Foundation
import Testing
@testable import MCPSafari

/// Safari's own controls can hold the keyboard while its window is in front,
/// and then no native key reaches the page. These cover moving the keyboard into
/// the page through Accessibility, only for the agent's own window, and saying
/// where the keyboard is when that can't be done.
struct NativePageFocusTests {
    private typealias Server = SafariMCPServer

    private static let address = "https://forms.example/apply"
    /// What the extension sends for that address, from Node's SHA-256.
    private static let addressDigest = "fbb7c5526aee5696b9af4a3c873d6a803163ff0ad4b6a80c8ac82995c8dfa155"
    private static let target = Server.NativeTarget(
        left: 40, top: 60, width: 1200, height: 900, title: "Nominations", urlDigest: addressDigest
    )
    private static let targetWindow = Server.NativeWindowSummary(
        frame: CGRect(x: 40, y: 60, width: 1200, height: 900),
        title: "Nominations",
        url: address
    )

    // MARK: Which window

    @Test func theAgentsWindowIsKnownByItsSizeTitleAndAddress() {
        #expect(Server.windowIsTarget(Self.targetWindow, Self.target))
        // The two sides round differently.
        let rounded = Server.NativeWindowSummary(
            frame: CGRect(x: 41, y: 59, width: 1201, height: 899), title: "Nominations", url: Self.address + "#dates"
        )
        #expect(Server.windowIsTarget(rounded, Self.target))
    }

    /// Safari puts a profile's name before the page title in that profile's
    /// windows, so an agent working in a second profile was refused in its own
    /// window.
    @Test func aWindowOfAnotherProfileIsKnownWithItsProfileNameInTheTitle() {
        let profiled = Server.NativeWindowSummary(
            frame: Self.targetWindow.frame, title: "mcpsafari_test \u{2014} Nominations", url: Self.address
        )
        #expect(Server.windowIsTarget(profiled, Self.target))
        // The name has to be the whole of what comes first: a title that merely
        // ends the same way is another page.
        let longer = Server.NativeWindowSummary(
            frame: Self.targetWindow.frame, title: "Late Nominations", url: Self.address
        )
        #expect(!Server.windowIsTarget(longer, Self.target))
        let otherTab = Server.NativeWindowSummary(
            frame: Self.targetWindow.frame, title: "mcpsafari_test \u{2014} Inbox", url: Self.address
        )
        #expect(!Server.windowIsTarget(otherTab, Self.target))
    }

    /// Safari measures a window's top from the top of its own display, so on a
    /// second display that isn't level with the main one the extension's
    /// position and Accessibility's differ (by 974 points in this layout).
    @Test func theAgentsWindowIsKnownOnADisplayThatIsNotLevelWithTheMainOne() {
        let elsewhere = Server.NativeWindowSummary(
            frame: CGRect(x: 40, y: -914, width: 1200, height: 900), title: "Nominations", url: Self.address
        )
        #expect(Server.windowIsTarget(elsewhere, Self.target))
    }

    @Test func anotherWindowIsNotTheAgentsEvenWithTheSameTitleOrSize() {
        let resized = Server.NativeWindowSummary(
            frame: CGRect(x: 40, y: 60, width: 1000, height: 900), title: "Nominations", url: Self.address
        )
        #expect(!Server.windowIsTarget(resized, Self.target))
        // Same frame, another tab showing: the agent's tab isn't the one in front.
        let otherTab = Server.NativeWindowSummary(frame: Self.targetWindow.frame, title: "Inbox", url: Self.address)
        #expect(!Server.windowIsTarget(otherTab, Self.target))
        // Same frame and title, another page.
        let otherPage = Server.NativeWindowSummary(
            frame: Self.targetWindow.frame, title: "Nominations", url: "https://forms.example/apply/2"
        )
        #expect(!Server.windowIsTarget(otherPage, Self.target))
        // An address Accessibility won't give can't be confirmed.
        let unread = Server.NativeWindowSummary(frame: Self.targetWindow.frame, title: "Nominations")
        #expect(!Server.windowIsTarget(unread, Self.target))
    }

    // MARK: Where a pointer point is on screen

    /// The agent's window on a second display that sits 974 points above the
    /// main one: Safari's screenY put the click 974 points low.
    private static let lgWindow = Server.NativeWindowSummary(
        frame: CGRect(x: -2497, y: -872, width: 1200, height: 900),
        title: "Nominations",
        url: address,
        page: CGRect(x: -2497, y: -820, width: 1185, height: 7711)
    )

    private func pointerTargets(page from: CGPoint, guess: CGPoint = CGPoint(x: -2317, y: 214)) -> Server.NativePointerTargets {
        Server.NativePointerTargets(from: guess, to: nil, pageFrom: from, pageTo: nil, target: Self.target)
    }

    @Test func aPointerPointIsPlacedFromWhereAccessibilityShowsThePage() throws {
        let placed = try Server.placedPointerTargets(pointerTargets(page: CGPoint(x: 180, y: 60)), windows: [Self.lgWindow])
        #expect(placed.from == CGPoint(x: -2317, y: -760))
        #expect(placed.window == Self.lgWindow.frame)
    }

    @Test func aScrolledPageIsPlacedFromItsMovedOrigin() throws {
        // Scrolled 500: the web area's origin moves up 500, the page point down 500.
        var scrolled = Self.lgWindow
        scrolled.page = CGRect(x: -2497, y: -1320, width: 1185, height: 7711)
        let placed = try Server.placedPointerTargets(pointerTargets(page: CGPoint(x: 180, y: 560)), windows: [scrolled])
        #expect(placed.from == CGPoint(x: -2317, y: -760))
    }

    @Test func aDragsBothEndsArePlaced() throws {
        let targets = Server.NativePointerTargets(
            from: .zero, to: .zero, pageFrom: CGPoint(x: 10, y: 20), pageTo: CGPoint(x: 110, y: 220), target: Self.target
        )
        let placed = try Server.placedPointerTargets(targets, windows: [Self.lgWindow])
        #expect(placed.from == CGPoint(x: -2487, y: -800))
        #expect(placed.to == CGPoint(x: -2387, y: -600))
    }

    /// Safari remembers a zoom for each website and draws the page's CSS pixels
    /// larger or smaller, so at 125% a point 180 pixels into the page is 225
    /// points in. The extension says the page is 948 CSS pixels wide, and
    /// Accessibility shows it 1185 points wide.
    @Test func aZoomedPagesPointsAreScaledByItsZoom() throws {
        var targets = Server.NativePointerTargets(
            from: .zero, to: .zero, pageFrom: CGPoint(x: 180, y: 60), pageTo: CGPoint(x: 110, y: 220), target: Self.target
        )
        targets.pageWidth = 948
        let placed = try Server.placedPointerTargets(targets, windows: [Self.lgWindow])
        #expect(placed.from == CGPoint(x: -2497 + 225, y: -820 + 75))
        #expect(placed.to == CGPoint(x: -2497 + 137.5, y: -820 + 275))

        // Zoomed out to 50%, scrolled 1000 CSS pixels: the web area's origin moved up 500 points.
        var scrolled = Self.lgWindow
        scrolled.page = CGRect(x: -2497, y: -1320, width: 1185, height: 3855.5)
        var zoomedOut = pointerTargets(page: CGPoint(x: 180, y: 1060))
        zoomedOut.pageWidth = 2370
        #expect(try Server.placedPointerTargets(zoomedOut, windows: [scrolled]).from == CGPoint(x: -2497 + 90, y: -1320 + 530))
    }

    /// At 100% the two widths can differ by a fraction of a pixel, since the
    /// extension's is a whole number, and that mustn't move a point down a long page.
    @Test func aPageAtFullSizeIsPlacedAsBefore() throws {
        for width in [1185.0, 1184, 1186] {
            var targets = pointerTargets(page: CGPoint(x: 180, y: 7000))
            targets.pageWidth = width
            #expect(try Server.placedPointerTargets(targets, windows: [Self.lgWindow]).from == CGPoint(x: -2317, y: 6180))
        }
    }

    /// An extension older than this server sends no width, and its points are
    /// placed as they were, at full size, whatever the zoom.
    @Test func anExtensionThatSendsNoPageWidthIsPlacedAtFullSize() throws {
        #expect(pointerTargets(page: CGPoint(x: 180, y: 60)).pageWidth == nil)
        var zoomed = Self.lgWindow
        zoomed.page = CGRect(x: -2497, y: -820, width: 1185, height: 15422)
        let placed = try Server.placedPointerTargets(pointerTargets(page: CGPoint(x: 180, y: 60)), windows: [zoomed])
        #expect(placed.from == CGPoint(x: -2317, y: -760))
    }

    @Test func thePagesWidthIsReadFromThePointsAndIsOptional() throws {
        let points = #"{"from":{"x":1,"y":2,"pageX":180,"pageY":60},"nativeTarget":null"#
        let current = try Server.nativePointerTargets(from: AnyCodable(points + #","pageWidth":948}"#))
        #expect(current.pageWidth == 948)
        let older = try Server.nativePointerTargets(from: AnyCodable(points + "}"))
        #expect(older.pageWidth == nil)
        #expect(older.pageFrom == CGPoint(x: 180, y: 60))
    }

    @Test func anOlderExtensionsPointsAreUsedAsTheyCame() throws {
        let old = Server.NativePointerTargets(from: CGPoint(x: 160, y: 290), to: nil)
        let placed = try Server.placedPointerTargets(old, windows: [Self.lgWindow])
        #expect(placed.from == CGPoint(x: 160, y: 290))
        #expect(placed.window == nil)
    }

    @Test func aPointerPointWithNoWindowOrTwoWindowsToPlaceItInIsRefused() {
        let failure = { (windows: [Server.NativeWindowSummary]) -> ToolFailure? in
            do {
                _ = try Server.placedPointerTargets(self.pointerTargets(page: CGPoint(x: 180, y: 60)), windows: windows)
                return nil
            } catch let error as Server.NativeInputError {
                return error.failure
            } catch {
                return nil
            }
        }
        #expect(failure([])?.code == "native_input_focus_failed")
        var pageless = Self.lgWindow
        pageless.page = nil
        #expect(failure([pageless])?.code == "native_input_focus_failed")
        #expect(failure([Self.lgWindow, Self.lgWindow])?.message.contains("same") == true)
    }

    @Test func onlyTheOneWindowThatIsTheAgentsAndShowsItsPageIsFound() {
        #expect(Server.agentWindow(in: [Self.lgWindow], Self.target) == .found(Self.lgWindow, page: Self.lgWindow.page!))
        var pageless = Self.lgWindow
        pageless.page = nil
        #expect(Server.agentWindow(in: [pageless], Self.target) == .missing)
        #expect(Server.agentWindow(in: [], Self.target) == .missing)
        #expect(Server.agentWindow(in: [Self.lgWindow, pageless], Self.target) == .ambiguous)
    }

    // MARK: Finding a window's page

    /// A made-up Accessibility tree: each node's role, the area of its frame,
    /// and its children, with every role asked for counted.
    private struct FakeTree {
        var roles: [Int: String] = [:]
        var areas: [Int: CGFloat] = [:]
        var children: [Int: [Int]] = [:]

        func largestWebArea() -> (page: Int?, asked: Int) {
            var asked = 0
            let page = Server.largestWebArea(
                in: 0,
                role: { asked += 1; return roles[$0] },
                area: { areas[$0] ?? 0 },
                children: { children[$0] ?? [] }
            )
            return (page, asked)
        }
    }

    @Test func aWindowsPageIsItsLargestWebAreaAndAFrameInsideItIsNeverTaken() {
        let tree = FakeTree(
            // 2 is an extension's popover; 5 is a frame inside the page, 4.
            roles: [2: "AXWebArea", 4: "AXWebArea", 5: "AXWebArea"],
            areas: [2: 120_000, 4: 1_080_000, 5: 4_000_000],
            children: [0: [1, 3], 1: [2], 3: [4], 4: [5]]
        )
        #expect(tree.largestWebArea().page == 4)
    }

    @Test func aCyclicTreeIsWalkedOnlySoDeep() {
        let tree = FakeTree(children: [0: [0]])
        let walk = tree.largestWebArea()
        #expect(walk.page == nil)
        #expect(walk.asked == Server.webAreaSearchDepth)
    }

    /// Ten thousand nodes, ten children each and five levels deep, with no page
    /// anywhere: a depth bound alone walked every one of them.
    private static func hugeTree() -> FakeTree {
        var tree = FakeTree()
        for node in 0..<1000 { tree.children[node] = Array((node * 10 + 1)...(node * 10 + 10)) }
        return tree
    }

    @Test func theWalkStopsAtItsNodeLimitInAHugeTree() {
        let walk = Self.hugeTree().largestWebArea()
        #expect(walk.page == nil)
        #expect(walk.asked == Server.webAreaSearchNodeLimit)
    }

    /// A sidebar of five thousand bookmarks sits level with the page. Its rows
    /// are Safari's own controls and never hold a page, so they don't use up
    /// the walk before it gets there.
    @Test func aLongSidebarListDoesNotHideThePage() {
        var tree = FakeTree(
            roles: [1: "AXOutline", 4: "AXWebArea"],
            areas: [4: 1_080_000],
            children: [0: [1, 2], 2: [3], 3: [4]]
        )
        let rows = Array(100...5_099)
        tree.children[1] = rows
        for row in rows { tree.children[row] = [row + 10_000] }
        let walk = tree.largestWebArea()
        #expect(walk.page == 4)
        #expect(walk.asked < 10)
    }

    @Test func aPageNearTheTopOfAHugeTreeIsStillFound() {
        var tree = Self.hugeTree()
        tree.roles[3] = "AXWebArea"
        tree.areas[3] = 1_080_000
        #expect(tree.largestWebArea().page == 3)
    }

    /// Walking a window for its page is the slow part of reading it, so only a
    /// window that could be the agent's by its size and title is walked.
    @Test func aWindowIsWalkedForItsPageOnlyWhenItsSizeAndTitleCouldBeTheAgents() {
        var walked: [String] = []
        func summary(_ frame: CGRect, _ title: String, lookingFor target: Server.NativeTarget? = Self.target) -> Server.NativeWindowSummary {
            Server.windowSummary(frame: frame, title: title, lookingFor: target) {
                walked.append(title)
                return (url: Self.address, frame: CGRect(x: 40, y: 112, width: 1200, height: 848))
            }
        }
        let narrower = summary(CGRect(x: 40, y: 60, width: 1000, height: 900), "Nominations")
        let otherTab = summary(Self.targetWindow.frame, "Inbox")
        let agents = summary(CGRect(x: 41, y: 59, width: 1201, height: 899), "Nominations")
        #expect(walked == ["Nominations"])
        #expect(narrower.page == nil && narrower.url == nil)
        #expect(otherTab.page == nil && otherTab.url == nil)
        #expect(agents.url == Self.address)
        #expect(agents.page == CGRect(x: 40, y: 112, width: 1200, height: 848))
        #expect(Server.windowIsTarget(agents, Self.target))

        // With no target to compare against, every window is walked.
        _ = summary(CGRect(x: 0, y: 0, width: 600, height: 400), "Mail", lookingFor: nil)
        #expect(walked == ["Nominations", "Mail"])
    }

    @Test func theAddressDigestMatchesTheExtensionsAndIgnoresTheFragment() {
        #expect(Server.urlDigest(Self.address) == Self.addressDigest)
        #expect(Server.urlDigest(Self.address + "#section") == Self.addressDigest)
    }

    @Test func aTabWithNoTitleYetIsMatchedByFrameAlone() {
        let untitled = Server.NativeTarget(left: 40, top: 60, width: 1200, height: 900, title: "", urlDigest: "")
        let window = Server.NativeWindowSummary(frame: Self.targetWindow.frame, title: "Loading")
        #expect(Server.windowIsTarget(window, untitled))
    }

    // MARK: Who has the keyboard

    private static func safari(
        role: String = "AXTextField",
        description: String? = nil,
        placeholder: String? = nil,
        window: Server.NativeWindowSummary? = targetWindow,
        inPage: Bool = false
    ) -> Server.FocusedElementSummary {
        var summary = Server.FocusedElementSummary(applicationIsSafari: true, applicationName: "Safari")
        summary.role = role
        summary.description = description
        summary.placeholder = placeholder
        summary.window = window
        summary.inPage = inPage
        return summary
    }

    @Test func theAddressBarIsNamedAsSuch() {
        #expect(Server.keyboardHolder(Self.safari(description: "Smart Search Field"), target: Self.target) == .addressBar)
        #expect(Server.keyboardHolder(
            Self.safari(placeholder: "Search or enter website name"), target: Self.target
        ) == .addressBar)
    }

    @Test func theFindBarIsNamedAsSuch() {
        #expect(Server.keyboardHolder(Self.safari(role: "AXSearchField", description: "Find"), target: Self.target) == .findBar)
    }

    @Test func anotherApplicationOrWindowIsNamedAsSuch() {
        let terminal = Server.FocusedElementSummary(applicationIsSafari: false, applicationName: "Terminal")
        #expect(Server.keyboardHolder(terminal, target: Self.target) == .otherApplication("Terminal"))

        let elsewhere = Server.NativeWindowSummary(frame: CGRect(x: 0, y: 0, width: 600, height: 400), title: "Inbox")
        #expect(Server.keyboardHolder(
            Self.safari(description: "Smart Search Field", window: elsewhere), target: Self.target
        ) == .otherSafariWindow(title: "Inbox"))
    }

    @Test func aControlInThePageIsThePage() {
        #expect(Server.keyboardHolder(Self.safari(description: "Email", inPage: true), target: Self.target) == .page)
    }

    @Test func otherControlsAreNamedAsAccessibilityDescribesThem() {
        #expect(Server.keyboardHolder(Self.safari(role: "AXButton", description: "Sidebar"), target: Self.target)
            == .safariControl("Sidebar"))
        #expect(Server.keyboardHolder(nil, target: Self.target) == .unknown)
    }

    // MARK: What the caller is told

    @Test func theRefusalSaysWhereTheKeyboardIsAndWhatTheUserShouldDo() {
        let failure = Server.pageFocusFailure(.addressBar, keyboard: true)
        #expect(failure.code == "native_input_focus_failed")
        #expect(failure.recoveryAction == "ask_user")
        #expect(failure.retryable)
        #expect(failure.message.hasPrefix("Safari's address bar has the keyboard, not the page, so nothing was sent."))
        #expect(failure.message.contains("click in the page"))
        #expect(failure.message.contains("click and native: true"))

        // A click is itself the way into the page, so it isn't told to click first.
        #expect(!Server.pageFocusFailure(.addressBar, keyboard: false).message.contains("native: true"))
        #expect(Server.pageFocusFailure(.otherSafariWindow(title: "Inbox"), keyboard: true).message
            .hasPrefix("Another Safari window (\"Inbox\") has the keyboard"))
    }

    // MARK: The whole step

    private final class Calls: @unchecked Sendable {
        private let lock = NSLock()
        private var prepared: [Bool] = []
        private var focused = 0
        private var settled = 0
        func prepare(_ verified: Bool) { lock.withLock { prepared.append(verified) } }
        func focus() { lock.withLock { focused += 1 } }
        func settle() { lock.withLock { settled += 1 } }
        var preparations: [Bool] { lock.withLock { prepared } }
        var focusRequests: Int { lock.withLock { focused } }
        var settles: Int { lock.withLock { settled } }
    }

    /// What Accessibility answers on each read, as it changes while a window
    /// Safari has just opened reaches it; the last answer repeats.
    private final class Reads<Answer: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var answers: [Answer]
        private var reads = 0
        init(_ answers: Answer...) { self.answers = answers }
        func next() -> Answer {
            lock.withLock {
                reads += 1
                return answers.count > 1 ? answers.removeFirst() : answers[0]
            }
        }
        var count: Int { lock.withLock { reads } }
    }

    private static func focus(
        _ calls: Calls,
        fronts: Reads<Server.NativeWindowSummary?> = Reads(targetWindow),
        windows: Reads<[Server.NativeWindowSummary]>
    ) -> Server.NativePageFocus {
        Server.NativePageFocus(
            frontWindow: { _ in fronts.next() },
            windows: { _ in windows.next() },
            focusPage: { calls.focus(); return true },
            focusedElement: { safari(description: "Smart Search Field") },
            settle: { calls.settle() }
        )
    }

    private static func failure(_ body: () async throws -> Void) async -> ToolFailure? {
        do {
            try await body()
            return nil
        } catch let error as Server.NativeInputError {
            return error.failure
        } catch {
            return nil
        }
    }

    private static func response(_ success: Bool, target: Server.NativeTarget? = Self.target, code: String = "native_input_focus_failed") -> BridgeResponse {
        let data = target.map { t in
            AnyCodable(#"{"nativeTarget":{"left":\#(t.left),"top":\#(t.top),"width":\#(t.width),"height":\#(t.height),"title":"\#(t.title ?? "")","urlDigest":"\#(t.urlDigest ?? "")"}}"#)
        }
        return BridgeResponse(
            id: "r1",
            success: success,
            data: success ? AnyCodable("Safari is ready for native input") : data,
            error: success ? nil : "The page does not have focus",
            errorCode: success ? nil : code,
            retryable: success ? nil : true,
            recoveryAction: success ? nil : "retry",
            resolvedTabId: 7,
            profileIndex: 0
        )
    }

    private static func focus(
        _ calls: Calls,
        front: Server.NativeWindowSummary? = targetWindow,
        others: [Server.NativeWindowSummary] = [],
        moves: Bool = true,
        holder: Server.FocusedElementSummary? = safari(description: "Smart Search Field")
    ) -> Server.NativePageFocus {
        Server.NativePageFocus(
            frontWindow: { _ in front },
            windows: { _ in (front.map { [$0] } ?? []) + others },
            focusPage: { calls.focus(); return moves },
            focusedElement: { holder },
            settle: { calls.settle() }
        )
    }

    // MARK: A window that reaches Accessibility late

    /// A window Safari has just opened, or a page Accessibility hasn't been
    /// asked about before, can show there a moment after the extension sees it:
    /// the first native click on a new window failed about half the time.
    @Test func aPointerPointWaitsForTheAgentsWindowToReachAccessibility() async throws {
        let calls = Calls()
        let windows = Reads<[Server.NativeWindowSummary]>([], [], [Self.lgWindow])
        let placed = try await Server.placedPointerTargets(
            pointerTargets(page: CGPoint(x: 180, y: 60)),
            pageFocus: Self.focus(calls, windows: windows)
        )
        #expect(placed.from == CGPoint(x: -2317, y: -760))
        #expect(windows.count == 3)
        #expect(calls.settles == 2)
    }

    @Test func aPointerPointWaitsForTheAgentsPageToReachAccessibility() async throws {
        // No web area yet, so no address; then the address without the page's frame.
        var unread = Self.lgWindow
        unread.url = nil
        unread.page = nil
        var pageless = Self.lgWindow
        pageless.page = nil
        let calls = Calls()
        let windows = Reads<[Server.NativeWindowSummary]>([unread], [pageless], [Self.lgWindow])
        let placed = try await Server.placedPointerTargets(
            pointerTargets(page: CGPoint(x: 180, y: 60)),
            pageFocus: Self.focus(calls, windows: windows)
        )
        #expect(placed.from == CGPoint(x: -2317, y: -760))
        #expect(windows.count == 3)
    }

    @Test func aPointerPointIsRefusedOnceTheAgentsWindowHasHadAboutASecondToShow() async {
        let calls = Calls()
        let windows = Reads<[Server.NativeWindowSummary]>([])
        let failure = await Self.failure {
            _ = try await Server.placedPointerTargets(
                pointerTargets(page: CGPoint(x: 180, y: 60)),
                pageFocus: Self.focus(calls, windows: windows)
            )
        }
        #expect(failure?.message == Server.pointerWindowFailure().message)
        #expect(windows.count == 1 + Server.windowRereads)
        #expect(calls.settles == Server.windowRereads)
    }

    /// Waiting can't tell two windows apart, so that refusal comes at once.
    @Test func twoWindowsThatCouldBeTheAgentsAreRefusedWithoutWaiting() async {
        let calls = Calls()
        let windows = Reads<[Server.NativeWindowSummary]>([Self.lgWindow, Self.lgWindow])
        let failure = await Self.failure {
            _ = try await Server.placedPointerTargets(
                pointerTargets(page: CGPoint(x: 180, y: 60)),
                pageFocus: Self.focus(calls, windows: windows)
            )
        }
        #expect(failure?.message == Server.ambiguousWindowFailure().message)
        #expect(windows.count == 1)
        #expect(calls.settles == 0)
    }

    @Test func anOlderExtensionsPointsDontWaitOnAccessibility() async throws {
        let calls = Calls()
        let windows = Reads<[Server.NativeWindowSummary]>([])
        let old = Server.NativePointerTargets(from: CGPoint(x: 160, y: 290), to: nil)
        let placed = try await Server.placedPointerTargets(old, pageFocus: Self.focus(calls, windows: windows))
        #expect(placed.from == CGPoint(x: 160, y: 290))
        #expect(windows.count == 0)
    }

    /// The same holds for the window in front, which is checked before the
    /// keyboard is moved into its page.
    @Test func theWindowInFrontIsWaitedForUntilAccessibilityShowsItWhole() async throws {
        var unread = Self.targetWindow
        unread.url = nil
        let calls = Calls()
        let fronts = Reads<Server.NativeWindowSummary?>(nil, unread, Self.targetWindow)
        let windows = Reads<[Server.NativeWindowSummary]>([], [Self.targetWindow])
        let result = try await Server.prepareNativeInput(
            pointer: false,
            pageFocus: Self.focus(calls, fronts: fronts, windows: windows)
        ) { verified in
            calls.prepare(verified)
            return Self.response(calls.preparations.count > 1)
        }
        #expect(result.success)
        #expect(fronts.count == 3)
        #expect(windows.count == 2)
        #expect(calls.focusRequests == 1)
    }

    /// Accessibility can be slow to answer, and on the server's actor a slow
    /// answer would hold up every other call to the server.
    @MainActor @Test func accessibilityIsAskedOffTheCallersActor() async throws {
        final class Threads: @unchecked Sendable {
            private let lock = NSLock()
            private var main: [Bool] = []
            func record() { lock.withLock { main.append(Thread.isMainThread) } }
            var onMainThread: [Bool] { lock.withLock { main } }
        }
        let threads = Threads()
        let focus = Server.NativePageFocus(
            frontWindow: { _ in threads.record(); return Self.targetWindow },
            windows: { _ in threads.record(); return [Self.targetWindow] },
            focusPage: { threads.record(); return false },
            focusedElement: { threads.record(); return Self.safari(description: "Smart Search Field") },
            settle: {}
        )
        await #expect(throws: Server.NativeInputError.self) {
            _ = try await Server.prepareNativeInput(pointer: false, pageFocus: focus) { _ in Self.response(false) }
        }
        // The window in front, every window, the page asked to take focus, and what has it instead.
        #expect(threads.onMainThread == [false, false, false, false])
    }

    @Test func aPageThatHasTheKeyboardIsPreparedOnceAndAccessibilityIsntAsked() async throws {
        let calls = Calls()
        let result = try await Server.prepareNativeInput(pointer: false, pageFocus: Self.focus(calls)) { verified in
            calls.prepare(verified)
            return Self.response(true)
        }
        #expect(result.success)
        #expect(calls.preparations == [false])
        #expect(calls.focusRequests == 0)
    }

    @Test func theKeyboardIsMovedIntoTheAgentsPageAndThePageIsAskedAgain() async throws {
        let calls = Calls()
        let result = try await Server.prepareNativeInput(pointer: false, pageFocus: Self.focus(calls)) { verified in
            calls.prepare(verified)
            return Self.response(calls.preparations.count > 1)
        }
        #expect(result.success)
        #expect(calls.preparations == [false, false])
        #expect(calls.focusRequests == 1)
    }

    /// The safety rule: with another window in front, focusing "the page in
    /// front" would hand the keyboard to a page the user has open.
    @Test func nothingIsFocusedWhenTheWindowInFrontIsntTheAgents() async throws {
        for front in [Server.NativeWindowSummary(frame: CGRect(x: 0, y: 0, width: 800, height: 600), title: "Mail"), nil] {
            let calls = Calls()
            await #expect {
                _ = try await Server.prepareNativeInput(pointer: false, pageFocus: Self.focus(calls, front: front)) { verified in
                    calls.prepare(verified)
                    return Self.response(false)
                }
            } throws: { error in
                (error as? Server.NativeInputError)?.failure.message
                    .hasPrefix("The Safari window in front isn't the one holding the agent's tab") == true
            }
            #expect(calls.focusRequests == 0)
            #expect(calls.preparations == [false])
            // Read again in case it was the agent's still reaching Accessibility.
            #expect(calls.settles == Server.windowRereads)
        }
    }

    /// Two maximized windows on the same page agree on frame, title and address,
    /// and then there's no telling which is the agent's.
    @Test func nothingIsFocusedWhenAnotherWindowLooksJustLikeTheAgents() async throws {
        let calls = Calls()
        await #expect {
            _ = try await Server.prepareNativeInput(
                pointer: true,
                pageFocus: Self.focus(calls, others: [Self.targetWindow])
            ) { verified in
                calls.prepare(verified)
                return Self.response(false)
            }
        } throws: { error in
            (error as? Server.NativeInputError)?.failure.message
                .hasPrefix("More than one Safari window shows the agent's page") == true
        }
        #expect(calls.focusRequests == 0)
        #expect(calls.preparations == [false])
        #expect(calls.settles == 0)
    }

    @Test func keysAreRefusedWithWhereTheKeyboardIsWhenItWontMove() async throws {
        let calls = Calls()
        await #expect {
            _ = try await Server.prepareNativeInput(pointer: false, pageFocus: Self.focus(calls, moves: false)) { verified in
                calls.prepare(verified)
                return Self.response(false)
            }
        } throws: { error in
            (error as? Server.NativeInputError)?.failure.message
                .hasPrefix("Safari's address bar has the keyboard, not the page") == true
        }
        // Keys never go on without the page holding the keyboard.
        #expect(calls.preparations == [false])
    }

    @Test func aClickGoesOnInTheAgentsWindowWhenTheKeyboardWontMove() async throws {
        let calls = Calls()
        let result = try await Server.prepareNativeInput(pointer: true, pageFocus: Self.focus(calls, moves: false)) { verified in
            calls.prepare(verified)
            return Self.response(verified)
        }
        #expect(result.success)
        #expect(calls.preparations == [false, true])
    }

    @Test func aPageThatHasTheKeyboardButStillRefusesKeepsItsOwnReason() async throws {
        let calls = Calls()
        let result = try await Server.prepareNativeInput(
            pointer: false,
            pageFocus: Self.focus(calls, holder: Self.safari(description: "Email", inPage: true))
        ) { verified in
            calls.prepare(verified)
            return Self.response(false)
        }
        #expect(!result.success)
        #expect(result.error == "The page does not have focus")
        #expect(calls.preparations == [false, false])
    }

    /// An older extension attaches no window, so its refusal stands as before.
    @Test func aRefusalWithoutTheWindowStandsAsItWas() async throws {
        let calls = Calls()
        let result = try await Server.prepareNativeInput(pointer: false, pageFocus: Self.focus(calls)) { verified in
            calls.prepare(verified)
            return Self.response(false, target: nil)
        }
        #expect(!result.success)
        #expect(calls.focusRequests == 0)
        #expect(calls.preparations == [false])
    }
}
