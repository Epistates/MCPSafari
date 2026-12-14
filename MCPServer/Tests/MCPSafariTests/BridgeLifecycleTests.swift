import Darwin
import Foundation
import Logging
import Testing
@testable import MCPSafari

/// `start()` returns early while `listener` is non-nil, so anything the failing
/// bind path leaves behind decides whether the bridge can ever recover. These
/// occupy the real ports rather than faking a failure, because the defect is in
/// what the sweep leaves set rather than in any computation.
struct BridgeLifecycleTests {
    private let tokenRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)

    /// The token files go to a directory of this test's own, so a running Safari
    /// never reads them and never dials these ports.
    @Test func aBridgeThatCouldNotBindStillStartsOnceAPortFreesUp() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let (first, initial) = try #require(holdFreePorts(count: 10), "no run of ten free ports to occupy")
        var held = initial
        defer { for descriptor in held { Darwin.close(descriptor) } }

        let bridge = try WebSocketBridge(
            port: first,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot
        )
        await bridge.start()

        var status = await bridge.status()
        #expect(status.listener == .failed)
        // Without a reason recorded, `doctor` and `status` report a dead bridge
        // and leave the user to guess that something else holds the ports.
        #expect(status.lastError?.code == "bridge_bind_failed")
        // The last port tried is held by someone else. Reporting it would point
        // `status` at that other server's token file.
        #expect(status.port == first)

        for descriptor in held { Darwin.close(descriptor) }
        held = []
        await bridge.start()

        status = await bridge.status()
        #expect(status.listener == .listening)
        #expect(status.lastError == nil)
        #expect(status.port == first)
        await bridge.stop()
    }

    /// "Open Safari and click the extension icon" is the wrong advice when the
    /// server never opened its port, and it is what every tool said (#154).
    @Test func everyCallSaysWhyWhenTheBridgeCouldNotBind() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let (first, held) = try #require(holdFreePorts(count: 10), "no run of ten free ports to occupy")
        defer { for descriptor in held { Darwin.close(descriptor) } }

        let bridge = try WebSocketBridge(
            port: first,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }
        let reason = try #require(await bridge.status().lastError)

        let failures = [
            await bridgeFailure { _ = try await bridge.send(action: "tabs_query") },
            await bridgeFailure { _ = try await bridge.send(action: "tabs_query", profileIndex: 0) },
            await bridgeFailure { _ = try await bridge.broadcast(action: "tabs_query") },
        ]
        for failure in failures {
            #expect(failure?.code == "bridge_unavailable")
            #expect(failure?.message.contains(reason.message) == true)
            #expect(failure?.message.contains(reason.recovery) == true)
        }
    }

    /// A port held when the client started is not a reason to stay dead for the
    /// life of the process (#154).
    @Test func aBridgeThatCouldNotBindRetriesWithoutBeingAsked() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let (first, initial) = try #require(holdFreePorts(count: 10), "no run of ten free ports to occupy")
        var held = initial
        defer { for descriptor in held { Darwin.close(descriptor) } }

        let bridge = try WebSocketBridge(
            port: first,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            rebindDelay: .milliseconds(50)
        )
        await bridge.start()
        #expect(await bridge.status().listener == .failed)

        for descriptor in held { Darwin.close(descriptor) }
        held = []

        #expect(await eventually { await bridge.status().listener == .listening })
        let status = await bridge.status()
        #expect(status.port == first)
        #expect(status.lastError == nil)
        // With the listener up, a call is back to being about the extension.
        let failure = await bridgeFailure { _ = try await bridge.send(action: "tabs_query") }
        #expect(failure?.code == "bridge_disconnected")
        await bridge.stop()
    }

    /// The listener is ready a little before its token is on disk, and a socket
    /// accepted in that gap used to be cancelled before the upgrade, which the
    /// extension saw as a bridge that hung up on it for no reason (#156). This
    /// holds the bridge in that gap and dials into it.
    @Test func aDialInsideTheStartupGapIsHeldAndThenServed() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let (gateStream, gate) = AsyncStream<Void>.makeStream()
        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            beforeTokenPublication: { for await _ in gateStream { break } }
        )
        let starting = Task { await bridge.start() }
        defer { gate.finish(); Task { await bridge.stop() } }

        // The listener accepts TCP as soon as it is ready, which is before the
        // hook above returns, so this connects inside the gap. The port is the one
        // the system chose, known once the listener is up. A loop with no pause
        // between tries kept the thread the listener needed to come up.
        var dialled: RawSocket?
        _ = await eventually(timeout: .seconds(10)) {
            let port = await bridge.port
            if port != 0 { dialled = RawSocket.dial(port: port) }
            return dialled != nil
        }
        let socket = try #require(dialled, "the listener never came up")

        // Held means silent. A cancelled socket instead reads end-of-file or is reset.
        #expect(await socket.reply(within: 0.3) == .silent, "the socket is neither served nor dropped yet")

        gate.yield()
        await starting.value

        #expect(await socket.reply() == .upgraded)
    }

    /// `start()` is launched from an unstructured task, so it can be scheduled after
    /// the `stop()` that follows it, and that wrote a token file and a pid file just
    /// before the process exited. Stopping is final.
    @Test func aStoppedBridgeStaysStopped() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot
        )
        await bridge.start()
        #expect(await bridge.status().listener == .listening)

        await bridge.stop()
        #expect(await bridge.status().listener == .stopped)

        await bridge.start()
        #expect(await bridge.status().listener == .stopped)
        let written = (try? FileManager.default.contentsOfDirectory(atPath: tokenRoot.appendingPathComponent("tokens").path)) ?? []
        #expect(written.isEmpty, "a start after stop published \(written)")
    }

    @Test func aStartThatNeverRanBeforeStopPublishesNothing() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot
        )
        await bridge.stop()
        await bridge.start()

        #expect(await bridge.status().listener == .stopped)
        #expect(!FileManager.default.fileExists(atPath: tokenRoot.appendingPathComponent("tokens").path))
    }

    @Test func sendWaitsForDelayedExtensionAuthenticationWithinGraceWindow() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            connectGraceTimeout: .seconds(3)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }
        let boundPort = await bridge.port

        let callTask = Task {
            try await bridge.send(action: "tabs_query", timeout: 5)
        }

        // Let the call enter the grace waiter before the extension dials in.
        try await Task.sleep(for: .milliseconds(150))

        let task = URLSession.shared.webSocketTask(with: URL(string: "ws://127.0.0.1:\(boundPort)")!)
        task.resume()
        defer { task.cancel() }

        let ext = TestExtension(token: await bridge.authToken, port: boundPort, profileId: "default", extensionVersion: "0.4.0")
        _ = try await ext.handshake(over: task)

        // Answer the bridge request once the waiter wakes and dispatches it.
        guard case let .string(text) = try await task.receive(),
              let req = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let id = req["id"] as? String
        else {
            Issue.record("expected bridge request")
            return
        }
        let reply = try JSONSerialization.data(withJSONObject: ["id": id, "success": true, "data": "[]"])
        try await task.send(.string(String(decoding: reply, as: UTF8.self)))

        let response = try await callTask.value
        #expect(response.success == true)
        #expect(response.data?.stringValue == "[]")
    }

    @Test func sendFailsAfterGraceWindowExpiresWithoutExtension() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            connectGraceTimeout: .milliseconds(150)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }

        let failure = await bridgeFailure { _ = try await bridge.send(action: "tabs_query") }
        #expect(failure?.code == "bridge_disconnected")
        #expect(failure?.retryable == true)
    }

    /// The grace window is the most a call waits, never more than the call's own
    /// time: a `run_steps` step with little time left must not wait it out.
    @Test func theWaitForSafariEndsWithTheCallsOwnTime() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            connectGraceTimeout: .seconds(10)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }

        let start = ContinuousClock.now
        let sent = await bridgeFailure { _ = try await bridge.send(action: "tabs_query", timeout: 0.2) }
        let broadcast = await bridgeFailure { _ = try await bridge.broadcast(action: "tabs_query", timeout: 0.2) }
        let elapsed = ContinuousClock.now - start

        #expect(sent?.code == "bridge_disconnected")
        #expect(broadcast?.code == "bridge_disconnected")
        #expect(elapsed < .seconds(3))
    }

    /// How many frames the extension on `task` is sent before none comes for
    /// `quiet`. Ends the connection then, because a pending `receive` is ended by
    /// cancelling the task, not the Swift task.
    private func framesReceived(on task: URLSessionWebSocketTask, untilQuietFor quiet: Duration) async -> Int {
        var count = 0
        while true {
            let arrived = await withTaskGroup(of: Bool.self) { group in
                group.addTask { (try? await task.receive()) != nil }
                group.addTask {
                    try? await Task.sleep(for: quiet)
                    return false
                }
                let first = await group.next() ?? false
                if !first { task.cancel() }
                group.cancelAll()
                return first
            }
            guard arrived else { return count }
            count += 1
        }
    }

    /// The cap on requests in flight was checked before a call waited for Safari,
    /// so every call that waited through a reconnect went out once it ended, however
    /// many there were.
    @Test func callsThatWaitedForSafariAreStillHeldToTheInFlightCap() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            connectGraceTimeout: .seconds(10)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }
        let port = await bridge.port

        let count = WebSocketBridge.maxPendingRequests + 72
        let calls = (0..<count).map { _ in
            Task { await bridgeFailure { _ = try await bridge.send(action: "tabs_query", timeout: 20) } }
        }
        try await Task.sleep(for: .milliseconds(300))

        let task = webSocketTask(port: port)
        task.resume()
        defer { task.cancel() }
        _ = try await TestExtension(token: await bridge.authToken, port: port).handshake(over: task)

        #expect(await framesReceived(on: task, untilQuietFor: .seconds(1)) == WebSocketBridge.maxPendingRequests)

        await bridge.stop()
        var refused = 0
        for call in calls where await call.value?.message.contains("Too many in-flight requests") == true { refused += 1 }
        #expect(refused == count - WebSocketBridge.maxPendingRequests)
    }

    /// The wait for Safari is part of the call's time. The call's whole timeout used
    /// to start again once Safari connected, so a call could take its time twice.
    @Test func aCallThatWaitedForSafariHasOnlyTheRestOfItsTimeLeft() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            answeringCheckSeconds: 0.2,
            connectGraceTimeout: .seconds(10)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }
        let port = await bridge.port

        let start = ContinuousClock.now
        // The call notes when it ended. Reading the clock after the handshake below
        // would count a slow handshake against the call.
        let call = Task {
            let failure = await bridgeFailure { _ = try await bridge.send(action: "tabs_query", timeout: 4) }
            return (failure, ContinuousClock.now - start)
        }
        // Safari connects with 3 s of the call left, so a busy machine has time to
        // finish the handshake. A call that took its whole timeout again would still
        // run past 5 s (1 s waited, 4 s more and the check).
        try await Task.sleep(for: .milliseconds(1000))

        // An extension that connects and then answers nothing, not even the check.
        let task = webSocketTask(port: port)
        task.resume()
        defer { task.cancel() }
        _ = try await TestExtension(token: await bridge.authToken, port: port).handshake(over: task)

        let (failure, elapsed) = await call.value
        #expect(failure?.code == "extension_not_responding", "got \(String(describing: failure)) after \(elapsed)")
        #expect(elapsed >= .seconds(4))
        #expect(elapsed < .milliseconds(5000), "took \(elapsed)")
    }

    /// A call that must end by a deadline, as a `run_steps` step must end by its
    /// batch's, used to time out at the deadline and then spend the answering
    /// check past it. The check runs only when it fits before the deadline, and
    /// otherwise the call reports a plain timeout.
    @Test func aCallThatMustEndByADeadlineChecksOnlyWhenTheCheckFits() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let bridge = try WebSocketBridge(
            port: 0,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            answeringCheckSeconds: 1,
            connectGraceTimeout: .seconds(10)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }
        let port = await bridge.port

        // An extension that connects and then answers nothing, not even the check.
        let task = webSocketTask(port: port)
        task.resume()
        defer { task.cancel() }
        _ = try await TestExtension(token: await bridge.authToken, port: port).handshake(over: task)

        let start = ContinuousClock.now
        let atDeadline = await bridgeFailure {
            _ = try await bridge.send(action: "tabs_query", timeout: 0.5, endBy: ProcessInfo.processInfo.systemUptime + 0.5)
        }
        let elapsed = ContinuousClock.now - start
        #expect(atDeadline?.code == "bridge_timeout")
        #expect(elapsed < .milliseconds(1200), "took \(elapsed)")

        // With room for the check before the deadline, it still runs.
        let withRoom = await bridgeFailure {
            _ = try await bridge.send(action: "tabs_query", timeout: 0.5, endBy: ProcessInfo.processInfo.systemUptime + 5)
        }
        #expect(withRoom?.code == "extension_not_responding")
    }

    @Test func sendFailsFastWhenBridgeBindFailedDespiteGraceWindow() async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }

        let (first, held) = try #require(holdFreePorts(count: 10), "no run of ten free ports to occupy")
        defer { for descriptor in held { Darwin.close(descriptor) } }

        let bridge = try WebSocketBridge(
            port: first,
            logger: Logger(label: "BridgeLifecycleTests"),
            tokenRoot: tokenRoot,
            connectGraceTimeout: .seconds(10)
        )
        await bridge.start()
        defer { Task { await bridge.stop() } }

        let start = ContinuousClock.now
        let failure = await bridgeFailure { _ = try await bridge.send(action: "tabs_query") }
        let elapsed = ContinuousClock.now - start
        #expect(failure?.code == "bridge_unavailable")
        #expect(elapsed < .seconds(2))
    }
}
