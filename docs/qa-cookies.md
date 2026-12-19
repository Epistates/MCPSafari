# Scoped synthetic cookies

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

Use `site_storage` when a test needs a small set of named cookie keys. For example, set a disposable theme, check the page, then remove that key at the same path. For a larger test fixture see [mixed state](#mixed-state). For broad deletion, review the separate [personal-mode cookie tool](clear-cookies.md).

## Set, check and remove a test value

Use `site_storage` in an owned QA tab with an HTTPS origin and an approved synthetic cookie key. For example, launch with these environment variables and open `https://qa.example/cart/edit` in an agent-owned tab.

```sh
export MCP_SAFARI_MODE=owned
export MCP_SAFARI_QA=1
export MCP_SAFARI_ORIGINS=https://qa.example
export MCP_SAFARI_STORAGE_KEYS=cookie/theme
```

Use the returned tab handle in place of `p0t1`. Send each request separately.

```json
{"tabId":"p0t1","area":"cookie","operation":"set","key":"cookie/theme","cookiePath":"/cart","value":"blue","maxAge":600,"sameSite":"Lax"}
```

```json
{"tabId":"p0t1","area":"cookie","operation":"get","key":"cookie/theme","cookiePath":"/cart"}
```

```json
{"tabId":"p0t1","area":"cookie","operation":"remove","key":"cookie/theme","cookiePath":"/cart"}
```

* The default path is `/`. Use the same path for every operation. The page pathname must equal the specified path or lie below it at a slash boundary. For example, `/cart` matches `/cart/edit` and excludes `/cartoon`. A trailing slash creates a distinct cookie. Use at most 256 ASCII characters consisting of slashes, letters, digits and `._~-`. Empty interior segments and the segments `.` and `..` are invalid.
* For a session cookie omit both expiry fields. For a persistent cookie choose either `maxAge` (1–86400 seconds) or `expiresAt` (integer Unix seconds or a canonical GMT HTTP date in the next 24 hours, as produced by JavaScript’s `new Date(Date.now() + 600000).toUTCString()`). The default SameSite is Strict. Lax and None are also supported. Use these attributes with `set` or `import`.
* Root operations use `__Host-MCPSafari-theme`. The path above uses `__Secure-MCPSafari-%2Fcart$theme`. Reserve both namespaces for synthetic data. Cookie namespace scans with a standalone `prefix` cover root cookies only. Use `allApproved` or a state export to scan a different path. Path and absolute expiry options require a matching extension. They cannot be combined with fixture storage.

Writes always specify Secure and omit Domain. Verification checks the value visible to the current document. Duplicate visible names are rejected. JavaScript cannot attest the stored path, host-only flag, expiry, or provenance of an existing value. Cookies may be shared across ports on the same host, and paths provide no security isolation. Use a dedicated test host and synthetic values only. Never put login state or secrets in these namespaces.

## Batch operations

Use `allApproved: true` with `get` to page through the union of exact cookie grants and every granted cookie namespace. For example, with `MCP_SAFARI_STORAGE_KEYS=cookie/theme,cookie/demo-*` choose the first 16 keys.

```json
{"tabId":"p0t1","area":"cookie","operation":"get","allApproved":true,"limit":16}
```

Use `export` with explicit keys and `import` with a map of values for one matching path. All entries share the supplied attributes. For example, on `https://qa.example/cart/edit` send the following separately.

```json
{"tabId":"p0t1","area":"cookie","operation":"import","values":{"cookie/theme":"blue","cookie/demo-view":"compact"},"cookiePath":"/cart","maxAge":600,"sameSite":"Lax"}
```

```json
{"tabId":"p0t1","area":"cookie","operation":"export","keys":["cookie/theme","cookie/demo-view"],"cookiePath":"/cart"}
```

All keys are validated before dispatch. Browser policies and quota errors can interrupt a batch. Read back the same keys and path before deciding whether to repeat a write.

## Mixed state

Choose one matching cookie path for each export. The same option works with `area: "cookie"` and `operation: "get"` when using `allApproved`. For example, launch with `MCP_SAFARI_STORAGE_KEYS=theme,cookie/demo-*` and open `https://qa.example/cart/edit`.

```json
{"tabId":"p0t1","area":"state","operation":"export","cookiePath":"/cart","allApproved":true}
```

The snapshot includes approved Web Storage and synthetic cookies under the selected path. It excludes same-named root cookies. For each nonempty page, pass the returned `state` object unchanged into `import` or `verify`. The path travels inside that object. A conflicting top-level path is refused. Web Storage remains origin-wide. Changes to path or origin before the operation can prevent the entire page from being applied.

State records values, origin and the requested path. It cannot recover cookie attributes. Import writes changed cookies as Secure, SameSite Strict session cookies. Use an explicit cookie import for a specific expiration or SameSite policy.
