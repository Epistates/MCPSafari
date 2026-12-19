# Following Safari events

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Evidence you need | Required access |
| --- | --- |
| An action saw a matching response | `expectResponsePattern` requires `read_network`. Use full or compact discovery. |
| A later wait saw a response or a quiet interval | `responsePattern` and `networkIdleMs` also require `read_network`. Background-only runs exclude these waits. |
| A new tab appeared | `newTab` and `expectNewTab` require `tabs_context` and no origin restriction. Owned and adopted runs exclude both. Using `select_tab` with `newTab` also requires `wait`. |

For the [core quick start](../README.md#quick-start), check a visible change with a [DOM assertion](assertions.md). A quiet network alone says little about whether a save succeeded.

## Check an event in the same call as the action

Use one expectation with a synthetic `click`, `type_text`, `form_input`, `select_option` or `press_key` in the top document. To check a save, for example, pass the following arguments to `click`.

```json
{
  "tabId": "p0t5",
  "selector": "button.save",
  "actionTimeout": 3,
  "expectResponsePattern": "/api/orders",
  "expectResponseStatus": 201,
  "expectTimeout": 8
}
```

The extension takes a network checkpoint before sending the action. For a popup, replace both response options with `"expectNewTab": true`. The extension subscribes before sending the action and requires Safari to identify the source tab as the opener. Tabs without a known opener cannot satisfy this check.

`structuredContent.result` holds the action result. `structuredContent.observation` has `verified: true` and one of the following shapes.

- `kind: "response"` includes `response`, `cursor` and `source: "page"`. The optional status restricts which response matches.
- `kind: "new_tab"` includes a profile-qualified `tabId` and `openerVerified: true`. The tool neither selects nor adopts it.

Verification means a matching event was observed in the expected scope. With readiness checks, the extension discards responses completed and popup events received before the final readiness sample. Timestamps have limited precision. An unrelated in-flight request or a delayed popup notification can still match. Use a distinctive pattern and status. A response alone cannot establish that a change persisted. Read the saved state independently when persistence matters.

`expectTimeout` defaults to 10 seconds and accepts positive values through 20. The budget covers preparation, dispatch, navigation settling and event verification. `settle: "dispatch"` skips navigation settling only. A second observed action on the same tab during this interval fails before sending with `observation_busy`. Other tabs are independent.

A failed checkpoint prevents dispatch. After dispatch, missing evidence, a lost network journal or an unverified opener can produce `outcome_unverified`. Inspect the current state before deciding what to do. The extension never resends an observed action. Normal target and permission errors retain their own codes. The access restrictions for standalone waits below also apply to action expectations.

## Track a response across separate calls

1. Call `read_network` with `{"tabId":"p0t5","after":"latest"}` and save `structuredContent.cursor`. An empty page is a valid checkpoint.
2. Perform the action once on that same tab.
3. Call `wait` with the checkpoint in `after`. For example, substitute the cursor returned in step 1 for the example below.

```json
{
  "tabId": "p0t5",
  "responsePattern": "/api/orders",
  "responseStatus": 201,
  "after": "abc.n.14",
  "timeout": 8
}
```

The result has `structuredContent.wait.response` and `structuredContent.wait.cursor`. Without `after`, monitoring starts when the extension takes its first checkpoint. A response that has already arrived will be missed. Each response wait scans the journal about every 150 ms within the requested timeout. A timeout cannot establish whether a submission succeeded. Inspect state before deciding whether to repeat it.

The expression uses the same bounded regex subset as `read_network.urlPattern`. Matching happens in the extension after URL redaction. `responseStatus` is optional. Zero includes capture failures. These records describe top-document fetch and XMLHttpRequest activity visible to the page hooks. A fetch is recorded when its promise settles, before the body has necessarily been consumed. XHR is recorded at completion or reuse. Either may have started before the checkpoint. The page can alter its own observations. Workers, other frames, server redirects and browser-managed requests may be missing. Verify important outcomes against application state.

## Read without losing your place

Each consumer keeps its own cursor. Use `read_network` with `after` set to `start` for retained entries, `latest` for a fresh checkpoint, or a cursor returned by an earlier read. Keep the same tab, stream and filters across reads. The resource timing stream uses `type: "resource"` and a separate cursor. The other stream contains both XHR and fetch. Reloading or replacing the document invalidates its cursors.

Cursor reads return `requests` in completion order. They also return `cursor`, `more`, `gap`, `evicted` and `source`. Follow `cursor` while `more` is true, even on an empty filtered page. Each stream retains 500 records. Each cursor read can scan up to 499 records plus a page header. `maxResults` can reduce the number of matches. Ordinary reads without `after` still take the most recent matches. Cursor reads reject `clear`.

`evicted` counts capacity evictions over the stream's lifetime. A true `gap` means that at least one record after the requested cursor was evicted or cleared, even if that record might not have matched your filters. A response wait refuses a gap, stale cursor or incomplete page with `network_cursor_lost`. Reconcile the operation and take a fresh checkpoint.

## Inspect an individual request

Set `details: true` on `read_network` to receive a cursor and additional evidence with each row. To look up that row again, pass its exact cursor as `requestId` on the same tab without filters or clearing. Use the row cursor, since the page cursor can cover additional filtered records. A removed or expired row produces `network_cursor_lost`. A later record cannot substitute for it.

```json
{"tabId":"p0t5","requestId":"doc.n.42"}
```

For same-origin responses the capture normalizes a fixed set of cache directives, max age, content encoding, numeric Retry-After and Age. Fetch also reports redirect status when available. It does not copy arbitrary headers or response bodies. Resource rows report available DNS, connection, TLS, first-byte and download times in milliseconds. Restricted timing yields no details. Timing phases may overlap. These are page-reported observations and can be falsified by the site.

## Capture diagnostic response headers

Call `read_network` with `{"tabId":"p0t5","after":"latest","headerSeconds":30}` before the action. Keep the returned cursor. Read with `after` set to that cursor and `details:true`, or use an individual `requestId`. On same-origin fetch and XHR responses, `details.responseHeaders` contains normalized values that were available when the response was recorded.

The capture window is shared by readers in this document. A new checkpoint with `headerSeconds` replaces the previous window. Use 1–300 seconds to enable it or 0 to stop. Omit filters and read options on these calls. Stopping leaves earlier rows available. Navigation replaces the journal. Passive background sessions cannot change the window.

The allowlist covers known MIME types without parameters, content length and encoding, selected cache directives, numeric Age and Retry-After, byte range support, selected rate limit counters, frame and MIME protections, referrer policy and cross-origin policies. Unknown and sensitive values are omitted. The extension never enumerates arbitrary headers. A missing field can reflect filtering or browser restrictions.

## Wait for network inactivity

Call `wait` with `{"tabId":"p0t5","networkIdleMs":500,"timeout":5}`. Supply 100–10,000 milliseconds and allow more time than that in the overall timeout. This condition requires `read_network` and cannot be combined with another wait condition or a frame ID.

The extension checks for zero pending top-document fetch and XHR calls over the entire interval. A counter catches activity that starts and ends between checks, even if another reader clears the journal. A replaced document, changed hooks or inconsistent samples stop the wait. Reset page network fixtures first, since they replace the monitored functions.

A fetch settles when the response becomes available. Downloading its body can take longer. Workers, browser-managed loads, WebSockets, other frames and references obtained before instrumentation are outside this observation. Page scripts can interfere. Use a specific application assertion for readiness or persistence.

## Observe a new tab

Start `wait` with `{"tabId":"p0t5","newTab":true,"timeout":10}` before the triggering action, using a client that supports concurrent requests. The listener is installed after the source tab lookup. This observes future events only. For a sequential client or a popup that opened during setup, compare `tabs_context` before and after the action.

Read `structuredContent.wait.tabId` and `openerVerified`. If Safari provides an opener, it must match the source. Otherwise, the next eligible same-window creation is only a candidate and `openerVerified` is false. Another person or agent could have opened it. Verify it in `tabs_context` before using it. No tab is selected or adopted and the wait returns no page title or URL. Private tabs and already leased tabs are excluded. A tab may be leased after the event, so the normal ownership check still applies on every call.

Response waits require access to `read_network`, and new-tab waits require `tabs_context`. New-tab waits are unavailable in owned or adopted mode or under an origin allowlist. Both waits reject `frameId`.

## Wait and select in one operation

Use `select_tab` for a future popup that will open independently, such as one triggered by a timer.

```json
{"tabId":"p0t5","newTab":true,"popupUrlContains":"landing.example","bringToFront":false,"timeout":10}
```

The supplied handle identifies the opener. The optional filter checks the redacted address visible to the extension. The timeout is in seconds, up to 30. The extension verifies the opener at creation and before selection, then pins the new tab and profile. No close rights transfer. If Safari omits the opener, use the observation flow above. This requires personal mode with permission for `select_tab`, `wait` and `tabs_context`.

Mutations on the same server queue behind selection. If your own action triggers a popup, use `expectNewTab` on that action and select the verified handle from its result.
