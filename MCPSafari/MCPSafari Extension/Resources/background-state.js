"use strict";

// Connection, profile and tab state, and the website-access checks that read it.

// --- Multi-Connection State ------------------------------------------
// Ports are discovered from the token files the servers write, one per port they
// bound, so there is no range to scan and none to keep in step with the server's
// `--port-range`. A port that has a token gets a connection; one whose token is
// gone loses it (see `pruneRemovedTokenPorts`), and one that never answers is
// given up on after AUTO_GIVE_UP_ATTEMPTS or AUTO_CLEANUP_MS.
// Manually added ports are persisted in storage.local across restarts.

/**
 * `instance` and `client` are what the server and its MCP client say about
 * themselves (see "Who a connection is" below). Both are reset each time a
 * server authenticates, since a new run can be a different server. `token` is
 * the one the last dial used, which names the run of the server it was for.
 * `traces` are the page traces that run started and has not stopped, by id,
 * with the tab each is on, and `leftTracesTimer` is the wait for the run to
 * come back after its socket closed (see "Traces a server leaves behind").
 *
 * @type {Map<number, {ws: WebSocket|null, state: string, attempts: number, manual: boolean, lastConnected: number,
 *   mismatch?: {extension: number, server: number|null},
 *   token?: string, disconnectedAt?: number, instance?: {name: string|null, folder: string|null}|null,
 *   client?: {name: string, version: string|null}|null, traces: Map<string, number>,
 *   receipts?: Map<string, {operationId: string, state: string, tabId: number|null}>,
 *   leftTracesTimer: ReturnType<typeof setTimeout>|null}>}
 */
const connections = new Map();
/** @type {Set<number>} Manually added ports (persisted across restarts) */
const manualPorts = new Set();
/**
 * The tab each server's `select_tab` pinned, by the port that server listens on.
 *
 * One pin shared by every connection sent a second client's untabbed calls to
 * the first client's tab. A pin belongs to the MCP client that made it, and the
 * port is what tells its server from another.
 *
 * A port is reused by the next server to start on it, though, and a pin must not
 * pass to a client that never chose it. `run` is a fingerprint of the token the
 * server held when the pin was made (see `serverRunFingerprint`); a pin whose
 * fingerprint is not the port's current one is from an earlier run and is
 * dropped when it is next looked up.
 *
 * @type {Map<number, {tabId: number, run: string|null}>}
 */
const pinnedTabs = new Map();
/**
 * The tabs an agent opened, which are the only ones `close_tab` closes.
 *
 * Every other tab is the user's, or may be, and closing one throws away
 * whatever they typed there and haven't saved. Nothing else records who opened
 * a tab. A separate run fingerprint prevents another client that shares
 * this profile from taking over a tab in use.
 *
 * @type {Set<number>}
 */
const agentTabs = new Set();
const tabOwners = new Map();
// Keep the lease identity off content-script, page and result objects.
// A pin remains tied to a single connection even on workspace resume.
const workspaceOwners = new WeakMap();
async function ownerForPort(port, params = undefined) {
    const workspace = workspaceOwners.get(params);
    if (workspace) return workspace;
    return (await serverRunFingerprint(port)) ?? "port-" + port;
}

function ownershipFailure() {
    return Object.assign(new Error("This tab belongs to another server run or is outside this client's scope. Use tabs_create to open your own tab."),
        { code: "tab_not_owned", retryable: false, recoveryAction: "call_tabs_context" });
}

// The bridge opts in per request. Keep this allowlist separate from the
// dispatch tables so adding a tool never enables it in background-only mode.
const PASSIVE_ACTIONS = new Set([
    "identify", "ping", "lookup_receipt", "tabs_query", "select_tab",
    "snapshot", "find", "read_page", "get_page_text", "wait", "read_console", "read_network",
]);

function assertBackgroundAction(action, params) {
    if (!PASSIVE_ACTIONS.has(action) || params.clear || params.clearIds || params.headerSeconds != null || params.transfer
        || params.expectNewTab || params.expectResponsePattern != null
        || params.expectResponseStatus != null || params.expectTimeout != null
        || (action === "select_tab" && (params.bringToFront !== false || params.adopt || params.release))
        || (action === "wait" && (params.urlContains || params.responsePattern || params.networkIdleMs != null || params.newTab))) {
        throw Object.assign(new Error("Background-only mode permits passive reads and selection with bringToFront=false."),
            { code: "policy_denied", retryable: false, recoveryAction: "fix_input" });
    }
}

function passiveReadUnavailable() {
    return Object.assign(new Error("Background-only mode requires known site access and an existing, responsive content script in the requested frame."),
        { code: "background_unavailable", retryable: false, recoveryAction: "ask_user" });
}

// Safari runs a separate instance of this extension per profile, each with its own
// background page reading the same tokens. Without an identity in the handshake every
// instance looks like the same client, and the server evicts whichever one connected
// first. The appex reads it from SFExtensionProfileKey; "default" means Safari sent none.
let profileId = DEFAULT_PROFILE_ID;
const authTokensByPort = new Map();
const staleTokensByPort = new Map();

// Which run of the server on `port` this is. A server writes a new token each
// time it starts, so the token changes exactly when the run does, and a pin made
// under one is not for the next. What is kept is a short digest of the token, not
// the token: it is stored with the pin, and a digest says "the same run" without
// being a way to authenticate as it. Null when there is no token for the port.
async function serverRunFingerprint(port) {
    const token = connections.get(port)?.token ?? authTokensByPort.get(port);
    if (!token) return null;
    const digest = await crypto.subtle.digest("SHA-256", utf8(`mcpsafari-pin|${port}|${token}`));
    return base64UrlEncode(new Uint8Array(digest).slice(0, 12));
}

function toolErrorFromResponse(response) {
    const error = new Error(response.error);
    error.code = typeof response.errorCode === "string"
        ? response.errorCode
        : "extension_error";
    if (error.code === "input_not_applied" && Array.isArray(response.data?.fields)) Object.assign(error, { details: { fields: response.data.fields } });
    error.retryable = response.retryable === true;
    error.recoveryAction = typeof response.recoveryAction === "string"
        ? response.recoveryAction
        : "inspect_error";
    return error;
}

// Two different situations, and the difference is the whole point: a dialog the
// user has not seen yet, versus a site that isn't allowed. Both are retryable,
// because in both cases a grant makes the same call work.
//
// Safari 27.2 shows no dialog for a site nobody has decided on: it refuses, and
// the only place to allow the site is the toolbar button, which the refusal
// marks with a "!" (see `markAwaitingAccess`). It also hides that tab's
// address from the extension, which is why the site can go unnamed.
function permissionRequiredError(origin, pending) {
    const site = origin ? `this tab (${origin})` : "this tab";
    const error = new Error(
        pending
            ? `MCPSafari needs the user to allow access to ${site}. Safari is showing a `
              + `permission dialog that blocks every call for this tab until it is answered, and `
              + `it can sit behind another window. Ask the user to find it and choose "Always `
              + `Allow on This Website", or, if there's no dialog, to allow the site from the `
              + `MCPSafari button in Safari's toolbar. Then retry.`
            : `MCPSafari isn't allowed on ${site}, and Safari doesn't ask by itself. Ask the user `
              + `to click the MCPSafari button in Safari's toolbar while this tab is showing (it `
              + `shows a "!" while access is waiting) and allow the site, or to allow it in `
              + `Safari Settings > Extensions > MCPSafari Extension, where "Always Allow on Every `
              + `Website" stops the asking for every site. Then retry.`
    );
    error.code = "permission_required";
    error.retryable = true;
    error.recoveryAction = "ask_user";
    // Carried rather than sniffed back out of the message: the popup needs to
    // tell "Safari is asking right now" from "Safari has been told no".
    error.permissionPending = pending;
    return error;
}

// The tab is gone: the one `select_tab` pinned, or the one a call named. Not
// retryable as it stands: repeating the call finds the same absence, and the
// caller has to choose a tab again.
function tabClosedError(tabId, pinned = true) {
    const error = new Error(
        pinned
            ? `The tab pinned with select_tab (id ${tabId}) no longer exists, so this call was not run. `
              + `Call tabs_context to list the open tabs, then select_tab again.`
            : `Tab ${tabId} no longer exists, so this call was not run. `
              + `Call tabs_context to list the open tabs.`
    );
    error.code = "tab_closed";
    error.retryable = false;
    error.recoveryAction = "call_tabs_context";
    return error;
}

// The tab is there but has no page in it: Safari restored it at launch and has
// not shown it since, or unloaded it to save memory. Safari loads a tab only when
// it is shown, so `select_tab`, which brings it to the front, is the way back.
// `navigate` with `reload` is not: it reports success and leaves the tab empty.
// Retryable for the same reason as a permission refusal: once the tab is shown,
// the same call works.
function tabNotLoadedError() {
    const error = new Error(
        "Safari has not loaded this tab. It has not been shown since Safari reopened it, or "
        + "Safari unloaded it to save memory, and Safari loads a tab only when it is shown. "
        + "Call select_tab on it, which brings it to the front and loads it, then retry."
    );
    error.code = "tab_not_loaded";
    error.retryable = true;
    error.recoveryAction = "call_select_tab";
    return error;
}

// The page still holds the content script of an MCPSafari that was since
// updated, restarted or switched off and on. Safari keeps that script's world
// for the page and lets nothing in it reach the extension that runs now: its
// listener is dead, a script injected now runs in the same world and finds the
// old one loaded, and a listener added there hears nothing either (Safari 27.2).
// Only loading the page again gives it a world the extension can talk to. Until
// this was told apart, such a tab failed every call as `reply_lost`, saying the
// page had gone away and the call might have run, and neither was true.
function pageNeedsReloadError() {
    const error = new Error(
        "This tab was open when MCPSafari was last updated or restarted, and Safari won't let "
        + "MCPSafari reach the page until it loads again. Nothing was done. If this session opened "
        + "the tab, reload it with navigate and action reload, then retry. Otherwise ask the user to "
        + "reload it: it may hold something they typed and haven't saved, which a reload discards."
    );
    error.code = "page_needs_reload";
    error.retryable = true;
    error.recoveryAction = "reload_page";
    return error;
}

// What brings a hidden tab's page back, by why it's hidden (`tabShowingState`).
const HIDDEN_TAB_ADVICE = {
    background: "Call select_tab on it to bring it to the front, then retry. That hides the tab "
        + "showing in that window now, so if the user or another agent is working there, open a "
        + "window of your own with tabs_create and newWindow: true instead.",
    minimized: "Ask the user to restore the window, then retry. It needn't be in front: part of it "
        + "showing is enough.",
    front: "Ask the user to bring the window at least partly into view, then retry.",
};

// The page did not answer and Safari's tab API did, so no dialog is holding the
// tab (see DIALOG_CHECK_MS). What is left is the page: Safari is not showing it,
// or it is busy. Calling that a permission dialog sent the user looking for one
// that was not there, so each state here names what gets the page answering
// again. Retryable, because the same call works once it does.
//
// `reachedBefore` is whether a call has run on this site before. When none has,
// a dialog is still possible, because Safari's hold on its tab API doesn't last
// as long as the dialog can (a listing held by one completes in about nine
// seconds, see TAB_LISTING_TIMEOUT_MS), so the message keeps it in view.
function pageNotAnsweringError(origin, state, reachedBefore) {
    const site = origin ? `This tab (${origin})` : "This tab";
    const dialog = reachedBefore
        ? "No permission dialog is holding it: MCPSafari has reached this site before, and Safari "
          + "is still answering for the tab."
        : "MCPSafari hasn't reached this site before, so Safari may also be asking the user for "
          + "access, in a dialog that can sit behind another window.";
    const states = {
        background: {
            code: "page_hidden",
            recoveryAction: "call_select_tab",
            message: `${site} didn't answer. It isn't the tab showing in its window, and Safari `
                + `slows or pauses pages it isn't showing. ${dialog} ${HIDDEN_TAB_ADVICE.background}`,
        },
        minimized: {
            code: "page_hidden",
            recoveryAction: "ask_user",
            message: `${site} didn't answer. Its window is minimized, and Safari pauses pages it `
                + `isn't showing. ${dialog} ${HIDDEN_TAB_ADVICE.minimized}`,
        },
        front: {
            code: "page_not_responding",
            recoveryAction: "ask_user",
            message: `${site} didn't answer, though it's the tab showing in its window. ${dialog} `
                + "Either the window is completely covered by other windows or on another Space, "
                + `where Safari pauses the page, or the page is busy. ${HIDDEN_TAB_ADVICE.front} `
                + "If it's already in view, retry in a moment.",
        },
    };
    const { code, recoveryAction, message } = states[state];
    const error = new Error(message);
    error.code = code;
    error.retryable = true;
    error.recoveryAction = recoveryAction;
    return error;
}

// The content script took the message and the document went away before it
// answered, which is what a click that navigates looks like. Whether the action
// ran is not known, so this is not retryable: sending it again is how a
// pagination "Next" went two pages on. `dispatchAndSettle` turns it into a
// normal result when a navigation explains it.
const REPLY_LOST_CODE = "reply_lost";

function replyLostError(action) {
    const error = new Error(
        `The page went away before it answered ${action}, so the result is not known. The call `
        + `may already have run, so it was not sent again. Read the page (snapshot or read_page) `
        + `to see where things stand before repeating it.`
    );
    error.code = REPLY_LOST_CODE;
    error.retryable = false;
    error.recoveryAction = "inspect_error";
    return error;
}

// The origin is what Safari grants by, so it is the unit anything asking the
// user to grant something has to speak in. Also the part of a URL with no
// secrets in it, which is why unreachable frames are named this way.
function originOfUrl(url) {
    try {
        if (!url) return null;
        // An opaque origin (about:, data:, file:, a sandboxed frame) serialises
        // to the string "null", which would reach the user looking like a
        // hostname they could go and grant. There is nothing to grant.
        const origin = new URL(url).origin;
        return origin && origin !== "null" ? origin : null;
    } catch {
        return null;
    }
}

// Best effort, and deliberately not fatal: the origin only sharpens the message,
// and reading it goes through the same APIs that may already be blocked.
async function originOfTab(tabId) {
    return (await siteOfTab(tabId)).origin;
}

// The origin, and whether the tab is in a private window, whose sites are kept
// out of storage (see `privateOnlyOrigins`).
async function siteOfTab(tabId) {
    try {
        const tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_PROBE_TIMEOUT_MS);
        return { origin: tab ? originOfUrl(tab.url) : null, privateWindow: tab ? tab.incognito === true : false };
    } catch {
        return { origin: null, privateWindow: false };
    }
}

// For a call that is already permission-gated and already expected to be quick.
// Cheaper than a probe, since it adds no round trip, but only safe where the
// operation has no legitimate reason to run long.
async function withPermissionDeadline(promise, tabId, ms = PERMISSION_DEADLINE_MS) {
    try {
        return await withDeadline(promise, ms);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw await unansweredTabError(tabId);
    }
}

// Called once a call on the tab has run out of time. Safari's dialog holds the
// tab API too, so a `tabs.get` that does not come back either is the dialog, as
// it always was. One that does come back says no dialog is holding the tab, and
// what it says picks which state the page is in. `origin` is passed when it was
// read before the call, because a dialog the call opened blocks reading it after.
async function unansweredTabError(tabId, origin = null) {
    let tab;
    try {
        tab = await withDeadline(browser.tabs.get(tabId), DIALOG_CHECK_MS);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded) && await tabIsGone(tabId)) {
            return tabClosedError(tabId, false);
        }
        return permissionRequiredError(origin, true);
    }
    if (!tab) return permissionRequiredError(origin, true);

    const site = origin || originOfUrl(tab.url);
    const reachedBefore = site !== null && grantedOrigins.has(site);
    return pageNotAnsweringError(site, await tabShowingState(tab), reachedBefore);
}

// A wait that ran out on a hidden page (`waitTimeoutError` in content-io.js)
// says so in general terms, because a page can't see how its tab stands. The
// tab can, so the error is made specific here: which kind of hidden, and what
// brings the page back. Left as it was when Safari won't say.
async function hiddenWaitError(params, err) {
    let state = null;
    try {
        const tab = await withDeadline(browser.tabs.get(params.tabId), DIALOG_CHECK_MS);
        if (tab) state = await tabShowingState(tab);
    } catch {
        return err;
    }
    if (state === null) return err;
    const why = {
        background: "it isn't the tab showing in its window.",
        minimized: "its window is minimized.",
        front: "its window is completely covered by other windows, on another Space or minimized, "
            + "or Safari is hidden or the screen is locked.",
    }[state];
    const error = new Error(
        `Timeout waiting for ${waitTarget(params)}. The page was hidden when the time ran out: `
        + `${why} Safari pauses pages it isn't showing, so a web app may not draw what you're `
        + `waiting for until it's visible. ${HIDDEN_TAB_ADVICE[state]}`
    );
    error.code = "page_hidden";
    error.retryable = true;
    error.recoveryAction = state === "background" ? "call_select_tab" : "ask_user";
    return error;
}

/**
 * tabId to whether its page was showing when it last answered a content-script
 * message, and which report that was. Every reply says (content.js), so a
 * request learns whether it acted on a hidden page without asking again.
 * Reports are counted rather than timed, because two requests can fall in the
 * same millisecond, and `handleRequest` reads only those its own request heard.
 * @type {Map<number, { visibility: string, report: number }>}
 */
const pageVisibilityReports = new Map();
let pageVisibilityReportCount = 0;

function notePageVisibility(tabId, response) {
    if (response && typeof response.pageVisibility === "string") {
        pageVisibilityReportCount += 1;
        pageVisibilityReports.set(tabId, { visibility: response.pageVisibility, report: pageVisibilityReportCount });
    }
}

// What a reply to the server adds about the page, given the report count when
// its request started. Only "hidden" is said: a visible page is the ordinary
// case, and saying nothing is what an older extension does.
function pageVisibilityFields(tabId, since) {
    const latest = tabId == null ? undefined : pageVisibilityReports.get(tabId);
    return latest && latest.report > since && latest.visibility === "hidden"
        ? { pageVisibility: "hidden" }
        : {};
}

// How a tab stands in its window, from what `tabs.get` said about it: not the
// tab showing there, in a minimized window, or the one showing in a window
// that isn't minimized, as far as Safari says (see `windowIsMinimized`).
async function tabShowingState(tab) {
    if (tab.active === false) return "background";
    if (await windowIsMinimized(tab.windowId)) return "minimized";
    return "front";
}

// Safari reports a window's state through its own delegate, and WebKit answers
// "normal" when the browser says nothing, so "minimized" may never come back.
// It only picks the message, so anything short of a clear answer is "no".
async function windowIsMinimized(windowId) {
    try {
        const found = await withDeadline(browser.windows.get(windowId), DIALOG_CHECK_MS);
        return Boolean(found) && found.state === "minimized";
    } catch {
        return false;
    }
}

// Injected into the tab to prove it can be reached at all, so it must not close
// over anything here. Named rather than inline so a caller reading a trace can
// tell a probe from real work.
function probeTabAccess() {
    return true;
}

// What Safari says when a decision exists and it is no. A probe that fails any
// other way (the tab closed, the page is mid-teardown) says nothing about
// access, and reading it as a refusal was how a closed tab got reported as "not
// allowed on this tab" and a slow granted page lost its stored grant.
const SAFARI_ACCESS_REFUSAL =
    /does not have access|do(?:es)? not have permission|missing host permission|cannot access|can't access|not allowed/i;

// What Safari says when a tab has no page to run in. It checks access first and
// this second, so it is never a refusal. Measured against real Safari.
const SAFARI_TAB_NOT_LOADED = /could not execute script on this tab/i;

/** tabId to the probe running for it, so concurrent callers share one. @type {Map<number, Promise<void>>} */
const tabAccessProbesInFlight = new Map();

// Cheapest call that proves the extension can actually reach this tab. It also
// raises Safari's dialog when there is no decision yet, which is wanted: the
// user cannot answer a question nobody asked.
async function ensureTabAccess(tabId) {
    if (blockedHosts === null) await requireSiteRules();
    if (blockedHosts.size) await checkAutomationTab(tabId);
    const cached = tabAccessProbes.get(tabId);
    if (cached && Date.now() - cached.at < PERMISSION_CACHE_MS) {
        if (cached.error) throw cached.error;
        return;
    }

    // A frame search asks for every frame at once, and each caller used to start
    // a probe of its own, so a page with eight frames raised eight.
    let running = tabAccessProbesInFlight.get(tabId);
    if (!running) {
        running = probeAccess(tabId).finally(() => tabAccessProbesInFlight.delete(tabId));
        tabAccessProbesInFlight.set(tabId, running);
    }
    return running;
}

async function probeAccess(tabId) {
    // Read the origin first. The probe below is what raises Safari's dialog, and
    // once that dialog is up `tabs.get` blocks on it as well, so asking
    // afterwards returns nothing and the refusal cannot name the site it is
    // about. Measured against real Safari, which is the only place this shows.
    const { origin, privateWindow } = await siteOfTab(tabId);
    if (siteBlocked(origin)) throw siteRuleError();

    let refusal = null;
    try {
        await withDeadline(
            browser.scripting.executeScript({ target: { tabId }, func: probeTabAccess }),
            PERMISSION_PROBE_TIMEOUT_MS
        );
    } catch (err) {
        if (err instanceof DeadlineExceeded) {
            // The dialog is open, or the page is hidden or busy. Nothing has
            // been decided, so nothing stored about this site changes either
            // way. Cached all the same, so the other frames of one request
            // don't each wait it out.
            refusal = await unansweredTabError(tabId, origin);
            tabAccessProbes.set(tabId, { at: Date.now(), error: refusal });
            // The "!" asks the user to allow a site. A page that is hidden or
            // busy is waiting on something else, and its error says what.
            if (refusal.code === "permission_required") markAwaitingAccess(tabId, origin);
            throw refusal;
        }
        const message = String(err && err.message);
        if (SAFARI_TAB_NOT_LOADED.test(message)) throw tabNotLoadedError();
        if (!SAFARI_ACCESS_REFUSAL.test(message)) {
            if (await tabIsGone(tabId)) throw tabClosedError(tabId, false);
            throw err;
        }
        refusal = permissionRequiredError(origin, false);
        markAwaitingAccess(tabId, origin);
    }

    // The tab can navigate while the probe is out, and the probe then ran on
    // some other origin than the one read above. What it proved cannot be
    // attributed, so it is answered for this call and neither cached nor stored.
    // Safe to ask now: with no dialog open, `tabs.get` answers.
    if (await originOfTab(tabId) !== origin) {
        if (refusal) throw refusal;
        return;
    }
    tabAccessProbes.set(tabId, { at: Date.now(), error: refusal });
    rememberOriginAccess(origin, refusal === null, privateWindow);
    if (refusal) throw refusal;
    clearAwaitingAccess(tabId);
}

/**
 * Origins known to be reachable, because a probe reached them or because a page
 * there loaded the content scripts, which Safari injects only on sites the user
 * has allowed. Neither raises Safari's dialog, which is what a tab listing
 * needs: it describes many tabs at once, and probing each would open a dialog
 * per undecided site. Anything not in here is treated as not granted.
 *
 * `permissions.contains` is no help (see the note in background-config.js), and
 * the tabs API returns a URL and title for every tab whether or not its site
 * was granted, so neither of those can tell the two apart.
 *
 * Learned by `ensureTabAccess` and from the `contentReady` message a page's top
 * frame sends when it loads, and dropped the moment a probe is refused. Kept in
 * local storage, so it survives a suspended background page and a Safari
 * restart, and bounded: insertion order is recency of confirmation, oldest
 * first, and the oldest is evicted past MAX_GRANTED_ORIGINS. A site the user
 * revokes in Safari Settings stays in here until a call to it is refused. Sites
 * learned only from a private window are kept in memory: see `privateOnlyOrigins`.
 *
 * @type {Set<string>}
 */
const grantedOrigins = new Set();
const MAX_GRANTED_ORIGINS = 500;

/**
 * The part of `grantedOrigins` learned only from tabs in a private window. They
 * count as granted like any other, but are never written to storage, because a
 * private window keeps no record of where it went. They go when the background
 * page is suspended, and the next page load or call there learns them again.
 *
 * @type {Set<string>}
 */
const privateOnlyOrigins = new Set();

/**
 * One set per read of the stored origins that is still out, each holding the
 * origins refused since that read began. The read is merged underneath what was
 * learned in the meantime, and a refusal leaves nothing in memory to win that
 * merge, so without these the stored copy of a site that had just been refused
 * brought it back.
 *
 * @type {Set<Set<string>>}
 */
const refusalsDuringLoads = new Set();

function rememberOriginAccess(origin, granted, privateWindow = false) {
    if (granted && blockedHosts?.size && siteBlocked(origin)) return;
    if (!origin) return;
    if (!granted) {
        for (const refused of refusalsDuringLoads) refused.add(origin);
        privateOnlyOrigins.delete(origin);
        if (grantedOrigins.delete(origin)) persistGrantedOrigins();
        return;
    }
    for (const refused of refusalsDuringLoads) refused.delete(origin);
    // A grant is per site, so it answers every tab waiting on that site.
    clearAwaitingOrigin(origin);
    if (privateWindow) {
        // Moving a known site to the recent end would put the private visit
        // into the order that is stored.
        if (grantedOrigins.has(origin)) return;
        privateOnlyOrigins.add(origin);
    } else if (privateOnlyOrigins.delete(origin)) {
        // Known until now only from a private window, so not yet stored.
        grantedOrigins.delete(origin);
    }
    // Re-adding moves it to the recent end. Only a change in what is stored is
    // written: a probe lands on most calls, and its order alone is not worth a
    // storage write.
    const known = grantedOrigins.delete(origin);
    grantedOrigins.add(origin);
    let evicted = false;
    while (grantedOrigins.size > MAX_GRANTED_ORIGINS) {
        const oldest = grantedOrigins.values().next().value;
        grantedOrigins.delete(oldest);
        privateOnlyOrigins.delete(oldest);
        evicted = true;
    }
    if ((!known && !privateWindow) || evicted) persistGrantedOrigins();
}

// What is kept in storage is a convenience across a suspension, so a write that
// fails (a quota, an I/O error, no storage at all) is dropped. `set` returns a
// promise, so a try/catch around the call sees none of that; the rejection has
// to be caught on the promise or it surfaces as an unhandled one.
function writeStorage(area, values) {
    try {
        const storage = browser.storage && browser.storage[area];
        if (storage) Promise.resolve(storage.set(values)).catch(() => {});
    } catch (_) { /* storage may not be available */ }
}

// `details`, when an error carries them, are for the server rather than the
// caller, such as the window a native-input refusal was about.
function failureResponse(id, error, resolvedTabId = null) {
    return {
        id,
        success: false,
        data: error && error.details ? JSON.stringify(error.details) : null,
        error: String(error.message || error),
        errorCode: typeof error.code === "string" ? error.code : "extension_error",
        retryable: error.retryable === true,
        recoveryAction: typeof error.recoveryAction === "string"
            ? error.recoveryAction
            : "inspect_error",
        resolvedTabId,
    };
}

function ensurePort(port, manual = false) {
    if (!connections.has(port)) {
        connections.set(port, {
            ws: null,
            state: "disconnected",
            attempts: 0,
            manual,
            lastConnected: 0,
            // When the socket last went away, which is a different question from
            // when it last authenticated. The cleanup below wants "how long has
            // this server been gone", and `lastConnected` cannot answer it.
            disconnectedAt: 0,
            traces: new Map(),
            leftTracesTimer: null,
        });
    }
    if (manual) {
        const conn = connections.get(port);
        conn.manual = true;
        manualPorts.add(port);
    }
    return connections.get(port);
}

/** How many connections exist only because a token file named their port. */
function discoveredPortCount() {
    let count = 0;
    for (const conn of connections.values()) {
        if (!conn.manual) count++;
    }
    return count;
}

// --- Who a connection is ---------------------------------------------
//
// Several MCP clients can share one Safari, each through a server of its own,
// and a port number says nothing about which session is behind it. So once the
// handshake is done a server says who it is: the `--name` it was started with,
// the folder it was started in, and the MCP client that introduced itself to
// it. The popup names each connection from that. It is what the server claims,
// not proof, and nothing here decides anything by it; it is only shown.

const MAX_INSTANCE_NAME_LENGTH = 64;
const MAX_INSTANCE_FOLDER_LENGTH = 1024;
const MAX_CLIENT_FIELD_LENGTH = 100;
// Swift's `CharacterSet.controlCharacters`: control and format characters,
// which covers zero-width joiners, soft hyphens and bidirectional marks as well.
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;

function shortString(value, max) {
    return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

/**
 * What a server says about itself after the handshake: its `--name` and the
 * folder it was started in. Anything else, or any field of the wrong shape, is
 * dropped, so a connection with nothing usable is named by its port.
 */
function readInstanceIdentity(value) {
    if (!value || typeof value !== "object") return null;
    return {
        name: shortString(value.name, MAX_INSTANCE_NAME_LENGTH),
        folder: shortString(value.folder, MAX_INSTANCE_FOLDER_LENGTH),
    };
}

/** The MCP client behind a server, as that client describes itself. Shown, never trusted. */
function readClientInfo(value) {
    if (!value || typeof value !== "object") return null;
    const name = shortString(value.name, MAX_CLIENT_FIELD_LENGTH);
    if (!name) return null;
    return { name, version: shortString(value.version, MAX_CLIENT_FIELD_LENGTH) };
}

function cleanInstanceName(name) {
    if (typeof name !== "string") return null;
    const trimmed = name.trim();
    if (trimmed === "" || trimmed.length > MAX_INSTANCE_NAME_LENGTH) return null;
    // Control and format characters would let a name rewrite the popup row it
    // is shown in.
    return CONTROL_OR_FORMAT.test(trimmed) ? null : trimmed;
}

function cleanInstanceFolder(folder) {
    if (typeof folder !== "string" || !folder.startsWith("/") || folder.length > MAX_INSTANCE_FOLDER_LENGTH) return null;
    if (CONTROL_OR_FORMAT.test(folder)) return null;
    const trimmed = folder.replace(/\/+$/, "");
    // A server started from `/` was started by something with no project, so the
    // folder says nothing about who it is.
    return trimmed === "" ? null : trimmed;
}

/** What the user sees a connection called: its name, its folder's last part, or its port. */
function instanceLabel(instance, port) {
    const name = cleanInstanceName(instance && instance.name);
    if (name) return name;
    const folder = cleanInstanceFolder(instance && instance.folder);
    if (folder) return folder.slice(folder.lastIndexOf("/") + 1) || folder;
    return `port ${port}`;
}

/**
 * `identify`: the MCP client behind this server, sent once the client has
 * introduced itself. A profile that connects after that is told in the
 * handshake instead.
 */
async function handleIdentify(params, serverPort) {
    const conn = connections.get(serverPort);
    if (conn) conn.client = readClientInfo(params && params.client);
    return { client: conn ? conn.client : null };
}


// --- Access the user hasn't given yet -------------------------------
//
// Safari 27.2 refuses a site the user hasn't decided on without asking: no
// dialog appears, and the only place to allow it is the MCPSafari button in the
// toolbar, which gave no sign anything was waiting. So a refusal marks its tab
// as waiting, and while any tab is waiting the button shows a "!" and its
// tooltip names the site. The mark is the button's own, shown on every tab:
// WebKit wipes a tab's badge whenever the tab navigates, and none showed at all
// in a test on Safari 27.2. Safari draws badges in its own colour and ignores
// `setBadgeBackgroundColor`, so the "!" is the signal.

/** tabId to the site a call on it was refused for, and when. @type {Map<number, {origin: string|null, at: number}>} */
const tabsAwaitingAccess = new Map();
// A request nobody has acted on in this long stops being news. Checked on the
// keepalive, about every 15 seconds, so it goes within a minute of that.
const ACCESS_WAIT_SHOWN_MS = 15 * 60 * 1000;
const ACCESS_BADGE_TEXT = "!";

function markAwaitingAccess(tabId, origin) {
    tabsAwaitingAccess.set(tabId, { origin, at: Date.now() });
    showAccessBadge();
}

function clearAwaitingAccess(tabId) {
    if (tabsAwaitingAccess.delete(tabId)) showAccessBadge();
}

function clearAwaitingOrigin(origin) {
    let changed = false;
    for (const [tabId, wait] of tabsAwaitingAccess) {
        if (wait.origin === origin) {
            tabsAwaitingAccess.delete(tabId);
            changed = true;
        }
    }
    if (changed) showAccessBadge();
}

function expireAccessWaits() {
    const now = Date.now();
    let changed = false;
    for (const [tabId, wait] of tabsAwaitingAccess) {
        if (now - wait.at >= ACCESS_WAIT_SHOWN_MS) {
            tabsAwaitingAccess.delete(tabId);
            changed = true;
        }
    }
    if (changed) showAccessBadge();
}

function showAccessBadge() {
    const waits = [...tabsAwaitingAccess.values()];
    if (waits.length === 0) {
        setAccessBadge("", "MCPSafari");
        return;
    }
    // Safari doesn't show an extension the address of a tab on a site it hasn't
    // been allowed, so the site can be unknown.
    const hosts = [...new Set(waits.filter((wait) => wait.origin).map((wait) => new URL(wait.origin).host))];
    setAccessBadge(
        ACCESS_BADGE_TEXT,
        hosts.length > 0
            ? `MCPSafari is waiting for access to ${hosts.join(", ")}. On that tab, click here to allow it.`
            : "MCPSafari is waiting for access to a site. On its tab, click here to allow it."
    );
}

// Best effort, one call at a time: Safari may lack any of these, and the badge
// only helps the user find the button.
function setAccessBadge(text, title) {
    const action = browser.action;
    if (!action) return;
    const quietly = (call) => {
        try { Promise.resolve(call()).catch(() => {}); } catch (_) { /* not supported here */ }
    };
    quietly(() => action.setBadgeText({ text }));
    quietly(() => action.setTitle({ title }));
}
