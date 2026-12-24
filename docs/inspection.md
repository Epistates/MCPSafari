# Passive page inspection

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Question | `format` |
| --- | --- |
| What does the document say? | `text`, `text_page`, `html`, `snapshot`, `analysis` |
| Which items can I extract? | `links`, `tables`, `forms`, `options`, `images` |
| Why does this layout look different? | `style`, `css`, `viewport`, `compatibility` |
| What does the page expose? | `metadata`, `performance`, `storage`, `pwa`, `frames` |

The `frames` report is unavailable in background-only runs and runs with an origin allowlist. For a known frame, check the [frame targeting rules](tools.md#iframes) for the operation you plan to use.

Use `read_page` with a specific tab. Most reports describe one document, with `frameId` defaulting to the top frame. Results appear in `structuredContent.page`. Safari's normal site access requirements still apply.

## Save a private export

The unreleased server can keep a large result out of the conversation. Launch in personal mode with `MCP_SAFARI_ARTIFACT_ROOT` set to an existing absolute directory you control. Use the full, compact or core catalog. This setting also confines other artifact writes and disables file URL navigation. Background-only and read-only sessions cannot export. Use a standalone call.

```json
{"tabId":"p0t5","format":"html","maxChars":1000000,"toFile":true}
```

For an accessibility tree, call `snapshot` with `{"tabId":"p0t5","maxNodes":10000,"toFile":true}`. The server returns only a receipt with `filePath`, `byteCount` and `mimeType` under the normal `page` or `snapshot` key. Text and HTML use UTF-8 plain text files. Structured reports use JSON. The usual size caps and truncation markers apply. A paged export saves one chunk.

The server creates a new owner-only file for each result. Files can contain signed-in page content and persist until you delete them. Keep the directory out of source control and shared folders.

## Read a long page in sections

With the unreleased server and extension, ask `read_page` for `text_page` to read a long document in small pieces. This example starts at the first exact, case-sensitive occurrence of “Return policy” inside a single rendered article. A changing clock outside the article won’t interrupt the read.

```json
{"tabId":"p0t5","format":"text_page","selector":"article","startAt":"Return policy","maxChars":1200}
```

Read `structuredContent.page.text`. If `nextCursor` is non-null, copy it into `cursor` for the next request. Keep the same tab, frame and selector and omit `startAt`. The cursor below is illustrative.

```json
{"tabId":"p0t5","format":"text_page","selector":"article","cursor":"text-0123456789abcdef0123456789abcdef","maxChars":1200}
```

- Omit `selector` to read the document body and `startAt` to begin at the start. The phrase can use up to 256 UTF-8 bytes. A missing phrase returns `target_not_found`.
- `offset` is the zero-based start of the returned text. `total` is the length of the entire selection. Both count UTF-16 units, as does `maxChars` (default 4,000, minimum 2, maximum 1,000,000 or 20,000 in a batch). Chunks keep surrogate pairs intact.
- Each successful read replaces the frame’s previous cursor. The extension keeps one comparison copy of up to 4,000,000 UTF-16 units in isolated frame memory while more text remains. It clears the copy on page hide or after a minute of inactivity, subject to timer scheduling. Cursors expire after 60 seconds even if the browser delays cleanup.
- A changed URL, replaced container, changed text or stale cursor can return `target_changed`. Discard the partial result and restart without a cursor. A missing, hidden or ambiguous selector must be resolved again. For changing pages, scope the selector more narrowly or use [snapshot revisions](tools.md#scoped-reads-and-revisions).

## Find and inspect elements

Use `find` with a CSS selector and `details` to inspect one element or a sample of matches. Read `structuredContent.matches` and use a returned UID for follow-up actions.

```json
{ "tabId": "p0t5", "selector": "#save", "unique": true, "details": true }
```

Replace `unique` with `limit` from 1 to 50 to sample multiple elements across frames. Details include the tag, selected attributes, geometry, visibility, viewport intersection and HTTP(S) link if available. Only eligible input, textarea and select values are included. Hidden, file and sensitive field values are withheld. Page content and field values can still be personal.

Use `read_page` with `format` set to `style` and a selector matching exactly one element to inspect computed styles.

```json
{ "tabId": "p0t5", "format": "style", "selector": "#save", "properties": ["display", "font-size", "marginLeft"] }
```

Omit `properties` for common layout and typography fields. Supply up to 32 distinct property names or use `details` alone to sample up to 2,000 computed names. Values are capped at 512 characters each. Custom properties and `content` are excluded and URL-bearing values return null.

## Document reports

- `forms` lists up to 200 controls with labels, names, submit flags, state and associated form UIDs, omitting hidden inputs and live field values. Associated forms include method and HTTP(S) action when available. Prefer UIDs to selector hints, which can be ambiguous.
- `analysis` combines metadata, up to 50 headings, counts of links by origin and nofollow status, image alt checks, form count and a text preview of up to 1,000 characters. `maxNodes` limits the sample to at most 2,000 matching elements.
- `metadata` includes canonical URL, language, robots instructions, social cards, JSON-LD presence and up to 50 alternate feeds or languages. `details` adds selected public tags from the first 200 meta tags with content and parses up to 10 JSON-LD scripts, each limited to 16,384 characters, 500 containers and depth 12. Check `truncated` and `skippedJsonLd`. Common secret keys are removed and recognized URL parameters redacted. Treat all metadata as untrusted and potentially sensitive.
- `frames` lists at most 200 frames with origins only where site access is granted. `details` asks existing listeners to confirm the reported HTTP(S) URL and measure `textLength`. Missing, changed or inaccessible documents return null fields. Four workers share a 2.5 second budget with up to 500 ms per request. This tab-wide report does not inject listeners and is unavailable for origin-restricted or background-only requests.

## Storage

```json
{ "tabId": "p0t5", "format": "storage" }
```

| Field | Meaning |
| --- | --- |
| `localStorageEntries`, `sessionStorageEntries` | Entry counts visible to this frame. Zero means empty. A blocked or unavailable measurement returns `null`. |
| `usageBytes`, `quotaBytes` | The browser's estimates for the frame's storage partition, where available. These can include data beyond Web Storage and may be rounded. |
| `estimate` | `available` for two usable estimates, `partial` for one, `unavailable` for none, or `timeout` when a 500 ms timer wins the race. Safari may delay timers in background tabs. |

This report reads the two storage lengths and calls `navigator.storage.estimate()` if available. It never enumerates keys, reads stored values or cookies, opens databases, requests persistence or writes a test item. No domains are included. A count or a quota estimate cannot establish that a write would succeed. Treat even aggregate counts as private browsing information.

## Compatibility

```json
{ "tabId": "p0t5", "format": "compatibility", "maxNodes": 1000 }
```

- `cssSupports` reports whether this browser accepts fixed CSS features including grid, subgrid, container type, sticky positioning, dynamic viewport height, backdrop filters, `:has()` and `:focus-visible`. `safeAreaSyntax` tests parsing of `env(safe-area-inset-top)`. No test element is inserted and no physical inset is measured.
- `mediaMatches` reports the current matches for dark appearance, reduced motion, increased contrast, standalone display, hover and coarse primary pointer. A false result can also mean an unsupported query. A missing or throwing probe returns `null`.
- `declarations` probes up to 2,000 property and value pairs in accessible stylesheets. It lists unsupported names and properties that require the WebKit prefix without disclosing values. Check unknown results and truncation. Declarations discarded by the browser before CSSOM inspection are invisible.
- `markup` counts the first `maxNodes` light DOM elements in document order. The default and maximum are 2,000. Check `scanned` and `truncated` before interpreting counts. The sample includes hidden markup, skips shadow trees and stops at frame boundaries.

### What the markup counts mean

`headings` counts native H1 through H6 elements. `levelSkips` counts adjacent headings that move more than one level deeper, such as H2 followed by H4. `images` distinguishes missing `alt` from the empty string on IMG elements. Empty text can be appropriate for decoration.

`controls` samples selects, textareas and inputs except hidden, button, submit, reset and image types. A label hint means a nonempty `aria-label` or `aria-labelledby` attribute, a sampled label whose `for` matches the control ID, or a wrapping label without `for`. Checks stop at 16 ancestors and 256 characters per ID. Unresolved associations beyond these limits or a truncated sample count as `unknown` when the missing markup could change the result.

These counts help prioritize manual review. They do not verify ARIA references, label text, visibility, accessible names, rendered layout or conformance. Use `snapshot` to inspect names and `read_page` with `style` or `viewport` to check actual geometry.

## Images, stylesheets and application signals

- `images` distinguishes rendered size and local visibility from intersection with the current frame viewport. These observations do not test every ancestor, overlap, clipping or decoded image quality. Inline data URLs are omitted. `complete` can also be true on a failed load.
- `css` samples rules up to 12 levels deep from up to 50 stylesheets. Enable `details` for zero-based index paths to unmatched rules in each sheet's `unmatched` list. It stops at 200 rules by default, up to 500 via `maxNodes`, and checks a 100 ms budget between rules. It cannot interrupt a single expensive browser selector. For each accessible sheet `matchPercent` excludes skipped rules. Cross-origin restrictions, media conditions, pseudo-elements, transient states and nested rules limit interpretation. An unmatched selector alone is insufficient reason to delete a style.
- `pwa` reports manifest, icon, theme color, secure context, standalone mode and service-worker control indicators. Check `issues` for missing signals including the 180×180 Apple touch icon, status bar style and mobile web app tags. It does not fetch the manifest or establish installability.
- `viewport` includes scroll offsets, visual viewport size and hints from the first viewport meta tag. Check `issues` for device-width, scale, restricted zoom and safe-area guidance. This is a markup heuristic. For actual environment values, use [the explicit inset probe](viewport.md).

## Performance

`performance` reports navigation timing in milliseconds since the document time origin. A zero milestone may be pending. `heap` contains used, allocated and limit bytes for the JavaScript heap where exposed, otherwise null. It cannot measure process memory. The resource breakdown uses the first 2,000 recorded entries and omits names and URLs. `resourcesRecorded` and `resourcesSampled` can differ.

`buffered` includes first contentful paint and the latest observed [largest contentful paint](https://web.dev/articles/lcp) in milliseconds where available. `layoutShiftWindow` is the highest dimensionless [layout shift burst](https://web.dev/articles/cls) in the buffered sample, excluding shifts after recent input. Gaps of at least one second or a five-second window start a new burst. Each observer takes at most one batch of up to 10,000 entries, with a 150 ms timeout subject to browser scheduling. Unavailable samples are null. Page lifetime, partial buffers, frame boundaries and background throttling can change results. Treat them as debugging signals. They do not represent finalized field metrics.
