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
    ["tabs_query", (params, port) => handleTabsQuery(params, port)],
    ["tabs_create", (params, serverPort) => handleTabsCreate(params, serverPort)],
    ["tabs_close", (params, serverPort) => handleTabsClose(params, serverPort)],
    ["select_tab", (params, serverPort) => handleSelectTab(params, serverPort)],
    ["select_popup", async (params, serverPort) => {
        if (params.backgroundOnly || params.adopt || params.release) throw ownershipFailure();
        const popup = await waitForNewTab(params, true);
        return handleSelectTab({ ...params, tabId: popup.newTabId, verifiedOpener: params.tabId }, serverPort);
    }],
    ["identify", (params, serverPort) => handleIdentify(params, serverPort)],
    // The server's check that the extension still answers, after a call timed out.
    ["ping", () => "pong"],
    ["lookup_receipt", (params, port) => connections.get(port)?.receipts?.get(params.operationId) ?? null],
    ["navigate", (params) => handleNavigate(params)],
    ["verify_editor", (params) => handleEditorReplacement(params, true)],
    ["assert_editor", (params) => handleEditorReplacement(params, true, true)],
    ["replace_editor", (params) => handleEditorReplacement(params)],
    ["react_select", (params) => handleReactSelect(params)],
    ["native_type_text", (params) => handleNativeTypeText(params)],
    ["native_press_key", (params) => handleNativePressKey(params)],
    ["native_pointer", (params) => handleNativePointer(params)],
    ["picker_arm", (params) => nativePickerMessage("picker_arm", params)],
    ["picker_status", (params) => nativePickerMessage("picker_status", params)],
    ["picker_result", (params) => nativePickerMessage("picker_result", params)],
    ["native_ax_press", (params) => prepareAXControl(params)],
    ["native_ax_text", (params) => prepareAXControl(params, true)],
    ["screenshot", (params) => handleScreenshot(params)],
    ["render_dom", (params) => handleDOMCapture(params)],
    ["javascript_tool", (params) => handleJavaScript(params)],
    ["site_storage", (params) => runDeveloperTool("site_storage", params)],
    ["dev_probe", (params, port) => runDeveloperTool("dev_probe", params, port)],
    ["dev_javascript", (params, port) => runDeveloperTool("dev_javascript", params, port)],
    ["page_fixture", (params) => runDeveloperTool("page_fixture", params)],
    ["download", (params) => runDeveloperTool("download", params)],
    ["resize_window", (params, port) => handleResizeWindow(params, port)],
    ["restore_window", (params, port) => handleResizeWindow({ ...params, restore: true }, port)],
    ["measure_insets", (params) => handleMeasureInsets(params)],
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
    "context_click",
    "type_text",
    "type_keys",
    "form_submit",
    "open_aria_option",
    "traverse_aria_options",
    "upload_checked",
    "upload_picker",
    "drag_points",
    "form_input",
    "select_option",
    "select_aria_option",
    "scroll",
    "scroll_to",
    "scroll_into_view",
    "press_key",
    "hover",
    "drag",
    "upload_file",
    "drop_file",
    "paste_file",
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
            ...(params.after ? { after: params.after } : {}),
            ...(params.maxResults ? { maxResults: params.maxResults } : {}),
            pattern: params.pattern || null,
            clear: params.clear || false,
        },
    })],
    ["read_network", (params) => ({
        action: "get_network_requests",
        params: {
            type: params.type || "all",
            ...(params.details === true ? { details: true } : {}),
            ...(params.after ? { after: params.after } : {}),
            ...(params.headerSeconds != null ? { headerSeconds: params.headerSeconds } : {}),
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
    ["form_submit", () => true],
    ["select_option", () => true],
]);

function assertOriginScope(action, params) {
    const deny = () => {
        throw Object.assign(new Error("Action outside the configured document origins."), {
            code: "policy_denied", retryable: false, recoveryAction: "ask_user",
        });
    };
    if (action === "navigate" || action === "tabs_create") {
        if ((params.action ?? "goto") !== "goto" || typeof params.url !== "string") return deny();
        let url;
        try { url = new URL(params.url); } catch { return deny(); }
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
            !params.permittedOrigins.includes(url.origin)) return deny();
    }
    if (action === "select_tab" && params.bringToFront !== false) return deny();
    if (params.newTab || params.urlContains ||
        params.expectNewTab || params.native || params.trace) return deny();
}

// `action` is the server's string, so every lookup below is checked to be a
// function before it is called. A Map cannot hand back an inherited method the
// way an object lookup can, but the check states that, and it is the form static
// analysis recognises as a validated dynamic call.
async function routeAction(action, params, serverPort) {
    // A distinct wire action keeps older extensions from sending a primary
    // click. Share click's policy, readiness, frame and observation logic.
    if (action === "context_click") {
        action = "click";
        params = { ...params, contextClick: true };
    }
    if (params.backgroundOnly) assertBackgroundAction(action, params);
    if (params.permittedOrigins) assertOriginScope(action, params);
    if (params.requireHidden) {
        const allowed = ["tabs_query", "tabs_create", "tabs_close", "lookup_receipt", "snapshot", "read_page", "wait", "find"];
        const edit = ["click", "type_text", "select_option"].includes(action);
        if (!params.ownedOnly || !params.permittedOrigins?.length || (!allowed.includes(action) && !edit)
            || (action === "tabs_create" && (params.background !== true || params.newWindow))
            || (edit && (frameOfUid(params.uid) === null || params.force || params.submitKey || params.doubleClick || params.contextClick ||
                params.selector != null || params.x != null || params.y != null ||
                (params.frameId != null && params.frameId !== frameOfUid(params.uid)) ||
                params.editor || params.aria || params.actionTimeout != null || params.scope != null || params.role != null || params.settle === "navigation"))
            || params.transfer || params.networkIdleMs != null || params.responsePattern != null || params.expectResponsePattern != null || params.newTab || params.expectNewTab
            || params.expectResponseStatus != null || params.expectTimeout != null) {
            throw ownershipFailure();
        }
        // Navigation settling can probe permissions. Only use installed listeners.
        if (edit) return dispatchToContent(action, params);
    }
    if (params.expectNewTab || params.expectResponsePattern != null || params.expectResponseStatus != null || params.expectTimeout != null) {
        return dispatchObservedAction(action, params);
    }
    const handler = BACKGROUND_HANDLERS.get(action);
    if (typeof handler === "function") return handler(params, serverPort);

    if (action === "read_page" && params.format === "frames") {
        if (params.frameId !== undefined || params.backgroundOnly || params.permittedOrigins) throw ownershipFailure();
        const { frames, enumerated } = await listFrames(params.tabId);
        const limit = Math.min(200, params.maxNodes ?? 200);
        const items = frames.slice(0, limit).map((frame) => ({
            frameId: frame.frameId, parentFrameId: frame.parentFrameId, origin: siteIsGranted(frame.url) ? originOfUrl(frame.url) : null,
            ...(params.details ? { href: null, textLength: null } : {}),
        }));
        if (params.details) {
            // Never inject, probe a new origin or trust the navigation listing
            // alone. A live document must confirm its URL before it is exposed.
            const deadline = Date.now() + 2500;
            let next = 0;
            async function measure() {
                while (next < items.length) {
                    const index = next++;
                    const item = items[index];
                    const remaining = deadline - Date.now();
                    if (!item.origin || remaining <= 0 || !/^https?:/.test(item.origin)) continue;
                    try {
                        const { frameId } = item;
                        const reply = await withDeadline(browser.tabs.sendMessage(params.tabId,
                            { action: "read_page", frameId, params: { format: "frame_summary", permittedOrigins: [item.origin] } },
                            { frameId }), Math.min(500, remaining));
                        const data = reply?.data;
                        if (reply?.error || typeof data?.href !== "string" || data.href !== frames[index].url ||
                            data.href.length > 2048 || originOfUrl(data.href) !== item.origin) continue;
                        item.href = data.href;
                        if (Number.isSafeInteger(data.textLength) && data.textLength >= 0) item.textLength = data.textLength;
                    } catch { /* A missing frame measurement is an explicit null. */ }
                }
            }
            await Promise.all(Array.from({ length: 4 }, measure));
        }
        return { enumerated, truncated: frames.length > limit, items };
    }
    if (action === "wait" && params.networkIdleMs != null) return waitForNetworkIdle(params);
    if (action === "wait" && params.responsePattern) return waitForNetworkResponse(params);
    if (action === "wait" && params.newTab) return waitForNewTab(params);
    if (action === "wait" && params.urlContains) return waitForReportedUrl(params);
    if (action === "wait") {
        try {
            return await waitAcrossNavigations(params, (current) => dispatchToContent(action, current));
        } catch (err) {
            if (err?.code === "page_hidden" && (params.requireHidden || params.backgroundOnly)) {
                throw Object.assign(new Error("The wait expired in a hidden document. Safari can suspend timers and rendering."), {
                    code: "page_hidden", retryable: false, recoveryAction: "inspect_error",
                });
            }
            throw err && err.code === "page_hidden" ? await hiddenWaitError(params, err) : err;
        }
    }
    if (action === "get_network_requests") return readNetworkRequests(params.tabId, params);
    if (CONTENT_ACTIONS.has(action)) {
        return dispatchInteraction(action, params);
    }

    const proxy = CONTENT_PROXIES.get(action);
    if (typeof proxy === "function") {
        const proxied = proxy(params);
        if (params.backgroundOnly) proxied.params.backgroundOnly = true;
        if (params.permittedOrigins) proxied.params.permittedOrigins = params.permittedOrigins;
        return proxied.action === "get_network_requests"
            ? readNetworkRequests(params.tabId, proxied.params)
            : sendToContentScript(params.tabId, proxied);
    }

    throw new Error(`Unknown action: ${action}`);
}

function dispatchInteraction(action, params, observation = null) {
    const startsLoad = LOAD_STARTING_ACTIONS.get(action);
    return params.settle !== "dispatch" && typeof startsLoad === "function" && startsLoad(params)
        ? dispatchAndSettle(action, params, observation)
        : dispatchToContent(action, params, { action, params, observation });
}

function outcomeUnverified(action, reason) {
    return Object.assign(new Error(
        action + " may already have run. " + reason + " Inspect the current state before repeating the action."
    ), { code: "outcome_unverified", retryable: false, recoveryAction: "inspect_error" });
}

// A single event must not satisfy two concurrent observed mutations in
// this worker. Independent tabs and read-only waits can proceed in parallel.
const observedActionTabs = new Set();

// One deadline covers permission checks, checkpoint, dispatch, navigation
// settling and verification. A timed-out permission probe may resume later,
// so check again synchronously at the last step before tabs.sendMessage.
async function dispatchObservedAction(action, requested) {
    const { expectNewTab, expectResponsePattern, expectResponseStatus, expectTimeout = 10, ...params } = requested;
    const response = typeof expectResponsePattern === "string" && expectResponsePattern.trim().length > 0;
    if (!LOAD_STARTING_ACTIONS.has(action) || params.native || params.transfer ||
        (params.frameId != null && params.frameId !== 0) || (params.uid != null && frameOfUid(params.uid) !== 0) ||
        (expectNewTab === true) === response || (expectNewTab != null && expectResponsePattern != null) ||
        (expectResponseStatus != null && (!response || !Number.isInteger(expectResponseStatus) || expectResponseStatus < 0 || expectResponseStatus > 599)) ||
        !Number.isFinite(expectTimeout) || expectTimeout <= 0 || expectTimeout > 20) {
        throw invalidFilterError("Use one event expectation on a top-frame synthetic interaction with a timeout of at most 20 seconds.");
    }
    if (response) boundedUrlPattern(expectResponsePattern);
    if (expectNewTab && (params.ownedOnly || params.adoptedOnly || params.permittedOrigins)) throw ownershipFailure();
    if (observedActionTabs.has(params.tabId)) {
        throw Object.assign(new Error("This tab already has an action awaiting verification. No action was sent."), {
            code: "observation_busy", retryable: false, recoveryAction: "inspect_error",
        });
    }
    params.frameId = 0;

    const end = Math.min(Date.now() + expectTimeout * 1000, params.expectDeadline ?? Infinity);
    if (!Number.isFinite(end) || Date.now() >= end) throw eventTimeout("event setup before dispatch. No action was sent.");
    params.expectDeadline = end;
    let sent = false;
    let closed = false;
    let checkpoint;
    let popup;
    let acknowledged = false;
    const observation = {
        checkDeadline() {
            if (closed || Date.now() >= end) throw new DeadlineExceeded();
        },
        async arm() {
            this.checkDeadline();
            if (response) {
                const page = await readNetworkPage(params.tabId, { after: "latest", permittedOrigins: params.permittedOrigins });
                if (page.gap || page.more || page.requests.length) throw journalFailure("Cannot establish a network checkpoint.");
                checkpoint = page.cursor;
            }
        },
        begin() {
            this.checkDeadline();
            if (sent) throw outcomeUnverified(action, "A duplicate dispatch was blocked.");
            if (expectNewTab) popup = observeNewTab(params.tabId);
            sent = true;
        },
        actionStartedAt: null,
        cancelLoad: null,
        stopWatching: null,
    };
    observedActionTabs.add(params.tabId);
    try {
        const result = await withDeadline(dispatchInteraction(action, params, observation), end - Date.now());
        acknowledged = true;
        observation.checkDeadline();
        // With readiness checks the handoff can precede the actual DOM
        // action by seconds. Discard events already observed before the
        // last sample. If that reply is lost, don't infer a dispatch time.
        const since = observation.actionStartedAt;
        if ((params.actionTimeout != null || params.role != null || params.scope != null)
            && (!Number.isSafeInteger(since) || since > Date.now())) {
            throw outcomeUnverified(action, "Missing the final readiness timestamp.");
        }
        const event = popup
            ? await withDeadline(popup.after(since ?? 0), end - Date.now())
            : await waitForNetworkResponse({
                completedSince: since,
                tabId: params.tabId, permittedOrigins: params.permittedOrigins, after: checkpoint,
                responsePattern: expectResponsePattern, responseStatus: expectResponseStatus,
                timeout: (end - Date.now()) / 1000,
            });
        observation.checkDeadline();
        if (popup && tabOwners.has(event.newTabId)) throw ownershipFailure();
        return { action: result, observation: { kind: popup ? "new_tab" : "response", ...event, verified: true } };
    } catch (err) {
        if (!sent) {
            if (err instanceof DeadlineExceeded) throw eventTimeout("event setup before dispatch. No action was sent.");
            throw err;
        }
        // A definite refusal from the content script (e.g. target not found)
        // is the action's own error. Lost replies and observation failures
        // cannot tell us that the action had no effect.
        if (!acknowledged && typeof err.code === "string" && err.code !== REPLY_LOST_CODE) throw err;
        const reason = err.code === "network_cursor_lost" ? "Network history was lost or replaced."
            : popup ? "Could not verify a new tab with this opener." : "Could not verify the expected response.";
        throw outcomeUnverified(action, reason);
    } finally {
        closed = true;
        observedActionTabs.delete(params.tabId);
        popup?.stop();
        observation.cancelLoad?.();
        observation.stopWatching?.();
    }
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
    if (params.after != null) return readNetworkPage(tabId, params);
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
            params: { clearIds: ids, ...(params.permittedOrigins ? { permittedOrigins: params.permittedOrigins } : {}) },
        });
    }
    return matched;
}

// Cursor reads are non-destructive. Clients can consume the same document
// independently, and an explicit gap distinguishes loss from a quiet page.
function journalFailure(message) {
    return Object.assign(new Error(message), { code: "network_cursor_lost", retryable: false, recoveryAction: "inspect_error" });
}

async function readNetworkPage(tabId, params) {
    if (params.clear) throw invalidFilterError("Cursor reads cannot clear network history");
    const pattern = params.urlPattern ? boundedUrlPattern(params.urlPattern) : null;
    const page = await sendToContentScript(tabId, {
        action: "get_network_requests",
        params: { type: params.type === "resource" ? "resource" : "all", after: params.after,
            ...(params.headerSeconds != null ? { headerSeconds: params.headerSeconds } : {}),
            ...(params.details === true ? { details: true } : {}),
            ...(params.backgroundOnly ? { backgroundOnly: true } : {}),
            ...(params.permittedOrigins ? { permittedOrigins: params.permittedOrigins } : {}) },
    });
    const head = Array.isArray(page) && page[0];
    const resource = params.type === "resource";
    const token = typeof head?.cursor === "string" && /^([a-z0-9]{1,32}\.([rn])\.)(0|[1-9]\d{0,15})$/.exec(head.cursor);
    const last = Number(token?.[3]);
    if (!token || token[2] !== (resource ? "r" : "n") || !Number.isSafeInteger(last) ||
        page.length !== head.count + 1 || !Number.isSafeInteger(head.evicted) || head.evicted < 0 ||
        typeof head.gap !== "boolean" || typeof head.more !== "boolean" || (head.more && !head.count)) {
        throw journalFailure("Network history unavailable, incomplete or replaced. Start a fresh cursor with read_network.");
    }
    // Treat a malformed or restarted stream as lost, never as evidence that
    // an old response satisfied a new request. A filtered read must validate
    // even rows after its first match before trusting the header's count.
    const prefix = token[1];
    const sequence = (cursor) => {
        const value = typeof cursor === "string" ? Number(cursor.slice(prefix.length)) : NaN;
        if (!Number.isSafeInteger(value) || value < 0 || cursor !== prefix + value) throw journalFailure("Invalid network cursor");
        return value;
    };
    let previous = params.after === "latest" ? last : params.after === "start" ? 0 : sequence(params.after);
    for (let i = 1; i < page.length; i++) {
        const record = page[i];
        const position = sequence(record?.cursor);
        if (position <= previous || position > last || (!head.gap && position !== previous + 1) ||
            typeof record.url !== "string" || (resource ? record.type !== "resource" :
                !["fetch", "xhr"].includes(record.type) || !Number.isInteger(record.status))) {
            throw journalFailure("Incomplete or unordered network record");
        }
        previous = position;
    }
    if (previous > last || (!head.gap && previous !== last)) throw journalFailure("Incomplete network page");
    const requests = [];
    let next = head.cursor;
    let more = head.more;
    for (const record of page.slice(1)) {
        if (params.type && params.type !== "all" && record.type !== params.type) continue;
        if (params.status != null && record.status !== params.status) continue;
        if (params.completedSince != null) {
            if (!Number.isSafeInteger(record.timestamp) || !Number.isSafeInteger(record.duration) || record.duration < 0) {
                throw journalFailure("Cannot verify the response completion time");
            }
            if (record.timestamp + record.duration < params.completedSince) continue;
        }
        record.url = redactUrlSecrets(record.url);
        if (pattern && !pattern.test(record.url)) continue;
        if (params.maxResults > 0 && requests.length === params.maxResults) {
            next = requests.at(-1).cursor;
            more = true;
            break;
        }
        requests.push(record);
    }
    if (params.headerSeconds != null && (head.headerSeconds !== params.headerSeconds || head.count || more || head.gap)) {
        throw journalFailure("The page did not confirm header capture. Reload and check the extension version.");
    }
    return { requests, cursor: next, more, evicted: head.evicted, gap: head.gap, source: "page",
        ...(params.headerSeconds != null ? { headerSeconds: params.headerSeconds } : {}) };

}

function eventTimeout(description) {
    return Object.assign(new Error("Timeout waiting for " + description), {
        code: "wait_timeout", retryable: false, recoveryAction: "inspect_error",
    });
}

async function waitForNetworkIdle(params) {
    const duration = params.networkIdleMs;
    if (!Number.isInteger(duration) || duration < 100 || duration > 10000) {
        throw invalidFilterError("networkIdleMs must be 100 to 10000 milliseconds");
    }
    const now = () => globalThis.performance?.now?.() ?? Date.now();
    const end = now() + (params.timeout ?? 10) * 1000;
    let previous, since;
    while (now() < end) {
        const before = now();
        let reply;
        try {
            reply = await withDeadline(sendToContentScript(params.tabId, {
                action: "get_network_requests",
                params: { activity: true, ...(params.permittedOrigins ? { permittedOrigins: params.permittedOrigins } : {}) },
            }), Math.max(1, end - before));
        } catch (err) {
            if (err instanceof DeadlineExceeded) break;
            throw err;
        }
        const row = Array.isArray(reply) && reply.length === 1 && reply[0];
        if (row?.intact !== true || typeof row.documentId !== "string" || !/^[a-z0-9]{1,32}$/.test(row.documentId) ||
            !Number.isSafeInteger(row.pending) || row.pending < 0 || !Number.isSafeInteger(row.transitions) ||
            row.transitions < row.pending || (row.transitions - row.pending) % 2 !== 0 ||
            (previous && (row.documentId !== previous.documentId || row.transitions < previous.transitions ||
                Math.abs(row.pending - previous.pending) > row.transitions - previous.transitions))) {
            throw journalFailure("Network activity is unavailable, replaced or inconsistent. Check the page hooks and reload.");
        }
        if (now() >= end) break;
        if (row.pending) since = undefined;
        else if (since == null || row.transitions !== previous?.transitions) since = now();
        // Exclude transport time at both ends of a quiet interval.
        else if (before - since >= duration) return { networkIdleMs: duration, pending: 0, source: "page" };
        previous = row;
        const remaining = since == null ? 150 : since + duration - now();
        await delay(Math.max(1, Math.min(150, remaining, end - now())));
    }
    throw eventTimeout("top-frame fetch and XHR inactivity");
}

async function waitForNetworkResponse(params) {
    const end = Date.now() + (params.timeout ?? 10) * 1000;
    let after = params.after ?? "latest";
    while (Date.now() < end) {
        try {
            const page = await withDeadline(readNetworkPage(params.tabId, {
                after, status: params.responseStatus, urlPattern: params.responsePattern, maxResults: 1,
                completedSince: params.completedSince,
                permittedOrigins: params.permittedOrigins,
            }), Math.max(1, end - Date.now()));
            if (page.gap) throw journalFailure("Network records were cleared or evicted during this wait. Inspect the page before continuing.");
            if (page.requests.length) {
                const response = page.requests[0];
                return { response, cursor: response.cursor, source: page.source };
            }
            after = page.cursor;
            await delay(Math.max(1, Math.min(page.more ? 1 : 150, end - Date.now())));
        } catch (err) {
            if (err instanceof DeadlineExceeded) break;
            throw err;
        }
    }
    throw eventTimeout("a new matching fetch or XHR response");
}

// Safari can omit the opener. Such an event is only evidence of a new tab
// in the same window. Never select it, grant ownership or return its title.
function popupMatchesURL(tab, substring) {
    if (siteBlocked(tab.url) || siteBlocked(tab.pendingUrl)) return false;
    return !substring || (typeof tab.url === "string" && !!describeUrl(tab.url) && describeUrl(tab.url).includes(substring));
}

function observeNewTab(tabId, candidateWindow = null, urlFilter = undefined) {
    const created = browser.tabs.onCreated;
    if (!created?.addListener || !created.removeListener) throw new Error("Tab creation events are unavailable");
    // A popup can be reported before the action reply tells us when
    // readiness succeeded. Buffer only eligible IDs and receipt times.
    const pending = [];
    let since;
    let resolveEvent;
    const event = new Promise((resolve) => { resolveEvent = resolve; });
    const candidates = new Set();
    function changed(id, delta, tab) {
        if (candidates.has(id) && tab?.id === id && !tab.incognito && !tabOwners.has(id) &&
            tab.openerTabId === tabId && popupMatchesURL(tab, urlFilter)) {
            resolveEvent({ newTabId: id, openerVerified: true });
        }
    }
    function listener(tab) {
        if (!Number.isSafeInteger(tab.id) || tab.id < 0 || tab.id === tabId || tab.incognito || tabOwners.has(tab.id)) return;
        const openerKnown = Number.isInteger(tab.openerTabId) && tab.openerTabId >= 0;
        if (openerKnown ? tab.openerTabId !== tabId :
            !Number.isInteger(candidateWindow) || tab.windowId !== candidateWindow) return;
        if (!popupMatchesURL(tab, urlFilter)) {
            if (openerKnown && candidates.size < 32) candidates.add(tab.id);
            return;
        }
        const data = { newTabId: tab.id, openerVerified: openerKnown };
        const at = Date.now();
        if (since === undefined) {
            if (pending.length <= 32) pending.push({ data, at });
        } else if (at >= since) resolveEvent(data);
    }
    function after(earliest = 0) {
        since = earliest;
        if (pending.length > 32) throw new Error("Too many matching popup events to confirm the opener");
        const first = pending.find((item) => item.at >= since);
        if (first) resolveEvent(first.data);
        return event;
    }
    // A subscription failure must prevent dispatch, not reject a promise
    // that the observer only inspects after the action.
    created.addListener(listener);
    try {
        if (urlFilter) browser.tabs.onUpdated.addListener(changed);
    } catch (error) {
        created.removeListener(listener);
        throw error;
    }
    return { after, stop: () => {
        created.removeListener(listener);
        if (urlFilter) browser.tabs.onUpdated.removeListener(changed);
    } };
}

async function waitForNewTab(params, requireOpener = false) {
    if (params.ownedOnly || params.adoptedOnly || params.permittedOrigins) throw ownershipFailure();
    const end = Date.now() + (params.timeout ?? 10) * 1000;
    let popup;
    try {
        const source = await withDeadline(browser.tabs.get(params.tabId), Math.max(1, end - Date.now()));
        popup = observeNewTab(params.tabId, requireOpener ? null : source.windowId, params.popupUrlContains);
        return await withDeadline(popup.after(), Math.max(1, end - Date.now()));
    } catch (err) {
        if (err instanceof DeadlineExceeded) throw eventTimeout("a new tab");
        throw err;
    } finally {
        popup?.stop();
    }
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
        redactFields(current, ["href", "src"]);
        if (Array.isArray(current.items)) pending.push(...current.items);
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
    ["find", (data) => {
        const rows = Array.isArray(data) ? data : data?.matches;
        if (Array.isArray(rows)) rows.forEach((entry) => redactFields(entry, ["href"]));
    }],
    ["snapshot", redactSnapshotLinks],
    ["read_page", (data) => {
        redactSnapshotLinks(data);
        if (!data || typeof data !== "object") return;
        if (Array.isArray(data.forms)) data.forms.forEach((entry) => redactFields(entry, ["action"]));
        const meta = data.metadata ?? data;
        redactFields(meta, ["canonical"]);
        redactFields(meta.openGraph, ["url", "image"]);
        redactFields(meta.twitter, ["image"]);
        if (Array.isArray(meta.alternates)) meta.alternates.forEach((entry) => redactFields(entry, ["href"]));
        if (Array.isArray(meta.tags)) meta.tags.forEach((entry) => redactFields(entry, ["content"]));
        const pending = Array.isArray(meta.jsonLd) ? [meta.jsonLd] : [];
        while (pending.length) {
            const value = pending.pop();
            for (const key of Object.keys(value)) {
                if (typeof value[key] === "string") value[key] = redactUrlSecrets(value[key]);
                else if (value[key] && typeof value[key] === "object") pending.push(value[key]);
            }
        }
    }],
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
const TAB_FREE_ACTIONS = new Set(["identify", "ping", "lookup_receipt", "tabs_query", "tabs_create", "tabs_close", "select_tab", "clear_cookies"]);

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
        const { workspaceLease, ...input } = requested ?? {};
        if (input.nativePicker || input.intent === "picker_arm" || ["picker_arm", "picker_status", "picker_result"].includes(action)) {
            if (!Number.isSafeInteger(input.tabId) || input.tabId <= 0 || input.managed || input.adoptedOnly ||
                input.backgroundOnly || input.requireHidden || input.ownedOnly || input.permittedOrigins) {
                throw Object.assign(new Error("Native file selection requires an explicit tab in personal mode."), {
                    code: "policy_denied", retryable: false, recoveryAction: "fix_input",
                });
            }
        }
        const params = await withResolvedTab(action, input, serverPort);
        if (workspaceLease !== undefined) {
            if (params.managed !== true || params.ownedOnly !== true || params.adoptedOnly ||
                typeof workspaceLease !== "string" || !/^[a-f0-9]{64}$/.test(workspaceLease)) throw ownershipFailure();
            workspaceOwners.set(params, "workspace-" + workspaceLease);
        }
        resolvedTabId = params.tabId ?? null;
        if (resolvedTabId !== null && (params.ownedOnly || params.adoptedOnly || tabOwners.has(resolvedTabId))) {
            const owner = await ownerForPort(serverPort, params);
            const adopting = params.adoptedOnly && params.adopt && action === "select_tab" && !tabOwners.has(resolvedTabId);
            if (!adopting && tabOwners.get(resolvedTabId) !== owner) throw ownershipFailure();
        }
        if (action !== "ping" && action !== "identify" && blockedHosts?.size !== 0) {
            await enforceSiteBlocks(action, params);
        }
        let data = redactResult(action, await routeAction(action, params, serverPort));
        if (action === "read_page" && params.format === "links" && params.filter && Array.isArray(data?.items)) {
            // Match only the redacted representation. A filter must never
            // reveal a hidden URL value by varying the number of matches.
            const needle = params.filter.toLowerCase();
            data.scanned = data.items.length;
            data.items = data.items.filter((link) => [link.name, link.href].some((value) =>
                typeof value === "string" && value.toLowerCase().includes(needle)));
        }
        if (action === "find" && params.unique && (!Array.isArray(data) || data.length !== 1)) {
            throw Object.assign(new Error("Expected one match across all requested frames. Refine the locator or check frame access."),
                { code: "target_not_unique", retryable: false, recoveryAction: "take_snapshot" });
        }
        if (action === "snapshot" && params.revision) {
            data = snapshotRevision(data, params, await serverRunFingerprint(serverPort) ?? serverPort);
        }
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

// Opt-in, bounded, redacted baselines. A missing revision always returns a
// replacement tree. Each operation describes the final parent and position,
// so clients can rebuild sibling order even with duplicate labels.
const snapshotBaselines = new Map();
let revisionCounter = 0;
function snapshotRevision(tree, params, run) {
    const key = JSON.stringify([run, params.tabId, params.frameId, params.selector, params.maxNodes, Boolean(params.interactive)]);
    const previous = snapshotBaselines.get(key);
    const rows = new Map();
    function visit(node, parent, index) {
        if (!node?.uid || rows.has(node.uid) || node.truncated || node.childrenTruncated ||
            node.unreachableFrames?.length || node.unmatchedFrames) return false;
        const { children, ...fields } = node;
        rows.set(node.uid, { parent, index, fields });
        return !children || children.every((child, i) => visit(child, node.uid, i));
    }
    snapshotBaselines.delete(key);
    if (!visit(tree, null, 0)) return { tree, revision: null, reset: "incomplete" };
    const revision = String(++revisionCounter) + "-" + Math.random().toString(36).slice(2);
    if (snapshotBaselines.size >= 4) snapshotBaselines.delete(snapshotBaselines.keys().next().value);
    snapshotBaselines.set(key, { revision, root: tree.uid, rows });
    if (!previous || previous.revision !== params.revision || previous.root !== tree.uid) {
        return { revision, tree, reset: params.revision === "new" ? "baseline" : "invalidated" };
    }
    const changes = [];
    for (const uid of previous.rows.keys()) {
        if (!rows.has(uid)) changes.push({ op: "remove", uid });
    }
    for (const [uid, row] of rows) {
        const old = previous.rows.get(uid);
        if (!old) changes.push({ op: "insert", ...row });
        else {
            if (row.parent !== old.parent || row.index !== old.index) changes.push({ op: "move", uid, parent: row.parent, index: row.index });
            if (JSON.stringify(row.fields) !== JSON.stringify(old.fields)) changes.push({ op: "update", uid, fields: row.fields });
        }
    }
    const delta = { revision, base: previous.revision, changes };
    // A prepended row moves every later sibling. Remounting a list replaces
    // every UID. Compare JSON lengths on large edits only, keeping ordinary
    // small deltas cheap and retaining the new baseline for the next call.
    if (changes.length >= 32) {
        const replacement = { revision, tree, reset: "replacement" };
        if (JSON.stringify(delta).length >= JSON.stringify(replacement).length) return replacement;
    }
    return delta;
}
