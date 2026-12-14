import Darwin
import Foundation
import Testing
@testable import MCPSafari

struct EnterprisePolicyTests {
    private func temporaryDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: false,
                                                attributes: [.posixPermissions: 0o700])
        return url
    }

    private func entry(_ ms: Int = 0) -> AuditEntry {
        AuditEntry(run: UUID(), action: UUID(), mode: .adopted, name: "caller supplied secret",
                   apple: false, outcome: .failure, ms: ms)
    }

    @Test func adoptionRequiresAnExplicitManagedLaunchSetting() throws {
        let defaults = try ClientPolicy(environment: [:])
        #expect(!defaults.confirmAdoption)
        #expect(defaults.auditLog == nil)
        for mode in ["personal", "owned", "read-only"] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try ClientPolicy(environment: ["MCP_SAFARI_MODE": mode, "MCP_SAFARI_CONFIRM_ADOPTION": "1"])
            }
        }
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try ClientPolicy(environment: ["MCP_SAFARI_MODE": "adopted", "MCP_SAFARI_CONFIRM_ADOPTION": "yes"])
        }
        let enabled = try ClientPolicy(environment: ["MCP_SAFARI_MODE": "adopted", "MCP_SAFARI_CONFIRM_ADOPTION": "1"])
        #expect(enabled.confirmAdoption)
    }

    @Test func promptUsesOnlyNumericTabIdentityAndRequiresLiveConsent() async throws {
        let handle = TabHandle(profileIndex: 2, tabID: 11)
        for invalid in [nil, "[]", "{}", #"[{"id":11}]"#, #"[{"id":9,"windowId":1,"index":2}]"#] {
            #expect(throws: ToolFailure.self) {
                try AdoptionApproval(handle: handle, listing: invalid, bringToFront: false)
            }
        }
        let approval = try AdoptionApproval(handle: handle,
            listing: #"[{"id":11,"windowId":7,"index":2,"title":"secret"}]"#, bringToFront: true)
        #expect(approval.message.contains("p2t11"))
        #expect(approval.message.contains("tab 3 in window 7"))
        #expect(!approval.message.contains("secret"))
        try await approval.requireConsent(recheck: { approval }, interactive: { true }, prompt: { $0 == approval.message })
        let moved = try AdoptionApproval(handle: handle, listing: #"[{"id":11,"windowId":7,"index":3}]"#, bringToFront: true)
        await #expect(throws: ToolFailure.self) {
            try await approval.requireConsent(recheck: { moved }, interactive: { true }, prompt: { _ in true })
        }
        await #expect(throws: ToolFailure.self) {
            try await approval.requireConsent(recheck: { approval }, interactive: { false }, prompt: { _ in
                Issue.record("An unattended session attempted a prompt")
                return true
            })
        }
        await #expect(throws: ToolFailure.self) {
            try await approval.requireConsent(recheck: { approval }, interactive: { true }, prompt: { _ in false })
        }
        let pending = Task {
            try await approval.requireConsent(recheck: { approval }, interactive: { true }, prompt: { _ in
                withUnsafeCurrentTask { $0?.cancel() }
                return true
            })
        }
        await #expect(throws: CancellationError.self) { try await pending.value }
    }

    @Test func boundedAuditRotatesPrivateFilesAndOmitsUnknownNames() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let log = try PrivateAuditLog(path: root.path, byteLimit: 350)
        for i in 1...8 { try log.append(entry(i)) }
        let names = ["mcpsafari.jsonl", "mcpsafari.1.jsonl", "mcpsafari.2.jsonl", "mcpsafari.3.jsonl"]
        #expect(try Set(FileManager.default.contentsOfDirectory(atPath: root.path)) == Set(names))
        for (index, name) in names.enumerated() {
            let file = root.appendingPathComponent(name)
            let data = try Data(contentsOf: file)
            var info = stat()
            #expect(lstat(file.path, &info) == 0)
            #expect(info.st_mode & 0o777 == 0o600)
            #expect(data.count <= 350 && data.last == 0x0a)
            #expect(!String(decoding: data, as: UTF8.self).contains("secret"))
            let row = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(row["ms"] as? Int == 8 - index)
            #expect(row["tool"] as? String == "unknown")
            #expect(row["outcome"] as? String == "failure")
        }
    }

    @Test func fileSinkIsIndependentAndProtectedFromTools() throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let policy = try ClientPolicy(environment: ["MCP_SAFARI_AUDIT_DIR": root.path])
        #expect(!policy.audit)
        let file = root.appendingPathComponent("mcpsafari.jsonl")
        try #require(policy.auditLog).append(entry())
        ClientPolicy.$current.withValue(policy) {
            #expect(throws: FileAttachmentError.self) { try FileAttachmentLoader.validate(paths: [file.path]) }
            #expect(throws: FileAttachmentError.self) {
                try SafariMCPServer.captureDestination(root.appendingPathComponent("bad.png").path)
            }
            #expect(throws: SafariMCPServer.ToolInputError.self) { try SafariMCPServer.validatedNavigationURL(file.absoluteString) }
        }
    }

    @Test func unsafeDirectoriesAndSubstitutedFilesFailClosed() throws {
        let base = try temporaryDirectory()
        let manager = FileManager.default
        defer { try? manager.removeItem(at: base) }
        let root = base.appendingPathComponent("audit")
        try manager.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        #expect(chmod(root.path, 0o755) == 0)
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try ClientPolicy(environment: ["MCP_SAFARI_AUDIT_DIR": root.path])
        }
        #expect(chmod(root.path, 0o700) == 0)
        let log = try PrivateAuditLog(path: root.path)
        let outside = base.appendingPathComponent("outside")
        try Data([1]).write(to: outside)
        #expect(throws: (any Error).self) { try PrivateAuditLog(path: base.path) }
        let file = root.appendingPathComponent("mcpsafari.jsonl")
        try manager.createSymbolicLink(at: file, withDestinationURL: outside)
        #expect(throws: (any Error).self) { try log.append(entry()) }
        #expect(try Data(contentsOf: outside) == Data([1]))
        try manager.removeItem(at: file)
        try manager.moveItem(at: root, to: base.appendingPathComponent("former"))
        try manager.createDirectory(at: root, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        #expect(throws: (any Error).self) { try log.append(entry()) }
        #expect(!manager.fileExists(atPath: file.path))
    }

    @Test func concurrentRunsShareAWholeRecordLock() async throws {
        let root = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let runs = try [PrivateAuditLog(path: root.path), PrivateAuditLog(path: root.path)]
        try await withThrowingTaskGroup(of: Void.self) { group in
            for index in 0..<8 {
                let record = entry(index)
                group.addTask { try runs[index % 2].append(record) }
            }
            try await group.waitForAll()
        }
        let lines = try Data(contentsOf: root.appendingPathComponent("mcpsafari.jsonl")).split(separator: 0x0a)
        #expect(lines.count == 8)
        let values = try lines.map { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        #expect(Set(values.compactMap { $0?["ms"] as? Int }) == Set(0..<8))
    }
}
