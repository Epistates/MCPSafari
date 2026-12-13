import CoreGraphics
import Foundation
import ImageIO
import MCP
import Testing
import UniformTypeIdentifiers
@testable import MCPSafari

/// A 200x100 frame: red, with a blue bottom-right quadrant (image rows 50-99,
/// columns 100-199), so a crop's origin is checkable on both axes from one
/// pixel read.
private func twoToneFrame() throws -> Data {
    let context = try #require(CGContext(
        data: nil, width: 200, height: 100, bitsPerComponent: 8, bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ))
    context.setFillColor(CGColor(red: 1, green: 0, blue: 0, alpha: 1))
    context.fill(CGRect(x: 0, y: 0, width: 200, height: 100))
    // CGContext's origin is bottom-left, so this is the visual bottom-right.
    context.setFillColor(CGColor(red: 0, green: 0, blue: 1, alpha: 1))
    context.fill(CGRect(x: 100, y: 0, width: 100, height: 50))
    let image = try #require(context.makeImage())
    let output = NSMutableData()
    let destination = try #require(CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil))
    CGImageDestinationAddImage(destination, image, nil)
    #expect(CGImageDestinationFinalize(destination))
    return output as Data
}

private struct Decoded {
    let width: Int
    let height: Int
    let pixels: [UInt8]

    init(_ png: Data) throws {
        let source = try #require(CGImageSourceCreateWithData(png as CFData, nil))
        let image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        width = image.width
        height = image.height
        var buffer = [UInt8](repeating: 0, count: width * height * 4)
        let context = try #require(CGContext(
            data: &buffer, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        pixels = buffer
    }

    /// "red" or "blue" at an image-space pixel, top-left origin. A bitmap
    /// context stores its top row first.
    func tone(x: Int, y: Int) -> String {
        let offset = (y * width + x) * 4
        return pixels[offset] > pixels[offset + 2] ? "red" : "blue"
    }
}

struct ScreenshotRegionTests {
    @Test func cropUsesTopLeftImageCoordinates() throws {
        let bottomRight = try SafariMCPServer.renderCapture(
            twoToneFrame(), clip: CGRect(x: 150, y: 60, width: 40, height: 30), scale: 1
        )
        let decoded = try Decoded(bottomRight.png)
        #expect((decoded.width, decoded.height) == (40, 30))
        #expect(decoded.tone(x: 0, y: 0) == "blue")
        #expect(decoded.tone(x: 39, y: 29) == "blue")
        #expect(bottomRight.clip == CGRect(x: 150, y: 60, width: 40, height: 30))

        let topRight = try SafariMCPServer.renderCapture(
            twoToneFrame(), clip: CGRect(x: 150, y: 10, width: 40, height: 30), scale: 1
        )
        let topDecoded = try Decoded(topRight.png)
        #expect(topDecoded.tone(x: 0, y: 0) == "red")
        #expect(topDecoded.tone(x: 39, y: 29) == "red")
    }

    @Test func cropClampsToTheFrame() throws {
        let rendered = try SafariMCPServer.renderCapture(
            twoToneFrame(), clip: CGRect(x: -30, y: -10, width: 100, height: 200), scale: 1
        )
        #expect(rendered.clip == CGRect(x: 0, y: 0, width: 70, height: 100))
        let decoded = try Decoded(rendered.png)
        #expect(decoded.tone(x: 69, y: 50) == "red")
    }

    @Test func cropOutsideTheFrameIsAnInputError() throws {
        #expect(throws: (any Error).self) {
            try SafariMCPServer.renderCapture(
                twoToneFrame(), clip: CGRect(x: 500, y: 0, width: 10, height: 10), scale: 1
            )
        }
    }

    @Test func scaleShrinksTheWholeFrame() throws {
        let frame = try twoToneFrame()
        let rendered = try SafariMCPServer.renderCapture(frame, clip: nil, scale: 0.5)
        let decoded = try Decoded(rendered.png)
        #expect((decoded.width, decoded.height) == (100, 50))
        #expect(decoded.tone(x: 10, y: 40) == "red")
        #expect(decoded.tone(x: 90, y: 10) == "red")
        #expect(decoded.tone(x: 90, y: 40) == "blue")
        #expect(rendered.png.count < frame.count)
    }

    @Test func cropThenScaleComposes() throws {
        let rendered = try SafariMCPServer.renderCapture(
            twoToneFrame(), clip: CGRect(x: 100, y: 50, width: 100, height: 50), scale: 0.25
        )
        let decoded = try Decoded(rendered.png)
        #expect((decoded.width, decoded.height) == (25, 13))
        #expect(decoded.tone(x: 12, y: 6) == "blue")
    }

    @Test func clipAppliesPaddingAndDevicePixelRatio() throws {
        let capture: [String: AnyCodable] = [
            "devicePixelRatio": AnyCodable(2),
            "target": AnyCodable([
                "x": AnyCodable(100), "y": AnyCodable(50),
                "width": AnyCodable(40), "height": AnyCodable(20),
            ]),
        ]
        let defaultPadding = try SafariMCPServer.captureClip(["uid": .string("e1")], capture: capture, padding: 16)
        #expect(defaultPadding == CGRect(x: 168, y: 68, width: 144, height: 104))

        let noPadding = try SafariMCPServer.captureClip(["selector": .string("#row")], capture: capture, padding: 0)
        #expect(noPadding == CGRect(x: 200, y: 100, width: 80, height: 40))

        let untargeted = try SafariMCPServer.captureClip([:], capture: capture, padding: 0)
        #expect(untargeted == nil)
    }

    @Test func targetWithoutExtensionBoundsIsAnInputError() throws {
        #expect(throws: (any Error).self) {
            try SafariMCPServer.captureClip(["uid": .string("e1")], capture: ["devicePixelRatio": AnyCodable(2)], padding: 0)
        }
        #expect(throws: (any Error).self) {
            try SafariMCPServer.captureClip(["uid": .string("e1")], capture: nil, padding: 0)
        }
    }

    @Test func badPaddingAndScaleAreInputErrors() throws {
        #expect(throws: (any Error).self) { try SafariMCPServer.capturePadding(["padding": .int(-1)]) }
        #expect(throws: (any Error).self) { try SafariMCPServer.capturePadding(["padding": .string("8")]) }
        #expect(throws: (any Error).self) { try SafariMCPServer.capturePadding(["uid": .int(7)]) }
        let defaultPadding = try SafariMCPServer.capturePadding([:])
        #expect(defaultPadding == 16)
        #expect(throws: (any Error).self) { try SafariMCPServer.captureScale(["scale": .int(0)]) }
        #expect(throws: (any Error).self) { try SafariMCPServer.captureScale(["scale": .double(1.5)]) }
        #expect(throws: (any Error).self) { try SafariMCPServer.captureScale(["scale": .string("half")]) }
        let unset = try SafariMCPServer.captureScale([:])
        #expect(unset == 1)
        let half = try SafariMCPServer.captureScale(["scale": .double(0.5)])
        #expect(half == 0.5)
    }

    @Test func renderNoteMapsThePngBackToCssPixels() throws {
        let rendered = SafariMCPServer.RenderedCapture(
            png: Data(), width: 72, height: 52, clip: CGRect(x: 168, y: 68, width: 144, height: 104)
        )
        let note = SafariMCPServer.renderNote(
            rendered, args: ["selector": .string("#row")], capture: ["devicePixelRatio": AnyCodable(2)], scale: 0.5
        )
        #expect(note == """
        Cropped to selector #row: the PNG covers viewport CSS px (84, 34) to (156, 86), 144x104 device px. \
        Scaled by 0.5 from device px: the PNG is 72x52 px.
        """)

        // Fractional CSS origins round rather than truncate: device x 1 at 1.5x is CSS 0.67.
        let fractional = SafariMCPServer.renderNote(
            SafariMCPServer.RenderedCapture(png: Data(), width: 3, height: 3, clip: CGRect(x: 1, y: 1, width: 3, height: 3)),
            args: ["uid": .string("e1"), "selector": .string("#ignored")],
            capture: ["devicePixelRatio": AnyCodable(1.5)], scale: 1
        )
        #expect(fractional == "Cropped to uid e1: the PNG covers viewport CSS px (1, 1) to (3, 3), 3x3 device px.")

        // A scale that shrinks the frame to one pixel must not trap in formatting.
        let tiny = try SafariMCPServer.renderCapture(twoToneFrame(), clip: nil, scale: 1e-20)
        #expect((tiny.width, tiny.height) == (1, 1))
        #expect(SafariMCPServer.renderNote(tiny, args: [:], capture: nil, scale: 1e-20).hasPrefix("Scaled by 1e-20"))
    }

    // The ratio and the viewport are the extension's numbers, and converting one
    // far outside Int's range to Int ends the process, so a modified extension or
    // anything else holding the token could stop the server with one reply.
    @Test func extremeNumbersFromTheExtensionDoNotStopTheServer() async {
        await #expect(processExitsWith: .success) {
            let rendered = SafariMCPServer.RenderedCapture(png: Data(), width: 1, height: 1, clip: CGRect(x: 0, y: 0, width: 1, height: 1))
            _ = SafariMCPServer.renderNote(
                rendered, args: ["uid": .string("e1")], capture: ["devicePixelRatio": AnyCodable(1e-20)], scale: 1
            )
        }
        await #expect(processExitsWith: .success) {
            _ = SafariMCPServer.captureNote([
                "viewport": AnyCodable(["width": AnyCodable(800), "height": AnyCodable(600)]),
                "devicePixelRatio": AnyCodable(1e20),
            ])
        }
        await #expect(processExitsWith: .success) {
            _ = SafariMCPServer.captureNote([
                "viewport": AnyCodable(["width": AnyCodable(1e20), "height": AnyCodable(600)]),
                "devicePixelRatio": AnyCodable(2),
            ])
        }
    }

    /// No display and zoom level comes near a ratio sixteen times either way from
    /// one, so a number past that is read as one rather than believed.
    @Test func anImplausibleDevicePixelRatioIsReadAsOne() throws {
        let viewport = AnyCodable(["width": AnyCodable(800), "height": AnyCodable(600)])
        for ratio in [1e20, 1e-20, 0, -2, 17] {
            let note = SafariMCPServer.captureNote(["viewport": viewport, "devicePixelRatio": AnyCodable(ratio)])
            #expect(note?.contains("devicePixelRatio 1.") == true, "\(ratio): \(note ?? "nil")")
        }
        let note = SafariMCPServer.captureNote(["viewport": viewport, "devicePixelRatio": AnyCodable(0.5)])
        #expect(note?.contains("devicePixelRatio 0.5.") == true)

        let target = AnyCodable(["x": AnyCodable(10), "y": AnyCodable(20), "width": AnyCodable(30), "height": AnyCodable(40)])
        let clip = try SafariMCPServer.captureClip(
            ["uid": .string("e1")], capture: ["target": target, "devicePixelRatio": AnyCodable(-2)], padding: 0
        )
        #expect(clip == CGRect(x: 10, y: 20, width: 30, height: 40))
        let rendered = SafariMCPServer.RenderedCapture(png: Data(), width: 30, height: 40, clip: CGRect(x: 10, y: 20, width: 30, height: 40))
        #expect(SafariMCPServer.renderNote(
            rendered, args: ["uid": .string("e1")], capture: ["devicePixelRatio": AnyCodable(1e-20)], scale: 1
        ) == "Cropped to uid e1: the PNG covers viewport CSS px (10, 20) to (40, 60), 30x40 device px.")
    }
}

struct ScreenshotFullPageTests {
    private func page(offset: Int = 60, count: Int = 2, ratio: Double = 1) throws -> FullPageCapture {
        let frame = try twoToneFrame()
        return FullPageCapture(
            fullPage: true, width: 200, height: 100, pageWidth: 200, pageHeight: 160,
            viewport: .init(width: 200, height: 100), devicePixelRatio: ratio, hasFocus: true, visible: true,
            tiles: Array([.init(x: 0, y: 0, image: frame), .init(x: 0, y: offset, image: frame)].prefix(count))
        )
    }

    @Test func finalOverlapPreservesEarlierPixels() throws {
        let result = try page().render(scale: 1)
        let decoded = try Decoded(result.png)
        #expect((decoded.width, decoded.height) == (200, 160))
        #expect(decoded.tone(x: 150, y: 0) == "red")
        #expect(decoded.tone(x: 150, y: 99) == "blue")
        #expect(decoded.tone(x: 150, y: 100) == "red")
        #expect(decoded.tone(x: 150, y: 159) == "blue")
        #expect(result.details["tileCount"]?.intValue == 2)
        #expect(result.details["tiles"] == nil)
        let scaled = try Decoded(page().render(scale: 0.5).png)
        #expect((scaled.width, scaled.height) == (100, 80))
        #expect(scaled.tone(x: 75, y: 79) == "blue")
    }

    @Test func missingMisplacedAndWrongSizeTilesAreRefused() throws {
        for capture in try [page(count: 1), page(offset: 59), page(ratio: 2)] {
            #expect(throws: ToolFailure.self) { try capture.render(scale: 1) }
        }
    }

    @Test func invalidFullPageTargetsFailBeforeAnyScroll() throws {
        for key in ["selector", "uid", "padding"] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "screenshot", arguments: ["fullPage": true, key: "value"])
            }
        }
        try SafariMCPServer.preflight(tool: "screenshot", arguments: ["fullPage": true, "scale": 0.5])
    }
}

struct ScreenshotPDFTests {
    @Test func visualPageHasMatchingExtentAndOrientation() async throws {
        let pdf = try await VisualPDF.render(twoToneFrame(), capture: [:], scale: 1)
        #expect((pdf.pixelWidth, pdf.pixelHeight) == (200, 100))
        let provider = try #require(CGDataProvider(data: pdf.data as CFData))
        let document = try #require(CGPDFDocument(provider))
        #expect(document.numberOfPages == 1)
        let page = try #require(document.page(at: 1))
        #expect(page.getBoxRect(.mediaBox) == CGRect(x: 0, y: 0, width: 150, height: 75))

        var bytes = [UInt8](repeating: 0, count: 150 * 75 * 4)
        try bytes.withUnsafeMutableBytes { samples in
            let context = try #require(CGContext(
                data: samples.baseAddress, width: 150, height: 75, bitsPerComponent: 8, bytesPerRow: 600,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ))
            context.drawPDFPage(page)
        }
        let upper = (10 * 150 + 120) * 4
        let lower = (65 * 150 + 120) * 4
        #expect(bytes[upper] > bytes[upper + 2])
        #expect(bytes[lower] < bytes[lower + 2])
    }

    @Test func cropAtRetinaScalePreservesOriginalSizeAfterRounding() async throws {
        let clip = CGRect(x: 10, y: 5, width: 113, height: 49)
        let raster = try SafariMCPServer.renderCapture(twoToneFrame(), clip: clip, scale: 0.01)
        let pdf = try await VisualPDF.render(raster.png, capture: ["devicePixelRatio": AnyCodable(2)],
                                             scale: 0.01, sourceSize: raster.clip.size)
        #expect((pdf.pixelWidth, pdf.pixelHeight) == (1, 1))
        #expect(pdf.pageWidth == 113 * 0.375)
        #expect(pdf.pageHeight == 49 * 0.375)
    }

    @Test func exceptionalPageSizeIsReducedProportionally() async throws {
        let pdf = try await VisualPDF.render(twoToneFrame(), capture: [
            "fullPage": AnyCodable(true), "pageWidth": AnyCodable(40_000), "pageHeight": AnyCodable(20_000),
        ], scale: 0.005)
        #expect(pdf.pageWidth == 14_400)
        #expect(pdf.pageHeight == 7_200)
    }

    @Test func incompleteImageAndOversizedStreamAreRefused() async throws {
        let png = try twoToneFrame()
        await #expect(throws: FileAttachmentError.self) {
            try await VisualPDF.render(png.prefix(16), capture: [:], scale: 1)
        }
        let image = try SafariMCPServer.decodedCapture(png)
        #expect(throws: FileAttachmentError.self) {
            try VisualPDF.encode(image, size: CGSize(width: 150, height: 75), maximumBytes: 16)
        }
    }

    @Test func formatRequiresMatchingFreshFileBeforeCallingSafari() throws {
        for args: [String: Value] in [
            ["format": "pdf"], ["format": "pdf", "filePath": "wrong.png"],
            ["format": "png", "filePath": "wrong.pdf"], ["format": "jpeg"],
        ] {
            #expect(throws: SafariMCPServer.ToolInputError.self) {
                try SafariMCPServer.preflight(tool: "screenshot", arguments: args)
            }
        }
        #expect(try SafariMCPServer.captureFormat([:]) == .png)
    }

    @Test func pdfPathsStayProtectedAndConcurrentWritersCannotClobber() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let url = root.appendingPathComponent("visual.PDF")
        let args: [String: Value] = ["format": "pdf", "filePath": .string(url.path), "fullPage": true]
        try SafariMCPServer.preflight(tool: "screenshot", arguments: args)
        #expect(throws: FileAttachmentError.self) {
            try SafariMCPServer.captureDestination(url.path, format: .pdf, protectedRoots: ProtectedPaths.roots(for: [root]))
        }
        let pdf = try await VisualPDF.render(twoToneFrame(), capture: [:], scale: 1)
        let writes = await withTaskGroup(of: Bool.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    (try? SafariMCPServer.writeCapture(pdf.data, to: url.path, format: .pdf)) != nil
                }
            }
            var successes = 0
            for await saved in group where saved { successes += 1 }
            return successes
        }
        #expect(writes == 1)
        #expect(try Data(contentsOf: url) == pdf.data)
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        #expect((attributes[.posixPermissions] as? NSNumber)?.intValue == 0o600)
        #expect(throws: SafariMCPServer.ToolInputError.self) {
            try SafariMCPServer.preflight(tool: "screenshot", arguments: args)
        }
        let files = try FileManager.default.contentsOfDirectory(atPath: root.path)
        #expect(files == [url.lastPathComponent])
    }
}
