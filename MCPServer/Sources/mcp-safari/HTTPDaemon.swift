import Darwin
import Foundation
import Logging
import MCP
import NIOCore
import NIOHTTP1
import NIOPosix

/// One listener for local clients. Each initialize gets its own bridge, tab
/// leases, client identity, request IDs and active profile.
actor HTTPDaemon {
    private struct Envelope: Decodable {
        let id: ID
        let method: String
        let jsonrpc: String
    }

    private struct Session {
        let host: SafariMCPServer
        let transport: StatefulHTTPServerTransport
        var lastUsed = ContinuousClock.now
        var active = 0
    }

    private let settings: [String: String]
    let restrictedProfileID: String?
    private let authorization: String
    private var sessions: [String: Session] = [:]
    private var creating = 0
    private var stopping = false

    init(settings: [String: String], token: String?, aliases: SafariProfileAliases = SafariProfileAliases()) throws {
        guard let token, (32...256).contains(token.utf8.count),
              token.utf8.allSatisfy({ (33...126).contains($0) }) else {
            throw CLIError(description: "Set MCP_SAFARI_HTTP_TOKEN to a random bearer token of 32–256 printable ASCII characters without spaces.")
        }
        self.authorization = "Bearer " + token
        // Resolve before binding. Later alias edits must not redirect new sessions.
        restrictedProfileID = try aliases.launchRestriction(in: settings)
        self.settings = settings
    }

    static func run(port: UInt16, settings: [String: String]) async throws {
        let daemon = try HTTPDaemon(settings: settings, token: ProcessInfo.processInfo.environment["MCP_SAFARI_HTTP_TOKEN"])
        let group = MultiThreadedEventLoopGroup(numberOfThreads: 2)
        let channel = try await ServerBootstrap(group: group)
            .childChannelInitializer { channel in
                channel.pipeline.configureHTTPServerPipeline().flatMap {
                    channel.pipeline.addHandler(HTTPConnection(daemon))
                }
            }
            .bind(host: "127.0.0.1", port: Int(port)).get()
        let signals = [SIGINT, SIGTERM, SIGHUP].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
            source.setEventHandler { channel.close(promise: nil) }
            source.resume()
            return source
        }
        let timer = Task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
                await daemon.expire()
            }
        }
        let address = "http://127.0.0.1:\(channel.localAddress?.port ?? Int(port))/mcp\n"
        FileHandle.standardError.write(Data(address.utf8))
        try await channel.closeFuture.get()
        withExtendedLifetime(signals) {}
        timer.cancel()
        await daemon.shutdown()
        try await group.shutdownGracefully()
    }

    func expire(now: ContinuousClock.Instant = .now) async {
        for id in Array(sessions.keys) {
            if let session = sessions[id], session.active == 0, now - session.lastUsed >= .seconds(600) {
                await close(id)
            }
        }
    }

    private func close(_ id: String) async {
        let session = sessions.removeValue(forKey: id)
        await session?.host.stopHTTP()
    }

    private func shutdown() async {
        stopping = true
        for id in Array(sessions.keys) { await close(id) }
        while creating > 0 { try? await Task.sleep(for: .milliseconds(20)) }
    }

    func finished(_ id: String) {
        sessions[id]?.active -= 1
        sessions[id]?.lastUsed = .now
    }

    /// Return a lease for the lifetime of the response, including its SSE stream.
    func route(_ request: HTTPRequest, port: Int) async -> (HTTPResponse, String?) {
        func reject(_ code: Int, _ message: String) -> (HTTPResponse, String?) {
            (.error(statusCode: code, .invalidRequest(message)), nil)
        }
        guard request.path == "/mcp" else { return reject(404, "Unknown endpoint") }
        guard request.value(forHeader: "Host") == "127.0.0.1:\(port)",
              request.value(forHeader: "Origin") == nil else { return reject(403, "Local clients only") }
        guard request.value(forHeader: "Authorization") == authorization else {
            return reject(401, "Bearer token required")
        }
        guard !stopping else { return reject(503, "Shutting down") }
        guard request.method == "POST" || request.method == "DELETE" else {
            return reject(405, "Use POST or DELETE")
        }
        if let id = request.value(forHeader: HTTPHeaderName.sessionID) {
            guard let session = sessions[id] else { return reject(404, "Unknown session") }
            guard session.active < 16 else { return reject(429, "Session busy") }
            sessions[id]?.active += 1
            let response = await session.transport.handleRequest(request)
            if request.method == "DELETE", (200..<300).contains(response.statusCode) {
                await close(id)
                return (response, nil)
            }
            return (response, id)
        }
        guard request.method == "POST", let body = request.body,
              let envelope = try? JSONDecoder().decode(Envelope.self, from: body),
              envelope.jsonrpc == "2.0" else { return reject(400, "Expected a JSON-RPC request") }
        // Clients which probe the latest protocol first need the supported
        // versions to fall back to a handshake with independent tab ownership.
        if let version = request.statelessProtocolVersion {
            return (.error(statusCode: 400, .unsupportedProtocolVersion(
                supported: Version.handshake, requested: version), id: envelope.id), nil)
        }
        guard envelope.method == "initialize",
              (try? JSONDecoder().decode(Request<Initialize>.self, from: body)) != nil else {
            return reject(400, "Send initialize first")
        }
        guard sessions.count + creating < 8 else { return reject(503, "Session limit reached") }
        creating += 1
        defer { creating -= 1 }
        let transport = StatefulHTTPServerTransport(validators: [
            OriginValidator.localhost(port: port), AcceptHeaderValidator(mode: .requiresEventStream),
            ContentTypeValidator(), ProtocolVersionValidator(), SessionValidator()
        ])
        let host: SafariMCPServer
        do {
            var logger = Logger(label: "mcp-safari.http") { StreamLogHandler.standardError(label: $0) }
            logger.logLevel = .notice
            host = try SafariMCPServer(port: 0, logger: logger, pinnedProfileID: restrictedProfileID, environment: settings)
        } catch { return reject(503, "Cannot create session") }
        do {
            try await host.startHTTP(transport)
        } catch {
            await host.stopHTTP()
            return reject(503, "Cannot start session")
        }
        let response = await transport.handleRequest(request)
        guard !stopping, !Task.isCancelled, let id = response.headers[HTTPHeaderName.sessionID],
              case .stream = response.body else {
            await host.stopHTTP()
            return (response, nil)
        }
        sessions[id] = Session(host: host, transport: transport, active: 1)
        return (response, id)
    }
}

/// NIO serializes pipelined requests. Only the event loop touches the request
/// buffer and response task. An async write waits for each chunk to flush.
private final class HTTPConnection: ChannelInboundHandler, @unchecked Sendable {
    typealias InboundIn = HTTPServerRequestPart
    private let daemon: HTTPDaemon
    private var head: HTTPRequestHead?
    private var body = ByteBuffer()
    private var task: Task<Void, Never>?
    private var tooLarge = false

    init(_ daemon: HTTPDaemon) { self.daemon = daemon }

    func channelInactive(context: ChannelHandlerContext) {
        task?.cancel()
        context.fireChannelInactive()
    }

    func channelRead(context: ChannelHandlerContext, data: NIOAny) {
        switch unwrapInboundIn(data) {
        case .head(let value):
            head = value
            body.clear()
            tooLarge = false
        case .body(var chunk):
            if body.readableBytes + chunk.readableBytes > 4 << 20 { tooLarge = true }
            if !tooLarge { body.writeBuffer(&chunk) }
        case .end:
            let channel = context.channel
            guard let head, let port = channel.localAddress?.port else {
                context.close(promise: nil)
                return
            }
            let request = HTTPRequest(method: head.method.rawValue, headerFields: Array(head.headers),
                                      body: Data(body.readableBytesView), path: head.uri)
            let duplicate = ["Host", "Authorization", HTTPHeaderName.sessionID].contains { head.headers[$0].count > 1 }
            task = Task { [daemon, tooLarge] in
                let response: HTTPResponse
                let lease: String?
                if tooLarge || duplicate {
                    response = .error(statusCode: tooLarge ? 413 : 400, .invalidRequest("Invalid HTTP request"))
                    lease = nil
                } else {
                    (response, lease) = await daemon.route(request, port: port)
                }
                do {
                    var headers = HTTPHeaders(response.headers.map { ($0.key, $0.value) })
                    if response.statusCode == 401 { headers.add(name: "WWW-Authenticate", value: "Bearer") }
                    if response.statusCode == 405 { headers.add(name: "Allow", value: "POST, DELETE") }
                    let reply = HTTPResponseHead(version: head.version,
                        status: HTTPResponseStatus(statusCode: response.statusCode), headers: headers)
                    try await channel.writeAndFlush(HTTPServerResponsePart.head(reply))
                    switch response.body {
                    case .empty: break
                    case .data(let data):
                        try await channel.writeAndFlush(HTTPServerResponsePart.body(.byteBuffer(ByteBuffer(bytes: data))))
                    case .stream(let events):
                        for try await chunk in events {
                            try await channel.writeAndFlush(HTTPServerResponsePart.body(.byteBuffer(ByteBuffer(bytes: chunk))))
                        }
                    }
                    try await channel.writeAndFlush(HTTPServerResponsePart.end(nil))
                    if !head.isKeepAlive { channel.close(promise: nil) }
                } catch { channel.close(promise: nil) }
                if let lease { await daemon.finished(lease) }
            }
        }
    }
}
