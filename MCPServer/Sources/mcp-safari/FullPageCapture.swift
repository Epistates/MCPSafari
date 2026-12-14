import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The extension scrolls a fixed grid. Each tile includes any scrollbar
/// gutters, so the viewport and the usable scroll step are distinct.
struct FullPageCapture: Decodable, Sendable {
    static let maxPixels = 32_000_000

    struct Viewport: Decodable, Sendable {
        let width, height: Int
    }
    struct Tile: Decodable, Sendable {
        let x, y: Int
        let image: Data
    }

    let fullPage: Bool
    let width, height, pageWidth, pageHeight: Int
    let viewport: Viewport
    let devicePixelRatio: Double
    let hasFocus, visible: Bool
    let tiles: [Tile]

    static func incomplete(_ reason: String) -> ToolFailure {
        ToolFailure(code: "capture_incomplete", message: "Incomplete full-page capture. \(reason)",
                    retryable: false, recoveryAction: "inspect_error")
    }

    @concurrent
    static func renderReply(_ raw: String, scale: Double) async throws -> (png: Data, details: [String: AnyCodable], note: String) {
        guard let page = try? JSONDecoder().decode(Self.self, from: Data(raw.utf8)) else {
            throw incomplete("Missing full-page data. Check the extension version.")
        }
        return try page.render(scale: scale)
    }

    func render(scale: Double) throws -> (png: Data, details: [String: AnyCodable], note: String) {
        let lengths = [width, height, pageWidth, pageHeight, viewport.width, viewport.height]
        guard fullPage, visible, lengths.allSatisfy({ (1...100_000).contains($0) }),
              pageWidth >= width, pageHeight >= height, viewport.width >= width, viewport.height >= height,
              devicePixelRatio > 0, devicePixelRatio <= 16, scale > 0, scale <= 1 else {
            throw Self.incomplete("Invalid or hidden viewport.")
        }
        let columns = (pageWidth + width - 1) / width
        let rows = (pageHeight + height - 1) / height
        guard columns * rows == tiles.count, tiles.count <= 12,
              tiles.reduce(0, { $0 + $1.image.count }) <= 18 * 1024 * 1024,
              Double(pageWidth * pageHeight) * devicePixelRatio * devicePixelRatio <= Double(Self.maxPixels) else {
            throw Self.incomplete("Missing tiles or page exceeds capture limits.")
        }
        func pixels(_ css: Int) -> Int { Int((Double(css) * devicePixelRatio * scale).rounded()) }
        let w = pixels(pageWidth), h = pixels(pageHeight)
        guard pixels(width) >= 1, pixels(height) >= 1 else {
            throw Self.incomplete("Requested scale is too small for a tile.")
        }
        guard w * h <= Self.maxPixels, let canvas = CGContext(
            data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { throw Self.incomplete("Cannot allocate the output bitmap.") }
        canvas.interpolationQuality = .high
        var firstSize: CGSize?
        for (i, tile) in tiles.enumerated() {
            try Task.checkCancellation()
            let left = (i % columns) * width, top = (i / columns) * height
            let reason = Self.incomplete("Invalid tile at CSS pixel (\(left), \(top)).")
            guard tile.x == min(left, pageWidth - width), tile.y == min(top, pageHeight - height),
                  let source = CGImageSourceCreateWithData(tile.image as CFData, nil),
                  CGImageSourceGetType(source) as String? == UTType.png.identifier,
                  CGImageSourceGetStatus(source) == .statusComplete,
                  let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any],
                  let tileWidth = props[kCGImagePropertyPixelWidth as String] as? Int,
                  let tileHeight = props[kCGImagePropertyPixelHeight as String] as? Int,
                  abs(Double(tileWidth) - Double(viewport.width) * devicePixelRatio) <= 1,
                  abs(Double(tileHeight) - Double(viewport.height) * devicePixelRatio) <= 1,
                  tileWidth * tileHeight <= Self.maxPixels else { throw reason }
            let size = CGSize(width: tileWidth, height: tileHeight)
            if let firstSize, firstSize != size { throw reason }
            firstSize = size
            guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
                  CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else { throw reason }

            // Safari clamps the final scroll at the bottom/right edge. Retain
            // the earlier pixels in the overlap. Rounding common boundaries
            // once avoids hairline gaps when scale or zoom is fractional.
            let right = left + width >= pageWidth ? w : pixels(left + width)
            let bottom = top + height >= pageHeight ? h : pixels(top + height)
            let region = CGRect(x: pixels(left), y: h - bottom,
                                width: right - pixels(left), height: bottom - pixels(top))
            if region.isEmpty { continue }
            canvas.saveGState()
            canvas.clip(to: region)
            let frame = CGRect(x: pixels(tile.x), y: h - pixels(tile.y + viewport.height),
                               width: pixels(tile.x + viewport.width) - pixels(tile.x),
                               height: pixels(tile.y + viewport.height) - pixels(tile.y))
            canvas.draw(image, in: frame)
            canvas.restoreGState()
        }
        let png = NSMutableData()
        guard let image = canvas.makeImage(),
              let destination = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil) else {
            throw Self.incomplete("Cannot encode the stitched bitmap.")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else { throw Self.incomplete("PNG encoding failed.") }
        let details: [String: AnyCodable] = [
            "fullPage": AnyCodable(true), "tileCount": AnyCodable(tiles.count),
            "pageWidth": AnyCodable(pageWidth), "pageHeight": AnyCodable(pageHeight),
            "pixelWidth": AnyCodable(w), "pixelHeight": AnyCodable(h),
            "viewport": AnyCodable(["width": viewport.width, "height": viewport.height]),
            "devicePixelRatio": AnyCodable(devicePixelRatio), "visible": AnyCodable(visible), "hasFocus": AnyCodable(hasFocus),
        ]
        let note = "Full page \(pageWidth)x\(pageHeight) CSS px, \(w)x\(h) PNG px from \(tiles.count) tile(s). "
            + "Fixed or moving content can repeat. Page coordinates differ from viewport click coordinates."
            + (hasFocus ? "" : " Window was unfocused.")
        return (png as Data, details, note)
    }
}
