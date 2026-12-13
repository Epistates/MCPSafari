import AppKit
import ApplicationServices
import Darwin
import Foundation

extension SafariMCPServer {
    /// The panel operates on paths, while the transfer uses an open descriptor.
    /// Require the path, file identity and stamp to agree before each use.
    struct PickerFile {
        let path: String
        let file: OpenedFile

        func verify() throws {
            var actual = stat(), opened = stat()
            guard path.hasPrefix("/"), !path.utf8.contains(0),
                  path.utf8.elementsEqual(URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path.utf8),
                  lstat(path, &actual) == 0, actual.st_mode & S_IFMT == S_IFREG,
                  fstat(file.descriptor, &opened) == 0,
                  actual.st_dev == opened.st_dev, actual.st_ino == opened.st_ino,
                  !ProtectedPaths.isProtected(descriptor: file.descriptor) else { throw pickerUnavailable }
            try FileAttachmentLoader.confirmUnchanged(file)
        }

        func matches(_ selected: [URL]) -> Bool {
            guard selected.count == 1, let url = selected.first, url.isFileURL,
                  url.host == nil || url.host == "" || url.host == "localhost",
                  url.user == nil, url.password == nil, url.port == nil, url.baseURL == nil,
                  url.query == nil, url.fragment == nil, !url.hasDirectoryPath else { return false }
            return url.path.utf8.elementsEqual(path.utf8)
        }
    }

    // Literal title pairs only. Never infer an action from a translation,
    // a partial match or an unrecognised default button.
    struct PickerTitles: Equatable {
        let action: String
        let go: String

        init?(_ title: String) {
            action = title
            switch title {
            case "Open", "Choose", "Upload": go = "Go"
            case "Ouvrir", "Choisir", "Téléverser": go = "Aller"
            case "Öffnen", "Auswählen", "Hochladen": go = "Gehe zu"
            case "Abrir", "Seleccionar", "Elegir", "Subir", "Escolher", "Enviar": go = "Ir"
            case "Apri", "Scegli", "Carica": go = "Vai"
            case "開く", "選択", "アップロード": go = "移動"
            case "打开", "选取", "上传": go = "前往"
            case "打開", "選擇", "上傳": go = "前往"
            default: return nil
            }
        }
    }

    // A control can expose the same selection in multiple AX attributes.
    // Duplicate reports agree byte for byte. Do not merge separate controls,
    // multiple selections or rows for which the URL is missing.
    struct PickerSelection {
        private(set) var file: URL?

        // A list view may expose AXURL only on the name cell of a selected
        // row. Inspect direct cells only, never links, titles or other rows.
        // Date and size cells may omit AXURL. Any reported URLs must agree.
        static func rowURL(_ row: URL?, cells: [URL?]) throws -> URL {
            guard cells.count <= 32 else { throw pickerUnconfirmed }
            var candidate = row
            for case let url? in cells {
                guard candidate == nil || candidate?.absoluteString.utf8.elementsEqual(url.absoluteString.utf8) == true
                else { throw pickerUnconfirmed }
                candidate = url
            }
            guard let candidate, candidate.isFileURL else { throw pickerUnconfirmed }
            return candidate
        }

        mutating func observe(_ reports: [[URL?]]) throws {
            var selection: URL?
            for report in reports where !report.isEmpty {
                guard report.count == 1, let url = report[0], url.isFileURL,
                      selection == nil || selection?.absoluteString.utf8.elementsEqual(url.absoluteString.utf8) == true
                else { throw pickerUnconfirmed }
                selection = url
            }
            guard let selection, !selection.hasDirectoryPath else { return }
            guard file == nil else { throw pickerUnconfirmed }
            file = selection
        }
    }

    static var pickerUnavailable: NativeInputError {
        NativeInputError(failure: ToolFailure(code: "native_picker_unavailable",
            message: "Could not verify the file, focused Safari window or empty file input. No chooser press was requested.",
            retryable: false, recoveryAction: "inspect_error"))
    }

    static var pickerUnconfirmed: NativeInputError {
        NativeInputError(failure: ToolFailure(code: "outcome_unknown",
            message: "Native selection was not confirmed. Inspect the open sheet and page. The file may already have been delivered. Do not automatically repeat.",
            retryable: false, recoveryAction: "inspect_error"))
    }

    /// Bind to the focused Safari window before the file input press. The only
    /// keystroke is the Go to Folder shortcut, addressed to this process. Neither
    /// file paths nor approvals are typed into whichever control has focus.
    struct PickerWindow {
        let window: AXUIElement
        let app: AXUIElement
        let pid: pid_t
        let file: PickerFile
        let deadline = ContinuousClock.now.advanced(by: .seconds(12))

        init(target: AXControlTarget, file: PickerFile) throws {
            try file.verify()
            try ensureNativeInputReady()
            guard target.kind == .file, let window = safariFocusedWindow(),
                  let sheets = Self.sheets(window), sheets.isEmpty else { throw pickerUnavailable }
            let summary = windowSummary(window, lookingFor: target.nativeTarget)
            var pid: pid_t = 0
            guard target.windowIndex([summary]) == 0, summary.url?.hasPrefix("https://") == true,
                  AXUIElementGetPid(window, &pid) == .success, pid > 0 else { throw pickerUnavailable }
            self.window = window
            self.app = AXUIElementCreateApplication(pid)
            self.pid = pid
            self.file = file
        }

        private static func sheets(_ parent: AXUIElement) -> [AXUIElement]? {
            guard let children = attribute(parent, kAXChildrenAttribute) as? [AXUIElement] else { return nil }
            var result = [AXUIElement]()
            for child in children {
                guard let role = string(child, kAXRoleAttribute) else { return nil }
                if role == kAXSheetRole { result.append(child) }
            }
            return result
        }

        private func ready() throws {
            try Task.checkCancellation()
            try ensureNativeInputReady()
            try UserActivity.ensureIdle()
            guard let focused = safariFocusedWindow(), CFEqual(focused, window),
                  ContinuousClock.now < deadline else { throw pickerUnconfirmed }
        }

        private func sheet(on parent: AXUIElement) -> AXUIElement? {
            guard let panels = Self.sheets(parent), panels.count == 1 else { return nil }
            return panels.first
        }

        private func button(_ panel: AXUIElement) -> AXUIElement? {
            guard let action = element(attribute(panel, kAXDefaultButtonAttribute)),
                  let cancel = element(attribute(panel, kAXCancelButtonAttribute)),
                  !CFEqual(cancel, action), string(action, kAXRoleAttribute) == kAXButtonRole,
                  string(cancel, kAXRoleAttribute) == kAXButtonRole else { return nil }
            return action
        }

        private func checkPanel(_ panel: AXUIElement, _ action: AXUIElement, _ titles: PickerTitles) throws {
            try ready()
            guard let current = sheet(on: window), CFEqual(current, panel),
                  let currentAction = button(panel), CFEqual(currentAction, action),
                  string(action, kAXTitleAttribute) == titles.action else { throw pickerUnconfirmed }
        }

        private func pathField(in panel: AXUIElement) -> AXUIElement? {
            guard let field = element(attribute(app, kAXFocusedUIElementAttribute)),
                  string(field, kAXRoleAttribute) == kAXTextFieldRole,
                  string(field, kAXSubroleAttribute) != kAXSecureTextFieldSubrole else { return nil }
            var current = field
            for _ in 0..<12 {
                guard let parent = element(attribute(current, kAXParentAttribute)) else { return nil }
                if CFEqual(parent, panel) { return field }
                current = parent
            }
            return nil
        }

        // Distinguish a missing optional attribute from an AX read failure.
        // An incomplete read could hide conflicting selection evidence.
        private func optionalAttribute<T>(_ item: AXUIElement, _ key: String, as: T.Type) throws -> T? {
            var value: CFTypeRef?
            let status = AXUIElementCopyAttributeValue(item, key as CFString, &value)
            if status == .attributeUnsupported || status == .noValue { return nil }
            guard status == .success, let result = value as? T else { throw pickerUnconfirmed }
            return result
        }

        private func selectionURL(_ item: AXUIElement) throws -> URL? {
            guard let role = string(item, kAXRoleAttribute) else { throw pickerUnconfirmed }
            let direct = try optionalAttribute(item, kAXURLAttribute, as: URL.self)
            guard role == kAXRowRole else { return direct }
            let children = try optionalAttribute(item, kAXChildrenAttribute, as: [AXUIElement].self) ?? []
            guard children.count <= 32 else { throw pickerUnconfirmed }
            var cells = [URL?]()
            for child in children {
                guard ContinuousClock.now < deadline, let role = string(child, kAXRoleAttribute) else {
                    throw pickerUnconfirmed
                }
                if role == kAXCellRole {
                    cells.append(try optionalAttribute(child, kAXURLAttribute, as: URL.self))
                }
            }
            return try PickerSelection.rowURL(direct, cells: cells)
        }

        // Search only selected rows/cells. Never infer the chosen file from a
        // title, a path field, a highlighted sidebar folder or a default button.
        private func selectedURL(in panel: AXUIElement) throws -> URL? {
            var stack = [panel]
            var selection = PickerSelection()
            var budget = 512
            while let item = stack.popLast() {
                budget -= 1
                guard budget >= 0, ContinuousClock.now < deadline,
                      let role = string(item, kAXRoleAttribute) else { throw pickerUnconfirmed }
                if role == "AXWebArea" || role == kAXSheetRole && !CFEqual(panel, item) { throw pickerUnconfirmed }
                if role == kAXOutlineRole || role == kAXTableRole || role == kAXListRole || role == "AXBrowser" {
                    var reports = [[URL?]]()
                    for key in [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute, kAXSelectedCellsAttribute] {
                        let items = try optionalAttribute(item, key, as: [AXUIElement].self) ?? []
                        guard items.count <= 1 else { throw pickerUnconfirmed }
                        reports.append(try items.map(selectionURL))
                    }
                    try selection.observe(reports)
                    continue
                }
                let children = try optionalAttribute(item, kAXChildrenAttribute, as: [AXUIElement].self) ?? []
                guard children.count + stack.count <= budget else { throw pickerUnconfirmed }
                stack.append(contentsOf: children)
            }
            return selection.file
        }

        func choose(isolation: isolated (any Actor)? = #isolation,
                    confirmActivation: () async throws -> Void) async throws {
            var opened: AXUIElement?
            for _ in 0..<40 {
                try ready()
                if let current = sheet(on: window) { opened = current; break }
                try await Task.sleep(for: .milliseconds(75))
            }
            let key = try nativeKeyCombo("Meta+Shift+g")
            guard let panel = opened, let action = button(panel),
                  let title = string(action, kAXTitleAttribute), let titles = PickerTitles(title),
                  Self.sheets(panel)?.isEmpty == true,
                  let source = CGEventSource(stateID: .hidSystemState),
                  let down = CGEvent(keyboardEventSource: source, virtualKey: key.keyCode, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: key.keyCode, keyDown: false)
            else { throw pickerUnconfirmed }
            try await confirmActivation()
            try checkPanel(panel, action, titles)
            guard Self.sheets(panel)?.isEmpty == true,
                  shortcutLayoutCharacter(forKeyCode: key.keyCode)?.lowercased() == "g" else { throw pickerUnconfirmed }
            down.flags = key.flags
            up.flags = down.flags
            down.postToPid(pid)
            up.postToPid(pid)
            UserActivity.recordOwnInput()

            var navigation: AXUIElement?
            for _ in 0..<30 {
                try checkPanel(panel, action, titles)
                if let current = sheet(on: panel) { navigation = current; break }
                try await Task.sleep(for: .milliseconds(75))
            }
            guard let navigation, let field = pathField(in: navigation),
                  let go = button(navigation) else { throw pickerUnconfirmed }
            func checkNavigation() throws {
                try checkPanel(panel, action, titles)
                guard let current = sheet(on: panel), CFEqual(current, navigation),
                      Self.sheets(navigation)?.isEmpty == true,
                      let focused = pathField(in: navigation), CFEqual(focused, field),
                      let currentGo = button(navigation), CFEqual(currentGo, go),
                      string(go, kAXTitleAttribute) == titles.go else { throw pickerUnconfirmed }
            }
            try file.verify()
            try checkNavigation()
            guard AXUIElementSetAttributeValue(field, kAXValueAttribute as CFString, file.path as CFString) == .success
            else { throw pickerUnconfirmed }
            // macOS can enable Go asynchronously while resolving the path.
            // Wait only on an explicitly disabled button. A changed path,
            // focus, sheet or title stops the operation without retyping.
            let enableDeadline = ContinuousClock.now.advanced(by: .milliseconds(1500))
            while true {
                try file.verify()
                try checkNavigation()
                guard let readback = string(field, kAXValueAttribute), readback.utf8.elementsEqual(file.path.utf8),
                      let enabled = attribute(go, kAXEnabledAttribute) as? Bool else { throw pickerUnconfirmed }
                if enabled { break }
                guard ContinuousClock.now < enableDeadline else { throw pickerUnconfirmed }
                try await Task.sleep(for: .milliseconds(75))
            }
            guard AXUIElementPerformAction(go, kAXPressAction as CFString) == .success else { throw pickerUnconfirmed }
            for _ in 0..<40 {
                try await Task.sleep(for: .milliseconds(75))
                try checkPanel(panel, action, titles)
                guard let sheets = Self.sheets(panel) else { throw pickerUnconfirmed }
                if !sheets.isEmpty {
                    guard sheets.count == 1, CFEqual(sheets[0], navigation) else { throw pickerUnconfirmed }
                    continue
                }
                guard let url = try selectedURL(in: panel) else { continue }
                guard file.matches([url]) else { throw pickerUnconfirmed }
                guard attribute(action, kAXEnabledAttribute) as? Bool == true else { continue }
                try await confirmActivation()
                try file.verify()
                try checkPanel(panel, action, titles)
                guard let final = try selectedURL(in: panel), file.matches([final]) else { throw pickerUnconfirmed }
                try file.verify()
                try checkPanel(panel, action, titles)
                guard Self.sheets(panel)?.isEmpty == true,
                      attribute(action, kAXEnabledAttribute) as? Bool == true,
                      AXUIElementPerformAction(action, kAXPressAction as CFString) == .success else { throw pickerUnconfirmed }
                return
            }
            throw pickerUnconfirmed
        }
    }
}
