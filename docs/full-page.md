# Full-page screenshots and visual PDFs

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

Choose personal mode with the full or compact catalog. For a single viewport, omit `fullPage`. For a long document, use a file destination and keep the page steady while Safari scrolls. For searchable content, use [page reports](inspection.md) instead of a visual PDF.

## Capture a scrolling page

Use `screenshot` with `fullPage: true` to capture the scrollable top document of a visible Safari page. Select a specific tab using a handle from `tabs_context`.

```json
{
  "tabId": "p0t7",
  "fullPage": true,
  "scale": 0.5,
  "filePath": "~/Desktop/report.png"
}
```

Omit `filePath` for an inline PNG. The same [destination rules](tools.md) apply as for a viewport capture. `uid`, `selector` and `padding` cannot be combined with `fullPage`. The returned `screenshot` metadata reports the page dimensions in CSS pixels, the PNG dimensions in output pixels, the original viewport, the tile count and the byte count. Click coordinates are always relative to the current viewport.

The extension temporarily selects the requested tab, scrolls horizontally and vertically, waits for paint and checks the selected tab on both sides of every capture. The server checks every tile's dimensions and expected position before encoding the output. Adjacent tiles can overlap at the right and bottom edges. The earlier tile supplies the overlapping pixels.

## Save a visual PDF

Set `format` to `pdf` for a viewport, element crop or full-page screenshot. Supply a new `.pdf` file path in an existing directory. The server only saves PDFs to disk. The destination must be outside protected token directories and inside the configured artifact root, if set. A PDF save fails if any file or link already occupies the name, even if another writer creates it during capture.

```json
{
  "tabId": "p0t7",
  "fullPage": true,
  "format": "pdf",
  "filePath": "~/Desktop/report.pdf"
}
```

The PDF contains one image on one page. It preserves the screenshot's screen layout, including any repeated fixed headers from stitching. It does not apply print styles, paginate, or create searchable text, tagged content or interactive links.

One CSS pixel corresponds to 0.75 PDF points. The server fits unusually large pages proportionally within 14,400 points per side. `scale` changes the embedded image resolution while preserving page size. The result reports `pixelWidth`, `pixelHeight`, `pageWidthPoints`, `pageHeightPoints`, `mimeType` and `byteCount`. PDF conversion accepts a source raster of up to 32 million pixels. The encoder stops at 64 MiB. Use a smaller scale to reduce encoded size.

## Limits and failure handling

- The document must fit in 12 viewports and 32 million device pixels. Source tiles can total up to 24 MiB of base64 data. Scaling happens after capture and cannot bypass those limits. Inline output is limited to 8 MiB of PNG data.
- The capture loop has a 20-second budget with separate deadlines for activation, permission checks and restoration. A hidden page, missing tile, changed document, resized viewport or unexpected scroll position can abort capture. Look for `capture_incomplete`, `tab_not_showing` or a bridge error. A failed capture never writes a partial PNG.
- Scrolling can trigger lazy loading, analytics or other page behavior. Infinite feeds, snap points, negative scroll coordinates and unstable layouts can prevent capture. Scrollable elements and embedded frames appear as the page renders them. Fixed headers, sticky controls and moving content can repeat or cover details in later tiles. A successful PNG establishes geometric coverage only.
- The extension attempts to restore the original scroll position and previously visible tab after success or failure. It leaves independent user scrolls and tab switches alone. Reloads, suspension and disconnection can prevent restoration. Cancelling the MCP request cannot retract an in-progress browser operation.

## Qualification

Before deploying, use a dedicated Safari profile to capture a static page with numbered horizontal and vertical bands at ordinary and Retina scale. Check every boundary against the page, including an overlapping final row and column. Repeat at fractional zoom with always-visible scrollbars. Confirm cleanup after a manual scroll, a tab switch and navigation. Test a lazy-growing page and a page exceeding the limits. The automated suites cover simulated Safari routing, native PNG composition and PDF rendering independently.
