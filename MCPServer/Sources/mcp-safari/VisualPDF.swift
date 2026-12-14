import CoreGraphics
import Foundation

/// One visual PDF page from the same raster used for PNG output. No page
/// scripts, links, document text or caller-provided metadata are embedded.
struct VisualPDF: Sendable {
    let data: Data
    let pixelWidth, pixelHeight: Int
    let pageWidth, pageHeight: Double

    var note: String {
        "One image-only PDF page from the screenshot. No print layout or searchable text."
    }

    @concurrent
    static func render(
        _ png: Data, capture: [String: AnyCodable], scale: Double, sourceSize: CGSize? = nil
    ) async throws -> Self {
        try Task.checkCancellation()
        let image = try SafariMCPServer.decodedCapture(png)
        let ratio = SafariMCPServer.devicePixelRatio(of: capture)
        let css: CGSize
        if capture["fullPage"]?.boolValue == true,
           let width = capture["pageWidth"]?.intValue, let height = capture["pageHeight"]?.intValue {
            css = CGSize(width: width, height: height)
        } else {
            // A rounded output width or height cannot recover the original
            // extent at small scales. Prefer the pre-scale device pixel crop.
            let width = sourceSize?.width ?? Double(image.width) / scale
            let height = sourceSize?.height ?? Double(image.height) / scale
            css = CGSize(width: width / ratio, height: height / ratio)
        }
        // 96 CSS px per inch, 72 PDF points per inch. Fit exceptionally long
        // pages proportionally within the portable 200-inch page limit.
        let points = min(0.75, 14_400 / max(css.width, css.height))
        let size = CGSize(width: css.width * points, height: css.height * points)
        guard scale > 0, scale <= 1, size.width.isFinite, size.height.isFinite,
              size.width > 0, size.height > 0 else {
            throw FileAttachmentError("Invalid visual PDF page size")
        }
        try Task.checkCancellation()
        let data = try encode(image, size: size, maximumBytes: 64 * 1024 * 1024)
        try Task.checkCancellation()
        return Self(data: data, pixelWidth: image.width, pixelHeight: image.height,
                    pageWidth: size.width, pageHeight: size.height)
    }

    static func encode(_ image: CGImage, size: CGSize, maximumBytes: Int) throws -> Data {
        let sink = PDFSink(limit: maximumBytes)
        var box = CGRect(origin: .zero, size: size)
        guard let consumer = sink.consumer(),
              let context = CGContext(consumer: consumer, mediaBox: &box, nil) else {
            throw FileAttachmentError("Could not initialize visual PDF output")
        }
        context.beginPDFPage(nil)
        context.draw(image, in: box)
        context.endPDFPage()
        context.closePDF()
        guard !sink.exceeded else { throw FileAttachmentError("Visual PDF exceeds the output limit. Use a smaller scale.") }
        guard let provider = CGDataProvider(data: sink.bytes as CFData),
              let document = CGPDFDocument(provider), document.numberOfPages == 1,
              let page = document.page(at: 1), !page.getBoxRect(.mediaBox).isEmpty else {
            throw FileAttachmentError("Could not finalize visual PDF output")
        }
        return sink.bytes
    }
}

/// Bound the buffer while Quartz writes it. A size check after closePDF()
/// would allocate the whole stream before reporting an over-limit result.
private final class PDFSink {
    let limit: Int
    var bytes = Data()
    var exceeded = false

    init(limit: Int) { self.limit = limit }

    func consumer() -> CGDataConsumer? {
        var callbacks = CGDataConsumerCallbacks(
            putBytes: { info, buffer, count in
                guard let info else { return 0 }
                let sink = Unmanaged<PDFSink>.fromOpaque(info).takeUnretainedValue()
                guard !sink.exceeded, count <= sink.limit - sink.bytes.count else {
                    sink.exceeded = true
                    return 0
                }
                sink.bytes.append(buffer.assumingMemoryBound(to: UInt8.self), count: count)
                return count
            },
            releaseConsumer: { info in
                if let info { Unmanaged<PDFSink>.fromOpaque(info).release() }
            }
        )
        let owner = Unmanaged.passRetained(self)
        guard let consumer = CGDataConsumer(info: owner.toOpaque(), cbks: &callbacks) else {
            owner.release()
            return nil
        }
        return consumer
    }
}
