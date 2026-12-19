# Measure a Safari layout viewport

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Goal | Choose |
| --- | --- |
| Inspect without resizing | [`read_page` with `format: "viewport"`](inspection.md) |
| Check a responsive breakpoint | Request a layout viewport and compare the measured size with the request. |
| Repeat a preset | Use a device name and record the actual dimensions. |
| Return to the starting size | Check `window.restoreAvailable` and [restore in the same run](#restore-a-size). |

## Choose a size

Use `resize_window` in personal mode with a dedicated Safari window. Resizing affects every tab in that window. Name the intended tab explicitly, keep it visible and grant the extension access to its site. The measured mode does not activate a hidden tab.

Choose one of three sizing modes. Dimensions must be integers from 1 to 10,000.

| Arguments | Behavior |
|---|---|
| `width` and `height` | Request an outer window size using the original API. The text response reflects the request. |
| `viewportWidth` and `viewportHeight` | Target the page’s layout viewport in CSS pixels, including any scrollbars. |
| `device` | Use a viewport preset. `phone` requests 390 × 844, `tablet` requests 768 × 1024 and `desktop` requests 1280 × 720. |

For a responsive layout test, use a preset or request a specific breakpoint.

```json
{"tabId":"p0t7","device":"phone"}
```

```json
{"tabId":"p0t7","viewportWidth":960,"viewportHeight":640}
```

The measured modes sample `window.innerWidth` and `window.innerHeight` in the visible top document after two animation frames. The extension adjusts the outer window by the measured difference and uses subsequent readings to compensate for zoom. It stops at a match, a window that no longer changes, or three updates. It checks the displayed tab before resizing and after each measurement.

Inspect `structuredContent.window.matched` before using a screenshot or claiming a breakpoint passed. A successful tool reply can contain a partial result. For example, Safari may enforce a minimum window width or the display may limit the available height.

```json
{
  "mode": "viewport",
  "device": "phone",
  "requested": {"width": 390, "height": 844},
  "viewport": {"width": 590, "height": 820},
  "outer": {"width": 600, "height": 900},
  "matched": false,
  "partial": true,
  "attempts": 2,
  "reason": "size_limit"
}
```

The response reports the last measured size. A hidden document, missing measurement, tab switch, navigation or timeout can stop the call after the window has already changed. Inspect the result before trying again. See the restore operation below before starting a new series.

The presets exercise desktop Safari layout at selected CSS sizes. The browser keeps its existing user agent, device pixel ratio, input devices and browser chrome. Use an actual device to validate touch behavior, mobile Safari controls and safe areas.

For temporary navigator overrides with measured sizing, see [QA device checks](qa.md#device-checks). They require an owned, dedicated QA window.

## Restore a size

After viewport or device sizing, check `window.restoreAvailable`. To restore the original outer dimensions use the same tab in the same window and server run.

```json
{"tabId":"p0t7","restore":true}
```

Repeated measured resizes of the same unchanged window retain the first size. A restore consumes the entry and reports `outer`, `matched` and `partial`. A different tab, a missing run identity or a change to the measured size prevents restoration. A manual outer resize through this tool clears the entry. The in-memory cache retains up to 32 windows and disappears when the extension worker restarts. If a user changes the size and changes it back, detection depends on Safari delivering a bounds event. An unavailable restore produces `restore_unavailable`. Never assume that the previous state can be recovered.

## Read safe-area insets

Use `resize_window` with `measureInsets` alone. This operation leaves dimensions unchanged. It inserts a hidden element with CSS environment variables into the visible top document, reads its computed margins and removes the element. A page mutation observer may detect the temporary node.

```json
{"tabId":"p0t7","measureInsets":true}
```

`structuredContent.window.insets` reports `top`, `right`, `bottom` and `left` in CSS pixels. Zero is a valid measurement. Missing values cause an error. These are the values seen by the current page and browser. A narrow viewport on a desktop does not simulate a hardware cutout.

## Scroll to absolute coordinates

Use `scroll` with both `x` and `y`, omitting direction and amount. A UID or selector chooses an element as the scroll container. Without either argument, the offsets apply to the document.

```json
{"tabId":"p0t7","selector":"#results","x":0,"y":800}
```

The result at `structuredContent.result` contains `requested`, `actual`, `matched` and `partial`. The operation reads the offsets immediately after an instant scroll. Scroll limits, snapping and subpixel rounding can change the actual position. Later layout changes can move the content again.

## Bring one element into view

Use `scroll` with `intoView: true` and either a UID from a fresh snapshot or a CSS selector that identifies exactly one element. The optional `block` alignment accepts `start`, `center` (the default), `end` or `nearest`. Horizontal alignment uses `nearest`.

```json
{"tabId":"p0t7","intoView":true,"selector":"#shipping","block":"start"}
```

A UID determines its frame. For a selector, the default frame is the top document. Pass `frameId` to choose one iframe. Both this mode and the list search below require a visible document. Neither operation retries in another frame.

## Search a virtual list

Use `findText` and `itemSelector` together. A selector or UID identifies the scroll container. Omit both to scroll the document. The following call checks the current rows, then advances up to eight times in search of a rendered label.

```json
{"tabId":"p0t7","selector":"#orders","itemSelector":".order-number","findText":"Order 104","maxSteps":8,"block":"center"}
```

The search compares each item's rendered text exactly after trimming and collapsing whitespace. It scans descendants of the chosen container in the same DOM tree. Use a selector for a label within a row when other row content would prevent an exact match. A duplicate in the current scan stops the search. Virtualized items outside the DOM cannot be checked for duplicates.

The search advances down from the current offset in increments of 80% of the container height, waiting 100 ms between scans. The default limit is 12 steps and the allowed range is 1 through 30. A scan stops if the selector returns more than 200 elements or an item's rendered text exceeds 16,384 UTF-16 code units. The operation checks a five-second deadline, shortened by any remaining batch time. Slow loading, scroll snapping and skipped rows can prevent a match.

Both modes return `structuredContent.result`. Check `matched` before continuing. It requires a positive viewport intersection and a second identity check after alignment. Overlays may still obstruct the element and the browser may clamp the requested alignment. `aligned` records whether the alignment command ran. `steps` counts attempted downward increments. A partial result includes a reason such as `ambiguous`, `deadline`, `target_changed`, `step_limit`, `no_progress` or `not_visible`. The page remains at its last position. Inspect a new snapshot before repeating an incomplete search.
