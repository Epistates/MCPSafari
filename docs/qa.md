# Test a site with a dedicated Safari profile

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Test goal | Tool | Extra configuration |
| --- | --- | --- |
| Verify layout and app state on a strict CSP page | [`dev_probe`](#development-mode) | Choose Development and list your test origins. |
| Simulate an API response or change page behavior | [`page_fixture`](#temporary-page-overrides) | Enable QA on one owned origin. |
| Seed or verify known test keys | [`site_storage`](#storage) | Grant specific keys, including any [synthetic cookies](qa-cookies.md). |
| Exercise arbitrary Web Storage keys | [Disposable Web Storage](#disposable-web-storage) | Use the separate confirmed or loopback fixture policy. |
| Inspect a downloaded file | [`download`](#save-a-test-artifact) | Set an artifact directory. |

## Configure the test run

Use synthetic data in a dedicated test account and a site you control. Start a new server run and open its own tab with `tabs_create`. The QA tools require an explicit handle for a non-private tab in this run, a Safari site grant and exactly one HTTP(S) origin. They target the top document. Use `status` and `tools/list` to check the active policy and tool availability.

```json
{
  "MCP_SAFARI_MODE": "owned",
  "MCP_SAFARI_CATALOG": "full",
  "MCP_SAFARI_ORIGINS": "https://qa.example",
  "MCP_SAFARI_QA": "1",
  "MCP_SAFARI_STORAGE_KEYS": "theme,cart,cookie/layout,idb/demo/items/order",
  "MCP_SAFARI_ARTIFACT_ROOT": "/Users/tester/QA/receipts"
}
```

Replace the example site and use an existing private directory. Omit the directory to disable downloads. Omit both key grants and the [disposable fixture grant](#disposable-web-storage) to disable storage. The full and compact catalogs support QA tools. A launch allowlist can narrow these further. Passive and inactive modes cannot enable them.

The origin check applies to tool targets. It cannot constrain every effect of a page or prevent a server from changing state on a GET. Web Storage and cookies can affect other tabs. The server trusts the launcher, and page results are untrusted. Never allow production credentials, authentication state or personal data in these fixtures. A missing acknowledgement can follow a completed write. Inspect state before any repeat.

## Development mode

Available since 0.6.0. Use matching builds of the server and extension, a dedicated Safari profile and an app you control. To inspect layout without granting JavaScript evaluation, start with this client environment.

```json
{
  "MCP_SAFARI_MODE": "owned",
  "MCP_SAFARI_ORIGINS": "https://qa.example,https://staging.example:8443",
  "MCP_SAFARI_DEV": "1",
  "MCP_SAFARI_TOOLS": "status,tabs_create,tabs_context,dev_probe,close_tab"
}
```

Replace the example origins and restart the server. Check `development`, `developmentOriginCount` and `audit` in the structured `status` result. The example enables two origins. You can also build a [Development profile](profiles.md) in the companion app. That preset includes JavaScript and fixtures by default. Open the app with `tabs_create`. Give the component a stable HTML ID and optionally publish a short, non-sensitive state marker in your test build.

```html
<section id="cart" data-test-state="ready">Your cart</section>
```

Call `dev_probe` with the returned tab handle and the ID without a leading `#`.

```json
{"tabId":"p0t5","elementId":"cart"}
```

Check `structuredContent.result.matches` first. A missing or duplicate ID returns only the count. One match returns these additional fields.

| Fields | What to check |
| --- | --- |
| `rect` | Viewport-relative `x`, `y`, `width` and `height` in CSS pixels. |
| `overflowX`, `overflowY` | Whether scroll dimensions exceed client dimensions. |
| `display`, `visibility`, `opacity`, `pointerEvents` | Computed style values. These alone do not establish clickability. |
| `state`, `truncated` | First 256 UTF-16 units of `data-test-state`, or null when absent. Check for truncation before comparing. |

The probe runs fixed extension code and accepts IDs of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens. It searches the top document's light DOM and needs no string evaluation. Treat all returned data as page-controlled.

**Choose the permissions your test needs.** Without the tool allowlist, development mode adds `dev_probe`, `page_fixture` and `javascript_tool` to the owned catalog. Add `page_fixture` to the example allowlist to simulate an API response. Add `javascript_tool` only for trusted clients that should be able to run arbitrary page code. The page can access its own storage and issue requests even when the QA storage tool is disabled. Use synthetic data. For scoped storage testing, use the QA configuration above with development mode off.

Development mode requires 1–100 exact HTTP(S) origins, owned tabs and full or compact discovery. Each probe, script or fixture targets the current tab’s origin. If the tab changes origins during a permission check, inspect the new page before making another call. Site blocks override matching launch entries. The separate `MCP_SAFARI_QA=1` option still requires a single origin, including when used with development mode. Keep QA off for multi-site development. Private tabs, inactive mode and frame targeting for these operations are unsupported. Safari permissions and site blocks apply. A Content Security Policy refusal ends JavaScript evaluation. Use `dev_probe` to inspect the component instead. Audit notices cover each MCP call, including refused calls. See [audit settings](deployment.md#optional-restrictions) for retention.

## Temporary page overrides

Use `page_fixture` to install one override in the current page. Exercise the UI and check `status` on the same tool. Always reset in cleanup.

```json
{"tabId":"p0t5","operation":"mock","path":"/api/cart?view=summary","status":503,"body":"{\"error\":\"busy\"}","seconds":30}
```

| Operation | Arguments and effect |
| --- | --- |
| `mock` | Supply one route using `path` or an ordered `routes` array. Defaults to GET, status 200 and a JSON response. See [mock requests](#mock-requests) before simulating writes. |
| `delay` | Use `path` with either `delayMs` from 1 to 5000 or `profile`. The profiles `slow-3g`, `fast-3g` and `4g` delay fetch by 2000, 560 and 170 ms and simulate 50, 150 and 400 Kbps respectively. Override the speed with `downloadKbps` from 1 to 1,000,000. |
| `offline` | Reject a matching fetch to `path` with a TypeError. |
| `location` | Use `latitude` and `longitude` in degrees with optional `accuracy` in meters (0–100,000, default 10). Simulates a successful `getCurrentPosition` and one static fix for each new `watchPosition`, cancellable via `clearWatch`. System location stays unchanged. |
| `device` | Set `device` to a preset and optionally override `viewportWidth` and `viewportHeight` together or supply a printable ASCII `userAgent` of 1–512 characters. Requires a dedicated window. |
| `status` | Inspect the operation, hit count and expiration timestamp in milliseconds since the epoch. An empty slot has a null operation. |
| `reset` | Remove the active override, preserving subsequent page changes. Also attempt to restore a saved device window size. |

Network rules match same-origin calls through the document's `window.fetch`. Delay and offline target GET. Use an absolute path including any query for exact matches. Use `"pathMatch":"prefix"` with a literal directory ending in `/` for its descendants and any query. Prefixes cannot contain dot segments, percent escapes or a query.

Speed simulation adds up to five seconds before delivering a same-origin fetch response, based on its declared Content-Length when available. The bytes travel at normal speed. Subresources, workers, cached references, synchronous XHR and other frames can bypass fixtures. These results cannot establish network isolation. For real requests, use `read_network` with `"after":"latest"` before an action, then read from the returned cursor. Same-origin fetch and XHR entries can include `responseKind` (json, html, text or image) and `contentLength` in bytes. Neither field returns free-form header values.

The test page can see, replace or misreport an override. It lasts 60 seconds by default. Set `seconds` to an integer from 1 to 300 on the fixture itself, whether you supply a single mock path or a `routes` array. All routes share that lifetime. Browser timers can be suspended. Navigation to a new document installs no override.

### Mock requests

**Use a disposable test server even for mocked writes.** Install the fixture before exercising the page. Check `status` to verify activation and again afterward to confirm the expected hits. Stop the triggering action before cleanup or expiry. A new document, an existing XHR instance, previously cached methods, a form submission, `sendBeacon`, a worker or another frame can still make real requests.

```json
{
  "tabId": "p0t5",
  "operation": "mock",
  "seconds": 60,
  "routes": [
    {"path": "/orders/demo", "method": "PATCH", "status": 409, "body": "{\"error\":\"conflict\"}"},
    {"path": "/orders/:id", "pathMatch": "template", "method": "PATCH", "status": 204},
    {"path": "/orders", "body": "[]"}
  ]
}
```

The first matching route wins. Provide 1–8 routes or place the fields of a single route at the top level. Total response bodies are limited to 32,768 UTF-8 bytes. Specify `body` as a JSON string or use `contentType` set to `text/plain` or `text/html` for other text. Use a `status` from 200 to 599. Omit `body` for HEAD and statuses 204, 205 and 304.

- `method` accepts GET, HEAD, OPTIONS, POST, PUT, PATCH or DELETE. A POST, PUT, PATCH or DELETE route makes the wrappers reject every unmatched method except GET, HEAD and OPTIONS, including writes to other origins. Without a write route, unmatched methods pass through normally. No request body is inspected for matching or logged by the fixture.
- `pathMatch` set to `template` matches a complete pathname up to 2,048 characters and ignores the query. Each `:name` selects one nonempty segment consisting of ASCII letters, digits, dot, underscore, tilde or hyphen. Use those same characters in literal segments. Start with a literal segment. Templates allow 512 characters, 32 segments and 1–8 distinct parameters. Parameter names begin with a letter and have up to 32 ASCII letters, digits or underscores. Empty segments, dot segments, escapes and regular expressions are unsupported.
- Mocking covers fetch and newly constructed asynchronous XHR. Matching synchronous XHR is refused. XHR simulates headers, loading, progress, completion and cancellation for text, JSON, blob and array buffer responses. Upload progress, streaming and real network timing remain outside the simulation.
- `status` reports `routeHits` in rule order, total `hits` and `blocked` refusals. Synthetic responses bypass native network capture. Page code may tamper with counters. Reset restores the wrapped functions. Retained write wrappers and already matched XHR cannot replay expired mock writes against the network.

### Device checks

Create a tab with `tabs_create` using `"newWindow":true` and the QA URL. Keep it active and alone in that window. Use the returned tab ID in each call.

```json
{"tabId":"p0t5","operation":"device","device":"iphone-18-pro"}
```

Check `window.matched` and the measured viewport before drawing conclusions about layout. Safari and macOS may constrain the window. The `phone`, `tablet` and `desktop` presets use the [viewport sizes](viewport.md). The tool schema lists the named iPhone, iPad, Pixel and Galaxy presets. Device mode supplies synthetic JavaScript values for `navigator.userAgent`, `platform` and `maxTouchPoints`. The HTTP user agent, browser engine, physical inputs and device pixel ratio remain unchanged.

Always call `page_fixture` with `"operation":"reset"` before leaving the test page. Expiry removes page overrides only. Window restoration requires a saved size, the same run and unchanged window dimensions. A changed tab, interrupted call or extension restart may leave the window resized. Inspect the result before retrying.

## Storage

Use `site_storage` with `area` and `operation`. The launcher grants exact keys and optional test namespaces through `MCP_SAFARI_STORAGE_KEYS`, which accepts up to 32 comma-separated entries. Keys and path segments use 1–100 ASCII letters, digits or characters from `._:-`. Cookie names exclude colons.

| Area | Example key | Operations |
| --- | --- | --- |
| `local`, `session` | `theme` | `get`, `set`, `remove`, `export`, `import`. A plain key authorizes both areas. Values are strings up to 8,192 UTF-8 bytes each. |
| `cookie` | `cookie/layout` | `get`, `set`, `remove` for a synthetic HTTPS cookie. By default this creates a session cookie named `__Host-MCPSafari-layout` at path `/`. Secure is required. SameSite defaults to Strict. Values are URL encoded, up to 1,024 bytes before encoding. Cookies can span ports on the same host. |
| `indexedDB` | `idb/demo/items/order` | `get` the string at key `order` in store `items` of database `demo`. Use `list` without a key for the available approved databases. Requires database enumeration support. No upgrades or writes. |

```json
{"tabId":"p0t5","area":"session","operation":"set","key":"theme","value":"dark"}
```

For `local`, `session` and `cookie`, use `list` to see present exact grants or `get` without a key to read their values. Use `clear` with `confirm: true` to remove just those approved keys. Cookie set or import accepts `maxAge` of 1–86,400 seconds or a bounded `expiresAt` timestamp, and `sameSite` of `Strict`, `Lax` or `None`. Use `None` only for synthetic cross-site tests. Browser policy can still block the cookie. Readback checks the value only. Cookie export and import use the same key and value maps as Web Storage. By default import creates session cookies in the synthetic namespace. Expiry and other cookie attributes are not exported.

A missing key returns a null value. An unsupported record type fails. Use `run_steps` for small sequences. Bulk operations require a standalone call.

```json
{"tabId":"p0t5","area":"local","operation":"export","keys":["theme","cart"]}
```

Export returns a `values` map and a `missing` list for just the requested keys. To restore test values, review and pass the map to `import`. This merges named values and leaves other keys untouched. The whole map is validated first. Storage errors can leave a partial update. Read back the affected keys before continuing.

```json
{"tabId":"p0t5","area":"local","operation":"import","values":{"theme":"light","cart":"[]"}}
```

See [synthetic cookie paths and expiration](qa-cookies.md) for single-key options. Profile-level [cookie deletion](clear-cookies.md) uses a separate tool and policy.

### Discover dynamic test keys

Reserve a namespace on your test site. For example, launch with `MCP_SAFARI_STORAGE_KEYS=theme,demo:*,cookie/demo-*` to allow `demo:cart-42` in local and session storage and `cookie/demo-view` for the HTTPS cookie `__Host-MCPSafari-demo-view`. Every matching key is readable and writable. Keep credentials and unrelated data outside these namespaces.

Supply the literal `prefix` without the star for `list`, `get`, `export` or confirmed `clear`. Without a prefix, bulk reads and clearing still operate on exact grants only. An explicit key inside an approved namespace also works with single-key calls, import maps and combined state operations.

```json
{"tabId":"p0t5","area":"session","operation":"export","prefix":"demo:","limit":10,"offset":0}
```

The launcher prefix must start with a letter or digit, contain 2–98 valid characters before the final delimiter and end in `:` for Web Storage or `-` for cookies. The cookie grant also needs the leading `cookie/`. Matching is case-sensitive and requires a nonempty suffix. A bare `*` is invalid. Keys outside the supported character and length limits are ignored.

Read pages return up to 32 keys in lexical order, default 32. Discovery refuses to scan more than 4,096 entries in an area or a cookie string larger than 1,048,576 characters. Clearing a namespace requires `confirm: true`, accepts no paging and refuses to start with more than 32 matching keys. For larger cleanups, list a page and pass up to 32 reviewed names in `keys` with `operation: "clear"` and `confirm: true`. Omit `prefix` from this selective clear. The server checks every key before dispatch. After deletion, list from offset zero again to avoid skipping entries. Concurrent changes and storage errors can still leave partial writes.

### Inspect IndexedDB

By default, `list` reports only databases with a store or record grant. Add the separate launcher entry `idb/catalog` to discover database names and versions across the test origin. This grant gives no record access. Names outside the supported key format contribute to `unsupportedNames`. The list is limited to 4,096 databases and each page to 50 names, sorted lexically.

Approve a whole store with its own three-segment entry such as `idb/demo/sample`. A single record grant never grants store-wide sampling. Use a read-only cursor to page through records in key order.

```json
{"tabId":"p0t5","area":"indexedDB","operation":"get","key":"idb/demo/sample","limit":20,"offset":0}
```

Choose 1–50 records per page, default 20. Use small JSON records of at most 8,192 serialized bytes each. Deep, cyclic, binary and oversized data may fail the page. Reduce the limit if a page exceeds the aggregate size budget.

For both IndexedDB and namespace reads, pass the returned `nextOffset` as `offset` to continue. A null offset means the page is final or the maximum offset of 1,000,000 was reached. Check `truncated` for remaining records. Each call reads the current data. Concurrent edits can shift entries, causing omissions or duplicates.

### Save and verify a test state

Use `area: "state"` for a single snapshot covering approved local and session values and synthetic HTTPS cookies. A plain key requests both Web Storage areas. IndexedDB is excluded.

```json
{"tabId":"p0t5","area":"state","operation":"export","keys":["theme","cart","cookie/layout"]}
```

To discover keys across both Web Storage areas, replace `keys` with one granted `prefix`, such as `"demo:"`. Each page contains at most 32 distinct names in sorted order. A key present in both areas appears on the same page. A cookie prefix such as `"cookie/demo-"` selects only synthetic cookies. Use `nextOffset` for the next page and verify or import each nonempty page separately. Keep the source stable during pagination.

To include all exact grants and namespaces together, omit `keys` and `prefix` and supply `allApproved: true`. The launcher determines the grants. IndexedDB stays outside the snapshot. Cookies use a single path, defaulting to `/`. Pass `cookiePath` on export to [choose another path](qa-cookies.md#mixed-state). Cookie grants require an HTTPS launch origin. Exact grants can appear in `missing` even if both stores lack a value. Skip import when all three maps are empty and follow `nextOffset` until it is null.

```json
{"tabId":"p0t5","area":"state","operation":"export","allApproved":true,"limit":16,"offset":0}
```

Review `structuredContent.result.state` and the separate `missing` lists. Supply the state object as shown below to check for changes. A verification call reports `matched` and the area and key of each mismatch. It leaves values out of the reply.

```json
{"tabId":"p0t5","area":"state","operation":"verify","state":{"origin":"https://qa.example","local":{"theme":"light"},"session":{"cart":"[]"},"cookie":{"cookie/layout":"compact"}}}
```

Use `operation: "import"` with the same object to merge and read back the changed entries. The host validates the exact origin and all key permissions before dispatch. All three maps are required. At least one value must be present. Omitted keys remain untouched. Imported cookie values use the synthetic namespace and session lifetime. A quota or browser error during writes can leave partial changes. Verify before repeating the import. Use only synthetic data on an isolated test origin.

## Save a test artifact

```json
{"tabId":"p0t5","path":"/fixtures/receipt.pdf","filename":"receipt-153.pdf"}
```

`download` performs one same-origin authenticated GET in the isolated world. Only an HTTP 200 response without a redirect and at most 4 MiB is accepted. It does not track Safari's Downloads list. Supply an optional lowercase hexadecimal `sha256` to reject unexpected bytes before publication. Filenames must be simple new leaf names ending in `.bin`, `.txt`, `.json`, `.pdf` or `.png`. The host writes a private file without replacing an existing path. The result includes filename, byte count and SHA-256. Neither the extension nor the hash proves file type or safety. Treat artifacts as untrusted.

## Disposable Web Storage

Use a separate Safari profile with synthetic data only. These modes allow access to **every local and session storage key** on one site, including any secrets stored there. Neither mode grants cookie or IndexedDB access. Choose one mode and omit `MCP_SAFARI_STORAGE_KEYS`. Omit both whole-area settings to disable this access.

### Hosted HTTPS test site

Use one canonical lowercase HTTPS DNS origin without a path, trailing slash or default port. A nondefault port is allowed. For example, launch with

```json
{
  "MCP_SAFARI_MODE":"owned",
  "MCP_SAFARI_QA":"1",
  "MCP_SAFARI_ORIGINS":"https://qa.example",
  "MCP_SAFARI_CONFIRMED_STORAGE":"https://qa.example"
}
```

Each standalone `site_storage` call requires local approval on an unlocked Mac. Check the displayed site, tab, area and action. Key names and values stay out of the prompt. Deny if you cannot verify the request. Approval expires after 20 seconds. The extension checks the origin again in the target document. Use a dedicated origin because paths on the same origin share local storage.

```json
{"tabId":"p0t7","fixtureOrigin":"https://qa.example","area":"session","operation":"set","key":"demo","value":"ready"}
```

### Loopback test server

Use a dedicated test profile and a fresh fixture on `127.0.0.1` with a port from 49152 through 65535. Verify that the origin has no preexisting data. A reused port can retain local storage. This mode runs without a prompt. Supply the same origin twice.

```json
{
  "MCP_SAFARI_MODE":"owned",
  "MCP_SAFARI_QA":"1",
  "MCP_SAFARI_ORIGINS":"http://127.0.0.1:53001",
  "MCP_SAFARI_FIXTURE_STORAGE":"http://127.0.0.1:53001"
}
```

### Operations in either mode

Use `site_storage` on an owned fixture tab. Repeat `fixtureOrigin` on every call. For example, export the first page with

```json
{"tabId":"p0t7","fixtureOrigin":"http://127.0.0.1:53001","area":"local","operation":"export","limit":32,"offset":0}
```

- Use `set` with an exact `key` and string `value`, or `remove` with just that key. Both read back the change and report `changed` without echoing the value. Empty keys and values are valid.
- Use `list` for names or `get` with an exact `key` for one value. Reads without a key page up to 32 entries in lexical order. Follow `nextOffset` while the fixture is stable. Enumeration scans up to 4096 keys. Each key can occupy 1024 UTF-8 bytes and each value 8192 bytes.
- Supply the returned nonempty `fixturePage` to `verify` or `import` with the same area and origin. Import merges changed entries and reads them back. Verify after a failed import because earlier writes can persist.
- **Clear removes the entire selected area**, including entries beyond the read limits. Use `operation: "clear"` and `confirm: true` only on a disposable fixture. Local storage changes affect other tabs on that origin. The session area belongs to the current tab.
