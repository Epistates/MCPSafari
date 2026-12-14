import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// Safari returns a URL and title for every tab, granted site or not. These pin
// down what the extension says about a tab, given what it has learned about the
// site: reached (granted), refused, or never touched (unknown).
const TABS = [
    { id: 1, windowId: 1, index: 0, active: true, pinned: true, url: "https://granted.example/inbox?token=abc123", title: "Inbox (3)" },
    { id: 2, windowId: 1, index: 1, active: false, url: "https://untouched.example/account", title: "Your account" },
    { id: 3, windowId: 2, index: 0, active: true, url: "https://refused.example/", title: "Refused site" },
    { id: 4, windowId: 2, index: 1, active: false, url: "about:blank", title: "" },
    { id: 5, windowId: 2, index: 2, active: false, title: "Restored, not loaded" },
    { id: 6, windowId: 2, index: 3, active: false, url: "file:///Users/someone/secret.txt", title: "secret.txt" },
    { id: 7, windowId: 3, index: 0, active: true, incognito: true, url: "https://private.example/notes", title: "Private notes" },
    { id: 8, windowId: 3, index: 1, active: false, incognito: true, url: "https://granted.example/later", title: "Later" },
];

// `stored` is the browser's local storage, which outlives the harness: hand one
// harness's to the next to simulate a restart. `slowStorage` makes the first
// read of it hang until `releaseStorage()`.
function loadBackground({ stored = {}, slowStorage = false } = {}) {
    const calls = { scripting: 0, permissionsContains: 0 };
    const timers = [];
    const messageListeners = [];
    let releaseStorage = () => {};
    const storageGate = slowStorage ? new Promise((resolve) => { releaseStorage = resolve; }) : null;
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        permissions: {
            // Answers yes for everything, as Safari does for an origin the
            // manifest asks for: it says nothing about a grant.
            contains: async () => { calls.permissionsContains += 1; return true; },
        },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            getURL: (path = "") => `safari-web-extension://test/${path}`,
            onMessage: { addListener: (fn) => messageListeners.push(fn) },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: {
            executeScript: async ({ target }) => {
                calls.scripting += 1;
                const tab = TABS.find((candidate) => candidate.id === target.tabId);
                if (tab && tab.url && new URL(tab.url).origin === "https://refused.example") {
                    throw new Error("This extension does not have access to this tab");
                }
                return [{ result: true }];
            },
        },
        storage: {
            local: {
                get: async (key) => {
                    if (storageGate && key === "grantedOrigins") await storageGate;
                    return key in stored ? { [key]: stored[key] } : {};
                },
                set: (values) => { Object.assign(stored, JSON.parse(JSON.stringify(values))); },
            },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            query: async () => TABS,
            get: async (id) => TABS.find((tab) => tab.id === id),
            create: async ({ url }) => ({ id: 9, url, title: "Opened page" }),
            update: async () => {},
            reload: async () => {},
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
        windows: { update: async () => {} },
    };

    const context = vm.createContext({
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        Error,
        Promise,
        URL,
        setTimeout: (callback) => timers.push(callback) - 1,
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);

    return {
        calls,
        stored,
        releaseStorage,
        fireTimers: () => { while (timers.length) timers.shift()(); },
        sendMessage: (message, sender) => {
            for (const fn of messageListeners) fn(message, sender, () => {});
        },
        evaluate: (expression) => vm.runInContext(expression, context),
    };
}

async function listing(harness) {
    const tabs = await harness.evaluate("handleTabsQuery()");
    return new Map(tabs.map((tab) => [tab.id, { ...tab }]));
}

test("a tab on a reached site is described in full, with its secrets still redacted", async () => {
    const harness = loadBackground();
    await harness.evaluate("ensureTabAccess(1)");

    const tabs = await listing(harness);

    assert.deepEqual(tabs.get(1), {
        id: 1,
        url: "https://granted.example/inbox?token=[redacted]",
        title: "Inbox (3)",
        active: true,
        pinned: true,
        audible: false,
        muted: false,
        status: "complete",
        windowId: 1,
        index: 0,
        access: "granted",
    });
});

test("a tab on a site nothing has reached keeps its entry but loses its URL and title", async () => {
    const harness = loadBackground();
    await harness.evaluate("ensureTabAccess(1)");

    const tab = (await listing(harness)).get(2);

    // The handle, window, position and state stay, so the tab is still usable.
    assert.equal(tab.id, 2);
    assert.equal(tab.windowId, 1);
    assert.equal(tab.index, 1);
    assert.equal(tab.active, false);
    assert.equal(tab.status, "complete");
    assert.equal("url" in tab, false);
    assert.equal("title" in tab, false);
    assert.equal(tab.access, "not_granted");
    assert.match(tab.accessHint, /MCPSafari button in Safari's toolbar/);
    assert.doesNotMatch(JSON.stringify(tab), /untouched\.example|Your account/);
});

test("a site that refused access is not described either, and a refusal revokes what was learned", async () => {
    const harness = loadBackground();
    await assert.rejects(harness.evaluate("ensureTabAccess(3)"), (error) => error.code === "permission_required");

    const tab = (await listing(harness)).get(3);
    assert.equal(tab.access, "not_granted");
    assert.equal("url" in tab || "title" in tab, false);

    // Reached once, then no longer: the earlier answer must not outlive it.
    const revoked = loadBackground();
    revoked.evaluate("grantedOrigins.add('https://refused.example')");
    assert.equal((await listing(revoked)).get(3).access, "granted");
    revoked.evaluate("tabAccessProbes.clear()");
    await assert.rejects(revoked.evaluate("ensureTabAccess(3)"));
    assert.equal((await listing(revoked)).get(3).access, "not_granted");
});

test("tabs with no origin to grant are not mistaken for granted ones", async () => {
    const harness = loadBackground();

    const tabs = await listing(harness);

    // A blank page has nothing to protect and nothing to grant.
    assert.equal(tabs.get(4).url, "about:blank");
    assert.equal(tabs.get(4).access, "granted");
    // A file URL names the user's filesystem, and an unloaded tab has no URL.
    assert.equal(tabs.get(5).access, "not_granted");
    assert.equal(tabs.get(6).access, "not_granted");
    assert.equal("url" in tabs.get(6), false);
});

test("listing tabs never probes a site, so it cannot raise a dialog", async () => {
    const harness = loadBackground();

    await listing(harness);

    assert.equal(harness.calls.scripting, 0);
});

test("permissions.contains is not taken as a grant", async () => {
    const harness = loadBackground();

    const tabs = await listing(harness);

    // It answers true for every site here, as it does on Safari for an origin the
    // manifest merely requests. Believing it would withhold nothing.
    assert.equal(tabs.get(2).access, "not_granted");
    assert.equal(harness.calls.permissionsContains, 0);
});

test("what was learned survives a restart", async () => {
    const first = loadBackground();
    await first.evaluate("ensureTabAccess(1)");
    assert.deepEqual([...first.stored.grantedOrigins], ["https://granted.example"]);

    // A new background page over the same local storage, which is what a Safari
    // restart is. Nothing has touched the site in this run.
    const restarted = loadBackground({ stored: first.stored });
    assert.equal((await listing(restarted)).get(1).access, "not_granted", "before startup has loaded it");
    await restarted.evaluate("restoreSessionState()");

    const tabs = await listing(restarted);
    assert.equal(tabs.get(1).access, "granted");
    assert.equal(tabs.get(1).title, "Inbox (3)");
    assert.equal(restarted.calls.scripting, 0, "and nothing was probed to find out");
});

test("a refusal removes the origin from storage as well as from memory", async () => {
    const first = loadBackground();
    first.evaluate("grantedOrigins.add('https://refused.example'); grantedOrigins.add('https://granted.example')");
    await first.evaluate("ensureTabAccess(1)");
    await assert.rejects(first.evaluate("ensureTabAccess(3)"));

    assert.deepEqual([...first.stored.grantedOrigins], ["https://granted.example"]);

    const restarted = loadBackground({ stored: first.stored });
    await restarted.evaluate("restoreSessionState()");
    assert.equal((await listing(restarted)).get(3).access, "not_granted");
});

test("the remembered set is capped and evicts the origin confirmed longest ago", async () => {
    const harness = loadBackground();
    const cap = harness.evaluate("MAX_GRANTED_ORIGINS");
    assert.equal(cap, 500);

    harness.evaluate(`for (let i = 0; i < ${cap}; i += 1) rememberOriginAccess("https://site" + i + ".example", true)`);
    assert.equal(harness.evaluate("grantedOrigins.size"), cap);
    // Confirming site0 again makes it the most recent, so site1 is now the oldest.
    harness.evaluate('rememberOriginAccess("https://site0.example", true)');
    harness.evaluate('rememberOriginAccess("https://one-more.example", true)');

    assert.equal(harness.evaluate("grantedOrigins.size"), cap);
    assert.equal(harness.evaluate('grantedOrigins.has("https://site1.example")'), false);
    assert.equal(harness.evaluate('grantedOrigins.has("https://site0.example")'), true);
    assert.equal(harness.evaluate('grantedOrigins.has("https://one-more.example")'), true);
    assert.equal(harness.stored.grantedOrigins.length, cap);
    assert.equal(harness.stored.grantedOrigins.some((origin) => origin === "https://site1.example"), false);
});

test("a stored set larger than the cap is trimmed on load, keeping the most recent", async () => {
    const stored = { grantedOrigins: Array.from({ length: 700 }, (_, i) => `https://site${i}.example`) };
    const harness = loadBackground({ stored });

    await harness.evaluate("restoreSessionState()");

    assert.equal(harness.evaluate("grantedOrigins.size"), 500);
    assert.equal(harness.evaluate('grantedOrigins.has("https://site699.example")'), true);
    assert.equal(harness.evaluate('grantedOrigins.has("https://site199.example")'), false);
});

const ticks = async (count = 6) => {
    for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test("a refusal seen while storage was still being read is not undone when it lands", async () => {
    // The stored set still names a site that has since been refused. The read
    // is merged under what was learned meanwhile, and used to bring it back.
    const stored = { grantedOrigins: ["https://granted.example", "https://refused.example"] };
    const harness = loadBackground({ stored, slowStorage: true });
    await ticks();

    harness.evaluate('rememberOriginAccess("https://refused.example", false)');
    harness.releaseStorage();
    await ticks();

    assert.equal(harness.evaluate('grantedOrigins.has("https://granted.example")'), true);
    assert.equal(harness.evaluate('grantedOrigins.has("https://refused.example")'), false, "the refusal was undone");
    assert.deepEqual([...harness.stored.grantedOrigins], ["https://granted.example"], "and it came back after a restart");
});

test("a site refused and then granted again while storage was being read stays granted", async () => {
    const stored = { grantedOrigins: ["https://flapping.example"] };
    const harness = loadBackground({ stored, slowStorage: true });
    await ticks();

    harness.evaluate('rememberOriginAccess("https://flapping.example", false)');
    harness.evaluate('rememberOriginAccess("https://flapping.example", true)');
    harness.releaseStorage();
    await ticks();

    assert.equal(harness.evaluate('grantedOrigins.has("https://flapping.example")'), true);
});

test("slow storage does not hold startup: tabs read as not granted until it lands, then nothing is lost", async () => {
    const first = loadBackground();
    await first.evaluate("ensureTabAccess(1)");
    const harness = loadBackground({ stored: first.stored, slowStorage: true });

    const starting = harness.evaluate("restoreSessionState()");
    // Past the deadline, startup carries on with nothing loaded.
    for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        harness.fireTimers();
    }
    await starting;
    assert.equal((await listing(harness)).get(1).access, "not_granted");

    // Learned while the read is outstanding, and not written over what is stored.
    await assert.rejects(harness.evaluate("ensureTabAccess(3)"));
    harness.evaluate("rememberOriginAccess('https://learned.example', true)");
    assert.deepEqual([...harness.stored.grantedOrigins], ["https://granted.example"]);

    harness.releaseStorage();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await listing(harness)).get(1).access, "granted");
    assert.deepEqual(
        [...harness.stored.grantedOrigins].sort(),
        ["https://granted.example", "https://learned.example"]
    );
});

test("tabs_create with a URL answers once the page has loaded, not while the tab has no address", async () => {
    // Safari creates the tab before it gives the tab its URL, and refuses access
    // to a tab with none. A call made straight after tabs_create was told
    // MCPSafari is not allowed, on a site the user had granted. Measured against
    // real Safari: refused about 100 ms after the tab opened, allowed by 500.
    const harness = loadBackground();
    await harness.evaluate("ensureTabAccess(1)");
    const loaded = { id: 9, url: "https://granted.example/new", status: "complete", title: "Loaded page" };
    harness.evaluate(`
        browser.tabs.create = async () => ({ id: 9, url: "", status: "loading", title: "" });
        browser.tabs.onUpdated.addListener = (listener) => { globalThis.tabUpdated = listener; };
        browser.tabs.get = async (id) => (id === 9 ? ${JSON.stringify(loaded)} : undefined);
    `);

    let answered = false;
    const pending = harness.evaluate('handleTabsCreate({ url: "https://granted.example/new" })')
        .then((created) => { answered = true; return created; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(answered, false, "tabs_create answered while the tab had no address");

    const tabUpdated = harness.evaluate("tabUpdated");
    tabUpdated(9, { status: "loading" }, { ...loaded, status: "loading", title: "" });
    tabUpdated(9, { status: "complete" }, loaded);
    const created = await pending;

    assert.equal(created.title, "Loaded page");
    assert.equal(created.access, "granted");
});

test("tabs_create reports the URL it was given but withholds the title of a site it could not confirm", async () => {
    const harness = loadBackground();
    harness.evaluate("waitForTabLoad = async (tabId, created) => created");

    const unreached = await harness.evaluate('handleTabsCreate({ url: "https://untouched.example/new" })');
    assert.equal(unreached.url, "https://untouched.example/new");
    assert.equal("title" in unreached, false);
    assert.equal(unreached.access, "not_granted");

    await harness.evaluate("ensureTabAccess(1)");
    const reached = await harness.evaluate('handleTabsCreate({ url: "https://granted.example/new" })');
    assert.equal(reached.title, "Opened page");
    assert.equal(reached.access, "granted");
});

test("private and managed tabs never return redirect metadata from a cached grant", async () => {
    const harness = loadBackground();
    await harness.evaluate("ensureTabAccess(1)");
    for (const incognito of [false, true]) {
        harness.evaluate(`waitForTabLoad = async (id) => ({
            id, incognito: ${incognito}, url: "https://granted.example/private", title: "Secret"
        })`);
        const created = await harness.evaluate(`handleTabsCreate({ managed: ${!incognito}, url: "https://untouched.example/new" })`);
        assert.equal(created.url, "https://untouched.example/new");
        assert.equal(created.access, "unknown");
        assert.equal("title" in created, false);
        assert.equal("navigatedTo" in created, false);
    }
});

test("tabs_create with no URL withholds the homepage the browser chose, as a listing would", async () => {
    // The caller named no address, so the one that comes back is the user's
    // homepage: browsing history of a kind, on a site nothing has reached.
    const harness = loadBackground();
    harness.evaluate(
        "browser.tabs.create = async () => ({ id: 9, url: 'https://home.example/start?session=abc', title: 'Start page' })"
    );

    const unreached = await harness.evaluate("handleTabsCreate({})");
    assert.equal(unreached.url, "https://home.example");
    assert.equal("title" in unreached, false);
    assert.equal(unreached.access, "not_granted");

    harness.evaluate("rememberOriginAccess('https://home.example', true)");
    const reached = await harness.evaluate("handleTabsCreate({})");
    assert.equal(reached.url, "https://home.example/start?session=[redacted]");
    assert.equal(reached.title, "Start page");
});

test("tabs_create with no URL and nothing loaded yet reports no URL", async () => {
    const harness = loadBackground();

    const created = await harness.evaluate("handleTabsCreate({})");

    assert.equal("url" in created, false);
    assert.equal(created.access, "not_granted");
});

test("navigate names only the origin of a site that has not been reached", async () => {
    // `reload` and `goto` need no access to the page, so they run on a tab the
    // user never granted. The address they report would otherwise be the whole
    // of what a tab listing is careful to withhold.
    const harness = loadBackground();
    harness.evaluate("waitForTabLoad = async (tabId) => browser.tabs.get(tabId)");

    const unreached = await harness.evaluate('handleNavigate({ tabId: 2, action: "reload" })');
    assert.equal(
        unreached,
        "Reloaded https://untouched.example (URL and title withheld: MCPSafari hasn't confirmed access to this site)"
    );
    assert.doesNotMatch(unreached, /account|Your account/);

    // A page with no origin to name says only that the address is withheld.
    const opaque = await harness.evaluate('handleNavigate({ tabId: 6, action: "reload" })');
    assert.doesNotMatch(opaque, /secret|someone/);
    assert.match(opaque, /URL and title withheld/);
});

test("navigate reports a title only for a site that has been reached", async () => {
    const harness = loadBackground();
    harness.evaluate("waitForTabLoad = async (tabId) => browser.tabs.get(tabId)");

    const unreached = await harness.evaluate('handleNavigate({ tabId: 2, action: "reload" })');
    assert.match(unreached, /^Reloaded https:\/\/untouched\.example \(URL and title withheld/);
    assert.doesNotMatch(unreached, /Your account/);

    await harness.evaluate("ensureTabAccess(1)");
    const reached = await harness.evaluate('handleNavigate({ tabId: 1, action: "reload" })');
    assert.equal(reached, "Reloaded https://granted.example/inbox?token=[redacted] (Inbox (3))");
});

// ─── tabs_create with newWindow ──────────────────────────────────────

// Safari's tab list as a new window comes up: the tabs in `appear` join the
// list once `windows.create` has been called, and `reply` is what that call
// answers with. The fixture's `tabs.query` ignores its filter and returns every
// tab, which is what following a reply with no window id came to in Safari 27.2.
function stageNewWindow(harness, { reply, appear, front = { id: 1, left: 100, top: 50, width: 1200, height: 800 } }) {
    harness.evaluate(`(() => {
        globalThis.windowCreations = [];
        let opened = false;
        const listed = browser.tabs.query;
        browser.windows.getLastFocused = async () => (${JSON.stringify(front)});
        browser.windows.create = async (createData) => {
            windowCreations.push(createData);
            opened = true;
            return ${JSON.stringify(reply)};
        };
        browser.tabs.query = async (query) => [...(await listed(query)), ...(opened ? ${JSON.stringify(appear)} : [])];
        browser.tabs.create = async () => { throw new Error("opened a tab in a shared window"); };
        waitForTabLoad = async (tabId, created) => created;
    })()`);
}

// Lets the extension's short polling waits run, which the fixture holds back.
async function settled(harness, expression) {
    const state = { done: false };
    const running = harness.evaluate(expression);
    // Handled at once, so a refusal isn't reported as unhandled while this waits.
    running.then(() => { state.done = true; }, () => { state.done = true; });
    for (let turn = 0; turn < 500 && !state.done; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        harness.fireTimers();
    }
    return running;
}

const OPENED = { id: 9, windowId: 7, index: 0, url: "https://untouched.example/new", status: "complete", title: "Opened page" };

test("tabs_create with newWindow opens a window of its own, offset from the one in front", async () => {
    // Agents side by side each want a window: a window shows one tab at a time,
    // and a page whose window is completely covered stops drawing. The same size
    // at an offset leaves a strip of each window showing.
    const harness = loadBackground();
    stageNewWindow(harness, { reply: { id: 7, tabs: [OPENED] }, appear: [OPENED] });

    const created = await harness.evaluate('handleTabsCreate({ url: "https://untouched.example/new", newWindow: true })');

    assert.deepEqual(
        JSON.parse(JSON.stringify(harness.evaluate("windowCreations"))),
        [{ url: "https://untouched.example/new", left: 140, top: 90, width: 1200, height: 800 }]
    );
    assert.equal(created.id, 9);
    assert.equal(created.url, "https://untouched.example/new");
    assert.equal(created.newWindow, true);
    assert.equal(created.access, "not_granted");
});

test("tabs_create without newWindow opens a tab as before and says nothing about windows", async () => {
    const harness = loadBackground();
    harness.evaluate(`
        browser.windows.create = async () => { throw new Error("opened a window"); };
        browser.windows.getLastFocused = async () => { throw new Error("looked for a window"); };
        waitForTabLoad = async (tabId, created) => created;
    `);

    for (const params of ['{ url: "https://untouched.example/new" }', '{ url: "https://untouched.example/new", newWindow: false }']) {
        const created = await harness.evaluate(`handleTabsCreate(${params})`);
        assert.equal(created.id, 9, params);
        assert.equal("newWindow" in created, false, params);
    }
});

test("tabs_create with newWindow still opens the window when Safari cannot say where the front one is", async () => {
    for (const front of [
        "async () => { throw new Error('no window has focus'); }",
        "async () => ({ id: 1 })",
        "async () => ({ id: 1, left: 0, top: 0, width: undefined, height: 800 })",
    ]) {
        const harness = loadBackground();
        stageNewWindow(harness, { reply: { id: 7 }, appear: [{ id: 11, windowId: 7, index: 0, url: "", title: "" }] });
        harness.evaluate(`browser.windows.getLastFocused = ${front};`);
        // No URL, so nothing to wait for.
        const created = await harness.evaluate("handleTabsCreate({ newWindow: true })");
        assert.deepEqual(JSON.parse(JSON.stringify(harness.evaluate("windowCreations"))), [{}], front);
        assert.equal(created.id, 11, front);
        assert.equal(created.newWindow, true, front);
    }
});

test("tabs_create with newWindow returns the new window's tab whatever Safari answers", async () => {
    // Safari 27.2 opened the window and answered with nothing that named it, and
    // the old lookup handed the caller one of the user's existing tabs, which it
    // could then close. The tab is found by what is new instead.
    const newTab = { id: 12, windowId: 8, index: 0, url: "https://untouched.example/new", title: "" };
    for (const reply of [
        {},
        { tabs: [TABS[0]] },
        { id: 1, tabs: [TABS[0], TABS[1]] },
        { id: 8 },
    ]) {
        const harness = loadBackground();
        stageNewWindow(harness, { reply, appear: [newTab] });

        const created = await harness.evaluate('handleTabsCreate({ url: "https://untouched.example/new", newWindow: true })');

        assert.equal(created.id, 12, JSON.stringify(reply));
    }
});

test("tabs_create with newWindow waits briefly for Safari to list the new window's tab", async () => {
    const harness = loadBackground();
    stageNewWindow(harness, { reply: {}, appear: [] });
    harness.evaluate(`(() => {
        const listed = browser.tabs.query;
        let reads = 0;
        browser.tabs.query = async (query) => {
            reads += 1;
            // Before the call, then twice more with the window still empty.
            return reads > 3 ? [...(await listed(query)), { id: 13, windowId: 9, index: 0, url: "" }] : listed(query);
        };
    })()`);

    const created = await settled(harness, "handleTabsCreate({ newWindow: true })");

    assert.equal(created.id, 13);
});

test("tabs_create with newWindow refuses rather than guess which tab is new", async () => {
    // No new tab shows up at all.
    const empty = loadBackground();
    stageNewWindow(empty, { reply: { id: 7, tabs: [] }, appear: [] });
    await assert.rejects(settled(empty, "handleTabsCreate({ newWindow: true })"), /didn't make clear which tab/);

    // Two windows open at once, another agent's among them, and Safari's answer
    // names neither.
    const twoWindows = [
        { id: 21, windowId: 30, index: 0, url: "" },
        { id: 22, windowId: 31, index: 0, url: "" },
    ];
    const crowded = loadBackground();
    stageNewWindow(crowded, { reply: {}, appear: twoWindows });
    await assert.rejects(settled(crowded, "handleTabsCreate({ newWindow: true })"), /didn't make clear which tab/);

    // The same, with an answer that names one of them: that one is ours.
    const named = loadBackground();
    stageNewWindow(named, { reply: { id: 31 }, appear: twoWindows });
    assert.equal((await named.evaluate("handleTabsCreate({ newWindow: true })")).id, 22);
});

// What Safari answers is not trusted to name the tab, so a refusal with nothing
// new in the listing records nothing, whatever the answer listed.
test("a new window with no tab to see records none of the tabs Safari's answer names", async () => {
    const empty = loadBackground();
    stageNewWindow(empty, { reply: { id: 7, tabs: [TABS[0], { id: 40, windowId: 7 }] }, appear: [] });

    await assert.rejects(settled(empty, "handleTabsCreate({ newWindow: true })"), /didn't make clear which tab/);

    assert.equal(empty.evaluate("agentTabs.size"), 0);
});

test("a top-frame contentReady ping marks its sender origin granted without probing", async () => {
    const harness = loadBackground();

    harness.sendMessage(
        { type: "contentReady", url: "https://spoofed.example/" },
        { tab: { id: 2 }, frameId: 0, url: "https://untouched.example/account" }
    );

    const tabs = await listing(harness);
    assert.equal(tabs.get(2).access, "granted");
    assert.equal(tabs.get(2).url, "https://untouched.example/account");
    assert.equal(tabs.get(2).title, "Your account");
    assert.equal(harness.calls.scripting, 0);
    assert.deepEqual(harness.stored.grantedOrigins, ["https://untouched.example"]);
});

test("contentReady ignores subframes, non-tab senders, and opaque origins", async () => {
    const harness = loadBackground();

    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 2 }, frameId: 1, url: "https://untouched.example/embed" }
    );
    harness.sendMessage(
        { type: "contentReady" },
        { frameId: 0, url: "https://untouched.example/account" }
    );
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 6 }, frameId: 0, url: "file:///Users/someone/secret.txt" }
    );

    const tabs = await listing(harness);
    assert.equal(tabs.get(2).access, "not_granted");
    assert.equal(tabs.get(6).access, "not_granted");
    assert.equal(harness.stored.grantedOrigins, undefined);
});

test("private access is withheld in listings and never persisted", async () => {
    const harness = loadBackground();

    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 7, incognito: true }, frameId: 0, url: "https://private.example/notes" }
    );
    let tabs = await listing(harness);
    assert.equal(tabs.get(7).access, "unknown");
    assert.equal(tabs.get(7).url, undefined);

    // A call reaching another site from a private window is kept out the same way,
    // while one from a normal window is stored as before.
    await harness.evaluate("ensureTabAccess(1)");
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 7, incognito: true }, frameId: 0, url: "https://elsewhere.example/" }
    );
    tabs = await listing(harness);
    assert.deepEqual(harness.stored.grantedOrigins, ["https://granted.example"]);

    // Learned again from a normal window, it is an ordinary record.
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 2 }, frameId: 0, url: "https://private.example/" }
    );
    assert.deepEqual(harness.stored.grantedOrigins, ["https://granted.example", "https://private.example"]);
});

test("a call that reaches a site from a private window stores nothing about it", async () => {
    const harness = loadBackground();

    await harness.evaluate("ensureTabAccess(7)");

    const tabs = await listing(harness);
    assert.equal(tabs.get(7).access, "unknown");
    assert.equal(harness.stored.grantedOrigins, undefined);
});

test("a private window's visit to a stored site leaves the stored order as it was", async () => {
    const harness = loadBackground();
    await harness.evaluate("ensureTabAccess(1)");
    await harness.evaluate("ensureTabAccess(2)");

    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 8, incognito: true }, frameId: 0, url: "https://granted.example/later" }
    );
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 2 }, frameId: 0, url: "https://new.example/" }
    );

    assert.deepEqual(harness.stored.grantedOrigins,
        ["https://granted.example", "https://untouched.example", "https://new.example"]);
});

test("a site refused from a private window is forgotten everywhere", async () => {
    const harness = loadBackground();
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 7, incognito: true }, frameId: 0, url: "https://private.example/notes" }
    );

    harness.evaluate("rememberOriginAccess('https://private.example', false)");
    harness.sendMessage(
        { type: "contentReady" },
        { tab: { id: 2 }, frameId: 0, url: "https://other.example/" }
    );

    const tabs = await listing(harness);
    assert.equal(tabs.get(7).access, "unknown");
    assert.deepEqual(harness.stored.grantedOrigins, ["https://other.example"]);
});

test("a stored site visited in a private window while storage was being read stays stored", async () => {
    const stored = { grantedOrigins: ["https://granted.example", "https://untouched.example"] };
    const harness = loadBackground({ stored, slowStorage: true });
    await ticks();

    harness.evaluate('rememberOriginAccess("https://granted.example", true, true)');
    harness.releaseStorage();
    await ticks();
    harness.evaluate('rememberOriginAccess("https://new.example", true)');

    assert.deepEqual([...harness.stored.grantedOrigins],
        ["https://granted.example", "https://untouched.example", "https://new.example"]);
});
