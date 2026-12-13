"use strict";

// Tab and window tools, plus the native-input handlers that foreground a tab.

// --- Tab Handlers ----------------------------------------------------

// Credentials are redacted from a URL before it leaves the extension, wherever
// the URL turns up: tab listings, captured requests, trace events, link hrefs.
// A presigned download or an OAuth callback carries its credential in the query
// or fragment, and userinfo (`https://user:pw@host`) carries one in the
// authority.
//
// A parameter name is judged by its words, not by an exact list. Spelled out as
// a list it missed `auth_token`, `csrf_token`, `oauth_verifier` and anything
// else nobody had thought of; matched as a bare substring it would take
// `design` for `sig`. The name is percent-decoded first (`%74oken` is `token`),
// split on separators and camelCase (`X-Goog-Signature`, `accessToken`), and
// redacted when any word is one of SECRET_NAME_WORDS.
//
// Names that describe a secret rather than carrying one stay readable, which is
// what the last word is for: `token_type=bearer` and `password_hint=cat` are
// the token's type and a hint, and an agent shown `[redacted]` for either
// learns nothing. `code` is only treated as an OAuth code next to `state`;
// alone it is usually a SKU or coupon.
const SECRET_NAME_WORDS = new Set([
    "token", "secret", "key", "sig", "signature",
    "password", "passwd", "pwd", "passcode", "pass",
    "auth", "authorization", "session", "sid", "jwt",
    "otp", "ticket", "verifier", "credential", "credentials",
    "assertion", "bearer",
]);
// Joined words ending in one of these are caught too, for names run together
// (`accesstoken`, `clientsecret`). Short words are left out on purpose: `key`
// would take `monkey`.
const SECRET_NAME_SUFFIXES = [
    "token", "secret", "password", "passwd", "signature", "apikey", "sessionid", "sessid", "credential", "credentials",
    "samlresponse",
];
const DESCRIPTIVE_LAST_WORDS = new Set([
    "type", "hint", "length", "expires", "expiry", "ttl", "algorithm", "alg", "format", "endpoint", "url", "uri", "count", "name", "method",
]);
// The authority's userinfo, after a scheme or none (`//user:pw@host`). A browser
// reads a backslash as a slash in the special schemes, so `https:\\user:pw@host`
// is the same address.
const USERINFO = /^((?:[a-z][a-z0-9+.-]*:)?[\\/]{2})[^\\/?#]*@/i;

// A parameter is a name and a value, set off by `?`, `&`, `#` or `;`. The same
// four characters percent-encoded (`%3F`, `%26`, `%23`, `%3B`, and `%3D` for the
// equals sign) are read as well, because a URL carried inside another's value
// is encoded, and its token is no less a token for that. Twice-encoded text is
// not decoded.
const PARAMETER_NAME_CHARS = "(?:[^=&#?;%]|%(?!3[DdFfBb]|26|23))*";

function urlNameWords(name) {
    let decoded = name;
    try {
        decoded = decodeURIComponent(name.replace(/\+/g, " "));
    } catch { /* a malformed escape is matched as written */ }
    return decoded
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

function isSecretUrlName(words) {
    if (words.length === 0) return false;
    if (DESCRIPTIVE_LAST_WORDS.has(words[words.length - 1]) && words.length > 1) return false;
    const joined = words.join("");
    return words.some((word) => SECRET_NAME_WORDS.has(word))
        || SECRET_NAME_SUFFIXES.some((suffix) => joined.endsWith(suffix));
}

function redactUrlSecrets(url) {
    if (!url) return "";
    const noUserinfo = String(url).replace(USERINFO, "$1[redacted]@");
    // The query and fragment carry parameters, and `&` is legal in a path. A
    // path carries only `;name=value` parameters, handled on their own.
    const start = noUserinfo.search(/[?#]/);
    if (start === -1) return redactPathParameters(noUserinfo);
    return redactPathParameters(noUserinfo.slice(0, start)) + redactQueryParameters(noUserinfo.slice(start));
}

// `/app;jsessionid=ABC/page`: a servlet container's session id travels as a
// parameter on a path segment, where no query parser looks.
function redactPathParameters(path) {
    return path.replace(/;([^=;/\\]*)=([^;/\\]*)/g, (whole, name) =>
        isSecretUrlName(urlNameWords(name)) ? `;${name}=[redacted]` : whole
    );
}

function redactQueryParameters(tail) {
    // A name follows `?`, `&`, `#` or `;`, so a hash-routed callback
    // (`#/cb?code=x`) is read the same as a plain query.
    const parameter = new RegExp(`([?&#;]|%3[FfBb]|%26|%23)(${PARAMETER_NAME_CHARS})(?:=|%3[Dd])`, "g");
    const hasState = [...tail.matchAll(parameter)].some((match) => {
        const words = urlNameWords(match[2]);
        return words.length === 1 && words[0] === "state";
    });
    // `state` with no value (`&state`) is still the OAuth state.
    const bareState = /(?:[?&#;]|%3[FfBb]|%26|%23)state(?=[&#;]|%26|%23|%3[Bb]|$)/i.test(tail);

    let redacted = "";
    let copied = 0;
    let match;
    while ((match = parameter.exec(tail)) !== null) {
        const words = urlNameWords(match[2]);
        const isCode = words.length === 1 && words[0] === "code" && (hasState || bareState);
        if (!isSecretUrlName(words) && !isCode) continue;
        // The value ends at the next separator. Scanning on from there, rather
        // than from the end of the name, keeps a `?token=` nested inside an
        // earlier parameter's value (`?next=/cb?token=x`) in view.
        const valueStart = parameter.lastIndex;
        const rest = tail.slice(valueStart).search(/[&#;]|%26|%23|%3[Bb]/);
        const valueEnd = rest === -1 ? tail.length : valueStart + rest;
        redacted += `${tail.slice(copied, valueStart)}[redacted]`;
        copied = valueEnd;
        parameter.lastIndex = valueEnd;
    }
    return redacted + tail.slice(copied);
}

// --- What a tab may say about itself ---------------------------------

// Safari hands the tabs API a URL and title for every tab, including those on
// sites the user never granted, which reads as browsing history. A tab whose
// site is not known to be granted still appears, so its id stays usable, but
// without the URL and title, and says why.
//
// "Known" is deliberately narrow, because the alternative to knowing is probing
// and a probe on an undecided site raises Safari's dialog: see `grantedOrigins`.
// A site is known once a page there has loaded or a call has reached it. One
// whose tabs haven't loaded since, such as tabs Safari restored without loading,
// is reported as not granted even if the user granted it. The hint says so, because after a reinstall every allowed site
// reads this way until a page there loads or a call runs there, and "not
// granted" sent agents to ask for access the user had already given.
const NOT_GRANTED_HINT =
    "URL and title withheld: MCPSafari hasn't confirmed access to this site. "
    + "A call on this tab works if the user has allowed the site, and later listings then show its URL and title. "
    + "If not, the call fails with permission_required, and the user can allow the site "
    + "from the MCPSafari button in Safari's toolbar.";

function siteIsGranted(url) {
    if (siteBlocked(url)) return false;
    // Nothing behind an about: page can be granted, and nothing in one is private.
    if (typeof url === "string" && /^about:/i.test(url)) return true;
    const origin = originOfUrl(url);
    return origin !== null && grantedOrigins.has(origin);
}

function tabAccessFields(url) {
    return siteIsGranted(url)
        ? { access: "granted" }
        : { access: "not_granted", accessHint: NOT_GRANTED_HINT };
}

/**
 * The access fields for a tab the caller has just opened on a URL they chose.
 *
 * Reported from what is known, a tab opened on a site the user allowed long ago
 * came back not granted, without its title, and agents stopped to ask for access
 * they already had (#169). The caller opened the tab to use it, so Safari is
 * asked now. On a site the user hasn't decided, that raises the question their
 * next call would, and costs up to the probe's deadline. A refusal leaves the tab
 * as it was: created, and described as not granted.
 */
async function confirmedAccessFields(tabId, url) {
    if (!siteIsGranted(url) && originOfUrl(url) !== null) {
        try {
            await ensureTabAccess(tabId);
        } catch (_) { /* not confirmed, so described as not granted */ }
    }
    return tabAccessFields(url);
}

// A URL as far as the tools may say it, wherever one is reported that is not a
// tab listing: a granted site's address with its secrets redacted, and for any
// other only its origin, which is as much as a listing says about it. Null when
// there is no origin to name (`file:`, `data:`).
function describeUrl(url) {
    if (siteBlocked(url)) return null;
    return siteIsGranted(url) ? redactUrlSecrets(url) : originOfUrl(url);
}

async function handleTabsQuery(params = {}, serverPort = undefined) {
    // One tab awaiting a permission decision is enough to hold up the whole
    // listing, and there is no probe that helps because the block belongs to no
    // single tab here. Failing with the reason beats the bridge timing out with
    // none, and this is the call every session starts with.
    let tabs;
    try {
        tabs = await withDeadline(browser.tabs.query({}), TAB_LISTING_TIMEOUT_MS);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw permissionRequiredError(null, true);
    }
    const owner = await ownerForPort(serverPort, params);
    return uniqueTabs(tabs).filter((tab) => !siteBlocked(tab.url) && !siteBlocked(tab.pendingUrl) && (!params.ownedOnly || tabOwners.get(tab.id) === owner)).map((t) => {
        const access = tabAccessFields(t.url);
        return {
            id: t.id,
            ...(access.access === "granted" && !params.managed && !t.incognito && (!tabOwners.has(t.id) || tabOwners.get(t.id) === owner)
                ? { url: redactUrlSecrets(t.url), title: t.title || "" } : {}),
            active: t.active,
            pinned: t.pinned || false,
            audible: t.audible || false,
            muted: t.mutedInfo ? t.mutedInfo.muted : false,
            status: t.status || "complete",
            windowId: t.windowId,
            index: t.index,
            ...(params.managed || t.incognito ? { access: "unknown" } : access),
            ...(tabOwners.has(t.id) ? { owned: tabOwners.get(t.id) === owner } : {}),
        };
    });
}

// How far a new window sits from the window in front, down and to the right.
// The same size at an offset leaves a strip of each window showing, and a
// window with any part showing keeps drawing its page.
const NEW_WINDOW_OFFSET = 40;
// Placement is a nicety: a lookup slower than this opens the window wherever
// Safari puts it, rather than holding the call.
const NEW_WINDOW_PLACEMENT_DEADLINE_MS = 2000;

// The position and size for a new window, offset from the window in front, or
// nothing when that window does not say where it is.
async function newWindowPlacement() {
    let front;
    try {
        front = await withDeadline(browser.windows.getLastFocused(), NEW_WINDOW_PLACEMENT_DEADLINE_MS);
    } catch {
        return {};
    }
    const bounds = ["left", "top", "width", "height"];
    if (!front || !bounds.every((key) => Number.isFinite(front[key]))) return {};
    return {
        left: front.left + NEW_WINDOW_OFFSET,
        top: front.top + NEW_WINDOW_OFFSET,
        width: front.width,
        height: front.height,
    };
}

// How many times, NEW_WINDOW_TAB_POLL_MS apart, Safari's tab list is read for
// the tab of a window it has just opened, which it can list a moment late.
const NEW_WINDOW_TAB_ATTEMPTS = 20;
const NEW_WINDOW_TAB_POLL_MS = 100;

// A new window holding one new tab, for an agent that wants a window of its own:
// a window shows one tab at a time, so agents sharing one hide each other's pages.
//
// What Safari answers `windows.create` with can't be relied on to name the
// window it made. Measured on Safari 27.2, following that answer led to one of
// the user's existing tabs, and the caller then acted on a tab it never opened.
// So the tab is found by what is new: a tab that wasn't there before the call,
// in a window that wasn't either. When that doesn't single out one tab, the
// call fails rather than return a guess.
async function createTabInNewWindow(url, owner) {
    const before = await listTabsForNewWindow();
    const knownTabs = new Set(before.map((tab) => tab.id));
    const knownWindows = new Set(before.map((tab) => tab.windowId));

    const created = await browser.windows.create({
        ...(url ? { url } : {}),
        ...(await newWindowPlacement()),
    });
    // Safari's answer narrows the search only when it names a window that is
    // actually new. Two windows opened at once by two agents are told apart by it.
    const reported = Number.isInteger(created?.id) && !knownWindows.has(created.id) ? created.id : null;
    // Safari can report the window's tab created before it lists it.
    if (reported !== null) awaitAgentWindowTab(reported, owner);

    for (let attempt = 0; attempt < NEW_WINDOW_TAB_ATTEMPTS; attempt += 1) {
        const fresh = (await listTabsForNewWindow()).filter((tab) =>
            !knownTabs.has(tab.id) && !knownWindows.has(tab.windowId)
            && (reported === null || tab.windowId === reported));
        if (fresh.length) {
            if (reported !== null) agentWindowsAwaitingTab.delete(reported);
            if (fresh.length === 1) return fresh[0];
            // Multiple new tabs in one window are also ambiguous. Do not
            // assign close rights based on tab position.
            break;
        }
        await delay(NEW_WINDOW_TAB_POLL_MS);
    }
    // The window is open whatever happens next, and its tab is recorded as an
    // agent's only when it is certainly this call's. A new tab in some other new
    // window may be the user's, opened with Command+N while this call ran, and
    // recording it would let an agent close it. So only the window Safari named,
    // when that window is new, counts as this call's, and its tab, which Safari
    // has not listed yet, is recorded when Safari reports it created. With no
    // such window nothing is recorded, and close_tab refuses the tab.
    throw new Error(
        "Safari opened a new window but didn't make clear which tab is in it, so no tab is "
        + "returned rather than a guess. Call tabs_context and look for the tab in a window of its own. "
        + "If close_tab later refuses that tab, ask the user to close the window."
    );
}

// How long a window tabs_create opened, but couldn't find the tab of, waits for
// Safari to report that tab created (`claimAgentWindowTab`).
const AGENT_WINDOW_TAB_WAIT_MS = 5000;

/** @type {Map<number, {owner: string, until: number}>} */
const agentWindowsAwaitingTab = new Map();

function awaitAgentWindowTab(windowId, owner) {
    const now = Date.now();
    for (const [id, entry] of agentWindowsAwaitingTab) {
        if (entry.until <= now) agentWindowsAwaitingTab.delete(id);
    }
    agentWindowsAwaitingTab.set(windowId, { owner, until: now + AGENT_WINDOW_TAB_WAIT_MS });
}

// Consume at most one event per window, even if the original lookup
// finishes later. A delayed event still belongs to the creating run.
function claimAgentWindowTab(tab) {
    const pending = agentWindowsAwaitingTab.get(tab.windowId);
    if (!pending) return;
    agentWindowsAwaitingTab.delete(tab.windowId);
    if (Date.now() < pending.until) recordAgentTab(tab.id, pending.owner);
}

// Deadlined like the listing tabs_context makes, for the same reason.
async function listTabsForNewWindow() {
    try {
        return await withDeadline(browser.tabs.query({}), TAB_LISTING_TIMEOUT_MS);
    } catch (err) {
        if (!(err instanceof DeadlineExceeded)) throw err;
        throw permissionRequiredError(null, true);
    }
}

// A new tab goes into the agent's own window: the window of the tab the caller
// named, else of the tab this server pinned with select_tab. Only with neither
// does it go to Safari's front window, which is often the user's or another
// agent's, and that is what pushed every agent into opening a window of its own.
async function windowForNewTab(params, serverPort) {
    if (params.tabId !== undefined) {
        try {
            return (await withDeadline(browser.tabs.get(params.tabId), PERMISSION_DEADLINE_MS)).windowId;
        } catch (err) {
            // Parked behind Safari's dialog, as `getActiveTabId` treats it.
            if (err instanceof DeadlineExceeded) throw permissionRequiredError(null, true);
            // The front window instead would put the tab exactly where the
            // caller said not to, so a tab that's gone is theirs to hear about.
            if (await tabIsGone(params.tabId)) throw tabClosedError(params.tabId, false);
            throw err;
        }
    }
    const pin = await currentPin(serverPort);
    if (!pin) return undefined;
    return windowForNewTab({ tabId: pin.tabId }, serverPort);
}

// Two spellings of one address are the same page: Safari reports a tab opened
// on `https://example.com` as being on `https://example.com/`.
function sameAddress(a, b) {
    try {
        return new URL(a).href === new URL(b).href;
    } catch {
        return a === b;
    }
}

// A device fixture can only size a window created for this exact
// managed tab and run. Never reconstruct permission from a tab ID alone.
const qaWindows = new Map();

async function handleTabsCreate(params, serverPort) {
    if (params.background && params.newWindow) throw new Error("background requires an existing window");
    const owner = await ownerForPort(serverPort, params);
    let created;
    if (params.newWindow === true) {
        created = await createTabInNewWindow(params.url, owner);
    } else {
        const opts = {};
        if (params.background === true) opts.active = false;
        if (params.url) opts.url = params.url;
        const windowId = await windowForNewTab(params, serverPort);
        if (windowId !== undefined) opts.windowId = windowId;
        created = await browser.tabs.create(opts);
    }
    // Recorded before the load, so a tab whose load fails, or a call that
    // fails after this, still leaves the agent able to close what it opened.
    recordAgentTab(created.id, owner);
    if (params.ownedOnly && params.newWindow === true && Number.isInteger(created.windowId)) {
        qaWindows.set(created.id, { owner, windowId: created.windowId, sized: false });
    }
    // A URL is waited for the way `navigate`'s goto waits for one. Safari creates
    // the tab before it gives the tab its URL and refuses access to a tab with
    // none, so a call made straight after this answered was told MCPSafari is not
    // allowed, on a site the user had granted. A tab closed while it loads is
    // described as created, and the next call on it reports `tab_closed`.
    const tab = params.url
        ? await waitForTabLoad(created.id, created).catch(() => created)
        : created;
    const url = tab.url || params.url;
    const withhold = params.managed || tab.incognito || params.background || siteBlocked(url);
    const access = withhold ? { access: "unknown" }
        : params.url ? await confirmedAccessFields(tab.id, url) : tabAccessFields(url);
    // An address the caller asked for is theirs to be told back. One the browser
    // chose, the homepage of a tab opened with none, is described like any other
    // tab's. The title is the page's own either way.
    const reported = params.url ? redactUrlSecrets(params.url) : withhold ? null : describeUrl(tab.url);
    // The title and access are the page the load ended on, which after a
    // redirect (a login wall, single sign-on, an upgrade to https) is not the
    // one asked for, so where it ended is said too, as any landing page is.
    const movedTo = !withhold && params.url && tab.url && !sameAddress(tab.url, params.url) ? describeUrl(tab.url) : null;
    return {
        id: tab.id,
        ...(reported ? { url: reported } : {}),
        ...(movedTo ? { navigatedTo: movedTo } : {}),
        ...(access.access === "granted" ? { title: tab.title || "" } : {}),
        ...access,
        // Said only when it happened, so a server can tell an extension that
        // opened a window from an older one that ignored the request.
        ...(params.newWindow === true ? { newWindow: true } : {}),
        ...(params.background === true ? { background: created.active === false && tab.active === false } : {}),
    };
}

// A tab no agent opened is left open (see `agentTabs`), and the user is the one
// to ask, since only they know whether anything in it matters.
function tabNotOwnedError() {
    const error = new Error(
        "This tab wasn't opened with tabs_create, so it was left open: it may be one of the user's, "
        + "holding something they haven't saved. close_tab closes only tabs opened with tabs_create. "
        + "Ask the user to close this one if it should go."
    );
    error.code = "tab_not_owned";
    error.retryable = false;
    error.recoveryAction = "ask_user";
    return error;
}

async function handleTabsClose(params, serverPort) {
    if (!agentTabs.has(params.tabId)) {
        // An agent's tab the user has closed is no longer in the record either,
        // and calling it theirs would be wrong as well as no help.
        if (await tabIsGone(params.tabId)) throw tabClosedError(params.tabId, false);
        throw tabNotOwnedError();
    }
    if (params.requireHidden) {
        const tab = await withDeadline(browser.tabs.get(params.tabId), PERMISSION_DEADLINE_MS);
        if (tab?.active !== false || tab.incognito) throw passiveReadUnavailable();
    }
    await browser.tabs.remove(params.tabId);
    forgetAgentTab(params.tabId);
    // A closed selection must never silently become the user's front tab.
    return `Closed tab ${params.tabId}`;
}

// Selecting a tab is bookkeeping: it remembers which tab later calls mean, and
// optionally brings it forward. Neither reads the page, so neither needs access
// to it, and requiring it made the pin impossible on exactly the tab a caller
// most needs to pin, the one the user has yet to grant. The first call that does
// touch the page is gated as usual and reports `permission_required`.
//
// Nothing here probes, so nothing here raises Safari's dialog. The tab is looked
// up under a deadline for its window and to confirm it exists; a lookup that is
// parked on a dialog for some other tab does not stop the pin, which is only an
// id, but then there is no window to bring forward and no URL to describe.
async function handleSelectTab(params, serverPort) {
    if (blockedHosts?.size) await checkAutomationTab(params.tabId);
    if (params.release && tabOwners.get(params.tabId) !== await ownerForPort(serverPort, params)) throw ownershipFailure();
    const tabId = params.tabId;
    let tab = null;
    try {
        tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS);
    } catch (err) {
        // A tab that does not exist is the caller's mistake and must not be pinned.
        if (!(err instanceof DeadlineExceeded)) throw err;
    }

    // Competing clients may both have found an unleased tab before the
    // lookup. Compare and claim without yielding, before moving focus.
    if (params.backgroundOnly && !tab) throw passiveReadUnavailable();
    const run = await serverRunFingerprint(serverPort);
    const owner = workspaceOwners.get(params) ?? run ?? "port-" + serverPort;
    if (tabOwners.has(tabId) && tabOwners.get(tabId) !== owner) throw ownershipFailure();
    const popup = params.verifiedOpener !== undefined;
    if (popup && (!tab || tab.incognito || tab.openerTabId !== params.verifiedOpener ||
        tabOwners.has(tabId) || !popupMatchesURL(tab, params.popupUrlContains))) throw ownershipFailure();
    const claiming = params.adopt && params.adoptedOnly && !tabOwners.has(tabId);
    if (claiming) {
        if (!tab) throw ownershipFailure();
        tabOwners.set(tabId, owner);
        persistAgentTabs();
    }
    if (tab && params.bringToFront !== false) {
        try {
            await withDeadline(browser.tabs.update(tabId, { active: true }), PERMISSION_DEADLINE_MS);
            await withDeadline(browser.windows.update(tab.windowId, { focused: true }), PERMISSION_DEADLINE_MS);
        } catch (err) {
            if (!(err instanceof DeadlineExceeded)) {
                if (claiming && tabOwners.get(tabId) === owner) forgetAgentTab(tabId);
                throw err;
            }
        }
    }

    pinnedTabs.set(serverPort, { tabId, run });
    persistPinnedTabs();

    if (params.release) forgetAgentTab(tabId);
    const access = params.managed || tab?.incognito ? { access: "unknown" } : tabAccessFields(tab && tab.url);
    return {
        id: tabId,
        ...(access.access === "granted" ? { url: redactUrlSecrets(tab.url), title: tab.title || "" } : {}),
        selected: true,
        ...(popup ? { openerVerified: true } : {}),
        ...(params.release ? { released: true } : {}),
        ...access,
    };
}

// Safari's own pinned tabs (the ones fixed at the left of the tab bar, nothing to
// do with a server's `select_tab` pin) belong to every window of a profile, and
// Safari lists each one once per window, with the same id, the id of one window,
// and that window's active flag in every copy. So a pinned tab one window is showing also comes back as
// active from an active-tab query for any other window, ahead of the tab that
// window is showing. A window shows one tab, so an unpinned active tab is that
// one, and a pinned tab only when there is none.
function windowShowingTab(activeTabs) {
    return activeTabs.find((tab) => !tab.pinned) ?? activeTabs[0];
}

// The same copies in a full listing, which showed one tab several times over.
function uniqueTabs(tabs) {
    const seen = new Set();
    return tabs.filter((tab) => !seen.has(tab.id) && seen.add(tab.id));
}

// Activating a tab does not mean it is still the one showing a moment later:
// the user can click another, and a capture or a native keystroke then reaches
// the wrong page. So the claim is checked against the window, which is the only
// thing that knows, right where the result is about to be relied on.
async function assertTabShowing(tabId, windowId, purpose) {
    const showing = await withPermissionDeadline(
        browser.tabs.query({ active: true, windowId }),
        tabId
    );
    if (windowShowingTab(showing)?.id === tabId) return;
    const error = new Error(
        `The tab is no longer the one showing in its window (another tab was activated), so ${purpose} `
        + "would have reached the wrong page. Retry the call."
    );
    error.code = "tab_not_showing";
    error.retryable = true;
    error.recoveryAction = "retry";
    throw error;
}

async function focusTabForNativeInput(tabIdParam) {
    const tabId = tabIdParam;
    // Native input needs the page anyway, and this ran before any gating, so a
    // blocked tab spent the whole bridge timeout here and then blamed the bridge.
    await ensureTabAccess(tabId);
    const tab = await browser.tabs.get(tabId);
    await browser.tabs.update(tabId, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    await delay(100);
    await assertTabShowing(tabId, tab.windowId, "native input");
    return tabId;
}

// Native input works in screen coordinates, and captureVisibleTab captures the
// top-level viewport. A subframe measures elements in its own viewport and
// cannot reach a cross-origin parent's offset, so a subframe target would
// produce a confidently wrong click or crop. Refusing beats guessing.
const NATIVE_INPUT_TOP_FRAME_ONLY =
    "A native click, hover or drag reaches the top frame only, and this element is inside an iframe. " +
    "Omit native to use the synthetic path, which works in every frame.";

const SCREENSHOT_TOP_FRAME_ONLY =
    "Screenshot crops the top-level viewport, and this element is inside an iframe, " +
    "so its position does not map onto the captured image. Capture without uid or selector.";

// Every uid the call names counts, a drag's `toUid` as well. Native input asks
// the top frame alone, so a drag that named an iframe only by its far end went
// there and failed as `stale_uid`, a uid the top frame never minted. Ends in two
// frames get the refusal a synthetic drag between them does.
function requireTopFrameTarget(params, reason = NATIVE_INPUT_TOP_FRAME_ONLY) {
    const frame = frameOfTarget(params);
    if (frame) {
        const error = new Error(reason);
        error.code = "invalid_input";
        error.recoveryAction = "fix_input";
        throw error;
    }
}

// When the page refuses native input because Safari's own controls hold the
// keyboard, the server can move it into the page through Accessibility, but
// only once it has confirmed that the window in front is this tab's. The
// refusal carries what it confirms against: the window's frame, the tab's
// title, which Safari shows as the window's, and a digest of the tab's address
// without its fragment, so a secret in the address never crosses the bridge.
// An older server ignores them.
async function sha256Hex(text) {
    const digest = await crypto.subtle.digest("SHA-256", utf8(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// What the server needs to find the tab's window through Accessibility: its
// size, and the title and address of the tab showing in it.
async function nativeTargetFor(tabId) {
    const tab = await browser.tabs.get(tabId);
    const win = await browser.windows.get(tab.windowId);
    return {
        left: win.left,
        top: win.top,
        width: win.width,
        height: win.height,
        title: tab.title || "",
        urlDigest: tab.url ? await sha256Hex(tab.url.split("#")[0]) : "",
    };
}

async function withNativeTarget(tabId, prepare) {
    try {
        return await prepare();
    } catch (err) {
        if (err && err.code === "native_input_focus_failed") {
            try {
                err.details = { nativeTarget: await nativeTargetFor(tabId) };
            } catch (_) { /* the refusal stands as it was */ }
        }
        throw err;
    }
}

// Typing needs no position, only the keyboard on the field, so unlike the
// pointer it reaches a field in any frame.
async function handleNativeTypeText(params) {
    const tabId = await focusTabForNativeInput(params.tabId);
    await withNativeTarget(tabId, () => prepareNativeTyping(tabId, params));
    return "Safari is ready for native input";
}

async function handleNativePressKey(params) {
    requireTopFrameTarget(params);
    const tabId = await focusTabForNativeInput(params.tabId);
    await withNativeTarget(tabId, () => sendToContentScript(tabId, {
        action: "prepare_native_key",
        params,
    }));
    return "Safari is ready for native input";
}

// The points come with the window they're in, which the server finds through
// Accessibility to place them on screen and to check that nothing else is on
// top of them. Without it the server can only use the points' own guess.
async function handleNativePointer(params) {
    requireTopFrameTarget(params);
    const tabId = await focusTabForNativeInput(params.tabId);
    const points = await withNativeTarget(tabId, () => sendToContentScript(tabId, {
        action: "native_pointer_points",
        params,
    }));
    let nativeTarget = null;
    try {
        nativeTarget = await nativeTargetFor(tabId);
    } catch (_) { /* the server falls back to the points' own guess */ }
    return { ...points, nativeTarget };
}

// Accessibility can address a selected page without activating Safari.
// Only use an installed listener. Never request access, select a tab or
// focus a window while preparing a direct Accessibility action.
async function prepareAXControl(params, editing = false) {
    const unavailable = () => Object.assign(new Error("Could not verify the selected control."), {
        code: editing ? "native_edit_unavailable" : "native_press_unavailable",
        retryable: false, recoveryAction: "take_snapshot",
    });
    const { valueDigest, targetLength, multiline, axSelectionStart, axSelectionEnd } = params;
    const selection = axSelectionStart !== undefined || axSelectionEnd !== undefined;
    if (selection && (!editing || !Number.isInteger(axSelectionStart) || !Number.isInteger(axSelectionEnd) ||
        axSelectionStart < 0 || axSelectionStart > axSelectionEnd || axSelectionEnd > 1000)) throw unavailable();
    if (editing && (params.axSetValue !== true || params.clearFirst !== true || !/^[0-9a-f]{64}$/.test(valueDigest) ||
        !Number.isInteger(targetLength) || targetLength < 0 || targetLength > 1000 ||
        typeof multiline !== "boolean" || params.text != null || params.axExpectedValue != null || params.submitKey != null)) {
        throw unavailable();
    }
    const byPoint = params.x !== undefined || params.y !== undefined;
    const bySelector = params.selector !== undefined;
    let target;
    if (bySelector) {
        if (editing || byPoint || params.uid !== undefined || typeof params.selector !== "string" ||
            !params.selector.trim() || params.selector.length > 1024) throw unavailable();
        target = { selector: params.selector };
    } else if (byPoint) {
        if (editing || params.uid !== undefined || !Number.isFinite(params.x) || !Number.isFinite(params.y) ||
            params.x < 0 || params.y < 0) throw unavailable();
        target = { x: params.x, y: params.y };
    } else {
        if (frameOfUid(params.uid) !== 0) throw unavailable();
        target = { uid: params.uid };
    }
    if (params.native !== true || (!editing && params.axPress !== true) ||
        params.force || params.doubleClick || params.contextClick || params.permittedOrigins ||
        params.backgroundOnly || params.requireHidden || params.ownedOnly || params.adoptedOnly || params.managed) {
        throw unavailable();
    }
    const { tabId } = params;
    const tab = await browser.tabs.get(tabId);
    if (!siteIsGranted(tab.url)) throw permissionRequiredError(originOfUrl(tab.url), false);
    if (tab.id !== tabId || tab.active !== true || tab.incognito !== false || !tab.title ||
        !/^https?:/.test(tab.url) || (editing && !/^https:/.test(tab.url))) {
        throw unavailable();
    }
    const win = await browser.windows.get(tab.windowId);
    if (win.id !== tab.windowId || win.state === "minimized") throw unavailable();
    const measure = () => withDeadline(browser.tabs.sendMessage(tabId, {
        action: editing ? "measure_ax_text" : "measure_ax_button", frameId: 0,
        params: { ...target,
            permittedOrigins: [originOfUrl(tab.url)],
            ...(editing ? { valueDigest, targetLength, multiline } : {}),
            ...(selection ? { axSelectionStart, axSelectionEnd } : {}) },
    }, { frameId: 0 }), 1000);
    const reply = await measure();
    if (reply?.error || reply?.data?.href !== tab.url) throw unavailable();
    const { id, label, kind, token, destination, x, y, width, height, pageWidth } = reply.data;
    if (label !== undefined ? (id !== undefined || typeof label !== "string" || !label || label.length > 256 || label.trim() !== label)
        : typeof id !== "string" || !id || id.length > 256) throw unavailable();
    if (editing ? (!["text", "search", "textarea"].includes(kind) || typeof token !== "string" || token.length !== 36)
        : !["button", "checkbox", "radio", "link"].includes(kind)) throw unavailable();
    if (kind === "link") {
        if (typeof destination !== "string" || destination.length > 4096 || !destination.startsWith("https://")) throw unavailable();
        const link = new URL(destination);
        if (link.origin !== originOfUrl(tab.url) || link.username || link.password || link.href !== destination) throw unavailable();
    }
    const peers = await browser.tabs.query({ windowId: tab.windowId });
    const matching = peers.filter((peer) => peer.url === tab.url);
    if (matching.length !== 1 || matching[0].id !== tabId || matching[0].active !== true ||
        matching[0].windowId !== tab.windowId || matching[0].incognito !== false || matching[0].title !== tab.title) throw unavailable();
    if (byPoint || bySelector || label) {
        // A replacement can reuse a DOM id, URL and bounding box. Recheck
        // the isolated element token after awaiting the sibling-tab query.
        const point = reply.data.point;
        if (typeof token !== "string" || token.length !== 36 ||
            (byPoint && (point?.x !== params.x || point?.y !== params.y ||
                !Number.isFinite(point.scrollX) || !Number.isFinite(point.scrollY)))) throw unavailable();
        const again = await measure();
        if (again?.error || !again?.data ||
            ["href", "id", "label", "kind", "destination", "token", "x", "y", "width", "height", "pageWidth"]
                .some(key => again.data[key] !== reply.data[key]) ||
            (byPoint && ["x", "y", "scrollX", "scrollY"].some(key => again.data.point?.[key] !== point[key]))) throw unavailable();
    }
    return {
        x, y, width, height, pageWidth, kind, ...(editing ? { token } : {}),
        ...(byPoint ? { point: reply.data.point } : {}),
        ...(kind === "link" ? { destinationDigest: await sha256Hex(destination) } : {}),
        ...(label ? { labelDigest: await sha256Hex(label) } : { idDigest: await sha256Hex(id) }),
        addressDigest: await sha256Hex(tab.url),
        nativeTarget: { left: win.left, top: win.top, width: win.width, height: win.height,
            title: tab.title, urlDigest: await sha256Hex(tab.url.split("#")[0]) },
    };
}

// Object keys are strings, so ports come back as text and are turned into
// numbers again on restore.
function persistPinnedTabs() {
    writeStorage("session", { pinnedTabs: Object.fromEntries(pinnedTabs) });
}

function recordAgentTab(tabId, owner) {
    if (!Number.isInteger(tabId) || !owner || tabOwners.has(tabId)) return;
    agentTabs.add(tabId);
    tabOwners.set(tabId, owner);
    persistAgentTabs();
}

function forgetAgentTab(tabId) {
    qaWindows.delete(tabId);
    const leased = tabOwners.delete(tabId);
    if (agentTabs.delete(tabId) || leased) persistAgentTabs();
}

function persistAgentTabs() {
    writeStorage("session", { agentTabs: [...agentTabs], tabOwners: Object.fromEntries(tabOwners) });
}

// True only while a read that outran its deadline is still in flight. Writing
// then would replace the stored set with the part loaded so far.
let grantedOriginsReadPending = false;

function persistGrantedOrigins() {
    if (grantedOriginsReadPending) return;
    writeStorage("local", { grantedOrigins: [...grantedOrigins].filter((origin) => !privateOnlyOrigins.has(origin)) });
}

// Runs before the bridge connects, so it is ahead of the first `tabs_query`
// unless storage is slow. Storage gets the same short deadline as a probe; past
// it startup goes on with what is loaded, the rest of the stored origins read
// as not granted, and the read is merged in whenever it does arrive. The stored
// ones go first in the merge: they are older than anything learned meanwhile.
async function loadGrantedOrigins() {
    const refused = new Set();
    refusalsDuringLoads.add(refused);
    const read = (async () => {
        try {
            if (!browser.storage || !browser.storage.local) return;
            const data = await browser.storage.local.get("grantedOrigins");
            if (!Array.isArray(data.grantedOrigins)) return;
            // What was refused while this was out stays refused, and the stored
            // copy is rewritten without it so a restart does not bring it back.
            const stored = data.grantedOrigins.filter((origin) => typeof origin === "string");
            const live = stored.filter((origin) => !refused.has(origin));
            // A site stored before was learned outside a private window, even
            // if a private window reached it first since this read began.
            for (const origin of live) privateOnlyOrigins.delete(origin);
            const merged = new Set([...live, ...grantedOrigins]);
            grantedOrigins.clear();
            for (const origin of [...merged].slice(-MAX_GRANTED_ORIGINS)) grantedOrigins.add(origin);
            if (live.length < stored.length) persistGrantedOrigins();
        } catch (_) { /* ignore */ } finally {
            refusalsDuringLoads.delete(refused);
        }
    })();
    try {
        await withDeadline(read, PERMISSION_PROBE_TIMEOUT_MS);
    } catch (_) {
        // DeadlineExceeded: the read carries on and merges when it lands, and
        // what was learned in the meantime is written back then.
        grantedOriginsReadPending = true;
        read.then(() => {
            grantedOriginsReadPending = false;
            persistGrantedOrigins();
        });
    }
}

async function restoreSessionState() {
    // Restore manually added ports (persists across Safari restarts)
    try {
        if (browser.storage && browser.storage.local) {
            const data = await browser.storage.local.get("manualPorts");
            if (data.manualPorts && Array.isArray(data.manualPorts)) {
                for (const port of data.manualPorts) {
                    ensurePort(port, true);
                }
            }
        }
    } catch (_) { /* ignore */ }

    // Validate lazily on first use. Keep closed selections across worker
    // restarts and avoid serial tab lookups during bridge discovery.
    try {
        if (browser.storage && browser.storage.session) {
            const data = await browser.storage.session.get("pinnedTabs");
            const stored = data.pinnedTabs && typeof data.pinnedTabs === "object" ? data.pinnedTabs : {};
            let dropped = false;
            for (const [key, pin] of Object.entries(stored)) {
                const port = Number(key);
                try {
                    const tabId = pin && pin.tabId;
                    const run = pin && pin.run;
                    if (!Number.isInteger(port) || !Number.isInteger(tabId)) throw new Error("not a pin");
                    if (run !== null && typeof run !== "string") throw new Error("not a pin");
                    pinnedTabs.set(port, { tabId, run });
                } catch {
                    dropped = true;
                }
            }
            if (dropped) persistPinnedTabs();
        }
    } catch (_) { /* ignore */ }

    // Restore the tabs agents opened, session-only like the pins: a tab's id
    // lasts one browser session, and after a restart a kept one could name one
    // of the user's tabs. One that closed while this page was suspended is
    // dropped. A listing that doesn't answer in time drops nothing, as a pin's
    // lookup doesn't.
    try {
        if (browser.storage && browser.storage.session) {
            const data = await browser.storage.session.get("agentTabs");
            const stored = Array.isArray(data.agentTabs) ? data.agentTabs : [];
            const owners = (await browser.storage.session.get("tabOwners")).tabOwners ?? {};
            let open = null;
            if (stored.length > 0 || Object.keys(owners).length) {
                try {
                    const tabs = await withDeadline(browser.tabs.query({}), PERMISSION_PROBE_TIMEOUT_MS);
                    open = new Set(tabs.map((tab) => tab.id));
                } catch (_) { /* kept as stored */ }
            }
            for (const [key, owner] of Object.entries(owners)) {
                const tabId = Number(key);
                if (Number.isSafeInteger(tabId) && String(tabId) === key && typeof owner === "string" && owner.length && (open === null || open.has(tabId))) {
                    tabOwners.set(tabId, owner);
                }
            }
            // Older sessions knew that an agent opened a tab, but cannot
            // identify which one. Never restore close rights for those tabs.
            const kept = stored.filter((tabId) => tabOwners.has(tabId));
            for (const tabId of kept) agentTabs.add(tabId);
            if (kept.length < stored.length || tabOwners.size < Object.keys(owners).length) persistAgentTabs();
        }
    } catch (_) { /* ignore */ }

    // Sites found reachable on an earlier run. Without them every restart, and
    // every suspension of the background page, would describe each tab as not
    // granted until a call had touched its site again.
    await loadGrantedOrigins();

    // No ports are created here beyond the ones added by hand. The others come
    // from `ensurePortsForKnownTokens`, one for each token a server has written.
}

