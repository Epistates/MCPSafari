import Foundation
import Logging
import Network

/// WebSocket server that bridges MCP tool calls to the Safari extension.
///
/// Listens on a local port for a WebSocket connection from the extension's
/// background.js. Automatically falls back to successive ports if the requested
/// port is in use. Provides a request/response pattern: sends a `BridgeRequest`,
/// awaits a correlated `BridgeResponse` by matching IDs.
actor WebSocketBridge {
    private var listener: NWListener?
    /// One authenticated connection per Safari profile.
    ///
    /// Safari runs a separate, complete instance of the extension in every profile:
    /// its own background page, its own storage, its own tab ID space. They all read
    /// the same token and dial the same port. Holding a single connection here meant
    /// each instance evicted the last one, whose reconnect then evicted it back, and a
    /// two-profile setup flapped instead of working (#54).
    private var connections: [String: BridgeConnection] = [:]
    /// The only Safari profile this server may drive, fixed at launch, or nil for all.
    private let restrictedProfileID: String?
    /// Authenticated profiles outside `restrictedProfileID`, by profile id. Their
    /// sockets stay open, because an extension that is hung up on dials again for
    /// as long as the server runs. They are kept out of `connections`, which is
    /// what every read, listing and send goes through, so no call can reach one.
    private var excludedConnections: [String: BridgeConnection] = [:]
    private var reloadIssued = false
    /// Reverse lookup so a connection's own callbacks can find their profile.
    private var profileIDsByConnection: [UInt64: String] = [:]
    /// Handed out at accept time. See `BridgeConnection` for why this is not an
    /// `ObjectIdentifier`.
    private var nextConnectionID: UInt64 = 0
    private var metadataByProfile: [String: ExtensionMetadata] = [:]
    /// Profiles in the order they first authenticated. A profile keeps its index for
    /// this server's lifetime, including across its own reconnects, so the short
    /// handle in `status` does not shuffle under the caller.
    private var profileOrder: [String] = []
    /// Profile pinned by `select_tab`, driving every call that names no tab.
    private(set) var selectedProfileIndex: Int?
    /// Accepted connections that have not completed the token handshake, oldest first.
    /// Kept as a list rather than a single slot for the same reason as `connections`:
    /// a second profile dialing in must not cancel the first one mid-handshake.
    private var authenticatingConnections: [BridgeConnection] = []
    /// Challenges sent and not yet answered, by connection. A connection in
    /// `authenticatingConnections` without an entry here is still waiting to say hello.
    private(set) var pendingHandshakes: [UInt64: PendingHandshake] = [:]
    /// Sockets that arrived after the listener was ready but before its token was on
    /// disk. They are not started, so the peer's upgrade waits in the kernel, until
    /// `start()` either goes live and admits them or fails and drops them. Refusing
    /// them instead closed the extension's first dial silently (#156).
    private var connectionsAwaitingListener: [NWConnection] = []
    /// Counts `stop()` calls. A bind sweep suspends several times, so `stop()` can run
    /// in the middle of one, and without this the sweep would carry on and open a
    /// listener on a bridge that has just been shut down.
    private var lifecycleGeneration = 0
    /// Set by `stop()` and never cleared. The generation above only catches a `stop()`
    /// that lands mid-sweep. A `start()` that was queued behind `stop()`, from the
    /// unstructured task that launches it or from a retry that had already woken, ran
    /// afterwards and wrote a token file and a pid file just before the process exited.
    private var stopped = false
    /// The pending retry after a failed start, and how many have failed in a row.
    private var rebindTask: Task<Void, Never>?
    private var rebindAttempts = 0
    private struct PendingRequest {
        let connectionID: UInt64
        let action: String
        let continuation: CheckedContinuation<BridgeResponse, any Error>
        let timeoutTask: Task<Void, Never>
    }

    private var pendingRequests: [String: PendingRequest] = [:]

    private struct ConnectionWaiter {
        let profileIndex: Int?
        let continuation: CheckedContinuation<Void, any Error>
        let timeoutTask: Task<Void, Never>
    }

    private enum WaiterOutcome {
        case connected
        case timedOut
        case failed(any Error)
    }

    /// Callers waiting briefly for an extension connection to finish starting up
    /// or reconnecting instead of failing immediately with `bridge_disconnected`.
    private var connectionWaiters: [UUID: ConnectionWaiter] = [:]

    private struct HeldTraceStop {
        let traceID: String
        let tabID: Int
    }

    /// Page-trace stops that found no connection to go out on, or lost it, by
    /// profile ID. A stop waits for Safari only as long as its call has left, which in a batch
    /// can be a moment, while the extension keeps a dropped connection's traces
    /// for its server to stop when it is back. Sent then, from `authenticate`;
    /// unsent, the trace watched the page until its own 10-minute limit.
    private var heldTraceStops: [String: [HeldTraceStop]] = [:]
    /// Each one is a call that ended with Safari away. A profile that never comes
    /// back keeps only the latest, and a trace ends by itself anyway.
    private static let maxHeldTraceStops = 32
    /// The lock on this bridge's `<port>.pid` file while it owns a token. See
    /// `BridgeOwnerRecord`.
    private var ownerLock: Int32?
    /// A process that opens sockets in a loop would otherwise write a warning per
    /// socket to the one channel the MCP client shows its user. Refused pages are
    /// counted apart, so each report says how many of its own kind it stands for.
    private var refusalLog = LogThrottle(interval: .seconds(30))
    private var originRefusalLog = LogThrottle(interval: .seconds(30))
    private let logger: Logger
    private let tokenRoot: URL
    private let requestedPort: UInt16
    /// The highest port a bind sweep tries. A sweep that would run past 65535 stops there.
    private let lastPort: UInt16
    private(set) var port: UInt16
    private var listenerStatus = ListenerStatus.stopped
    private var lastError: Failure?
    /// The build turned away by the most recent protocol mismatch, reported only
    /// while no profile is connected. `doctor` has to be able to name the version
    /// it refused, and with nothing connected there is nothing better to report.
    /// A connected profile's own numbers always win.
    private var rejectedExtension: ExtensionMetadata?

    /// Who this server is, sent to each profile once it has authenticated, so the
    /// extension can name the connection in its popup.
    let instance: InstanceIdentity
    /// The MCP client behind the server, once it has introduced itself.
    private(set) var client: ClientIdentity?

    func setClient(_ client: ClientIdentity) {
        self.client = client
    }
    private let networkQueue = DispatchQueue(label: "mcp-safari.websocket", qos: .userInitiated)

    /// The secret the extension and the bridge prove to each other that they share.
    /// It is the key to the handshake's HMACs and is never sent.
    let authToken: String

    /// Stands in for a profile that reached the native handler with no
    /// `SFExtensionProfileKey`. Must match `SafariWebExtensionHandler.defaultProfileID`.
    ///
    /// Not the usual path for the default profile, despite the name. Safari 27.0.1
    /// sends the default profile's UUID like any other profile's, observed on a real
    /// run on 2026-10-08, so this id is a fallback rather than the common case.
    static let defaultProfileID = "default"

    /// Cap on connections held mid-handshake. Generous for real profile counts, and
    /// bounds what an unauthenticated local process can pin open.
    private static let maxAuthenticatingConnections = 8
    /// How many distinct profile ids this bridge will ever hand a handle to.
    private static let maxProfiles = 32
    /// How long a connection may sit without completing its handshake. The
    /// extension sends its first frame within milliseconds of the socket opening,
    /// so this only has to cover a slow machine, and every second beyond that is a
    /// second an unauthenticated peer holds one of the few slots. Injected so a
    /// test does not have to wait out the real one.
    private let handshakeDeadline: Duration
    /// How long the check that follows a timed-out request waits. The extension
    /// answers it without touching a page, so a live one replies well inside the
    /// default. Injected for the same reason as `handshakeDeadline`.
    private let answeringCheckSeconds: TimeInterval
    /// How long tool calls wait for an extension to finish connecting/reconnecting
    /// before reporting `bridge_disconnected`. Zero preserves immediate failure
    /// (the default for direct unit-test bridge construction).
    private let connectGraceTimeout: Duration
    /// How long after it starts listening a server waits for Safari's profiles to
    /// find it. Zero, the default for direct unit-test construction, adds nothing
    /// to `connectGraceTimeout`.
    private let discoveryWindow: Duration
    /// When the listener last came up and published its token, which is when
    /// Safari's profiles could start finding it.
    private var listeningSince: ContinuousClock.Instant?
    /// Runs once the listener is ready and before its token is written. The gap is
    /// real but a few milliseconds wide, so a test that wants to dial inside it has
    /// to be able to hold it open.
    private let beforeTokenPublication: (@Sendable () async -> Void)?
    /// First wait before trying to bind again after a failure; it doubles up to
    /// `maxRebindDelay`. Injected for the same reason as `handshakeDeadline`.
    private let rebindDelay: Duration
    private static let maxRebindDelay: Duration = .seconds(30)
    static let maxMessageBytes = 32 * 1024 * 1024
    static let maxPendingRequests = 128
    /// Where tokens live. The sandboxed extension reads tokens through a
    /// home-relative-path exception that the sandbox evaluates against the
    /// *resolved* path, and a directory under `~/.config` is commonly symlinked
    /// into a dotfiles repo, which puts the real file outside the granted path and
    /// makes it unreadable. `~/Library/Application Support` is effectively never
    /// symlinked, so tokens live there and nowhere else.
    ///
    /// Every component below says whether it is a directory. The one-argument
    /// `appendingPathComponent` asks the filesystem instead, and appends a
    /// trailing slash only for a path that already exists, so these constants
    /// would otherwise hold a different value depending on whether anything had
    /// created the directory before the first read. They are compared for
    /// equality in tests, and two URLs differing only by that slash are not
    /// equal.
    static let applicationSupportDirectoryURL: URL = applicationSupportDirectory()

    /// The one place that location is decided, which is why `ProtectedPaths` and the
    /// doctor follow the override below without knowing about it.
    ///
    /// `MCP_SAFARI_TOKEN_ROOT` moves it, and exists for tests that start the real
    /// server. Without it such a test writes into the directory a running Safari
    /// extension reads, which then dials the test's server, and a test can end up
    /// driving the user's actual browser. The extension reads only the standard
    /// location, so a server started with this set is one it cannot see, and
    /// `status` and `doctor` say so. A relative path is ignored here and refused by
    /// `parseCommand`: it would mean a different directory depending on where the
    /// server happened to be started.
    static func applicationSupportDirectory(
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> URL {
        if let override = tokenRootOverride(in: environment) {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return standardApplicationSupportDirectoryURL
    }

    static let tokenRootEnvironmentVariable = "MCP_SAFARI_TOKEN_ROOT"

    /// The override, when one is set to an absolute path.
    static func tokenRootOverride(
        in environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> String? {
        guard let value = environment[tokenRootEnvironmentVariable]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              value.hasPrefix("/")
        else { return nil }
        return value
    }

    /// Where the extension looks, whatever the environment says.
    static let standardApplicationSupportDirectoryURL: URL = {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library", isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
            .appendingPathComponent("MCPSafari", isDirectory: true)
    }()

    /// Directory where per-port auth tokens are written for the extension to read.
    static let tokenDirectoryURL: URL = applicationSupportDirectoryURL
        .appendingPathComponent("tokens", isDirectory: true)

    var isConnected: Bool { !connections.isEmpty }

    /// The profile that tool calls target when the caller names none.
    ///
    /// Once selected, a disconnected profile remains the only implicit target.
    private var activeProfileID: String? {
        if let selectedProfileIndex { return profileID(atIndex: selectedProfileIndex) }
        if connections[Self.defaultProfileID] != nil { return Self.defaultProfileID }
        return profileOrder.first { connections[$0] != nil }
    }

    func profileID(atIndex index: Int) -> String? {
        profileOrder.indices.contains(index) ? profileOrder[index] : nil
    }

    /// Pins the profile that untargeted calls drive. `select_tab` sets this from the
    /// handle it was given. Only another explicit selection replaces it.
    func selectProfile(atIndex index: Int) throws {
        guard let profileID = profileID(atIndex: index), connections[profileID] != nil else {
            throw BridgeError.profileNotConnected(index)
        }
        selectedProfileIndex = index
    }

    func connectedProfiles() -> [ProfileStatus] { profileStatuses() }

    /// Names for display. An unreadable file costs the names and nothing else
    /// here; resolving a name the caller gave reports it instead.
    func profileAliases() -> [String: String] {
        do {
            return try SafariProfileAliases(root: tokenRoot).load()
        } catch {
            logger.warning("\(error)")
            return [:]
        }
    }

    /// Where the profile called `text`, a name or an id, connected. Waits for it
    /// as any call waits for Safari. Never answers with another profile.
    func waitForProfile(named text: String, timeout: Duration) async throws -> Int {
        let id = try SafariProfileAliases(root: tokenRoot).resolve(text)
        guard restrictedProfileID == nil || restrictedProfileID == id else {
            throw BridgeError.namedProfileNotConnected(text)
        }
        let deadline = ContinuousClock.now + min(timeout, connectionGrace)
        while true {
            if connections[id] != nil, let index = profileOrder.firstIndex(of: id) { return index }
            if stopped || listenerStatus == .failed { throw noConnectionError() }
            guard ContinuousClock.now < deadline else {
                if listenerStatus != .listening { throw noConnectionError() }
                throw BridgeError.namedProfileNotConnected(text)
            }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    private func profileStatuses() -> [ProfileStatus] {
        let active = activeProfileID
        let aliases = profileAliases()
        return profileOrder.enumerated().compactMap { index, profileID in
            guard connections[profileID] != nil else { return nil }
            let metadata = metadataByProfile[profileID]
            return ProfileStatus(
                id: profileID,
                index: index,
                handle: "p\(index)",
                alias: aliases[profileID],
                selected: profileID == active,
                extensionVersion: metadata?.version,
                extensionProtocolVersion: metadata?.protocolVersion
            )
        }
    }

    func status() -> Status {
        let tokenFilePath = tokenFile(for: port).path
        // Whichever profile a call with no tab handle would drive, falling back
        // to a rejected build only when nothing is connected to report instead.
        let reported = activeProfileID.flatMap { metadataByProfile[$0] } ?? rejectedExtension
        let fileManager = FileManager.default
        // Only while listening, because only then is the file at `port` this bridge's.
        // After a failed bind `port` goes back to the requested one, and the file
        // there belongs to whichever other server holds it: reporting that one's
        // token as ours is a healthy answer to an unhealthy bridge.
        let tokenFileExists = listenerStatus == .listening && fileManager.fileExists(atPath: tokenFilePath)
        let permissions = tokenFileExists
            ? (try? fileManager.attributesOfItem(atPath: tokenFilePath)[.posixPermissions] as? NSNumber)?.intValue
            : nil
        let connectionStatus: ConnectionStatus = !connections.isEmpty
            ? .authenticated
            : authenticatingConnections.isEmpty ? .disconnected : .authenticating

        return Status(
            serverVersion: MCPSafariProduct.version,
            protocolVersion: MCPSafariProduct.bridgeProtocolVersion,
            requestedPort: requestedPort,
            lastPort: lastPort,
            port: port,
            listener: listenerStatus,
            bridge: connectionStatus,
            tokenFileExists: tokenFileExists,
            tokenFileSecure: tokenFileExists ? permissions == 0o600 : nil,
            tokenRootOverride: tokenRoot.standardizedFileURL == Self.standardApplicationSupportDirectoryURL.standardizedFileURL
                ? nil
                : tokenRoot.path,
            extensionVersion: reported?.version,
            extensionProtocolVersion: reported?.protocolVersion,
            profiles: profileStatuses(),
            pinnedProfile: selectedProfileIndex.map { "p\($0)" },
            restrictedToProfile: restrictedProfileID,
            lastError: lastError
        )
    }

    /// How many consecutive ports the bridge tries, starting at the requested one.
    ///
    /// The extension does not mirror this number: it dials every port that has a
    /// token file, and only a server that bound a port writes one. So any count
    /// here is found, with nothing to keep in step on the extension's side. The
    /// ceiling matches the number of discovered ports the extension will manage
    /// (`MAX_DISCOVERED_PORTS` in `background-config.js`), so a range this server
    /// can use is never wider than what the extension will dial.
    static let defaultPortCount: UInt16 = 10
    /// The lowest port a server is started on. The extension dials no port below
    /// this (`MIN_BRIDGE_PORT` in `background-bridge.js`), so a server on one would
    /// be running and unreachable.
    static let minPort: UInt16 = 1024
    static let maxPortCount: UInt16 = 64

    /// The last port of a sweep of `count` ports from `first`, held at 65535 so a
    /// range near the top of the port space shortens instead of wrapping. Port 0
    /// asks the system for any free port, which is one attempt rather than the
    /// start of a range, so the count does not apply to it.
    static func lastPort(from first: UInt16, count: UInt16) -> UInt16 {
        guard first != 0 else { return 0 }
        return UInt16(min(UInt32(UInt16.max), UInt32(first) + UInt32(max(count, 1)) - 1))
    }

    private func makeWebSocketParameters(for port: NWEndpoint.Port) -> NWParameters {
        let params = NWParameters(tls: nil)
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: port)

        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        wsOptions.maximumMessageSize = Self.maxMessageBytes

        // Turns away a browser page. Browsers do not apply same-origin to
        // WebSockets, so a page on any site can open one against a loopback port, and
        // each such socket would otherwise sit in one of the few handshake slots until
        // its deadline. Safari sends `Origin: safari-web-extension://<per-profile
        // UUID>` for the extension, measured on a real run (#121); a client with no
        // browser behind it sends none. Anything else is a page, and the token is
        // still what authenticates, so this only keeps pages from crowding out the
        // real extension.
        wsOptions.setClientRequestHandler(networkQueue) { [weak self] _, headers in
            let origins = headers.filter { $0.name.lowercased() == "origin" }.map(\.value)
            if let refused = origins.first(where: { !BridgeHandshake.isAllowedOrigin($0) }) {
                // The header is the peer's own text, so it is escaped before it is logged.
                let origin = String(reflecting: String(refused.prefix(120)))
                Task { await self?.noteRefusedOrigin(origin) }
                return NWProtocolWebSocket.Response(status: .reject, subprotocol: nil)
            }
            return NWProtocolWebSocket.Response(status: .accept, subprotocol: nil)
        }

        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        return params
    }

    /// Once per interval, like the refusal of a connection over the handshake cap.
    /// Any page the user visits can dial this port in a loop, with nothing asked of
    /// the user, and each refusal is a line the MCP client shows them.
    private func noteRefusedOrigin(_ origin: String) {
        guard let held = originRefusalLog.admit() else { return }
        let earlier = held > 0 ? " (\(held) more refused since this was last reported)" : ""
        logger.warning("Refusing a WebSocket upgrade from origin \(origin)\(earlier)")
    }

    /// Default grace window for tool calls waiting on a connecting or reconnecting
    /// Safari extension. Covers the extension's initial reconnect backoff (1s -> 2s -> 4s -> 5s)
    /// without stalling for a full bridge timeout when Safari is actually closed.
    static let defaultConnectGraceTimeout: Duration = .seconds(12)

    /// How long Safari's profiles can take to find a server that just started. Each
    /// reads the token directory on a keepalive every 15 seconds, up to 2 seconds
    /// after it, and resends a read whose reply Safari loses for up to about 6
    /// seconds more (#168).
    static let defaultDiscoveryWindow: Duration = .seconds(25)

    init(
        port: UInt16 = 8089,
        portCount: UInt16 = WebSocketBridge.defaultPortCount,
        logger: Logger,
        tokenRoot: URL = WebSocketBridge.applicationSupportDirectoryURL,
        handshakeDeadline: Duration = .seconds(2),
        rebindDelay: Duration = .seconds(2),
        answeringCheckSeconds: TimeInterval = 3,
        connectGraceTimeout: Duration = .zero,
        discoveryWindow: Duration = .zero,
        instance: InstanceIdentity = InstanceIdentity(),
        restrictedProfileID: String? = nil,
        beforeTokenPublication: (@Sendable () async -> Void)? = nil
    ) throws {
        self.instance = instance
        self.restrictedProfileID = restrictedProfileID
        self.rebindDelay = rebindDelay
        self.beforeTokenPublication = beforeTokenPublication
        self.tokenRoot = tokenRoot
        self.requestedPort = port
        self.lastPort = Self.lastPort(from: port, count: portCount)
        self.port = port
        self.logger = logger
        self.handshakeDeadline = handshakeDeadline
        self.answeringCheckSeconds = answeringCheckSeconds
        self.connectGraceTimeout = connectGraceTimeout
        self.discoveryWindow = discoveryWindow

        // Generate a random auth token. It is written after the listener binds so
        // the token filename matches the actual fallback port.
        self.authToken = UUID().uuidString
    }

    /// The per-port token file.
    ///
    /// Every component says whether it is a directory. The one-argument
    /// `appendingPathComponent` asks the filesystem instead and appends a
    /// trailing slash only for a path that already exists, so the same
    /// expression produced different values depending on whether the server had
    /// ever run. That was a real CI flake once; two callers still had that form.
    private func tokenFile(for port: UInt16) -> URL {
        tokenRoot.appendingPathComponent("tokens", isDirectory: true)
            .appendingPathComponent(String(port), isDirectory: false)
    }

    /// Who owns the token file for `port`, kept beside it as `<port>.pid`.
    ///
    /// A separate file because the token file's format is not this server's alone to
    /// change: the native handler reads the whole file as the token, and takes only
    /// files whose names are a bare port number, so a name with a suffix is ignored
    /// by it and by the extension. The pid is what lets a later server tell a token
    /// left behind by a process that died from one a live server is using.
    private func ownerFile(for port: UInt16) -> URL {
        tokenRoot.appendingPathComponent("tokens", isDirectory: true)
            .appendingPathComponent("\(port).pid", isDirectory: false)
    }

    private func writeAuthTokenFile(for port: UInt16) throws {
        let fileManager = FileManager.default
        let tokenDirectory = tokenRoot.appendingPathComponent("tokens", isDirectory: true)

        try fileManager.createDirectory(at: tokenDirectory, withIntermediateDirectories: true)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: tokenRoot.path)
        try fileManager.setAttributes([.posixPermissions: 0o700], ofItemAtPath: tokenDirectory.path)

        // The owner goes first, so a token never exists on disk without a record of
        // whose it is. The record stays locked until this bridge lets go of the token.
        if let held = ownerLock { close(held) }
        ownerLock = try BridgeOwnerRecord.claim(at: ownerFile(for: port), pid: getpid())

        let tokenFilePath = tokenFile(for: port).path
        try authToken.write(toFile: tokenFilePath, atomically: true, encoding: .utf8)
        try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tokenFilePath)
    }

    func start() async {
        guard !stopped, listener == nil else { return }
        // Whoever called this has superseded a retry that was still waiting.
        rebindTask?.cancel()
        rebindTask = nil
        removeStaleTokenFiles()
        let generation = lifecycleGeneration
        // `lastError` is left alone until a bind succeeds, so a caller who arrives
        // while a retry is mid-sweep still sees why the last attempt failed.
        listenerStatus = .binding
        // Try the requested port, then successive ports if in use
        for tryPortValue in UInt32(requestedPort)...UInt32(lastPort) {
            let tryPort = UInt16(tryPortValue)
            guard let nwPort = NWEndpoint.Port(rawValue: tryPort) else { continue }

            do {
                let newListener = try NWListener(using: makeWebSocketParameters(for: nwPort))
                self.listener = newListener

                // `.cancelled` settles an attempt as well as `.ready` and `.failed`:
                // a `stop()` that lands mid-sweep produces it, and an attempt that
                // never settled would leave `start()` suspended for good. So does
                // `.waiting`, and a deadline covers whatever else never arrives.
                // See `ListenerAttempt`.
                let (verdicts, report) = AsyncStream<Bool>.makeStream()
                newListener.stateUpdateHandler = { [weak self] state in
                    if let verdict = ListenerAttempt.verdict(for: state) { report.yield(verdict) }
                    guard let self else { return }
                    Task { await self.handleListenerState(state, listener: newListener) }
                }
                newListener.newConnectionHandler = { [weak self] newConnection in
                    guard let self else { return }
                    Task { await self.handleNewConnection(newConnection) }
                }
                newListener.start(queue: networkQueue)
                let success = await ListenerAttempt.outcome(of: verdicts)

                guard generation == lifecycleGeneration else {
                    discard(listener: newListener)
                    return
                }
                if success {
                    guard let boundPort = newListener.port?.rawValue else {
                        discard(listener: newListener)
                        continue
                    }
                    self.port = boundPort
                    if requestedPort != 0 && boundPort != requestedPort {
                        logger.info("Port \(requestedPort) in use — listening on \(boundPort) instead")
                    }
                    await beforeTokenPublication?()
                    guard generation == lifecycleGeneration else { return }
                    do {
                        try writeAuthTokenFile(for: boundPort)
                    } catch {
                        // Whatever was written before the failure is this bridge's own.
                        removeOwnedTokenFiles(for: boundPort)
                        discard(listener: newListener)
                        logger.error("Could not write auth token file for port \(boundPort): \(error)")
                        failStart(Failure(
                            code: "token_write_failed",
                            message: "Could not publish the authentication token for port \(boundPort).",
                            recovery: "Check permissions for \(tokenRoot.path). The server keeps retrying, or restart the MCP client."
                        ))
                        return
                    }
                    listenerStatus = .listening
                    listeningSince = .now
                    lastError = nil
                    rebindAttempts = 0
                    logger.info("WebSocket server listening on port \(boundPort)")
                    let waiting = connectionsAwaitingListener
                    connectionsAwaitingListener.removeAll()
                    for socket in waiting { handleNewConnection(socket) }
                    return
                } else {
                    discard(listener: newListener)
                    logger.debug("Port \(tryPort) unavailable, trying next")
                }
            } catch {
                logger.debug("Could not create listener on port \(tryPort): \(error)")
            }
        }

        let scanned = requestedPort == lastPort ? "\(requestedPort)" : "\(requestedPort)-\(lastPort)"
        logger.error("Could not bind to any port in \(scanned)")
        failStart(Failure(
            code: "bridge_bind_failed",
            message: "No free port in \(scanned) for the extension bridge.",
            recovery: "Quit whatever is holding those ports, start the server with --port on a free one, or try more ports with --port-range. The server keeps retrying."
        ))
    }

    /// Records that the bridge could not come up, and schedules another try.
    ///
    /// The process stays alive on purpose: the MCP client is still talking to it, and
    /// a port that frees up a minute later should bring the bridge back without the
    /// user restarting the client. `port` goes back to the requested one because the
    /// last port tried is not one this server holds, and `status` would otherwise
    /// point at whichever other server's token file lives there.
    private func failStart(_ failure: Failure) {
        dropConnectionsAwaitingListener()
        port = requestedPort
        listenerStatus = .failed
        lastError = failure
        failAllConnectionWaiters()
        scheduleRebind()
    }

    private func scheduleRebind() {
        let delay = min(rebindDelay * (1 << min(rebindAttempts, 10)), Self.maxRebindDelay)
        rebindAttempts += 1
        logger.info("Will try to start the extension bridge again in \(delay)")
        rebindTask = Task { [weak self] in
            do { try await Task.sleep(for: delay) } catch { return }
            await self?.rebind()
        }
    }

    private func rebind() async {
        // Let go of this task's own handle first. `start()` cancels the pending
        // retry, and a bind attempt run from a cancelled task fails at once.
        rebindTask = nil
        await start()
    }

    /// Removes this bridge's own per-port token for `port`, and nothing else.
    private func removeOwnedTokenFiles(for port: UInt16) {
        let url = tokenFile(for: port)
        if (try? String(contentsOf: url, encoding: .utf8)) == authToken {
            try? FileManager.default.removeItem(at: url)
        }
        let owner = ownerFile(for: port)
        if (try? String(contentsOf: owner, encoding: .utf8)) == String(getpid()) {
            try? FileManager.default.removeItem(at: owner)
        }
        // After the removals, so the record is never unlocked while it still names
        // a token that is about to be deleted.
        if let held = ownerLock {
            close(held)
            ownerLock = nil
        }
    }

    /// Deletes per-port tokens whose owning process is gone.
    ///
    /// A server that is killed outright, or crashes, never gets to remove its token,
    /// and the extension then keeps dialling a port nothing listens on (or, worse,
    /// one a different program has since taken). Only a token with an owner record
    /// is touched: a missing record could mean an older server that is still
    /// running, and nothing proves it is dead.
    private func removeStaleTokenFiles() {
        let fileManager = FileManager.default
        let directory = tokenRoot.appendingPathComponent("tokens", isDirectory: true)
        guard let names = try? fileManager.contentsOfDirectory(atPath: directory.path) else { return }
        for name in names where name.hasSuffix(".pid") {
            guard let port = UInt16(name.dropLast(".pid".count)) else { continue }
            let owner = ownerFile(for: port)
            // Under the record's lock, so a server that claims this port between the
            // read and the removal is not left without its files. A record whose lock
            // is held belongs to a live server and is skipped without being read.
            BridgeOwnerRecord.withAbandonedRecord(at: owner) { recordedPID in
                guard let pid = recordedPID, pid > 1, pid != getpid(), !Self.isProcessAlive(pid)
                else { return }
                logger.info("Removing the token for port \(port): its server (pid \(pid)) is gone")
                try? FileManager.default.removeItem(at: tokenFile(for: port))
                try? FileManager.default.removeItem(at: owner)
            }
        }
    }

    /// `kill` with signal 0 checks that a process exists without sending anything.
    /// Not permitted still means it exists, under another user.
    private static func isProcessAlive(_ pid: pid_t) -> Bool {
        kill(pid, 0) == 0 || errno == EPERM
    }

    /// Releases a listener this bridge is finished with.
    ///
    /// Both halves matter. `stateUpdateHandler` captures the listener and is
    /// stored on it, so the two keep each other alive until the handler is
    /// cleared. And `self.listener` has to go back to nil, because `start()`
    /// returns early while it is set: a cancelled listener left in place turns
    /// every later `start()` into a silent no-op with nothing listening.
    private func discard(listener candidate: NWListener) {
        candidate.stateUpdateHandler = nil
        candidate.newConnectionHandler = nil
        candidate.cancel()
        if listener === candidate { listener = nil }
    }

    func stop() {
        // Remove only owned per-port tokens while this listener still owns its port.
        stopped = true
        removeOwnedTokenFiles(for: port)
        lifecycleGeneration += 1
        rebindTask?.cancel()
        rebindTask = nil
        rebindAttempts = 0
        if let listener { discard(listener: listener) }
        dropConnectionsAwaitingListener()
        for pending in authenticatingConnections {
            pending.socket.stateUpdateHandler = nil
            pending.socket.cancel()
        }
        authenticatingConnections.removeAll()
        pendingHandshakes.removeAll()
        for connection in connections.values {
            connection.socket.stateUpdateHandler = nil
            connection.socket.cancel()
        }
        connections.removeAll()
        for connection in excludedConnections.values {
            connection.socket.stateUpdateHandler = nil
            connection.socket.cancel()
        }
        excludedConnections.removeAll()
        profileIDsByConnection.removeAll()
        metadataByProfile.removeAll()
        profileOrder.removeAll()
        selectedProfileIndex = nil
        listenerStatus = .stopped
        rejectedExtension = nil
        failAllConnectionWaiters()
        drainPendingRequests()
        logger.info("WebSocket server stopped")
    }

    private func hasConnection(forProfileIndex index: Int?) -> Bool {
        if let index {
            guard let profileID = profileID(atIndex: index) else { return false }
            return connections[profileID] != nil
        }
        return !connections.isEmpty
    }

    /// Waits briefly for the Safari extension (or a specific profile) to finish
    /// connecting/reconnecting before failing a tool call. Returns immediately
    /// when already connected, when the listener has permanently failed/stopped,
    /// or when `connectGraceTimeout` is zero. `timeout` is the call's own time,
    /// which caps the wait: a `run_steps` step with two seconds left must not
    /// wait twelve.
    func waitForConnection(profileIndex: Int? = nil, timeout: Duration? = nil) async throws {
        if hasConnection(forProfileIndex: profileIndex) { return }
        if stopped || listenerStatus == .failed {
            throw noConnectionError(profileIndex: profileIndex)
        }
        // If another profile is already authenticated and this index has never
        // existed, fail fast rather than waiting out the full grace window for a
        // bogus handle such as p99.
        if let profileIndex, !connections.isEmpty, self.profileID(atIndex: profileIndex) == nil {
            throw noConnectionError(profileIndex: profileIndex)
        }
        let grace = timeout.map { min($0, connectionGrace) } ?? connectionGrace
        guard grace > .zero else {
            throw noConnectionError(profileIndex: profileIndex)
        }
        try Task.checkCancellation()

        let waiterID = UUID()
        try await withTaskCancellationHandler {
            try Task.checkCancellation()
            try await withCheckedThrowingContinuation { continuation in
                if self.hasConnection(forProfileIndex: profileIndex) {
                    continuation.resume()
                    return
                }
                if self.stopped || self.listenerStatus == .failed {
                    continuation.resume(throwing: self.noConnectionError(profileIndex: profileIndex))
                    return
                }
                let timeoutTask = Task { [weak self] in
                    do {
                        try await Task.sleep(for: grace)
                    } catch { return }
                    await self?.finishConnectionWaiter(id: waiterID, outcome: .timedOut)
                }
                self.connectionWaiters[waiterID] = ConnectionWaiter(
                    profileIndex: profileIndex,
                    continuation: continuation,
                    timeoutTask: timeoutTask
                )
            }
        } onCancel: {
            Task { await self.finishConnectionWaiter(id: waiterID, outcome: .failed(CancellationError())) }
        }
    }

    /// The most a call waits for Safari to connect: the reconnect grace, or, while
    /// Safari's profiles may still be finding a server that just started, the rest
    /// of that time. A waiter wakes as soon as a profile connects, so this bounds
    /// the wait and is not how long it takes.
    private var connectionGrace: Duration {
        max(connectGraceTimeout, profileDiscoveryTimeLeft() ?? .zero)
    }

    /// How much longer Safari's profiles may take to find this server, or nil once
    /// they have had their chance, or while it is not listening.
    func profileDiscoveryTimeLeft() -> Duration? {
        guard listenerStatus == .listening, let listeningSince else { return nil }
        let left = listeningSince + discoveryWindow - .now
        return left > .zero ? left : nil
    }

    private func finishConnectionWaiter(id: UUID, outcome: WaiterOutcome) {
        guard let waiter = connectionWaiters.removeValue(forKey: id) else { return }
        waiter.timeoutTask.cancel()
        switch outcome {
        case .connected:
            waiter.continuation.resume()
        case .timedOut:
            waiter.continuation.resume(throwing: noConnectionError(profileIndex: waiter.profileIndex))
        case .failed(let error):
            waiter.continuation.resume(throwing: error)
        }
    }

    private func notifyConnectionWaiters() {
        for (id, waiter) in connectionWaiters {
            if hasConnection(forProfileIndex: waiter.profileIndex) {
                finishConnectionWaiter(id: id, outcome: .connected)
            }
        }
    }

    private func failAllConnectionWaiters() {
        for id in Array(connectionWaiters.keys) {
            finishConnectionWaiter(id: id, outcome: .timedOut)
        }
    }

    /// Pin both requests to the original authenticated socket. A reconnect
    /// alone proves nothing about a worker restart, even on the same profile.
    func reloadExtension(profileIndex: Int, timeout: TimeInterval = 20) async throws {
        guard !reloadIssued, profileDiscoveryTimeLeft() == nil,
              let profile = profileID(atIndex: profileIndex), let original = connections[profile],
              connections.count == 1, excludedConnections.isEmpty, authenticatingConnections.isEmpty,
              pendingRequests.isEmpty else {
            throw ExtensionReload.unavailable
        }
        let deadline = ContinuousClock.now.advanced(by: .seconds(timeout))
        func budget() -> Double {
            let remaining = (deadline - ContinuousClock.now).components
            return Double(remaining.seconds) + Double(remaining.attoseconds) / 1e18
        }
        let probe: BridgeResponse
        do {
            probe = try await send(action: "worker_identity", params: [:], timeout: min(3, timeout),
                                   on: original, checkOnTimeout: false)
        } catch {
            try Task.checkCancellation()
            throw ExtensionReload.unavailable
        }
        let window = min(budget(), 5)
        guard probe.success, let worker = probe.data?.stringValue, BridgeHandshake.isWellFormedNonce(worker),
              !reloadIssued, window > 0, connections.count == 1, connections[profile]?.id == original.id,
              authenticatingConnections.isEmpty, pendingRequests.isEmpty else { throw ExtensionReload.unavailable }
        try Task.checkCancellation()
        reloadIssued = true
        do {
            let ack = try await send(action: "reload_extension", params: [
                "confirm": AnyCodable(true), "workerId": AnyCodable(worker),
                "deadlineMs": AnyCodable((Date().timeIntervalSince1970 + window) * 1000),
            ], timeout: window, on: original, checkOnTimeout: false)
            if !ack.success && ack.errorCode == "maintenance_unavailable" {
                reloadIssued = false
                throw ExtensionReload.unavailable
            }
            guard ack.success, ack.data?.stringValue == worker else { throw ExtensionReload.uncertain }
            while budget() > 0 {
                try Task.checkCancellation()
                if !connections.isEmpty {
                    guard connections.count == 1, let replacement = connections[profile] else {
                        throw ExtensionReload.uncertain
                    }
                    if replacement.id != original.id {
                        let proof = try await send(action: "worker_identity", params: [:], timeout: min(3, budget()),
                                                   on: replacement, checkOnTimeout: false)
                        guard budget() > 0, proof.success, let current = proof.data?.stringValue,
                              BridgeHandshake.isWellFormedNonce(current), current != worker,
                              connections.count == 1, connections[profile]?.id == replacement.id else {
                            throw ExtensionReload.uncertain
                        }
                        return
                    }
                }
                try await Task.sleep(for: .milliseconds(50))
            }
            throw ExtensionReload.uncertain
        } catch {
            try Task.checkCancellation()
            throw reloadIssued ? ExtensionReload.uncertain : ExtensionReload.unavailable
        }
    }

    /// Send a request to one profile's extension instance and await the correlated
    /// response. `profileIndex` nil drives `activeProfileID`.
    ///
    /// `timeout` covers the whole call, including any wait for Safari to connect,
    /// so a call that waited has only the rest of it for the reply. The cap on
    /// requests in flight is checked once that wait is over, and nothing suspends
    /// between the check and the request being registered. Checked before the
    /// wait, it let through every call that waited out a reconnect, however many.
    ///
    /// `endBy`, an uptime, is when the call must be over, as a `run_steps` step must
    /// be by its batch's deadline. The answering check after a timeout then runs
    /// only if it fits before it.
    func send(
        action: String,
        params: [String: AnyCodable] = [:],
        timeout: TimeInterval = 30,
        profileIndex: Int? = nil,
        endBy: TimeInterval? = nil
    ) async throws -> BridgeResponse {
        let profileIndex = profileIndex ?? selectedProfileIndex
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        try await waitForConnection(profileIndex: profileIndex, timeout: .seconds(timeout))
        guard pendingRequests.count < Self.maxPendingRequests else {
            throw BridgeError.extensionError("Too many in-flight requests (maximum \(Self.maxPendingRequests)). Wait for pending operations to finish.")
        }
        // Safari connected just as the call's time ran out. Nothing has been sent,
        // so this is the retryable failure of a call that found no extension.
        let left = deadline - ProcessInfo.processInfo.systemUptime
        guard left > 0 else { throw noConnectionError(profileIndex: profileIndex) }
        let connection = try connection(forProfileIndex: profileIndex)
        let budget = min(left, (endBy ?? .infinity) - ProcessInfo.processInfo.systemUptime)
        guard budget > 0 else { throw BridgeError.timeout(action: action, seconds: timeout) }
        var params = params
        if ["click", "context_click", "hover", "type_text", "select_option"].contains(action),
           params["actionTimeout"] != nil || params["role"] != nil || params["scope"] != nil {
            params["actionDeadlineMs"] = AnyCodable((Date().timeIntervalSince1970 + budget) * 1000)
        }
        if params["expectNewTab"] != nil || params["expectResponsePattern"] != nil {
            params["expectDeadline"] = AnyCodable((Date().timeIntervalSince1970 + budget) * 1000)
        }
        return try await send(action: action, params: params, timeout: timeout, on: connection, replyWithin: budget, checkBy: endBy)
    }

    /// Sends on one connection, whichever profile it serves now. A request that
    /// runs out of time is followed by a trivial check on the same connection, so
    /// the failure can say whether the extension has stopped answering altogether
    /// or only this call is stuck. The check itself is never checked on.
    ///
    /// The reply is waited for `replyWindow`, or `timeout` when none is given. A
    /// failure still reports `timeout`, which is the time the caller asked for.
    private func send(
        action: String,
        params: [String: AnyCodable],
        timeout: TimeInterval,
        on connection: BridgeConnection,
        replyWithin replyWindow: TimeInterval? = nil,
        checkOnTimeout: Bool = true,
        checkBy: TimeInterval? = nil
    ) async throws -> BridgeResponse {
        let connectionID = connection.id

        let request = BridgeRequest(action: action, params: params)

        guard let data = try? JSONEncoder().encode(request) else {
            throw BridgeError.encodingFailed
        }

        guard data.count <= Self.maxMessageBytes else {
            throw BridgeError.encodingFailed
        }
        let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "ws", metadata: [metadata])

        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            // Registration and sending are synchronous on the actor. Cancellation
            // queues its removal on this same actor, so it cannot miss registration.
            return try await withCheckedThrowingContinuation { responseContinuation in
                let timeoutTask = Task { [weak self] in
                    do {
                        try await Task.sleep(for: .seconds(replyWindow ?? timeout))
                    } catch { return }
                    guard checkOnTimeout else {
                        await self?.removePendingAndResume(
                            id: request.id,
                            error: BridgeError.timeout(action: action, seconds: timeout)
                        )
                        return
                    }
                    await self?.requestTimedOut(id: request.id, action: action, seconds: timeout, on: connection, checkBy: checkBy)
                }
                self.pendingRequests[request.id] = PendingRequest(
                    connectionID: connectionID,
                    action: action,
                    continuation: responseContinuation,
                    timeoutTask: timeoutTask
                )

                connection.socket.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { [weak self] error in
                    if error != nil {
                        Task { await self?.removePendingAndResume(id: request.id, error: BridgeError.outcomeUnknown(action, request.id)) }
                    }
                })
                self.logger.debug("Sent bridge request: \(request.action) [\(request.id)]")
            }
        } onCancel: {
            // Stops waiting; it cannot retract browser work already sent over the
            // wire. Never report cancellation as evidence that a mutation did not run.
            Task { await self.removePendingAndResume(id: request.id, error: CancellationError()) }
        }
    }

    /// Sends the same request to every connected profile at once and reports what
    /// each one made of it. Used by `tabs_context`, which has to see the whole
    /// browser rather than one profile's slice of it.
    func broadcast(
        action: String,
        params: [String: AnyCodable] = [:],
        timeout: TimeInterval = 30,
        waitForConnection shouldWait: Bool = true
    ) async throws -> [ProfileOutcome] {
        if shouldWait && profileStatuses().isEmpty {
            try await waitForConnection(timeout: .seconds(timeout))
        }
        let targets = profileStatuses().map { (index: $0.index, id: $0.id, alias: $0.alias) }
        guard !targets.isEmpty else { throw noConnectionError() }

        let outcomes = await withTaskGroup(of: ProfileOutcome.self) { group in
            for target in targets {
                group.addTask {
                    do {
                        let response = try await self.send(
                            action: action,
                            params: params,
                            timeout: timeout,
                            profileIndex: target.index
                        )
                        return ProfileOutcome(
                            index: target.index, profileID: target.id, alias: target.alias,
                            reply: .answered(response)
                        )
                    } catch {
                        return ProfileOutcome(
                            index: target.index, profileID: target.id, alias: target.alias,
                            reply: .unreachable("\(error)")
                        )
                    }
                }
            }

            var outcomes: [ProfileOutcome] = []
            for await outcome in group { outcomes.append(outcome) }
            return outcomes.sorted { $0.index < $1.index }
        }

        // Cancelling is not a browser failure. Each child turns its own error
        // into `.unreachable`, including the CancellationError it gets when the
        // caller walks away, so without this a cancelled `tabs_context` reports
        // that no profile answered and blames Safari for it.
        try Task.checkCancellation()
        return outcomes
    }

    // MARK: - Private

    /// The connection a request should go out on. A named profile that is not
    /// connected is an error rather than a silent fallback: the caller asked for a
    /// specific browser window, and answering from a different one would be worse
    /// than refusing.
    private func connection(forProfileIndex index: Int?) throws -> BridgeConnection {
        guard let index else {
            guard let profileID = activeProfileID, let connection = connections[profileID] else {
                throw noConnectionError()
            }
            return connection
        }
        guard let profileID = profileID(atIndex: index), let connection = connections[profileID] else {
            throw noConnectionError(profileIndex: index)
        }
        return connection
    }

    /// Why a call has nothing to talk to. A bridge that never opened its side is a
    /// different problem from one with no extension dialled in, and only the second
    /// is fixed by opening Safari, so telling someone to do that when the port is
    /// held by another process sends them the wrong way.
    func noConnectionError(profileIndex: Int? = nil) -> BridgeError {
        if listenerStatus != .listening { return .bridgeUnavailable(lastError) }
        if let profileIndex { return .profileNotConnected(profileIndex) }
        return .notConnected
    }

    /// The request stays pending while the check runs, so a reply that arrives
    /// late still answers the call, and the check's result is then ignored.
    ///
    /// A call that must be over by `checkBy` skips a check that wouldn't finish by
    /// then and reports a plain timeout. A shorter check would call a slow
    /// extension one that has stopped answering.
    private func requestTimedOut(
        id: String,
        action: String,
        seconds: TimeInterval,
        on connection: BridgeConnection,
        checkBy: TimeInterval?
    ) async {
        guard pendingRequests[id] != nil else { return }
        let checkFits = checkBy.map { ProcessInfo.processInfo.systemUptime + answeringCheckSeconds <= $0 } ?? true
        let answering = checkFits ? await connectionAnswers(connection) : true
        removePendingAndResume(
            id: id,
            error: answering
                ? BridgeError.timeout(action: action, seconds: seconds, operationId: id)
                : BridgeError.stoppedAnswering(action: action, seconds: seconds, operationId: id)
        )
    }

    /// Whether the extension on this connection replies at all. Any reply counts,
    /// including an older extension's "Unknown action"; only silence until the
    /// deadline says it has stopped. A connection that closes is reported by the
    /// close itself, so that counts as answering here.
    private func connectionAnswers(_ connection: BridgeConnection) async -> Bool {
        do {
            _ = try await send(
                action: "ping",
                params: [:],
                timeout: answeringCheckSeconds,
                on: connection,
                checkOnTimeout: false
            )
            return true
        } catch BridgeError.timeout {
            return false
        } catch {
            return true
        }
    }

    /// Removes a pending request by ID and resumes its continuation with an error,
    /// but only if the continuation is still present (prevents double-resume).
    private func removePendingAndResume(id: String, error: any Error) {
        if let pending = pendingRequests.removeValue(forKey: id) {
            pending.timeoutTask.cancel()
            pending.continuation.resume(throwing: error)
        }
    }

    /// Registration and send run in one actor turn. Once registered, even a
    /// socket write failure cannot prove that the extension did no work.
    private func drainPendingRequests(for conn: BridgeConnection? = nil) {
        for (id, pending) in pendingRequests where conn == nil || pending.connectionID == conn?.id {
            pendingRequests.removeValue(forKey: id)
            pending.timeoutTask.cancel()
            pending.continuation.resume(throwing: BridgeError.outcomeUnknown(pending.action, id))
        }
    }

    /// Closes a connection that never finished its handshake, so a socket that
    /// opens and then says nothing cannot sit in one of the few slots forever.
    private func dropIfStillAuthenticating(_ conn: BridgeConnection) {
        guard authenticatingConnections.contains(where: { $0.id == conn.id }) else { return }
        logger.warning("Closing a connection that did not authenticate in time")
        removeAuthenticating(conn)
        conn.socket.stateUpdateHandler = nil
        conn.socket.cancel()
    }

    private func removeAuthenticating(_ conn: BridgeConnection) {
        authenticatingConnections.removeAll { $0.id == conn.id }
        pendingHandshakes.removeValue(forKey: conn.id)
    }

    private func handleListenerState(_ state: NWListener.State, listener source: NWListener) {
        guard listener === source else { return }
        switch state {
        case .failed(let error):
            // While `start()` is sweeping ports a failure just means "try the next
            // one", and the sweep decides what that adds up to. Only a listener that
            // was serving has anything to tear down.
            guard listenerStatus == .listening else { return }
            logger.error("WebSocket server failed: \(error)")
            removeOwnedTokenFiles(for: port)
            discard(listener: source)
            failStart(Failure(
                code: "bridge_listener_failed",
                message: "The extension bridge stopped listening: \(error).",
                recovery: "The server keeps retrying. If it does not recover, restart the MCP client."
            ))
        case .cancelled:
            logger.info("WebSocket server cancelled")
        default:
            break
        }
    }

    private func dropConnectionsAwaitingListener() {
        for socket in connectionsAwaitingListener { socket.cancel() }
        connectionsAwaitingListener.removeAll()
    }

    private func handleNewConnection(_ socket: NWConnection) {
        guard listenerStatus == .listening else {
            if listenerStatus == .binding,
               connectionsAwaitingListener.count < Self.maxAuthenticatingConnections {
                connectionsAwaitingListener.append(socket)
            } else {
                socket.cancel()
            }
            return
        }
        // Accept the socket, but don't make it active until the token handshake
        // succeeds. This prevents unauthenticated local clients from receiving
        // or spoofing MCP tool traffic.
        // Refuse the newest rather than evicting the oldest. Evicting took out
        // whichever connection was furthest along, which is the one most likely
        // to be the extension mid-handshake, so anything opening sockets in a
        // loop could keep Safari from ever authenticating. That is the invariant
        // stated above `authenticatingConnections`.
        if authenticatingConnections.count >= Self.maxAuthenticatingConnections {
            // Once per interval. Whatever is holding the slots can refuse itself
            // faster than anyone reads this, and each line is one the MCP client
            // shows its user.
            if let held = refusalLog.admit() {
                let earlier = held > 0 ? " (\(held) more refused since this was last reported)" : ""
                logger.warning("Refusing a connection: \(Self.maxAuthenticatingConnections) others are still mid-handshake\(earlier)")
            }
            socket.cancel()
            return
        }

        nextConnectionID += 1
        let newConnection = BridgeConnection(id: nextConnectionID, socket: socket)
        authenticatingConnections.append(newConnection)
        logger.info("Safari extension connected, awaiting authentication")

        // The other half of refusing the newest: without a deadline a handful of
        // sockets that simply never speak would hold every slot forever, and the
        // refusal above would then fall on the real extension.
        let deadline = handshakeDeadline
        Task { [weak self] in
            try? await Task.sleep(for: deadline)
            await self?.dropIfStillAuthenticating(newConnection)
        }

        socket.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            Task { await self.handleConnectionState(state, connection: newConnection) }
        }

        socket.start(queue: networkQueue)

        // Start receiving messages immediately.
        // If the first message is an auth handshake, handle it inline.
        receiveMessages(from: newConnection)
    }

    private func handleConnectionState(_ state: NWConnection.State, connection conn: BridgeConnection) {
        switch state {
        case .ready:
            logger.info("Extension connection ready")
        case .failed(let error):
            logger.error("Extension connection failed: \(error)")
            forget(conn)
        case .cancelled:
            logger.info("Extension connection closed")
            forget(conn)
        default:
            break
        }
    }

    /// Drops every trace of one connection. Safe to call for a connection that was
    /// never authenticated, and for one already superseded by a reconnect from the
    /// same profile: the identity check keeps a late `.cancelled` from the old socket
    /// from evicting the new one.
    private func forget(_ conn: BridgeConnection) {
        // Same cycle as a listener: `stateUpdateHandler` captures the connection
        // and is stored on its socket, so without this the connection and its
        // receive buffers outlive every reference dropped below, once per
        // reconnect for the life of the process.
        conn.socket.stateUpdateHandler = nil
        removeAuthenticating(conn)

        guard let profileID = profileIDsByConnection.removeValue(forKey: conn.id)
        else { return }

        if excludedConnections[profileID]?.id == conn.id { excludedConnections.removeValue(forKey: profileID) }
        if connections[profileID]?.id == conn.id {
            connections.removeValue(forKey: profileID)
            metadataByProfile.removeValue(forKey: profileID)
            logger.info("Safari extension disconnected (profile \(profileID))")
        }

        drainPendingRequests(for: conn)
    }

    private nonisolated func receiveMessages(from conn: BridgeConnection) {
        conn.socket.receiveMessage { [weak self] content, context, _, error in
            guard let self else { return }

            if let error {
                // The read loop ends here and is not re-armed below, so without
                // dropping the registry entry the profile keeps reporting as
                // connected and every later send to it waits out the full
                // timeout against a socket nobody is reading.
                Task { await self.receiveFailed(on: conn, error: error) }
                return
            }

            let opcode = (context?.protocolMetadata(definition: NWProtocolWebSocket.definition)
                as? NWProtocolWebSocket.Metadata)?.opcode

            if opcode == .close {
                self.logger.info("Extension sent close frame")
                // The peer asked to close, so tear down here rather than
                // waiting for a state transition a half-closed socket may
                // never send. The read loop is not re-armed below either.
                Task { await self.forget(conn) }
                conn.socket.cancel()
                return
            }

            // One task handles this frame and only then arms the next read.
            // Handling and re-arming used to be two tasks, and Swift orders
            // unstructured tasks however it likes, so a handshake could be
            // processed after the frame that followed it and get its own
            // connection closed as unauthenticated traffic.
            Task {
                if let data = content, opcode == .text || opcode == .binary {
                    await self.handleTextMessage(data, from: conn)
                }
                if await self.isKnownConnection(conn) {
                    self.receiveMessages(from: conn)
                }
            }
        }
    }

    /// Only a profile's failed read is an error worth showing. The read is armed
    /// before the upgrade completes, so every upgrade refused for its origin ends
    /// here too, once per attempt, and a connection that never authenticated has
    /// nothing waiting on it.
    private func receiveFailed(on conn: BridgeConnection, error: NWError) {
        if profileIDsByConnection[conn.id] != nil {
            logger.error("WebSocket receive error: \(error)")
        } else {
            logger.debug("WebSocket receive error before authentication: \(error)")
        }
        forget(conn)
    }

    private func isKnownConnection(_ conn: BridgeConnection) -> Bool {
        profileIDsByConnection[conn.id] != nil
            || authenticatingConnections.contains { $0.id == conn.id }
    }

    /// Internal so a test can deliver a frame the way a queued receive would.
    func handleTextMessage(_ data: Data, from conn: BridgeConnection) {
        // A frame can reach here after its connection was dropped: the receive that
        // read it queued this call, and the handshake deadline ran in between. A
        // hello taken then left a `pendingHandshakes` entry nothing would ever
        // remove, and answered on a socket that was already cancelled.
        guard isKnownConnection(conn) else { return }

        // A handshake only means anything before this connection has one. Taking
        // a second one re-registered the same socket under a new profile id and
        // left the first `connections` entry pointing at it forever, so
        // `isConnected` stayed true for a profile that was gone. It also let a
        // later handshake overwrite `lastError`.
        guard profileIDsByConnection[conn.id] != nil else {
            handleHandshakeFrame(data, from: conn)
            return
        }

        do {
            let response = try JSONDecoder().decode(BridgeResponse.self, from: data)
            logger.debug("Received bridge response: [\(response.id)] success=\(response.success)")

            if let pending = pendingRequests[response.id] {
                guard pending.connectionID == conn.id else {
                    logger.warning("Received response for request ID on a stale connection: \(response.id)")
                    return
                }
                pendingRequests.removeValue(forKey: response.id)
                pending.timeoutTask.cancel()
                pending.continuation.resume(returning: response)
            } else {
                logger.warning("Received response for unknown request ID: \(response.id)")
            }
        } catch {
            logger.error("Failed to decode bridge response: \(error)")
            failUndecodableReply(data, from: conn)
        }
    }

    /// A reply that cannot be read still says which request it answers, and the
    /// action it reports on has already run. Leaving the request to its timeout told
    /// the caller nothing for thirty seconds and then that it may have timed out.
    /// Only the connection the request went out on may fail it, as with a decoded reply.
    private func failUndecodableReply(_ data: Data, from conn: BridgeConnection) {
        guard let id = BridgeResponse.recoverID(from: data),
              let pending = pendingRequests[id],
              pending.connectionID == conn.id
        else { return }
        removePendingAndResume(id: id, error: BridgeError.malformedResponse)
    }

    /// One frame from a connection that has not finished its handshake. Which step
    /// it is follows from whether a challenge is outstanding; what each step
    /// accepts is decided in `BridgeHandshake`, and anything it does not recognise
    /// as the next frame closes the connection.
    private func handleHandshakeFrame(_ data: Data, from conn: BridgeConnection) {
        if let pending = pendingHandshakes[conn.id] {
            switch BridgeHandshake.finish(with: data, pending: pending, token: authToken, port: port) {
            case .accept(let metadata)?:
                pendingHandshakes.removeValue(forKey: conn.id)
                authenticate(conn, metadata: metadata)
            case .rejectToken?:
                rejectToken(conn)
            case nil:
                closeUnauthenticated(conn)
            }
            return
        }

        switch BridgeHandshake.begin(with: data, token: authToken, port: port) {
        case .challenge(let pending)?:
            pendingHandshakes[conn.id] = pending
            sendAuthResponse(
                BridgeHandshake.challengeFrame(for: pending, token: authToken, port: port),
                to: conn
            )
        case .rejectToken?:
            rejectToken(conn)
        case .rejectProtocol(let rejectedVersion, let received, let tokenVerified)?:
            logger.warning("Bridge protocol mismatch: extension=\(received), server=\(MCPSafariProduct.bridgeProtocolVersion)")
            // Held separately from any connected profile's metadata. This used to
            // overwrite the shared version fields, so an old build rejected in a
            // second profile relabelled a healthy first one with its version. And
            // only a peer that proved it holds the token may write it at all: this
            // is what `status` and `doctor` tell the user, and anything on the
            // machine can send a frame.
            if tokenVerified { recordProtocolMismatch(extensionVersion: rejectedVersion, protocolVersion: received) }
            // Free the slot now. `closeAfterSending` only cancels from the
            // send completion, which never arrives if the peer vanishes
            // first, and there are only a few slots to go round.
            removeAuthenticating(conn)
            sendAuthResponse([
                "auth": "error",
                "error": "protocol_version_mismatch",
                "extensionProtocolVersion": received,
                "serverProtocolVersion": MCPSafariProduct.bridgeProtocolVersion,
            ], to: conn, closeAfterSending: true)
        case nil:
            closeUnauthenticated(conn)
        }
    }

    func recordProtocolMismatch(extensionVersion: String?, protocolVersion: Int) {
        rejectedExtension = ExtensionMetadata(version: extensionVersion, protocolVersion: protocolVersion)
        lastError = .protocolMismatch(extensionProtocolVersion: protocolVersion)
    }

    private func rejectToken(_ conn: BridgeConnection) {
        logger.warning("Auth token mismatch — closing connection")
        // Say why before closing. A silent close is indistinguishable from
        // a crash, so an extension holding the token of a previous server
        // run could not tell it needed to read the new one, and stayed
        // locked out until its next keepalive (#156).
        removeAuthenticating(conn)
        sendAuthResponse([
            "auth": "error",
            "error": "token_mismatch",
        ], to: conn, closeAfterSending: true)
    }

    private func closeUnauthenticated(_ conn: BridgeConnection) {
        logger.warning("Closing unauthenticated WebSocket connection that sent something other than the next handshake frame")
        conn.socket.cancel()
        removeAuthenticating(conn)
    }

    private func authenticate(_ conn: BridgeConnection, metadata: ExtensionMetadata) {
        let profileID = metadata.profileID

        if let restrictedProfileID, profileID != restrictedProfileID {
            exclude(conn, profileID: profileID)
            return
        }

        // Replace only this profile's own connection, which is a genuine reconnect.
        // Evicting across profiles is what made two of them flap against each other.
        if let existing = connections[profileID], existing.id != conn.id {
            logger.info("Replacing authenticated extension connection (profile \(profileID))")
            profileIDsByConnection.removeValue(forKey: existing.id)
            existing.socket.stateUpdateHandler = nil
            existing.socket.cancel()
            drainPendingRequests(for: existing)
        }

        connections[profileID] = conn
        profileIDsByConnection[conn.id] = profileID
        metadataByProfile[profileID] = metadata
        if !profileOrder.contains(profileID) {
            // Bounded rather than pruned. The index into this array *is* the
            // `p0` handle that every tab handle carries, so dropping a
            // disconnected entry would renumber the live ones and quietly point
            // `p1t5` at a different profile. Capping keeps handles stable while
            // still refusing to grow forever for a client that reconnects under
            // a fresh id each time. Safari has nothing like this many profiles.
            guard profileOrder.count < Self.maxProfiles else {
                logger.warning("Refusing profile \(profileID): already tracking \(Self.maxProfiles)")
                connections.removeValue(forKey: profileID)
                profileIDsByConnection.removeValue(forKey: conn.id)
                metadataByProfile.removeValue(forKey: profileID)
                removeAuthenticating(conn)
                conn.socket.stateUpdateHandler = nil
                conn.socket.cancel()
                return
            }
            profileOrder.append(profileID)
        }

        // Something works now, so a refusal recorded earlier is stale.
        lastError = nil
        rejectedExtension = nil
        removeAuthenticating(conn)

        logger.info("Safari extension authenticated (profile \(profileID))")
        sendAuthenticated(to: conn, profileID: profileID)
        notifyConnectionWaiters()
        sendHeldTraceStops(for: profileID, on: conn)
    }

    /// Parks a profile this server was launched to leave alone.
    private func exclude(_ conn: BridgeConnection, profileID: String) {
        removeAuthenticating(conn)
        let existing = excludedConnections[profileID]
        guard existing != nil || excludedConnections.count < Self.maxProfiles else {
            conn.socket.stateUpdateHandler = nil
            conn.socket.cancel()
            return
        }
        if let existing, existing.id != conn.id {
            profileIDsByConnection.removeValue(forKey: existing.id)
            existing.socket.stateUpdateHandler = nil
            existing.socket.cancel()
        }
        excludedConnections[profileID] = conn
        profileIDsByConnection[conn.id] = profileID
        logger.info("Ignoring profile \(profileID): this server is restricted to \(restrictedProfileID ?? "another")")
        sendAuthenticated(to: conn, profileID: profileID)
    }

    private func sendAuthenticated(to conn: BridgeConnection, profileID: String) {
        // Who this server is goes only to a profile that has proved itself, and
        // in the frame that tells it so. An extension that predates naming reads
        // the fields it knows and ignores these, so the protocol is unchanged.
        var ok: [String: Any] = [
            "auth": "ok",
            "serverVersion": MCPSafariProduct.version,
            "protocolVersion": MCPSafariProduct.bridgeProtocolVersion,
            "profile": profileID,
            "instance": instance.frameObject,
        ]
        if let client { ok["client"] = client.frameObject }
        sendAuthResponse(ok, to: conn)
    }

    /// Keeps the stop for a page trace that Safari may not have had, for when the
    /// profile at `profileIndex` connects again.
    func holdTraceStop(traceID: String, tabID: Int, profileIndex: Int) {
        guard let profileID = profileID(atIndex: profileIndex) else { return }
        let held = heldTraceStops[profileID, default: []] + [HeldTraceStop(traceID: traceID, tabID: tabID)]
        heldTraceStops[profileID] = Array(held.suffix(Self.maxHeldTraceStops))
    }

    /// No caller is waiting on these, so their answers, and their failures, are
    /// for no one. A trace that has ended already answers that it was not found.
    private func sendHeldTraceStops(for profileID: String, on conn: BridgeConnection) {
        guard let held = heldTraceStops.removeValue(forKey: profileID) else { return }
        for stop in held {
            let params: [String: AnyCodable] = ["id": AnyCodable(stop.traceID), "tabId": AnyCodable(stop.tabID)]
            Task {
                _ = try? await self.send(action: "stop_trace", params: params, timeout: 10, on: conn, checkOnTimeout: false)
            }
        }
    }

    private func sendAuthResponse(
        _ response: [String: Any],
        to conn: BridgeConnection,
        closeAfterSending: Bool = false
    ) {
        guard let data = try? JSONSerialization.data(withJSONObject: response) else { return }
        let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "ws-auth", metadata: [metadata])
        conn.socket.send(
            content: data,
            contentContext: context,
            isComplete: true,
            completion: .contentProcessed { _ in
                if closeAfterSending { conn.socket.cancel() }
            }
        )
    }
}
