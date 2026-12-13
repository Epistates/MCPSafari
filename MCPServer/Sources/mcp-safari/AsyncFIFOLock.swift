import Foundation
import os

// MARK: - Async FIFO Lock

/// A mutual-exclusion lock that can be held across `await`, handing itself to
/// waiters in the order they arrived.
///
/// The server needs one because some tools have a prepare step and an act step
/// that must not be separated. The extension focuses a tab or an element, and
/// only then are the native events posted or the frame captured. The swift-sdk
/// runs every request in its own task and the server is an actor, so another
/// call can run at either `await` in between and move focus somewhere else.
/// Actor isolation does not help: it is released at every suspension point,
/// which is the very thing that has to be bridged.
///
/// Waiting honours cancellation. A task cancelled while queued leaves the queue
/// and throws, so it never takes a turn it has already given up on.
final class AsyncFIFOLock: Sendable {
    enum AdmissionError: Error { case full, expired }

    private struct Waiter {
        let timer: Task<Void, Never>?
        let id: Int
        let continuation: CheckedContinuation<Void, any Error>
    }

    private struct State {
        var isLocked = false
        var nextWaiterID = 0
        var waiters: [Waiter] = []
    }

    private let state = OSAllocatedUnfairLock(initialState: State())

    /// Called once the caller has been checked for cancellation and is about to
    /// queue. Tests use it to cancel at exactly the moment a cancellation used
    /// to be lost.
    private let beforeQueueing: (@Sendable () -> Void)?

    private let capacity: Int

    init(capacity: Int = 64, beforeQueueing: (@Sendable () -> Void)? = nil) {
        self.capacity = capacity
        self.beforeQueueing = beforeQueueing
    }

    /// Whether some task holds the lock right now. For observation in tests.
    var isHeld: Bool { state.withLock { $0.isLocked } }

    /// How many tasks are queued behind the holder. For observation in tests,
    /// which wait on it instead of sleeping and hoping.
    var queuedCount: Int { state.withLock { $0.waiters.count } }

    /// Runs `body` while holding the lock, releasing it however `body` exits.
    func withLock<T>(
        deadline: Double? = nil,
        isolation: isolated (any Actor)? = #isolation,
        _ body: () async throws -> T
    ) async throws -> T {
        try await acquire(deadline: deadline)
        defer { release() }
        // A task cancelled as the lock was handed to it has been removed from
        // the queue already, so the cancellation handler had nothing to resume.
        // It owns the lock now and must not spend its turn.
        try Task.checkCancellation()
        if let deadline, ProcessInfo.processInfo.systemUptime >= deadline { throw AdmissionError.expired }
        return try await body()
    }

    private func acquire(deadline: Double?) async throws {
        try Task.checkCancellation()
        let id = state.withLock { state -> Int in
            defer { state.nextWaiterID += 1 }
            return state.nextWaiterID
        }
        beforeQueueing?()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
                enum Outcome { case acquired, queued, cancelled, full }
                let outcome = state.withLock { state -> Outcome in
                    // Looked at under the same lock that queues the waiter. A
                    // cancellation that ran the handler before this point found
                    // no waiter to remove and would otherwise be lost, leaving
                    // this task queued behind a holder it has given up on.
                    if Task.isCancelled { return .cancelled }
                    if !state.isLocked {
                        state.isLocked = true
                        return .acquired
                    }
                    guard state.waiters.count < capacity else { return .full }
                    let timer = deadline.map { end in
                        Task<Void, Never> {
                            let remaining = end - ProcessInfo.processInfo.systemUptime
                            if remaining > 0 {
                                do { try await Task.sleep(for: .seconds(remaining)) } catch { return }
                            }
                            self.withdraw(id, error: AdmissionError.expired)
                        }
                    }
                    state.waiters.append(Waiter(timer: timer, id: id, continuation: continuation))
                    return .queued
                }
                switch outcome {
                case .acquired: continuation.resume()
                case .cancelled: continuation.resume(throwing: CancellationError())
                case .full: continuation.resume(throwing: AdmissionError.full)
                case .queued: break
                }
            }
        } onCancel: {
            self.withdraw(id, error: CancellationError())
        }
    }

    // Exactly one of timeout, cancellation or handoff removes a waiter.
    private func withdraw(_ id: Int, error: any Error) {
        let waiter = state.withLock { state -> Waiter? in
            guard let index = state.waiters.firstIndex(where: { $0.id == id }) else { return nil }
            return state.waiters.remove(at: index)
        }
        waiter?.timer?.cancel()
        waiter?.continuation.resume(throwing: error)
    }

    /// Passes the lock straight to the longest waiter, so it never reads as free
    /// while somebody is queued for it.
    private func release() {
        let next = state.withLock { state -> Waiter? in
            guard !state.waiters.isEmpty else {
                state.isLocked = false
                return nil
            }
            return state.waiters.removeFirst()
        }
        next?.timer?.cancel()
        next?.continuation.resume()
    }
}
