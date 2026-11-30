"use strict";

// handleRequest: one bridge request in, one response out.

// --- Request Router --------------------------------------------------

// An action is served one of three ways, and each is a lookup rather than a
// switch arm. Nineteen of them differed only in their `case` label, which hid
// the one fact worth seeing: almost every tool is just handed to the content
// script.
//
// Maps rather than object literals, because the action name arrives off the
// wire. A plain object resolves `constructor` and `toString` through its
// prototype, so those names would have found an inherited function and been
// called as handlers instead of refused.
//
// Each entry wraps its handler in an arrow rather than naming it directly.
// Function declarations hoist within their own file only, and this file loads
// before the ones declaring most of these, so a direct reference would throw
// at load. The arrow defers that lookup to the call. Worth knowing that the
// tests cannot catch this: they concatenate the files, and in one script every
// declaration hoists.

// Served here in the background.
//
// A handler is given the port of the server that made the request as well, for
// the ones that keep per-server state: the tab `select_tab` pins is that
// server's own, and so is the client `identify` names.
/** @typedef {(params: any, serverPort: number) => Promise<any>} BackgroundHandler */
/** @type {Map<string, BackgroundHandler>} */
const BACKGROUND_HANDLERS = new Map(/** @type {Array<[string, BackgroundHandler]>} */ ([
    ["tabs_query", () => handleTabsQuery()],
    ["tabs_create", (params, serverPort) => handleTabsCreate(params, serverPort)],
    ["tabs_close", (params, serverPort) => handleTabsClose(params, serverPort)],
    ["select_tab", (params, serverPort) => handleSelectTab(params, serverPort)],
    ["identify", (params, serverPort) => handleIdentify(params, serverPort)],
    // The server's check that the extension still answers, after a call timed out.
    ["ping", () => "pong"],
    ["navigate", (params) => handleNavigate(params)],
    ["native_type_text", (params) => handleNativeTypeText(params)],
    ["native_press_key", (params) => handleNativePressKey(params)],
    ["native_pointer", (params) => handleNativePointer(params)],
    ["screenshot", (params) => handleScreenshot(params)],
    ["javascript_tool", (params) => handleJavaScript(params)],
    ["resize_window", (params) => handleResizeWindow(params)],
    ["clear_cookies", (params) => handleClearCookies(params)],
]));

// Answered by the content script under the same name. `dispatchToContent`
// decides which frame to ask.
const CONTENT_ACTIONS = new Set([
    "read_page",
    "get_page_text",
    "snapshot",
    "find",
    "click",
    "type_text",
    "form_input",
    "select_option",
    "scroll",
    "press_key",
    "hover",
    "drag",
    "upload_file",
    "drop_file",
    // A file on its way to `upload_file` or `drop_file`, a chunk per message.
    "stage_files",
    "file_chunk",
    "discard_files",
    "wait",
    "start_trace",
    "stop_trace",
    "get_console_messages",
    "get_network_requests",
]);

// Answered by the content script, but under a different name or with arguments
// defaulted here so the content script does not have to.
const CONTENT_PROXIES = new Map([
    ["read_console", (params) => ({
        action: "get_console_messages",
        params: {
            level: params.level || "all",
            pattern: params.pattern || null,
            clear: params.clear || false,
        },
    })],
    ["read_network", (params) => ({
        action: "get_network_requests",
        params: {
            type: params.type || "all",
            urlPattern: params.urlPattern || null,
            status: params.status ?? null,
            maxResults: params.maxResults || 0,
            clear: params.clear || false,
        },
    })],
    ["handle_dialog", (params) => ({ action: "handle_dialog", params })],
    // A read, which arms nothing whatever it is sent. It has a name of its own
    // so that an extension older than it refuses it as unknown, rather than
    // taking it as a `handle_dialog`, which armed whenever nothing was captured.
    ["read_dialog", () => ({ action: "read_dialog", params: {} })],
]);

// Interactions that can start a page load, each with the test for whether this
// call can. They answer only once a load they start has finished
// (`dispatchAndSettle`). They are the ones that dispatch the events a page
// navigates on: a click follows a link or submits a form, a key press can
// activate a control or submit one, and changing a field or select commonly
// submits or routes straight away (`onchange`). Typing navigates only when it
// ends in a key, so a plain `type_text` does not pay the wait.
//
// Not here: `hover`, `scroll` and `drag` do not follow links, and `upload_file`
// and `drop_file` start no load of their own. A navigation any of those cause
// anyway is still survived by a `wait` sent afterwards (`waitAcrossNavigations`).
// A click that opens a new tab, `target="_blank"`, does not navigate this one,
// so it answers at the end of the watch window with the new tab left to
// `tabs_context`.
const LOAD_STARTING_ACTIONS = new Map([
    ["click", () => true],
    ["press_key", () => true],
    ["type_text", (params) => Boolean(params.submitKey)],
    ["form_input", () => true],
    ["select_option", () => true],
]);

// `action` is the server's string, so every lookup below is checked to be a
// function before it is called. A Map cannot hand back an inherited method the
// way an object lookup can, but the check states that, and it is the form static
// analysis recognises as a validated dynamic call.
async function routeAction(action, params, serverPort) {
    const handler = BACKGROUND_HANDLERS.get(action);
    if (typeof handler === "function") return handler(params, serverPort);

    if (action === "wait") {
        try {
            return await waitAcrossNavigations(params, (current) => dispatchToContent(action, current));
        } catch (err) {
            throw err && err.code === "page_hidden" ? await hiddenWaitError(params, err) : err;
        }
    }
    if (action === "get_network_requests") return readNetworkRequests(params.tabId, params);
    if (CONTENT_ACTIONS.has(action)) {
        const startsLoad = LOAD_STARTING_ACTIONS.get(action);
        return typeof startsLoad === "function" && startsLoad(params)
            ? dispatchAndSettle(action, params)
            : dispatchToContent(action, params);
    }

    const proxy = CONTENT_PROXIES.get(action);
    if (typeof proxy === "function") {
        const proxied = proxy(params);
        return proxied.action === "get_network_requests"
            ? readNetworkRequests(params.tabId, proxied.params)
            : sendToContentScript(params.tabId, proxied);
    }

    throw new Error(`Unknown action: ${action}`);
}

// --- Network reads --------------------------------------------------

// `urlPattern` is applied here, to the URLs as they will be reported, and not in
// the page. The page holds each URL as it was requested, credentials included,
// so a filter that ran there answered "does the real URL match" with which
// entries came back, and a caller could pull a redacted token out one character
// at a time. Filtering the redacted URL leaves nothing to ask about.
//
// The page still does the work that needs no URL (the type and status filters),
// and numbers what it hands back so that `clear` can remove exactly the entries
// that survived the filter here.
async function readNetworkRequests(tabId, params) {
    if (!params.urlPattern) {
        return sendToContentScript(tabId, { action: "get_network_requests", params });
    }

    const pattern = boundedUrlPattern(params.urlPattern);
    const { urlPattern, maxResults, clear, ...pageFilters } = params;
    const records = await sendToContentScript(tabId, {
        action: "get_network_requests",
        params: { ...pageFilters, includeIds: true },
    });
    if (!Array.isArray(records)) return records;

    redactEachUrl(records, ["url"]);
    let matched = records.filter((record) => record && typeof record.url === "string" && pattern.test(record.url));
    if (maxResults > 0) matched = matched.slice(-maxResults);

    const ids = matched.map((record) => record.id);
    for (const record of matched) delete record.id;
    if (clear && ids.length > 0) {
        await sendToContentScript(tabId, {
            action: "get_network_requests",
            params: { clearIds: ids },
        });
    }
    return matched;
}

// The same bounded subset the server holds a pattern to before it forwards one
// (see `validatedFilterPattern`): no repetition, groups or backreferences, so
// the work done is bounded by the pattern times the input. Checked again here
// because this is where the pattern now runs.
function boundedUrlPattern(source) {
    const pattern = String(source);
    const unescaped = pattern.replace(/\\./g, "");
    if (pattern.length > 200 || /[()*+?{}]/.test(unescaped) || /\\[1-9k]/.test(pattern)) {
        throw invalidFilterError(
            "Unsupported filter: use at most 200 characters, with literals, dots, anchors, character classes, or alternation; no repetition, groups, or backreferences."
        );
    }
    try {
        return new RegExp(pattern);
    } catch {
        throw invalidFilterError(`Invalid regex urlPattern: ${pattern}`);
    }
}

function invalidFilterError(message) {
    const error = new Error(message);
    error.code = "invalid_input";
    error.recoveryAction = "fix_input";
    return error;
}

// URLs inside page data are redacted here, on the way out, with the one
// implementation tab listings use. The scripts that capture them run in the
// page's world, where `redactUrlSecrets` does not exist and where a page could
// tamper with any copy of it, so the capture reports URLs as they were and this
// is the last stop before they leave the extension.
//
// Every result is a fresh structured clone that nothing else holds, so these
// edit in place. A value of an unexpected shape is returned untouched: the
// page can send anything, and refusing to answer would be a worse outcome than
// an unredacted field the content script already bounded.
function redactEachUrl(entries, fields) {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) redactFields(entry, fields);
}

function redactFields(entry, fields) {
    if (!entry || typeof entry !== "object") return;
    for (const field of fields) {
        if (typeof entry[field] === "string") entry[field] = redactUrlSecrets(entry[field]);
    }
}

// An attribute mutation reports the attribute's old and new value, and an href
// or a form action carries a credential as readily as any URL in the trace. The
// attributes below hold a URL by definition; any other that happens to hold an
// absolute one (`data-next`, a `content` meta tag) is caught by its shape. The
// values are already cut to a bounded length and a fragment of a URL redacts
// the same way.
const URL_BEARING_ATTRIBUTES = new Set([
    "href", "src", "action", "formaction", "poster", "data", "cite", "ping", "background", "xlink:href",
]);
const ABSOLUTE_URL = /^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;

function redactMutationValues(event) {
    if (!event || typeof event !== "object" || event.type !== "dom.mutation") return;
    const urlAttribute = URL_BEARING_ATTRIBUTES.has(String(event.attribute).toLowerCase());
    for (const field of ["value", "oldValue"]) {
        const value = event[field];
        if (typeof value === "string" && (urlAttribute || ABSOLUTE_URL.test(value))) {
            event[field] = redactUrlSecrets(value);
        }
    }
}

function redactSnapshotLinks(node) {
    const pending = [node];
    while (pending.length > 0) {
        const current = pending.pop();
        if (!current || typeof current !== "object") continue;
        redactFields(current, ["href"]);
        if (Array.isArray(current.children)) pending.push(...current.children);
    }
}

const RESULT_REDACTORS = new Map([
    ["read_network", (data) => redactEachUrl(data, ["url"])],
    ["get_network_requests", (data) => redactEachUrl(data, ["url"])],
    ["stop_trace", (trace) => {
        redactFields(trace, ["startUrl", "endUrl"]);
        // `url` on network and history events, `from` and `to` on URL changes.
        redactEachUrl(trace && trace.events, ["url", "from", "to"]);
        if (trace && Array.isArray(trace.events)) trace.events.forEach(redactMutationValues);
    }],
    ["snapshot", redactSnapshotLinks],
    ["read_page", redactSnapshotLinks],
]);

function redactResult(action, data) {
    const redactor = RESULT_REDACTORS.get(action);
    if (typeof redactor === "function") redactor(data);
    return data;
}

// The tab tools that never fall back to the active tab. `tabs_close` and
// `select_tab` demand a tab by name: closing whatever happens to be in front
// because the caller left it out would be the wrong default. The others have
// no target tab to resolve.
const TAB_FREE_ACTIONS = new Set(["identify", "ping", "tabs_query", "tabs_create", "tabs_close", "select_tab", "clear_cookies"]);

function actsOnATab(action) {
    return !TAB_FREE_ACTIONS.has(action)
        && (BACKGROUND_HANDLERS.has(action) || CONTENT_ACTIONS.has(action) || CONTENT_PROXIES.has(action));
}

// A call that names no tab used to look the active tab up again at every step:
// once per frame, once per follow-up. The user can change tabs between any two
// of those, so one request could act on two pages. The target is decided here,
// once, and travels as `params.tabId` from then on.
async function withResolvedTab(action, params, serverPort) {
    if (!actsOnATab(action) || params.tabId) return params;
    return { ...params, tabId: await getActiveTabId(serverPort) };
}

// `serverPort` is the port of the connection the request arrived on, which is
// what tells one MCP client's pinned tab from another's.
async function handleRequest(request, serverPort) {
    const { id, action, params: requested } = request;
    let resolvedTabId = null;
    const visibilitySince = pageVisibilityReportCount;

    try {
        const params = await withResolvedTab(action, requested ?? {}, serverPort);
        resolvedTabId = params.tabId ?? null;
        const data = redactResult(action, await routeAction(action, params, serverPort));
        return {
            id,
            success: true,
            // `JSON.stringify(undefined)` is the value undefined rather than a
            // string, and the outer stringify then drops the key altogether, so
            // the server saw a successful reply with no data at all and reported
            // it as a failure with no reason. `snapshotAcrossFrames` returning
            // nothing for a falsy top-level tree is one way in; the coalesce is
            // a floor under every handler rather than a fix for that one.
            data: typeof data === "string" ? data : JSON.stringify(data ?? null),
            error: null,
            // The tab this request acted on, or null for a tool that acts on
            // none. Handed back so a caller sequencing several untabbed calls
            // can pin the rest of the sequence to the first one's tab.
            resolvedTabId,
            ...pageVisibilityFields(resolvedTabId, visibilitySince),
        };
    } catch (err) {
        return { ...failureResponse(id, err, resolvedTabId), ...pageVisibilityFields(resolvedTabId, visibilitySince) };
    }
}
