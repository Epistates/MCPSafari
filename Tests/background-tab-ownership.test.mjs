import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { handshakeGlobals } from "./helpers/bridge-handshake.mjs";
import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// The user's own tab is 1. Every tab `tabs_create` makes is numbered from 101,
// and the one in a new window is 200. `session` is what storage.session holds
// when the page loads, as after Safari suspended and woke it. `windowOpens` is
// what a new window does: Safari's answer, and the tabs it then lists. `clock`,
// when given, is the page's `Date.now()`.
const ONE_NEW_WINDOW = { reply: { id: 9 }, tabs: [{ id: 200, windowId: 9, index: 0, active: true, url: "", title: "" }] };

function loadBackground({ session = {}, tabs: extraTabs = [], windowOpens = ONE_NEW_WINDOW, clock } = {}) {
    const tabs = [{ id: 1, windowId: 1, index: 0, active: true, url: "https://user.example/", title: "User" }, ...extraTabs];
    const removed = [];
    const listeners = { created: [], removed: [] };
    const stored = { ...session };
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: { executeScript: async () => [{ result: true }] },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: {
                get: async (key) => (key in stored ? { [key]: stored[key] } : {}),
                // Copied the way storage copies, which also takes it out of
                // the script's realm so it compares as a plain array.
                set: async (values) => { Object.assign(stored, JSON.parse(JSON.stringify(values))); },
                remove: async () => {},
            },
        },
        tabs: {
            get: async (id) => {
                const found = tabs.find((tab) => tab.id === id);
                if (!found) throw new Error(`No tab with id: ${id}`);
                return found;
            },
            create: async (options) => {
                const tab = { id: 101 + tabs.filter((t) => t.id > 100 && t.id < 200).length, windowId: options.windowId ?? 1, active: true, url: "", title: "" };
                tabs.push(tab);
                return tab;
            },
            remove: async (id) => {
                removed.push(id);
                tabs.splice(tabs.findIndex((tab) => tab.id === id), 1);
                for (const listener of listeners.removed) listener(id);
            },
            query: async () => tabs,
            update: async () => {},
            onCreated: { addListener: (listener) => listeners.created.push(listener) },
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener: (listener) => listeners.removed.push(listener) },
        },
        webNavigation: { getAllFrames: async () => [] },
        windows: {
            update: async () => {},
            getLastFocused: async () => ({ id: 1, left: 0, top: 0, width: 800, height: 600 }),
            create: async () => {
                tabs.push(...windowOpens.tabs);
                return windowOpens.reply;
            },
        },
    };

    const context = vm.createContext({
        ...handshakeGlobals,
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date: clock ? { now: () => clock.now } : Date,
        Error,
        Promise,
        URL,
        setTimeout: (callback, ms) => { if ((ms || 0) <= 400) queueMicrotask(callback); return 0; },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);

    return {
        tabs,
        removed,
        stored,
        call: (expression) => vm.runInContext(expression, context),
        request: (action, params, port = 8089) => vm.runInContext(
            `handleRequest(${JSON.stringify({ id: "r1", action, params })}, ${port})`,
            context
        ),
        // What Safari reports when a page opens a tab, by a link with
        // target="_blank" or by window.open. The event is a task of its own, so
        // whatever its listener started has run before the next call arrives.
        async pageOpensTab(tab) {
            tabs.push({ windowId: 1, active: true, url: "", title: "", ...tab });
            for (const listener of listeners.created) listener({ windowId: 1, ...tab });
            await new Promise((resolve) => setImmediate(resolve));
        },
        userClosesTab(id) {
            tabs.splice(tabs.findIndex((tab) => tab.id === id), 1);
            for (const listener of listeners.removed) listener(id);
        },
    };
}

async function openTab(harness, params = {}, port = 8089) {
    const response = await harness.request("tabs_create", params, port);
    assert.equal(response.success, true, response.error);
    return JSON.parse(response.data).id;
}

test("close_tab refuses a tab no agent opened and leaves it open", async () => {
    const harness = loadBackground();

    const response = await harness.request("tabs_close", { tabId: 1 });

    assert.equal(response.success, false);
    assert.equal(response.errorCode, "tab_not_owned");
    assert.equal(response.retryable, false);
    assert.equal(response.recoveryAction, "ask_user");
    assert.match(response.error, /ask the user/i);
    assert.deepEqual(harness.removed, [], "the user's tab was closed");
});

test("close_tab closes a tab tabs_create opened", async () => {
    const harness = loadBackground();
    const id = await openTab(harness);

    const response = await harness.request("tabs_close", { tabId: id });

    assert.equal(response.success, true, response.error);
    assert.deepEqual(harness.removed, [id]);
});

test("a tab tabs_create opened in a new window can be closed", async () => {
    const harness = loadBackground();
    const id = await openTab(harness, { newWindow: true });
    assert.equal(id, 200);

    const response = await harness.request("tabs_close", { tabId: id });

    assert.equal(response.success, true, response.error);
    assert.deepEqual(harness.removed, [200]);
});

// Safari named a window that is new and listed no tab in it in time, so the call
// refused. The tab Safari then reports created in that window is the call's.
test("a tab created soon after in the new window Safari named is the agent's", async () => {
    const clock = { now: 1_000_000 };
    const harness = loadBackground({ windowOpens: { reply: { id: 9 }, tabs: [] }, clock });

    const refused = await harness.request("tabs_create", { newWindow: true });
    assert.equal(refused.success, false);
    assert.match(refused.error, /ask the user/i);

    clock.now += 2000;
    await harness.pageOpensTab({ id: 200, windowId: 9 });
    await harness.pageOpensTab({ id: 201, windowId: 1 });

    assert.equal((await harness.request("tabs_close", { tabId: 200 }, 8090)).errorCode, "tab_not_owned");
    assert.equal((await harness.request("tabs_close", { tabId: 200 })).success, true);
    assert.equal((await harness.request("tabs_close", { tabId: 201 })).errorCode, "tab_not_owned");
});

test("a tab created in that window later, or a second one, is not", async () => {
    const clock = { now: 1_000_000 };
    const harness = loadBackground({ windowOpens: { reply: { id: 9 }, tabs: [] }, clock });
    await harness.request("tabs_create", { newWindow: true });

    await harness.pageOpensTab({ id: 200, windowId: 9 });
    await harness.pageOpensTab({ id: 202, windowId: 9 });
    clock.now += 60_000;
    await harness.pageOpensTab({ id: 203, windowId: 9 });

    assert.equal((await harness.request("tabs_close", { tabId: 202 })).errorCode, "tab_not_owned");
    assert.equal((await harness.request("tabs_close", { tabId: 203 })).errorCode, "tab_not_owned");
});

test("two fresh tabs in one new window do not grant close permission by index", async () => {
    const h = loadBackground({ windowOpens: { reply: { id: 9 }, tabs: [
        { id: 200, windowId: 9, index: 1 }, { id: 201, windowId: 9, index: 0 },
    ] } });
    assert.equal((await h.request("tabs_create", { newWindow: true })).success, false);
    for (const tabId of [200, 201]) {
        assert.equal((await h.request("tabs_close", { tabId })).errorCode, "tab_not_owned");
    }
    assert.deepEqual(h.removed, []);
});

// Two new windows, and an answer that names neither: one may be the user's,
// opened with Command+N while the call ran, and an agent must not close it.
test("a new window tabs_create couldn't single out records none of the new tabs", async () => {
    const harness = loadBackground({
        windowOpens: {
            reply: {},
            tabs: [
                { id: 21, windowId: 30, index: 0, active: true, url: "", title: "" },
                { id: 22, windowId: 31, index: 0, active: true, url: "", title: "" },
            ],
        },
    });

    assert.equal((await harness.request("tabs_create", { newWindow: true })).success, false);

    assert.equal((await harness.request("tabs_close", { tabId: 21 })).errorCode, "tab_not_owned");
    assert.equal((await harness.request("tabs_close", { tabId: 22 })).errorCode, "tab_not_owned");
    assert.deepEqual(harness.removed, []);
});

test("another server cannot close, select or act on a leased tab", async () => {
    const harness = loadBackground();
    const id = await openTab(harness, {}, 8089);

    for (const action of ["tabs_close", "select_tab", "click", "javascript_tool"]) {
        const response = await harness.request(action, { tabId: id }, 8090);
        assert.equal(response.errorCode, "tab_not_owned");
    }
    assert.deepEqual(harness.removed, []);
    assert.equal((await harness.request("tabs_close", { tabId: id }, 8089)).success, true);
});

// Safari doesn't say which tab opened a new one, so a tab a page opens, such as
// a sign-in popup or a `target="_blank"` link, can't be told from one the user
// opened, and counts as theirs even when the page is an agent's.
test("a tab a page opens is the user's, even one opened from an agent's tab", async () => {
    const harness = loadBackground();
    const agentTab = await openTab(harness);
    await harness.pageOpensTab({ id: 300, openerTabId: agentTab });
    await harness.pageOpensTab({ id: 303 });

    assert.equal((await harness.request("tabs_close", { tabId: 300 })).errorCode, "tab_not_owned");
    assert.equal((await harness.request("tabs_close", { tabId: 303 })).errorCode, "tab_not_owned");
    assert.deepEqual(harness.removed, []);
    assert.deepEqual(harness.stored.agentTabs, [agentTab]);
});

test("an agent's tab that closes is forgotten, here and in session storage", async () => {
    const harness = loadBackground();
    const kept = await openTab(harness);
    const closed = await openTab(harness);
    assert.deepEqual(harness.stored.agentTabs, [kept, closed]);

    harness.userClosesTab(closed);

    assert.deepEqual(harness.stored.agentTabs, [kept]);
    assert.equal(harness.call(`agentTabs.has(${closed})`), false);
});

test("close_tab on a tab that has gone says so rather than calling it the user's", async () => {
    const harness = loadBackground();
    const id = await openTab(harness);
    harness.userClosesTab(id);

    const response = await harness.request("tabs_close", { tabId: id });

    assert.equal(response.errorCode, "tab_closed");
    assert.equal(response.recoveryAction, "call_tabs_context");
    assert.deepEqual(harness.removed, []);
});

// Safari wakes the page for the event itself, so a tab can be reported before
// the record of agents' tabs is back from storage. Writing the record then would
// replace the stored one with a record missing the restored tabs.
test("a tab opened while the page wakes leaves the restored record whole", async () => {
    const harness = loadBackground({
        session: { agentTabs: [7], tabOwners: { 7: "port-8089" } },
        tabs: [{ id: 7, windowId: 2, index: 0, active: true, url: "", title: "" }],
    });

    // Before the page has read anything back: the listener runs as Safari
    // delivers the event.
    await harness.pageOpensTab({ id: 300, openerTabId: 7 });

    assert.deepEqual(harness.stored.agentTabs, [7]);
    assert.equal((await harness.request("tabs_close", { tabId: 300 })).errorCode, "tab_not_owned");
    assert.equal((await harness.request("tabs_close", { tabId: 7 })).success, true);
});

test("the tabs agents opened are restored when the page wakes, without the ones that closed meanwhile", async () => {
    const harness = loadBackground({
        session: { agentTabs: [7, 66, "not a tab"], tabOwners: { 7: "port-8089", 66: "port-8089" } },
        tabs: [{ id: 7, windowId: 2, index: 0, active: true, url: "", title: "" }],
    });

    await harness.call("restoreSessionState()");

    assert.deepEqual(harness.stored.agentTabs, [7]);
    assert.equal((await harness.request("tabs_close", { tabId: 7 })).success, true);
    assert.equal((await harness.request("tabs_close", { tabId: 1 })).errorCode, "tab_not_owned");
});

test("run ownership survives worker suspension and refuses a new token on the same port", async () => {
    const first = loadBackground();
    // Let the startup token refresh finish before simulating the authenticated client.
    await first.call("loadAuthTokens()");
    first.call('authTokensByPort.set(8089, "test-one")');
    const id = await openTab(first);
    const second = loadBackground({ session: first.stored, tabs: [{ id, windowId: 1, active: false }] });
    await second.call("restoreSessionState()");
    await second.call("loadAuthTokens()");
    second.call('authTokensByPort.set(8089, "test-two")');
    assert.equal((await second.request("tabs_close", { tabId: id })).errorCode, "tab_not_owned");
    assert.deepEqual(JSON.parse((await second.request("tabs_query", { ownedOnly: true })).data), []);
    second.call('authTokensByPort.set(8089, "test-one")');
    assert.equal((await second.request("tabs_close", { tabId: id })).success, true);
});

test("adoption requires explicit selection and never grants close permission", async () => {
    const h = loadBackground();
    const target = { tabId: 1, adoptedOnly: true, bringToFront: false };
    assert.equal((await h.request("select_tab", target)).errorCode, "tab_not_owned");
    assert.equal((await h.request("select_tab", { ...target, adopt: true })).success, true);
    assert.equal((await h.request("select_tab", target)).success, true);
    assert.equal((await h.request("tabs_close", target)).errorCode, "tab_not_owned");
    assert.equal((await h.request("select_tab", { ...target, adopt: true }, 8090)).errorCode, "tab_not_owned");
    assert.deepEqual(h.removed, []);
});

test("concurrent adoption moves focus only for the winning client", async () => {
    const h = loadBackground();
    h.call("globalThis.focusCalls = 0; browser.tabs.update = async () => { focusCalls++; }");
    const params = { tabId: 1, adoptedOnly: true, adopt: true };
    const results = await Promise.all([8089, 8090].map((port) => h.request("select_tab", params, port)));
    assert.equal(results.filter((result) => result.success).length, 1);
    assert.equal(results.filter((result) => result.errorCode === "tab_not_owned").length, 1);
    assert.equal(h.call("focusCalls"), 1);
});

test("a rejected focus change releases a tentative adoption", async () => {
    const h = loadBackground();
    h.call("browser.tabs.update = async () => { throw new Error('refused'); }");
    const params = { tabId: 1, adoptedOnly: true, adopt: true };
    assert.equal((await h.request("select_tab", params)).success, false);
    assert.equal((await h.request("select_tab", { ...params, bringToFront: false }, 8090)).success, true);
});

test("only the owner can release a tab and release revokes close permission", async () => {
    const h = loadBackground();
    const tabId = await openTab(h);
    const params = { tabId, release: true, bringToFront: false };
    assert.equal((await h.request("select_tab", params, 8090)).errorCode, "tab_not_owned");
    assert.equal((await h.request("select_tab", params)).success, true);
    assert.equal((await h.request("tabs_close", { tabId })).errorCode, "tab_not_owned");
    assert.equal((await h.request("select_tab", { tabId, adopt: true, adoptedOnly: true, bringToFront: false }, 8090)).success, true);
});

test("legacy records without a server identity grant no close rights", async () => {
    const h = loadBackground({ session: { agentTabs: [7] }, tabs: [{ id: 7, windowId: 1, active: false }] });
    await h.call("restoreSessionState()");
    assert.deepEqual(h.stored.agentTabs, []);
    assert.equal((await h.request("tabs_close", { tabId: 7 })).errorCode, "tab_not_owned");
    assert.deepEqual(h.removed, []);
});

test("a workspace reclaims only its own leases and keeps pins per server run", async () => {
    const h = loadBackground();
    const policy = { managed: true, ownedOnly: true, workspaceLease: "b".repeat(64) };
    const id = await openTab(h, policy);
    const target = { ...policy, tabId: id };
    const foreign = { ...target, workspaceLease: "a".repeat(64) };
    assert.equal((await h.request("tabs_close", foreign, 8090)).errorCode, "tab_not_owned");
    assert.equal((await h.request("tabs_close", { ...target, ownedOnly: false })).errorCode, "tab_not_owned");
    const list = await h.request("tabs_query", policy, 8090);
    assert.deepEqual(JSON.parse(list.data).map((t) => t.id), [id]);
    assert.ok(!list.data.includes(policy.workspaceLease));
    assert.equal((await h.request("select_tab", { ...target, bringToFront: false }, 8090)).success, true);
    assert.equal((await h.request("tabs_close", target, 8090)).success, true);
    assert.deepEqual(h.removed, [id]);
});
