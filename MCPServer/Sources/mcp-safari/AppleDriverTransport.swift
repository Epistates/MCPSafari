import Darwin
import Foundation
import Logging
import MCP

/// Newline-delimited JSON-RPC over the child pipes. Pull one message at a
/// time. The kernel pipe supplies backpressure while the SDK decodes it.
actor AppleDriverTransport: Transport {
    enum Failure: Error { case closed, oversizedRequest, oversizedReply }
    nonisolated let logger = Logger(label: "apple-driver") { _ in SwiftLogNoOpLogHandler() }

    private let input: FileHandle
    private let output: FileHandle
    private let limit: Int
    private let didFail: @Sendable (Failure) -> Void
    private let writes = AsyncFIFOLock(capacity: 2)
    private var connected = false
    private var scratch = [UInt8](repeating: 0, count: 32 * 1024)
    private var available = 0..<0

    init(input: FileHandle, output: FileHandle, limit: Int, didFail: @escaping @Sendable (Failure) -> Void) {
        self.input = input
        self.output = output
        self.limit = limit
        self.didFail = didFail
    }

    func connect() throws {
        for handle in [input, output] {
            let fd = handle.fileDescriptor
            let flags = fcntl(fd, F_GETFL)
            guard flags >= 0, fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 else { throw Failure.closed }
        }
        guard fcntl(output.fileDescriptor, F_SETNOSIGPIPE, 1) == 0 else { throw Failure.closed }
        connected = true
    }

    func disconnect() { connected = false }

    func receive() -> AsyncThrowingStream<Data, any Error> {
        AsyncThrowingStream(unfolding: {
            do {
                return try await self.readMessage()
            } catch let error as Failure {
                if !Task.isCancelled { self.didFail(error) }
                throw error
            }
        })
    }

    private func readMessage() async throws -> Data {
        var message = Data()
        while connected {
            try Task.checkCancellation()
            if available.isEmpty {
                let fd = input.fileDescriptor
                let count = scratch.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
                if count < 0, errno == EINTR { continue }
                if count < 0, errno == EAGAIN {
                    try await Task.sleep(for: .milliseconds(10))
                    continue
                }
                guard count > 0 else { throw Failure.closed }
                available = 0..<count
            }
            // Scan only the unread slice of the latest chunk. A partial
            // message can hit the limit without ever supplying a delimiter.
            let newline = scratch[available].firstIndex(of: 0x0a)
            let end = newline ?? available.upperBound
            guard end - available.lowerBound <= limit - message.count else { throw Failure.oversizedReply }
            message.append(contentsOf: scratch[available.lowerBound..<end])
            available = (newline == nil ? end : end + 1)..<available.upperBound
            if newline != nil, !message.isEmpty { return message }
        }
        throw Failure.closed
    }

    func send(_ data: Data, options: TransportSendOptions) async throws {
        guard data.count <= limit else { throw Failure.oversizedRequest }
        try await writes.withLock {
            var line = data
            line.append(0x0a)
            var sent = 0
            while sent < line.count {
                try Task.checkCancellation()
                guard connected else { throw Failure.closed }
                let fd = output.fileDescriptor
                let count = line.withUnsafeBytes {
                    Darwin.write(fd, $0.baseAddress! + sent, $0.count - sent)
                }
                if count < 0, errno == EINTR { continue }
                if count < 0, errno == EAGAIN {
                    try await Task.sleep(for: .milliseconds(10))
                    continue
                }
                guard count > 0 else { throw Failure.closed }
                sent += count
            }
        }
    }
}
