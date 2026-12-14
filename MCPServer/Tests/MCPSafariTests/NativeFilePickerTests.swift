import Foundation
import MCP
import Testing
@testable import MCPSafari

struct NativeFilePickerTests {
    typealias Server = SafariMCPServer
    typealias Args = [String:Value]
    let args: Args = ["tabId":"p0t7","nativePicker":true,"selector":"#report","filePath":.string(#filePath)]

    @Test func pickerIsStandaloneAndRequiresBothInputPermissions() throws {
        try Server.preflight(tool:"upload_file",arguments:args)
        for other: Args in [
            ["userPicker":true], ["frameId":1], ["filePaths":[.string(#filePath)]],
            ["verifyPreview":true], ["filePath":"relative"], ["filePath":"/file\nname"],
            ["mimeType":"application/pdf"], ["trace":true], ["tabId":.null]
        ] {
            #expect(throws: Server.ToolInputError.self) {
                try Server.preflight(tool:"upload_file",arguments:args.merging(other) { $1 })
            }
        }
        #expect(throws: RunStepsInputError.self) {
            try RunStepsPlan(arguments:["steps":[["tool":"upload_file","arguments":.object(args)]]])
        }
        for tools in ["upload_file,press_key","upload_file,click","upload_file"] {
            let policy = try ClientPolicy(environment:["MCP_SAFARI_TOOLS":tools])
            #expect(throws: ToolFailure.self) { try policy.authorize("upload_file",args) }
            let tool = try #require(policy.advertisedTools().first { $0.name == "upload_file" })
            #expect(tool.inputSchema.objectValue?["properties"]?.objectValue?["nativePicker"] == nil)
        }
    }

    @Test func exactFileEvidenceRejectsLinksAndReplacedPaths() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:root,withIntermediateDirectories:false)
        defer { try? fm.removeItem(at:root) }
        let url = root.appendingPathComponent("report.txt")
        let alias = root.appendingPathComponent("alias.txt")
        try Data("fixture".utf8).write(to:url)
        try fm.createSymbolicLink(at:alias,withDestinationURL:url)
        let files = try FileAttachmentLoader.open(paths:[url.path],mimeTypeOverride:nil)
        defer { FileAttachmentLoader.close(files) }
        let target = Server.PickerFile(path:url.path,file:files[0])
        try target.verify()
        #expect(target.matches([url]))
        #expect(!target.matches([]))
        #expect(!target.matches([alias]))
        for value in ["file://user@localhost", "file://localhost:123", "file://remote.example"] {
            let ambiguous = try #require(URL(string: value + url.path))
            #expect(!target.matches([ambiguous]))
        }
        let relative = try #require(URL(string: "report.txt", relativeTo: root.appendingPathComponent("", isDirectory: true)))
        #expect(!target.matches([relative]))
        #expect(!target.matches([url,alias]))
        #expect(!target.matches([URL(string:"https://qa.example/report.txt")!]))
        #expect(throws: Server.NativeInputError.self) {
            try Server.PickerFile(path:alias.path,file:files[0]).verify()
        }
        try Data("fixture".utf8).write(to:url,options:.atomic)
        #expect(throws: Server.NativeInputError.self) { try target.verify() }
    }

    @Test func pairedPickerTitlesRejectUnrelatedDefaults() throws {
        for (action, go) in [("Open", "Go"), ("Upload", "Go"), ("Choose", "Go"), ("Ouvrir", "Aller"),
                             ("Abrir", "Ir"), ("Öffnen", "Gehe zu"), ("Carica", "Vai"),
                             ("開く", "移動"), ("打开", "前往"), ("打開", "前往")] {
            let pair = try #require(Server.PickerTitles(action))
            #expect(pair.action == action)
            #expect(pair.go == go)
            #expect(pair.action != pair.go)
        }
        for title in ["", "OK", "Save", "Allow", "Go", "Open Anyway", "Upload ", "open", "Open\n"] {
            #expect(Server.PickerTitles(title) == nil)
        }
    }

    @Test func pickerAcceptsOneUnambiguousFileAcrossSelectionAttributes() throws {
        let file = URL(fileURLWithPath: "/tmp/report.txt")
        let directory = URL(fileURLWithPath: "/tmp", isDirectory: true)
        let other = URL(fileURLWithPath: "/tmp/other.txt")
        var single = Server.PickerSelection()
        try single.observe([[directory]])
        #expect(single.file == nil)
        try single.observe([[], [], [file]])
        #expect(single.file == file)
        #expect(throws: Server.NativeInputError.self) { try single.observe([[file]]) }
        var repeated = Server.PickerSelection()
        try repeated.observe([[file], [file], []])
        #expect(repeated.file == file)
        let remote = try #require(URL(string: "https://example.org/report.txt"))
        let invalid: [[[URL?]]] = [
            [[nil]], [[nil], [file]], [[file, file]], [[other, file]],
            [[file], [other]], [[directory], [file]], [[remote]]
        ]
        for reports in invalid {
            var selection = Server.PickerSelection()
            #expect(throws: Server.NativeInputError.self) { try selection.observe(reports) }
            #expect(selection.file == nil)
        }
    }

    @Test func selectedRowsCanReportTheFileOnTheirNameCell() throws {
        let file = URL(fileURLWithPath: "/tmp/report.txt")
        let other = URL(fileURLWithPath: "/tmp/other.txt")
        let rowURL = Server.PickerSelection.rowURL
        #expect(try rowURL(nil, [nil, file, nil]) == file)
        #expect(try rowURL(file, []) == file)
        #expect(try rowURL(file, [nil, file, file]) == file)
        #expect(throws: Server.NativeInputError.self) { try rowURL(nil, [nil, nil]) }
        #expect(throws: Server.NativeInputError.self) { try rowURL(file, [nil, other]) }
        #expect(throws: Server.NativeInputError.self) { try rowURL(nil, [file, other]) }
        #expect(throws: Server.NativeInputError.self) { try rowURL(nil, [URL(string: "https://example.org/report.txt")]) }
        #expect(throws: Server.NativeInputError.self) { try rowURL(file, Array(repeating: nil, count: 33)) }
    }

    @Test func pickerAcknowledgementsMustMatchThePhaseAndProfile() throws {
        let tab = TabHandle(profileIndex:0,tabID:7)
        func reply(_ json: String, profile: Int = 0) -> BridgeResponse {
            BridgeResponse(id:"test",success:true,data:AnyCodable(json),error:nil,errorCode:nil,
                retryable:nil,recoveryAction:nil,resolvedTabId:7,profileIndex:profile)
        }
        let ready = #"{"opened":true}"#
        let result = #"{"pickerVerified":true,"files":1}"#
        #expect(Server.pickerReply(reply(ready),tab:tab,completed:false))
        #expect(!Server.pickerReply(reply(ready),tab:tab,completed:true))
        #expect(Server.pickerReply(reply(result),tab:tab,completed:true))
        #expect(!Server.pickerReply(reply(result,profile:1),tab:tab,completed:true))
        #expect(!Server.pickerReply(reply(#"{"pickerVerified":true,"files":2}"#),tab:tab,completed:true))
        #expect(!Server.pickerUnconfirmed.failure.retryable)
    }
}
