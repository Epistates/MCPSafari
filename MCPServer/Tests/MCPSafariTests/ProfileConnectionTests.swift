import Foundation
import Logging
import Testing
@testable import MCPSafari

/// Safari runs a separate extension instance per profile, and every one of them
/// authenticates against the same bridge. The bug in #54 lives entirely in how those
/// live connections interact, so these drive real loopback WebSockets: a faked
/// transport cannot reproduce one connection evicting another.
struct ProfileConnectionTests {
    private let tokenRoot = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)


    // MARK: - Harness

    /// The token files `start()` writes go to a directory of this test's own, so a
    /// running Safari never reads them, and they are removed after.
    private func withStartedBridge(
        port: UInt16,
        _ body: (WebSocketBridge, UInt16) async throws -> Void
    ) async throws {
        try FileManager.default.createDirectory(at: tokenRoot, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tokenRoot) }
        // The shipped two-second handshake deadline is for a real extension,
        // which answers in milliseconds. A URLSession client on a loaded CI
        // runner can take longer, and these tests are about routing, so the
        // deadline is the shared harness's (`withStartedBridge`), not the
        // shipped one. HandshakeHygieneTests covers the deadline itself.
        let bridge = try WebSocketBridge(
            port: port,
            logger: Logger(label: "ProfileConnectionTests"),
            tokenRoot: tokenRoot,
            handshakeDeadline: .seconds(30)
        )
        await bridge.start()
        let boundPort = await bridge.port

        do {
            try await body(bridge, boundPort)
        } catch {
            await bridge.stop()
            throw error
        }

        await bridge.stop()
    }

    /// Connects and completes the handshake, returning the server's auth reply.
    @discardableResult
    private func authenticate(
        port: UInt16,
        token: String,
        profileId: String?,
        task: URLSessionWebSocketTask
    ) async throws -> [String: Any] {
        task.resume()

        let extensionSide = TestExtension(token: token, port: port, profileId: profileId, extensionVersion: "0.3.1")
        // Through `Data`, which is Sendable where a decoded dictionary is not.
        let reply = try await withTimeout {
            try JSONSerialization.data(withJSONObject: try await extensionSide.handshake(over: task))
        }
        guard let parsed = try JSONSerialization.jsonObject(with: reply) as? [String: Any] else {
            throw BridgeTestError.unexpectedReply
        }
        return parsed
    }

    private func makeTask(port: UInt16) -> URLSessionWebSocketTask {
        URLSession.shared.webSocketTask(with: URL(string: "ws://127.0.0.1:\(port)")!)
    }

    /// Which profiles the bridge still holds, once any cancellation has landed.
    ///
    /// The bridge's own registry is the deterministic signal here: evicting a
    /// connection runs `forget()`, which drops it from `connections`, so a profile
    /// that survives is one that was not evicted. An earlier version asked the
    /// client instead, with a WebSocket ping, and that measured URLSession
    /// scheduling as much as liveness: it timed out on both sockets of one test
    /// under parallel load in CI while the same check passed elsewhere.
    private func settledProfiles(_ bridge: WebSocketBridge) async throws -> [String] {
        // Cancellation arrives through Network.framework rather than inline, so
        // give it room to land. Eviction is immediate when it happens, so this
        // only has to outlast the callback hop.
        try await Task.sleep(for: .milliseconds(250))
        return await bridge.status().profiles.map(\.id).sorted()
    }

    /// Receives one bridge request, failing rather than hanging when it never comes.
    ///
    /// The socket is closed on timeout rather than the task being cancelled:
    /// URLSession's async `receive()` does not answer task cancellation, so a
    /// pending one holds its enclosing task group open at scope exit and hangs the
    /// whole suite instead of failing one test. Closing the socket makes it throw.
    private func receiveRequest(
        on task: URLSessionWebSocketTask,
        within seconds: Double = 10
    ) async throws -> [String: Any] {
        let deadline = Task {
            try await Task.sleep(for: .seconds(seconds))
            task.cancel()
        }
        defer { deadline.cancel() }

        guard case let .string(text) = try await task.receive(),
              let parsed = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        else { throw BridgeTestError.unexpectedReply }
        return parsed
    }

    /// Answers a bridge request the way background.js does, with the correlation id.
    private func respond(
        to request: [String: Any],
        on task: URLSessionWebSocketTask,
        data: String,
        success: Bool = true
    ) async throws {
        guard let id = request["id"] as? String else { throw BridgeTestError.unexpectedReply }
        let payload: [String: Any] = [
            "id": id,
            "success": success,
            "data": success ? data : NSNull(),
            "error": success ? NSNull() : data,
        ]
        let encoded = try JSONSerialization.data(withJSONObject: payload)
        try await task.send(.string(String(decoding: encoded, as: UTF8.self)))
    }

    private enum BridgeTestError: Error {
        case unexpectedReply
        case timedOut
    }

    /// Bounds every wait on the socket. A handshake that never answers is a
    /// failure after a few seconds, which is diagnosable; hanging holds the
    /// SwiftPM build lock until someone notices.
    private func withTimeout<T: Sendable>(
        _ seconds: Double = 30,
        _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await operation() }
            group.addTask {
                try await Task.sleep(for: .seconds(seconds))
                throw BridgeTestError.timedOut
            }
            guard let result = try await group.next() else { throw BridgeTestError.timedOut }
            group.cancelAll()
            return result
        }
    }

    // MARK: - Tests

    @Test func ephemeralPortIsPublishedAndAuthenticates() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            // A zero here would make both status and the per-port token unusable.
            try #require(port != 0)
            let status = await bridge.status()
            #expect(status.requestedPort == 0)
            #expect(status.port == port)
            #expect(status.tokenFileSecure == true)
            let token = try String(contentsOfFile: tokenRoot.appendingPathComponent("tokens/\(port)").path, encoding: .utf8)
            let client = makeTask(port: port)
            defer { client.cancel() }
            let reply = try await authenticate(port: port, token: token, profileId: "default", task: client)
            #expect(reply["auth"] as? String == "ok")
        }
    }

    @Test func anotherProfilesReplyCannotConsumeAPendingRequest() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken
            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            defer { personal.cancel(); work.cancel() }
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)

            async let answered = bridge.send(action: "snapshot", timeout: 5, profileIndex: 0)
            let request = try await receiveRequest(on: personal)
            try await respond(to: request, on: work, data: "wrong profile")
            // A second request on the same socket is a barrier: its reply proves
            // the bridge has processed the preceding wrong-profile message.
            async let barrier = bridge.send(action: "tabs_query", timeout: 5, profileIndex: 1)
            let check = try await receiveRequest(on: work)
            try await respond(to: check, on: work, data: "barrier")
            _ = try await barrier
            try await respond(to: request, on: personal, data: "correct profile")
            #expect(try await answered.data?.stringValue == "correct profile")
        }
    }

    @Test func lostMutationReplyDoesNotRecommendRepeatingTheMutation() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let client = makeTask(port: port)
            defer { client.cancel() }
            try await authenticate(port: port, token: await bridge.authToken, profileId: "default", task: client)
            let requestTask = Task { try await bridge.send(action: "click", timeout: 0.2) }
            let request = try await receiveRequest(on: client)
            #expect(request["action"] as? String == "click")
            // The extension received the mutation, but its response was lost. It
            // is still alive, so it answers the check that follows the timeout.
            let check = try await receiveRequest(on: client)
            #expect(check["action"] as? String == "ping")
            try await respond(to: check, on: client, data: "pong")
            do {
                _ = try await requestTask.value
                Issue.record("Expected a timeout")
            } catch let error as WebSocketBridge.BridgeError {
                #expect(error.toolFailure.code == "bridge_timeout")
                #expect(error.toolFailure.retryable == false)
                #expect(error.toolFailure.recoveryAction == "inspect_error")
            }
            // A late reply is harmless, and the next request still works.
            try await respond(to: request, on: client, data: "late success")
            async let next = bridge.send(action: "snapshot", timeout: 5)
            let snapshot = try await receiveRequest(on: client)
            try await respond(to: snapshot, on: client, data: "current state")
            #expect(try await next.data?.stringValue == "current state")
        }
    }

    // Safari can pause the extension while its windows are hidden. Then nothing
    // answers, and the failure says so instead of describing one slow call.
    @Test func anExtensionThatAnswersNothingIsReportedAsStoppedAnswering() async throws {
        try await MCPSafariTests.withStartedBridge(port: 0, answeringCheckSeconds: 0.2) { bridge, port in
            let client = makeTask(port: port)
            defer { client.cancel() }
            try await authenticate(port: port, token: await bridge.authToken, profileId: "default", task: client)
            let requestTask = Task { try await bridge.send(action: "click", timeout: 0.2) }
            _ = try await receiveRequest(on: client)
            let check = try await receiveRequest(on: client)
            #expect(check["action"] as? String == "ping")
            do {
                _ = try await requestTask.value
                Issue.record("Expected a failure")
            } catch let error as WebSocketBridge.BridgeError {
                #expect(error.toolFailure.code == "extension_not_responding")
                #expect(error.toolFailure.retryable == false)
                #expect(error.toolFailure.recoveryAction == "ask_user")
                #expect(error.description.contains("bring a Safari window into view"))
            }
        }
    }

    // A reply that arrives while the check is out still answers the call.
    @Test func aReplyThatArrivesDuringTheCheckStillAnswers() async throws {
        try await MCPSafariTests.withStartedBridge(port: 0, answeringCheckSeconds: 5) { bridge, port in
            let client = makeTask(port: port)
            defer { client.cancel() }
            try await authenticate(port: port, token: await bridge.authToken, profileId: "default", task: client)
            let requestTask = Task { try await bridge.send(action: "snapshot", timeout: 0.2) }
            let request = try await receiveRequest(on: client)
            _ = try await receiveRequest(on: client)
            try await respond(to: request, on: client, data: "late but in time")
            #expect(try await requestTask.value.data?.stringValue == "late but in time")
        }
    }

    @Test func cancellingARequestReleasesTheWaitWithoutClosingTheProfile() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let client = makeTask(port: port)
            defer { client.cancel() }
            try await authenticate(port: port, token: await bridge.authToken, profileId: "default", task: client)
            let requestTask = Task { try await bridge.send(action: "click", timeout: 2) }
            let request = try await receiveRequest(on: client)
            requestTask.cancel()
            do {
                _ = try await requestTask.value
                Issue.record("Expected cancellation")
            } catch is CancellationError {
                // Expected: cancellation should win rather than the 2s timeout.
            } catch {
                Issue.record("Cancellation returned \(error)")
            }
            #expect(await bridge.isConnected)
            try await respond(to: request, on: client, data: "late result")
            async let next = bridge.send(action: "snapshot", timeout: 5)
            let snapshot = try await receiveRequest(on: client)
            try await respond(to: snapshot, on: client, data: "still connected")
            #expect(try await next.data?.stringValue == "still connected")
        }
    }

    @Test func twoProfilesStayConnectedInsteadOfEvictingEachOther() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)

            let personalReply = try await authenticate(
                port: port, token: token, profileId: "default", task: personal
            )
            let workReply = try await authenticate(
                port: port, token: token, profileId: "WORK-UUID", task: work
            )

            #expect(personalReply["auth"] as? String == "ok")
            #expect(workReply["auth"] as? String == "ok")
            #expect(workReply["profile"] as? String == "WORK-UUID")

            // The regression: the second handshake used to cancel the first, which
            // would leave only one of these behind.
            #expect(try await settledProfiles(bridge) == ["WORK-UUID", "default"])

            let status = await bridge.status()
            #expect(status.bridge == .authenticated)
            #expect(status.profiles.map(\.id) == ["default", "WORK-UUID"])
            #expect(status.profiles.map(\.index) == [0, 1])

            personal.cancel()
            work.cancel()
        }
    }

    @Test func aProfileReconnectingReplacesOnlyItsOwnConnection() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let work = makeTask(port: port)
            let personal = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)

            // The same profile dialling in again is a genuine reconnect, so replacing
            // its predecessor is correct. The other profile must not notice.
            let workAgain = makeTask(port: port)
            let reply = try await authenticate(
                port: port, token: token, profileId: "WORK-UUID", task: workAgain
            )
            #expect(reply["auth"] as? String == "ok")

            // Replacing WORK-UUID must not take the default profile with it.
            #expect(try await settledProfiles(bridge) == ["WORK-UUID", "default"])

            let status = await bridge.status()
            #expect(status.profiles.count == 2)
            // The index survives the reconnect, so a handle stays meaningful.
            #expect(status.profiles.first { $0.id == "WORK-UUID" }?.index == 0)

            work.cancel()
            personal.cancel()
            workAgain.cancel()
        }
    }

    @Test func aProfileDisconnectingLeavesTheOthersConnected() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)

            work.cancel(with: .goingAway, reason: nil)

            // Closing is reported through Network.framework, so poll rather than
            // assume the teardown has landed by the next line.
            var remaining = await bridge.status().profiles
            for _ in 0..<50 where remaining.count > 1 {
                try await Task.sleep(for: .milliseconds(20))
                remaining = await bridge.status().profiles
            }

            #expect(remaining.map(\.id) == ["default"])
            #expect(await bridge.isConnected)
            // The surviving profile stays put rather than being swept with the other.
            #expect(try await settledProfiles(bridge) == ["default"])

            personal.cancel()
        }
    }

    // MARK: - Routing

    @Test func aProfileIndexRoutesTheRequestToThatProfileAlone() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)

            // p1 is WORK-UUID, which is neither the default profile nor the one an
            // untargeted call would drive, so reaching it proves the routing.
            async let workAnswered: BridgeResponse = bridge.send(
                action: "tabs_query",
                params: ["tabId": AnyCodable(5)],
                timeout: 10,
                profileIndex: 1
            )

            let workRequest = try await receiveRequest(on: work)
            #expect(workRequest["action"] as? String == "tabs_query")
            #expect((workRequest["params"] as? [String: Any])?["tabId"] as? Int == 5)
            try await respond(to: workRequest, on: work, data: "work tabs")
            #expect(try await workAnswered.data?.stringValue == "work tabs")

            // Then the other way. If the first request had gone to the default
            // profile, this is the frame the default socket would be holding, and
            // its action would read tabs_query rather than snapshot.
            async let personalAnswered: BridgeResponse = bridge.send(
                action: "snapshot", timeout: 10, profileIndex: 0
            )
            let personalRequest = try await receiveRequest(on: personal)
            #expect(personalRequest["action"] as? String == "snapshot")
            try await respond(to: personalRequest, on: personal, data: "default snapshot")
            #expect(try await personalAnswered.data?.stringValue == "default snapshot")

            personal.cancel()
            work.cancel()
        }
    }

    /// A trace's stop waits for Safari only as long as its call has left. A stop
    /// that found no connection goes out when that profile is back, on that
    /// profile's connection and no other, or the trace watches the page until its
    /// own 10-minute limit.
    @Test func aTraceStopThatFoundNoConnectionIsSentWhenItsProfileIsBack() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)
            personal.cancel(with: .goingAway, reason: nil)
            var remaining = await bridge.status().profiles
            for _ in 0..<50 where remaining.count > 1 {
                try await Task.sleep(for: .milliseconds(20))
                remaining = await bridge.status().profiles
            }
            #expect(remaining.map(\.id) == ["WORK-UUID"])

            await bridge.holdTraceStop(traceID: "trace-a", tabID: 5, profileIndex: 0)

            let personalAgain = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personalAgain)
            let stop = try await receiveRequest(on: personalAgain)
            #expect(stop["action"] as? String == "stop_trace")
            let params = stop["params"] as? [String: Any]
            #expect(params?["id"] as? String == "trace-a")
            #expect(params?["tabId"] as? Int == 5)
            try await respond(to: stop, on: personalAgain, data: "{}")

            // The other profile's next frame is this request, not the stop.
            async let workAnswered: BridgeResponse = bridge.send(action: "snapshot", timeout: 10, profileIndex: 1)
            let workRequest = try await receiveRequest(on: work)
            #expect(workRequest["action"] as? String == "snapshot")
            try await respond(to: workRequest, on: work, data: "work snapshot")
            _ = try await workAnswered

            work.cancel()
            personalAgain.cancel()
        }
    }

    @Test func namingAProfileThatIsNotConnectedFailsInsteadOfFallingBack() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken
            let personal = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)

            // Answering from a different profile would be worse than refusing: the
            // caller asked for one browser window and would get another.
            await #expect(throws: WebSocketBridge.BridgeError.self) {
                _ = try await bridge.send(action: "tabs_query", timeout: 5, profileIndex: 3)
            }

            do {
                _ = try await bridge.send(action: "tabs_query", timeout: 5, profileIndex: 3)
            } catch let error as WebSocketBridge.BridgeError {
                #expect(error.description.contains("p3"))
                #expect(error.toolFailure.code == "profile_not_connected")
            }

            personal.cancel()
        }
    }

    @Test func selectingAProfilePinsWhereUntargetedCallsLand() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)

            // The default profile wins until something says otherwise.
            #expect(await bridge.connectedProfiles().first { $0.selected }?.id == "default")

            try await bridge.selectProfile(atIndex: 1)
            #expect(await bridge.connectedProfiles().first { $0.selected }?.id == "WORK-UUID")

            // No profile named, so this follows the pin to WORK-UUID rather than
            // going to the default profile it would have gone to a moment ago.
            async let answered: BridgeResponse = bridge.send(action: "snapshot", timeout: 10)
            let delivered = try await receiveRequest(on: work)
            #expect(delivered["action"] as? String == "snapshot")
            try await respond(to: delivered, on: work, data: "work snapshot")
            #expect(try await answered.data?.stringValue == "work snapshot")

            personal.cancel()
            work.cancel()
        }
    }

    @Test func aDisconnectedPinNeverRoutesToAnotherProfile() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)
            try await bridge.selectProfile(atIndex: 1)

            work.cancel(with: .goingAway, reason: nil)

            var profiles = await bridge.connectedProfiles()
            for _ in 0..<50 where profiles.count > 1 {
                try await Task.sleep(for: .milliseconds(20))
                profiles = await bridge.connectedProfiles()
            }

            #expect(profiles.map(\.id) == ["default"])
            #expect(profiles.first { $0.selected } == nil)
            #expect(await bridge.status().pinnedProfile == "p1")
            do {
                _ = try await bridge.send(action: "click", timeout: 0.1)
                Issue.record("Routed to the wrong account")
            } catch WebSocketBridge.BridgeError.profileNotConnected(1) {}

            let reconnect = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: reconnect)
            async let action = bridge.send(action: "click", timeout: 5)
            let request = try await receiveRequest(on: reconnect)
            reconnect.cancel(with: .goingAway, reason: nil)
            do {
                _ = try await action
                Issue.record("Lost reply reported as success")
            } catch let error as WebSocketBridge.BridgeError {
                #expect(error.toolFailure.code == "outcome_unknown")
                #expect(error.toolFailure.operationId == request["id"] as? String)
                #expect(!error.toolFailure.retryable)
                #expect(error.description.contains(try #require(request["id"] as? String)))
            }
            personal.cancel()
        }
    }

    @Test func broadcastReachesEveryProfileAndReportsEachSeparately() async throws {
        try await withStartedBridge(port: 0) { bridge, port in
            let token = await bridge.authToken

            let personal = makeTask(port: port)
            let work = makeTask(port: port)
            try await authenticate(port: port, token: token, profileId: "default", task: personal)
            try await authenticate(port: port, token: token, profileId: "WORK-UUID", task: work)

            async let outcomes: [WebSocketBridge.ProfileOutcome] = bridge.broadcast(
                action: "tabs_query", timeout: 10
            )

            // Both sockets are sent to at once, so both frames are already in
            // flight and the order these are read in does not matter.
            let personalRequest = try await receiveRequest(on: personal)
            let workRequest = try await receiveRequest(on: work)
            #expect(personalRequest["action"] as? String == "tabs_query")
            #expect(workRequest["action"] as? String == "tabs_query")

            try await respond(to: personalRequest, on: personal, data: "default tabs")
            // One profile refusing a read must not withhold what the other returned.
            try await respond(to: workRequest, on: work, data: "extension busy", success: false)

            let results = try await outcomes
            #expect(results.map(\.index) == [0, 1])
            #expect(results.map(\.profileID) == ["default", "WORK-UUID"])
            // Both profiles replied, so neither outcome is `.unreachable`. A
            // refusal is still a reply, which is the distinction that keeps
            // "the extension said no" apart from "nothing came back".
            guard case .answered(let fromPersonal) = results[0].reply,
                  case .answered(let fromWork) = results[1].reply
            else {
                Issue.record("Both profiles answered, so both replies should be .answered.")
                return
            }
            #expect(fromPersonal.success == true)
            #expect(fromPersonal.data?.stringValue == "default tabs")
            #expect(fromWork.success == false)
            #expect(fromWork.error == "extension busy")

            personal.cancel()
            work.cancel()
        }
    }

    @Test func anExtensionThatSendsNoProfileCountsAsTheDefault() async throws {
        // Safari sends no profile key for the default profile, so the hello may
        // carry none, a blank one, or a named one.
        let version = MCPSafariProduct.bridgeProtocolVersion
        func profile(_ extra: String) throws -> ExtensionMetadata {
            let nonce = BridgeHandshake.makeNonce()
            let hello = Data(#"{"hello":{"clientNonce":"\#(nonce)","protocolVersion":\#(version)\#(extra)}}"#.utf8)
            guard case .challenge(let pending)? = BridgeHandshake.begin(with: hello, token: "secret", port: 8089) else {
                throw BridgeTestError.unexpectedReply
            }
            return pending.metadata
        }

        #expect(try profile("") == .init(version: nil, protocolVersion: version, profileID: "default"))
        #expect(try profile(#","profileId":"   ""#) == .init(version: nil, protocolVersion: version, profileID: "default"))
        #expect(try profile(#","profileId":"WORK-UUID""#) == .init(version: nil, protocolVersion: version, profileID: "WORK-UUID"))
    }
}
