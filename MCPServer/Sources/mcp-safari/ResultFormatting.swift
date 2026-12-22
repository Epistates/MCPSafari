import CoreFoundation
import Foundation
import MCP

// MARK: - Result Formatting

/// Thrown as it is by a step whose failure is already a tool failure, such as
/// the extension's answer to a request that came before the action, so the call
/// fails with that code and recovery rather than as bad input.
extension ToolFailure: Error {}

/// How a tool call turns into a `CallTool.Result`, on both the success and
/// the failure path.
///
/// Every result carries its answer twice: prose in `content` for the model to
/// read, and `structuredContent` for anything that has to branch on it. The
/// rules for deciding which payload shape is legal are fiddly and protocol
/// version dependent, so they live together here rather than next to any one
/// handler. None of it reads actor state.
extension SafariMCPServer {
    // Most of this is internal rather than private because the tool handlers in
    // the main file shape their results through it. `isStructured` and
    // `PayloadDecoding` are only used here, so they stay private.
    static func numberValue(_ value: Value?) -> Double? {
        if let double = value?.doubleValue { return double }
        if let int = value?.intValue { return Double(int) }
        return nil
    }

    /// Internal rather than private: the capture and native-input helpers live in
    /// their own files and raise this too.
    struct ToolInputError: Error, CustomStringConvertible {
        let description: String

        init(_ description: String) {
            self.description = description
        }
    }

    /// Returns the same answer twice: prose in `content` for the model to read,
    /// and `structuredContent` for anything that has to branch on it.
    ///
    /// Keep the object envelope required by MCP 2025-11-25 for all clients
    /// so the payload stays at the same key across protocol revisions.
    ///
    /// The launcher can opt in to versioned envelope schemas.
    func textResult(
        _ response: BridgeResponse,
        as key: String,
        decoding: PayloadDecoding = .containers
    ) -> CallTool.Result {
        guard response.success else {
            return Self.failureResult(response.toolFailure)
        }
        let omitDuplicate = ClientPolicy.current?.structuredReads == true && ["page", "snapshot"].contains(key)
        return CallTool.Result(
            content: [Self.textContent(omitDuplicate ? "Read \(key). See structuredContent.\(key)." : responseText(response))],
            structuredContent: .object([key: Self.structuredPayload(response.data, decoding: decoding)]),
            isError: false
        )
    }

    func findResult(_ response: BridgeResponse) -> CallTool.Result {
        guard response.success else {
            return Self.failureResult(response.toolFailure)
        }
        // Swift 6.3 otherwise picks the SDK's throwing Encodable initializer.
        var result = CallTool.Result(content: [Self.textContent(responseText(response))])
        result.structuredContent = Self.findStructuredContent(response.data)
        return result
    }

    /// `matches` is always the list. The extension sends the list alone when it
    /// searched every frame and `{matches, unreachableFrames}` when it could not,
    /// and wrapping the second shape like the first nested the list a level down
    /// exactly when the caller most needed to notice the missing frames.
    static func findStructuredContent(_ data: AnyCodable?) -> Value {
        let payload = structuredPayload(data)
        if case .object(let fields) = payload, case .array? = fields["matches"] {
            return .object(fields.filter { $0.key == "matches" || $0.key == "unreachableFrames" })
        }
        return .object(["matches": payload])
    }

    /// background.js stringifies anything that is not already a string, so a
    /// listing reaches the server as JSON text. Parsing it back means the
    /// structured half is data rather than a string that happens to contain data,
    /// which is the only reason a caller would read it instead of `content`.
    ///
    /// Text that is not JSON stays text. `read_page` with `format: "text"` returns
    /// prose, and prose that happens to start with a digit is not a number.
    enum PayloadDecoding {
        case text       // read_page text/html must remain strings, even "{}" or "[]".
        case json       // javascript_tool explicitly JSON-encodes primitives too.
        case containers // Legacy actions mix JSON objects/arrays with prose.
    }

    static func structuredPayload(_ data: AnyCodable?, decoding: PayloadDecoding = .containers) -> Value {
        guard let data else { return .null }
        guard let text = data.stringValue else {
            return (try? Value(encoding: data)) ?? .null
        }
        guard decoding != .text,
              let json = try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.fragmentsAllowed]),
              let parsed = try? jsonValue(json, depth: 0),
              decoding == .json || Self.isStructured(parsed)
        else { return .string(text) }
        return parsed
    }

    // Avoid trying every Decodable alternative at every node of a large
    // snapshot. NSNumber also boxes booleans, including values equal to 0/1.
    private static func jsonValue(_ json: Any, depth: Int) throws -> Value {
        guard depth <= 256 else { throw ToolInputError("Nested JSON exceeds depth limit") }
        switch json {
        case let text as String: return .string(text)
        case let number as NSNumber:
            if CFGetTypeID(number) == CFBooleanGetTypeID() { return .bool(number.boolValue) }
            if let int = number as? Int { return .int(int) }
            guard number.doubleValue.isFinite else { throw ToolInputError("Non-finite JSON number") }
            return .double(number.doubleValue)
        case let object as [String: Any]:
            return .object(try object.mapValues { try jsonValue($0, depth: depth + 1) })
        case let items as [Any]:
            return .array(try items.map { try jsonValue($0, depth: depth + 1) })
        default: return .null
        }
    }

    /// Legacy action replies mix JSON containers with confirmation prose. A bare
    /// `true`, `null`, or number decodes fine from ordinary page text and would
    /// silently retype it.
    private static func isStructured(_ value: Value) -> Bool {
        switch value {
        case .object, .array: true
        default: false
        }
    }

    func toolFailure(for error: any Error) -> ToolFailure {
        if let failure = error as? ToolFailure {
            return failure
        }
        if let bridgeError = error as? WebSocketBridge.BridgeError {
            return bridgeError.toolFailure
        }
        if let nativeInputError = error as? NativeInputError {
            return nativeInputError.failure
        }
        if let inputError = error as? ToolInputError {
            return ToolFailure(
                code: "invalid_input",
                message: inputError.description,
                retryable: false,
                recoveryAction: "fix_input"
            )
        }
        // A Safari profile name that matches nothing, which the caller can correct.
        if let nameError = error as? CLIError {
            return ToolFailure(
                code: "invalid_input",
                message: nameError.description,
                retryable: false,
                recoveryAction: "fix_input"
            )
        }
        if let handleError = error as? TabHandleError {
            return ToolFailure(
                code: "invalid_input",
                message: handleError.description,
                retryable: false,
                recoveryAction: "fix_input"
            )
        }
        return ToolFailure(
            code: "internal_error",
            message: "\(error)",
            retryable: false,
            recoveryAction: "inspect_error"
        )
    }

    static func failureResult(
        _ failure: ToolFailure,
        content: [Tool.Content]? = nil,
        details: [String: Value] = [:]
    ) -> CallTool.Result {
        var structuredContent = details
        if let id = failure.operationId { structuredContent["operationId"] = .string(id) }
        structuredContent["code"] = .string(failure.code)
        structuredContent["message"] = .string(failure.message)
        structuredContent["retryable"] = .bool(failure.retryable)
        structuredContent["recoveryAction"] = .string(failure.recoveryAction)
        return CallTool.Result(
            content: content ?? [Self.textContent(failure.message)],
            structuredContent: .object(structuredContent),
            isError: true
        )
    }

    /// A failure of the wait, the end of the trace or the snapshot that follow an
    /// action that succeeded. The action happened, so the call is not retryable,
    /// and `retry`, which says the same call may work, becomes `inspect_error`.
    /// Any other recovery still names what the failure itself needs.
    static func failureAfterAction(_ failure: ToolFailure) -> ToolFailure {
        ToolFailure(
            code: failure.code,
            message: failure.message,
            retryable: false,
            recoveryAction: failure.recoveryAction == "retry" ? "inspect_error" : failure.recoveryAction
        )
    }

    /// How a batch fails once `completedSteps` steps have run. Their actions
    /// happened, and running the batch again would repeat them, so it is not
    /// retryable and sends the caller to the step results, where the step that
    /// failed keeps its own code and recovery. A batch that ran nothing fails as
    /// its first step did.
    static func batchFailure(_ failure: ToolFailure, completedSteps: Int) -> ToolFailure {
        guard completedSteps > 0 else { return failure }
        return ToolFailure(
            code: failure.code,
            message: failure.message,
            retryable: false,
            recoveryAction: "inspect_batch_result",
            operationId: failure.operationId
        )
    }

    static func runStepsDetails(
        results: [Value],
        completedSteps: Int,
        failedStep: Int? = nil
    ) -> [String: Value] {
        [
            "results": .array(results),
            "completedSteps": .int(completedSteps),
            "failedStep": failedStep.map(Value.int) ?? .null,
        ]
    }

    static func toolFailure(from result: CallTool.Result, step: Int, tool: String) -> ToolFailure {
        let details = result.structuredContent?.objectValue
        return ToolFailure(
            code: details?["code"]?.stringValue ?? "step_failed",
            message: details?["message"]?.stringValue ?? "Step \(step) (\(tool)) failed",
            retryable: details?["retryable"]?.boolValue ?? false,
            recoveryAction: details?["recoveryAction"]?.stringValue ?? "inspect_batch_result",
            operationId: details?["operationId"]?.stringValue
        )
    }

    func responseText(_ response: BridgeResponse) -> String {
        if let data = response.data {
            return "\(data)"
        } else if let error = response.error {
            return error
        } else {
            return response.success ? "OK" : "Failed"
        }
    }
}
