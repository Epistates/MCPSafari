import Foundation

// MARK: - Bridge Errors

/// Every way a bridge call can fail, and the message each one reports.
///
/// These strings reach the MCP client, so they say what happened and what to
/// do about it rather than naming the internal state that produced them.
extension WebSocketBridge {
    enum BridgeError: Error, CustomStringConvertible {
        case notConnected
        case outcomeUnknown(String, String)
        case profileNotConnected(Int)
        /// A profile the caller named that has no connection. It may never have had
        /// one, so there is no handle to report it by.
        case namedProfileNotConnected(String)
        case timeout(action: String, seconds: TimeInterval, operationId: String? = nil)
        /// Timed out, and the extension then didn't answer a trivial check either,
        /// so it has stopped answering altogether rather than this one call being slow.
        case stoppedAnswering(action: String, seconds: TimeInterval, operationId: String? = nil)
        case encodingFailed
        case decodingFailed(String)
        /// The extension answered, and the answer could not be read.
        case malformedResponse
        case extensionError(String)
        case authenticationFailed
        /// The server could not open its side of the bridge at all, as opposed to
        /// having no extension connected to it. Carries the reason the bridge
        /// recorded, or nil while it is still starting.
        case bridgeUnavailable(WebSocketBridge.Failure?)

        var description: String {
            switch self {
            case .outcomeUnknown(let action, let id):
                "Lost the Safari connection after dispatching \(action) (request \(id)). It may have completed. Call status with operationId for a recent receipt and inspect browser state before repeating it."
            case .notConnected:
                "No Safari extension connected. If Safari is open with MCPSafari turned on, it may still be reconnecting: call status, or retry in a few seconds. Otherwise open Safari and click the MCPSafari extension icon."
            case .profileNotConnected(let index):
                "Safari profile p\(index) is not connected. Call status to see which profiles are connected, or tabs_context for current tab handles."
            case .namedProfileNotConnected(let name):
                "Safari profile \(name) is not connected. Check that MCPSafari is turned on in that profile and that this server is not restricted to another, then call status to see which profiles are connected."
            case .timeout(let action, let seconds, _):
                "Timed out waiting for \(action) after \(seconds) seconds. The operation may already have completed; inspect the browser state before retrying."
            case .stoppedAnswering(let action, let seconds, _):
                "Safari's MCPSafari extension stopped answering: \(action) got no reply in \(Int(seconds)) seconds, and neither did a check sent after it. Safari can pause extensions while its windows are hidden or all minimized. Ask the user to bring a Safari window into view, then inspect the browser state before retrying, since the operation may already have run."
            case .encodingFailed:
                "Failed to encode bridge request."
            case .decodingFailed(let detail):
                "Failed to decode bridge response: \(detail)"
            case .malformedResponse:
                "The Safari extension replied, but the reply could not be read. The operation may already have completed; inspect the browser state before retrying."
            case .extensionError(let message):
                "Safari extension error: \(message)"
            case .authenticationFailed:
                "Extension failed to authenticate. Token mismatch."
            case .bridgeUnavailable(let failure?):
                // Unlike `notConnected`, nothing the user does in Safari helps here,
                // so the cause and its fix are the whole message.
                "The extension bridge is not running. \(failure.message) \(failure.recovery)"
            case .bridgeUnavailable(nil):
                "The extension bridge is not listening yet. Call status, or retry in a moment."
            }
        }

        /// The request found no connection to go out on, or lost the one it went
        /// out on before an answer came.
        var isDisconnection: Bool {
            switch self {
            case .notConnected, .profileNotConnected, .namedProfileNotConnected, .outcomeUnknown: true
            default: false
            }
        }

        var toolFailure: ToolFailure {
            switch self {
            case .outcomeUnknown(_, let id):
                ToolFailure(code: "outcome_unknown", message: description, retryable: false, recoveryAction: "inspect_error", operationId: id)
            case .notConnected:
                ToolFailure(
                    code: "bridge_disconnected",
                    message: description,
                    retryable: true,
                    recoveryAction: "call_status"
                )
            case .profileNotConnected, .namedProfileNotConnected:
                ToolFailure(
                    code: "profile_not_connected",
                    message: description,
                    retryable: false,
                    recoveryAction: "call_status"
                )
            case .timeout(_, _, let id):
                ToolFailure(
                    code: "bridge_timeout",
                    message: description,
                    retryable: false,
                    recoveryAction: "inspect_error",
                    operationId: id
                )
            case .stoppedAnswering(_, _, let id):
                ToolFailure(
                    code: "extension_not_responding",
                    message: description,
                    retryable: false,
                    recoveryAction: "ask_user",
                    operationId: id
                )
            case .authenticationFailed:
                ToolFailure(
                    code: "bridge_authentication_failed",
                    message: description,
                    retryable: false,
                    recoveryAction: "call_status"
                )
            case .bridgeUnavailable(let failure):
                ToolFailure(
                    code: "bridge_unavailable",
                    message: description,
                    retryable: failure == nil,
                    recoveryAction: "call_status"
                )
            case .malformedResponse:
                ToolFailure(
                    code: "malformed_response",
                    message: description,
                    retryable: false,
                    recoveryAction: "inspect_error"
                )
            case .encodingFailed, .decodingFailed, .extensionError:
                ToolFailure(
                    code: "bridge_error",
                    message: description,
                    retryable: false,
                    recoveryAction: "inspect_error"
                )
            }
        }
    }
}
