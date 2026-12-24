import Foundation
import MCP

// MARK: - run_steps Input

/// One validated step in a `run_steps` batch.
struct RunStep: Equatable, Sendable {
    let tool: String
    let arguments: [String: Value]
    /// Zero-based reference to an earlier verified tab producer. Never
    /// interpolate arbitrary step output into subsequent arguments.
    let tabFrom: Int?

    var changesTarget: Bool { tool == "tabs_create" || tool == "select_tab" }
    var observesPopup: Bool { arguments["expectNewTab"] == true }
}

/// Validates a whole `run_steps` batch before any of it runs.
///
/// Everything here is checked up front deliberately: a batch that fails halfway
/// has already acted on the page, and those actions cannot be taken back. So a
/// bad tool name, a reserved key, or an unparseable tab handle in step 7 has to
/// be a refusal before step 1 is sent.
struct RunStepsPlan: Equatable, Sendable {
    static let allowedTools: Set<String> = [
        "navigate", "click", "type_text", "form_input", "select_option",
        "press_key", "hover", "scroll", "drag", "wait",
        "upload_file", "drop_file", "read_page", "find", "site_storage",
        "tabs_create", "select_tab", "close_tab", "javascript_tool",
    ]
    static let maxSteps = 10
    static let maxTimeout = 60.0

    let steps: [RunStep]
    let timeout: Double

    init(arguments: [String: Value]) throws {
        guard arguments["_batchDeadline"] == nil else {
            throw RunStepsInputError("_batchDeadline is reserved for internal use")
        }
        guard let values = arguments["steps"]?.arrayValue, !values.isEmpty else {
            throw RunStepsInputError("steps must contain at least one step")
        }
        guard values.count <= Self.maxSteps else {
            throw RunStepsInputError("steps cannot contain more than \(Self.maxSteps) steps")
        }

        guard arguments["tabId"] != .null else { throw RunStepsInputError("Omit tabId instead of null") }
        let batchTabId = arguments["tabId"]
        _ = try Self.tabHandle(batchTabId)

        var planned: [RunStep] = []
        var currentTarget: Int?
        var closing = false
        var cleanupTargets = Set<Int>()
        for (index, value) in values.enumerated() {
            guard let object = value.objectValue else {
                throw RunStepsInputError("steps[\(index)] must be an object")
            }
            if let extra = object.keys.sorted().first(where: { $0 != "tool" && $0 != "arguments" && $0 != "tabFrom" }) {
                throw RunStepsInputError("steps[\(index)] has unknown property \(extra). Put tool parameters under arguments.")
            }
            guard let tool = object["tool"]?.stringValue, !tool.isEmpty else {
                throw RunStepsInputError("steps[\(index)].tool must be a non-empty string")
            }
            guard Self.allowedTools.contains(tool) else {
                throw RunStepsInputError("steps[\(index)].tool does not support \(tool)")
            }

            let suppliedArguments = object["arguments"]
            if let suppliedArguments, suppliedArguments.objectValue == nil {
                throw RunStepsInputError("steps[\(index)].arguments must be an object")
            }
            var stepArguments = suppliedArguments?.objectValue ?? [:]
            if tool == "upload_file", stepArguments["userPicker"] == true || stepArguments["nativePicker"] == true {
                throw RunStepsInputError("Use file pickers in a standalone upload_file call")
            }
            guard stepArguments["_batchDeadline"] == nil else {
                throw RunStepsInputError("steps[\(index)].arguments._batchDeadline is reserved for internal use")
            }
            for key in ["trace", "traceDuration", "eventTypes", "includeSnapshot", "snapshotRevision"] where stepArguments[key] != nil {
                throw RunStepsInputError("steps[\(index)].arguments.\(key) must be set on run_steps instead")
            }
            do {
                _ = try Self.tabHandle(stepArguments["tabId"])
            } catch let error as RunStepsInputError {
                throw RunStepsInputError("steps[\(index)].arguments.\(error.description)")
            }
            if stepArguments["tabId"] == .null {
                throw RunStepsInputError("Omit tabId instead of null to inherit the batch target")
            }
            var reference: Int?
            if let supplied = object["tabFrom"] {
                guard case .int(let source) = supplied, planned.indices.contains(source),
                      planned[source].changesTarget || planned[source].observesPopup,
                      stepArguments["tabId"] == nil else {
                    throw RunStepsInputError("steps[\(index)].tabFrom requires an earlier create, selection or expectNewTab action and no explicit step tabId")
                }
                reference = source
            }
            if tool == "tabs_create" || tool == "select_tab" {
                guard arguments["trace"] != true, stepArguments["release"] != true,
                      stepArguments["adopt"] != true else {
                    throw RunStepsInputError("Create or select without trace, release or adoption")
                }
                if index > 0 && reference == nil && stepArguments["tabId"] == nil && stepArguments["profile"] == nil {
                    guard tool == "tabs_create", currentTarget != nil || batchTabId != nil else {
                        throw RunStepsInputError("steps[\(index)] needs a tabId or tabFrom for an explicit mid-batch target")
                    }
                }
            }
            // A step that names its profile must not inherit a tab from another.
            if reference == nil && stepArguments["tabId"] == nil && stepArguments["profile"] == nil {
                reference = currentTarget
                if reference == nil { stepArguments["tabId"] = batchTabId }
            }
            if tool == "close_tab" {
                guard arguments["includeSnapshot"] != true, arguments["trace"] != true else {
                    throw RunStepsInputError("Close only at the end without a trace or final snapshot")
                }
                // Multiple closes must each name a distinct creation from
                // this plan. Never guess a successor when a tab disappears.
                if closing || index < values.count - 1 {
                    guard let reference, object["tabFrom"] != nil, planned[reference].tool == "tabs_create",
                          cleanupTargets.insert(reference).inserted else {
                        throw RunStepsInputError("For multiple closes use tabFrom for each distinct tabs_create step")
                    }
                }
                if let reference, planned[reference].observesPopup {
                    throw RunStepsInputError("An observed popup cannot be closed as an owned tab")
                }
                closing = true
            } else if closing {
                throw RunStepsInputError("Only close_tab steps can follow a close")
            }
            if tool == "site_storage", let site = stepArguments["fixtureOrigin"]?.stringValue,
               FixtureStorage.confirmedOrigin(site) {
                throw RunStepsInputError("Use standalone calls for locally approved test storage")
            }
            if tool == "site_storage", stepArguments["key"] == nil && stepArguments["operation"] != "list" {
                throw RunStepsInputError("Use a standalone site_storage call for bulk operations")
            }
            if tool == "read_page" {
                if stepArguments["toFile"] != nil { throw RunStepsInputError("Export reads outside run_steps") }
                if stepArguments["format"]?.stringValue == "snapshot" {
                    throw RunStepsInputError("Use includeSnapshot on run_steps for the final snapshot")
                }
                // Batch results include both structured and text representations.
                if stepArguments["maxChars"] == nil || stepArguments["maxChars"] == .null {
                    stepArguments["maxChars"] = stepArguments["format"] == "text_page" ? 4_000 : 20_000
                } else if (SafariMCPServer.numberValue(stepArguments["maxChars"]) ?? 0) > 20_000 {
                    throw RunStepsInputError("read_page in a batch allows at most 20000 characters")
                }
            }
            // The same checks the step's own handler makes, run now. A bad URL
            // scheme, navigation action, wait length or key combination in step 7
            // would otherwise surface only after steps 1 to 6 had acted.
            do {
                if tool == "javascript_tool", let policy = ClientPolicy.current {
                    stepArguments = try policy.scripts.resolve(.init(name: tool, arguments: stepArguments)).arguments ?? [:]
                }
                var validation = stepArguments
                // Validate required handle shape without putting a synthetic
                // handle into the plan. Only a confirmed result binds it.
                if reference != nil { validation["tabId"] = "p0t1" }
                try SafariMCPServer.preflight(tool: tool, arguments: validation)
            } catch let error as SafariMCPServer.ToolInputError {
                throw RunStepsInputError("steps[\(index)] (\(tool)): \(error.description)")
            }
            let step = RunStep(tool: tool, arguments: stepArguments, tabFrom: reference)
            if step.changesTarget { currentTarget = index }
            planned.append(step)
        }
        steps = planned

        if let timeoutValue = arguments["timeout"], SafariMCPServer.numberValue(timeoutValue) == nil {
            throw RunStepsInputError("timeout must be a number")
        }
        timeout = max(0.1, min(SafariMCPServer.numberValue(arguments["timeout"]) ?? 60, Self.maxTimeout))
    }

    /// Rejects a bad tab handle up front, so a batch fails on its arguments rather
    /// than partway through after some steps have already run.
    private static func tabHandle(_ value: Value?) throws -> TabHandle? {
        do {
            return try TabHandle.resolve(value)
        } catch let error as TabHandleError {
            throw RunStepsInputError(error.description)
        }
    }
}

struct RunStepsInputError: Error, CustomStringConvertible, Equatable {
    let description: String

    init(_ description: String) {
        self.description = description
    }
}
