import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// Safari parks every extension call that touches a page on a permission dialog
// until it is answered, and the dialog can sit behind another window. An action
// that reaches the page without first asking `ensureTabAccess` therefore rides
// the server's 30-second bridge timeout instead of reporting
// `permission_required`, which is the one error that tells the user what to do.
//
// Gating was added action by action, so a new action, or one reached through a
// different path, could miss it without any test noticing. This enumerates what
// the router can dispatch and holds every one of them to the rule.

// What reaching a page looks like to the fake browser. A refused action must
// have made none of these calls.
const PAGE_TOUCHING_CALLS = [
    "scripting.executeScript",
    "tabs.sendMessage",
    "tabs.captureVisibleTab",
    "tabs.update",
    "tabs.reload",
    "windows.update",
];

function loadBackground() {
    const touched = [];
    const touch = (name, result) => async () => {
        touched.push(name);
        return result;
    };

    const tab = { id: 1, active: true, incognito: false, windowId: 1, url: "https://blocked.example/page", title: "T" };
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        cookies: {
            getAllCookieStores: async () => [{ id: "persistent-1", incognito: false, tabIds: [1] }],
            getAll: async () => [],
            remove: async () => null,
        },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: {
            executeScript: async (options) => {
                // The probe is refused outright, the way an ungranted origin is.
                if (options && options.func && options.func.name === "probeTabAccess") {
                    throw new Error("This extension does not have access to this tab");
                }
                touched.push("scripting.executeScript");
                return [{ result: true }];
            },
        },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async () => tab,
            query: async () => [tab],
            create: async () => ({ id: 2, url: "https://new.example/", title: "" }),
            remove: async () => {},
            sendMessage: touch("tabs.sendMessage", { data: "ok", error: null }),
            captureVisibleTab: touch("tabs.captureVisibleTab", "data:image/png;base64,AAAB"),
            update: touch("tabs.update"),
            reload: touch("tabs.reload"),
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
        webNavigation: { getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url: tab.url }] },
        windows: { update: touch("windows.update") },
    };

    const context = vm.createContext({
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        TextEncoder,
        Error,
        Promise,
        URL,
        setTimeout: (callback, ms) => { if ((ms || 0) <= 400) queueMicrotask(callback); return 0; },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);
    // `reload` and `goto` wait for a load event this fake never fires.
    vm.runInContext("waitForTabLoad = async (tabId) => browser.tabs.get(tabId)", context);

    return {
        browser,
        touched,
        evaluate: (expression) => vm.runInContext(expression, context),
        request: (action, params) => vm.runInContext(
            `handleRequest(${JSON.stringify({ id: "r1", action, params: { tabId: 1, ...params } })})`,
            context
        ),
    };
}

// Every action the router can dispatch, read from its own tables so a new one
// shows up here without anyone remembering to add it.
function allActions() {
    const { evaluate } = loadBackground();
    return [
        ...evaluate("[...BACKGROUND_HANDLERS.keys()]"),
        ...evaluate("[...CONTENT_ACTIONS]"),
        ...evaluate("[...CONTENT_PROXIES.keys()]"),
    ];
}

// Arguments an action needs to get as far as its gate. Nothing here is checked
// beyond that: the point is only that the gate comes first.
const PARAMS = {
    tabs_create: { url: "https://new.example/" },
    javascript_tool: { code: "1 + 1" },
    resize_window: { width: 800, height: 600 },
    find: { text: "Pay" },
    dev_probe: { elementId: "cart" },
    dev_javascript: { code: "document.title" },
    page_fixture: { operation: "status" },
    site_storage: { area: "local", operation: "get", key: "test" },
    download: { path: "/data" },
    click: { selector: "#go" },
    context_click: { selector: "#menu", contextClick: true },
    paste_file: { selector: "#editor", transfer: { id: "test", frameId: 0 } },
    type_text: { selector: "#q", text: "x" },
    assert_editor: { selector: "#code", text: "x", verifyOnly: true, strict: true, editor: "ace", editDeadlineMs: Date.now() + 10000 },
    verify_editor: { selector: "#code", text: "x", verifyOnly: true, editor: "ace", editDeadlineMs: Date.now() + 10000 },
    replace_editor: { selector: "#code", text: "x", clearFirst: true, editor: "ace", editDeadlineMs: Date.now() + 10000 },
    form_input: { fields: { "#q": "x" } },
    select_option: { selector: "#s", value: "a" },
    react_select: { selector: "#s", value: "a", reactSelect: true, actionDeadlineMs: Date.now() + 10000 },
    traverse_aria_options: { selector: "#s", aria: true, traverse: true },
    select_aria_option: { selector: "#s", label: "a", aria: true },
    wait: { selector: "#late" },
    picker_arm: { nativePicker: true, selector: "#f", transfer: { id: "test", frameId: 0 } },
    picker_status: { nativePicker: true, transfer: { id: "test", frameId: 0 } },
    picker_result: { nativePicker: true, transfer: { id: "test", frameId: 0 } },
    upload_file: { selector: "#f", files: [] },
    drop_file: { selector: "#f", files: [] },
    drag: { fromSelector: "#a", toSelector: "#b" },
    handle_dialog: { action: "accept" },
    native_type_text: { selector: "#q", text: "x" },
    native_press_key: { key: "a" },
    native_pointer: { x: 10, y: 10 },
    native_ax_text: { native: true, axSetValue: true, clearFirst: true, uid: "f0e1", valueDigest: "0".repeat(64), targetLength: 3, multiline: false },
    native_ax_press: { native: true, axPress: true, uid: "f0e1" },
    press_key: { key: "a" },
    hover: { selector: "#h" },
    scroll: { direction: "down" },
    clear_cookies: { domain: "blocked.example" },
};

// Actions that are deliberately not gated, with the reason. Each is asserted to
// still work when the page is refused, so an entry here cannot quietly outlive
// its reason or hide a gate that was added later.
const UNGATED = new Map([
    ["identify", "records which MCP client is behind the connection, and touches no tab"],
    ["tabs_query", "lists tabs from the tabs API and is deadlined on its own; it is the call every session starts with"],
    ["lookup_receipt", "returns only this server run’s recent extension acknowledgements"],
    ["ping", "answers the server's check that the extension still replies, and touches nothing"],
    ["tabs_create", "opens a new tab, a browser operation that needs no access to any page"],
    ["tabs_close", "closes a tab by id, a browser operation that needs no access to the page being closed"],
    ["select_popup", "selects a verified popup using only tab creation events and browser metadata"],
    ["select_tab", "pins a tab id and brings it forward, which is bookkeeping; the first call that reads the page is gated"],
    ["clear_cookies", "acts on the profile's cookie store, not on a tab; host access bounds which cookies it can see"],
]);

// `navigate` is two things. Going to a URL and reloading go through the tabs API
// and are how a caller leaves a page they cannot use, so they stay open. Going
// back or forward is a script run inside the page, so it is gated.
const NAVIGATE_UNGATED = ["goto", "reload"];
const NAVIGATE_GATED = ["back", "forward"];

const GATED = allActions().filter((action) => !UNGATED.has(action) && action !== "navigate");

for (const action of GATED) {
    test(`${action} on an ungranted tab reports permission_required without touching the page`, async () => {
        const harness = loadBackground();

        const qa = ["page_fixture", "site_storage", "download", "dev_probe", "dev_javascript"].includes(action);
        if (qa) harness.evaluate('recordAgentTab(1, "port-undefined")');
        const scoped = qa ? { managed: true, ownedOnly: true, permittedOrigins: ["https://blocked.example"] } : {};
        const response = await harness.request(action, { ...scoped, ...PARAMS[action] });

        assert.equal(response.success, false, `${action} should have been refused`);
        assert.equal(response.errorCode, "permission_required");
        assert.equal(response.recoveryAction, "ask_user");
        assert.deepEqual(
            harness.touched.filter((call) => PAGE_TOUCHING_CALLS.includes(call)),
            [],
            `${action} reached the page before asking for access`
        );
    });
}

for (const navigation of NAVIGATE_GATED) {
    test(`navigate ${navigation} on an ungranted tab reports permission_required without touching the page`, async () => {
        const harness = loadBackground();

        const response = await harness.request("navigate", { action: navigation });

        assert.equal(response.success, false);
        assert.equal(response.errorCode, "permission_required");
        assert.deepEqual(harness.touched.filter((call) => PAGE_TOUCHING_CALLS.includes(call)), []);
    });
}

for (const [action, reason] of UNGATED) {
    test(`${action} stays available on an ungranted tab: ${reason}`, async () => {
        const harness = loadBackground();
        // close_tab closes only a tab an agent opened, as this one stands for.
        if (action === "select_popup") {
            const popup = { id: 2, openerTabId: 1, windowId: 1 };
            const { tabs } = harness.browser;
            const get = tabs.get;
            tabs.get = async (id) => id === 2 ? popup : get();
            tabs.onCreated = { addListener(fn) { queueMicrotask(() => fn(popup)); }, removeListener() {} };
        }
        if (action === "tabs_close") harness.evaluate('recordAgentTab(1, "port-undefined")');

        const response = await harness.request(action, PARAMS[action] ?? {});

        assert.equal(response.success, true, response.error);
    });
}

for (const navigation of NAVIGATE_UNGATED) {
    test(`navigate ${navigation} stays available on an ungranted tab so a caller can leave the page`, async () => {
        const harness = loadBackground();

        const response = await harness.request("navigate", { action: navigation, url: "https://elsewhere.example/" });

        assert.equal(response.success, true, response.error);
    });
}

test("the router's tables are fully classified", () => {
    const actions = allActions();
    const classified = new Set([...GATED, ...UNGATED.keys(), "navigate"]);

    // Guards the guard: a table that stopped being read would leave the loops
    // above with nothing to iterate and everything passing.
    assert.ok(actions.length >= 30, `only ${actions.length} actions found`);
    for (const action of actions) assert.ok(classified.has(action), `${action} is unclassified`);
    for (const action of UNGATED.keys()) assert.ok(actions.includes(action), `${action} is not an action`);
});

// A denied executeScript is too late for background-only mode. Count even
// attempts to probe, inject, list frames, or activate a window.
function passiveHarness({ known = true, reply } = {}) {
    const { browser, evaluate, request } = loadBackground();
    const sent = [];
    const forbidden = [];
    for (const [object, methods] of [
        [browser.scripting, ["executeScript"]],
        [browser.tabs, ["create", "remove", "update", "reload", "captureVisibleTab"]],
        [browser.windows, ["update"]],
        [browser.webNavigation, ["getAllFrames"]],
    ]) {
        for (const method of methods) {
            object[method] = async () => { forbidden.push(method); throw new Error(method); };
        }
    }
    if (known) evaluate('grantedOrigins.add("https://blocked.example")');
    browser.tabs.sendMessage = async (tabId, message, destination) => {
        sent.push({ ...message, tabId, destination });
        if (reply) return reply(message);
        if (message.action === "ping") return { data: { ready: true, generation: 3 } };
        if (message.action === "get_network_requests" && message.params.after) {
            return { data: [{ cursor: "test.n.0", evicted: 0, count: 0, gap: false, more: false }] };
        }
        return { data: message.action === "snapshot" ? { tag: "body", frameSrc: "hidden" } : [] };
    };
    return {
        sent, forbidden,
        request: (action, params = {}) => request(action, { ...params, backgroundOnly: true }),
    };
}

test("background-only mode refuses every non-passive tool before reaching a page", async () => {
    const { request, forbidden, sent } = passiveHarness();
    const passive = new Set([
        "ping", "identify", "tabs_query", "lookup_receipt", "snapshot", "find", "read_page",
        "get_page_text", "wait", "read_console", "read_network",
    ]);
    for (const action of allActions().filter((action) => !passive.has(action))) {
        assert.equal((await request(action, PARAMS[action])).errorCode, "policy_denied", action);
    }
    for (const [action, params] of [
        ["select_tab", { bringToFront: false, adopt: true }],
        ["select_tab", { bringToFront: false, release: true }],
        ["select_tab", { bringToFront: true }],
        ["read_console", { clear: true }],
        ["read_network", { clear: true, urlPattern: "test" }],
        ["wait", { urlContains: "test" }],
        ["wait", { responsePattern: "test" }],
        ["wait", { networkIdleMs: 500 }],
        ["read_network", { after: "latest", headerSeconds: 5 }],
        ["wait", { newTab: true }],
        ["find", { expectNewTab: true }],
    ]) {
        assert.equal((await request(action, params)).errorCode, "policy_denied", action);
    }
    assert.deepEqual(forbidden, []);
    assert.deepEqual(sent, []);
});

test("background-only reads message a known listener in exactly one frame", async () => {
    const { request, forbidden, sent } = passiveHarness();
    for (const action of ["tabs_query", "select_tab"]) {
        const response = await request(action, { bringToFront: false });
        assert.equal(response.success, true, response.error);
    }
    assert.equal(sent.length, 0);
    for (const [action, params = {}] of [
        ["snapshot"], ["read_page"], ["get_page_text"], ["wait", { selector: "#ok" }],
        ["find", { text: "ok", frameId: 9 }], ["read_console"], ["read_network"],
        ["read_network", { urlPattern: "test" }], ["read_network", { after: "latest" }],
    ]) {
        sent.length = 0;
        const response = await request(action, params);
        assert.equal(response.success, true, action + " " + response.error);
        assert.equal(sent.length, 2);
        assert.equal(sent[0].action, "ping");
        for (const message of sent) {
            assert.equal(message.destination.frameId, params.frameId ?? 0);
            assert.equal(message.tabId, 1);
        }
        if (!params.frameId) assert.deepEqual([...sent[1].params.permittedOrigins], ["https://blocked.example"]);
        if (action === "snapshot") assert.equal(JSON.parse(response.data).frameSrc, undefined);
    }
    assert.deepEqual(forbidden, []);
});

test("unknown grants, missing or stale listeners and dropped replies never trigger injection", async () => {
    for (const [options, code, count] of [
        [{ known: false }, "background_unavailable", 0],
        [{ reply: () => undefined }, "background_unavailable", 1],
        [{ reply: () => ({ data: { ready: true, generation: 1 } }) }, "page_needs_reload", 1],
        [{ reply: ({ action }) => action === "ping" ? { data: { ready: true, generation: 3 } } : undefined }, "background_unavailable", 2],
        [{ reply: () => { throw new Error("Receiving end does not exist"); } }, "background_unavailable", 1],
    ]) {
        const { request, forbidden, sent } = passiveHarness(options);
        const response = await request("read_console");
        assert.equal(response.errorCode, code, response.error);
        assert.equal(sent.length, count);
        assert.deepEqual(forbidden, []);
    }
});

test("background-only reads honor a stricter origin allowlist before messaging the page", async () => {
    const { request, forbidden, sent } = passiveHarness();
    const response = await request("read_network", { permittedOrigins: ["https://other.example"], after: "start" });
    assert.equal(response.errorCode, "policy_denied");
    assert.deepEqual(sent, []);
    assert.deepEqual(forbidden, []);
});

test("scoped navigation accepts only explicit allowed HTTP destinations and conceals redirections", async () => {
    const { request, browser, touched } = loadBackground();
    const permittedOrigins = ["https://approved.example"];
    for (const [name, options] of [
        ["navigate", { url: "https://approved.example.evil/path" }],
        ["navigate", { url: "https://name@approved.example/path" }],
        ["tabs_create", {}], ["navigate", { action: "back" }], ["navigate", { action: "reload" }],
        ["select_tab", { bringToFront: true }], ["wait", { urlContains: "secret" }],
        ["click", { selector: "a", expectNewTab: true }],
    ]) {
        assert.equal((await request(name, { ...options, permittedOrigins })).errorCode, "policy_denied");
    }
    assert.deepEqual(touched, []);
    browser.tabs.get = async () => ({ id: 1, url: "https://redirected.example/private", title: "Secret" });
    const result = await request("navigate", { url: "https://approved.example/path", permittedOrigins });
    assert.equal(result.success, true, result.error);
    assert.doesNotMatch(JSON.stringify(result), /redirected|private|Secret/);
});

test("guarded inactive edits contact only the owned hidden document, without injection or replay", async () => {
    const params = { ownedOnly: true, requireHidden: true, permittedOrigins: ["https://blocked.example"], uid: "f0e1" };
    for (const [active, visibility, code] of [[true, "hidden", "background_unavailable"], [false, "visible", "outcome_unverified"],
        [false, null, "reply_lost"], [false, "throw", "reply_lost"], [false, "hidden", undefined]]) {
        const { browser, evaluate, request, touched } = loadBackground();
        evaluate('grantedOrigins.add("https://blocked.example"); recordAgentTab(1, "port-undefined")');
        browser.tabs.get = async () => ({ id: 1, active, url: "https://blocked.example/" });
        let edits = 0;
        browser.tabs.sendMessage = async (_id, { action, params: sent }) => {
            if (action === "ping") return { data: { ready: true, generation: 3 } };
            assert.equal(action, "click");
            assert.equal(sent.requireHidden, true);
            edits++;
            if (visibility === "throw") throw new Error("Receiving end does not exist");
            return visibility ? { pageVisibility: visibility, data: "clicked" } : undefined;
        };
        for (const bad of [{ force: true }, { doubleClick: true }, { uid: undefined }, { actionTimeout: 5 }]) {
            assert.equal((await request("click", { ...params, ...bad })).success, false);
        }
        const response = await request("click", params);
        assert.equal(response.errorCode, code, response.error);
        assert.equal(response.success, !code);
        assert.equal(edits, active ? 0 : 1);
        assert.deepEqual(touched, []);
    }
});

function inactiveHarness(reply) {
    const { browser, evaluate, request, touched } = loadBackground();
    evaluate('grantedOrigins.add("https://blocked.example"); recordAgentTab(1, "port-undefined")');
    const tab = { id: 1, active: false, incognito: false, url: "https://blocked.example/" };
    const sent = [];
    browser.tabs.get = async () => ({ ...tab });
    browser.webNavigation.getAllFrames = async () => { touched.push("frames"); return []; };
    browser.scripting.executeScript = async () => { touched.push("script"); return []; };
    browser.tabs.sendMessage = async (_id, message, options) => {
        sent.push({ ...message, options });
        const result = reply?.(message, tab);
        if (result) return result;
        if (message.action === "ping") return { data: { ready: true, generation: 3 } };
        return { pageVisibility: "hidden", data: { matched: true } };
    };
    return { sent, touched, request: (action, args = {}) => request(action, {
        ownedOnly: true, requireHidden: true, managed: true, permittedOrigins: ["https://blocked.example"], ...args,
    }) };
}

test("inactive reads and waits stay in one installed listener and do not probe permissions", async () => {
    for (const [action, args] of [["snapshot"], ["find", { selector: "#f", frameId: 5 }],
        ["read_page", { format: "snapshot" }], ["wait", { selector: "#f", expectCount: 0 }]]) {
        const { request, sent, touched } = inactiveHarness();
        const result = await request(action, args);
        assert.equal(result.success, true, result.error);
        assert.deepEqual(sent.map((item) => item.action), ["ping", action]);
        assert.equal(sent[1].options.frameId, args?.frameId ?? 0);
        assert.equal(sent[1].params.requireHidden, true);
        assert.deepEqual(touched, []);
    }
});

test("inactive mode checks the selected tab again after ping and after waiting", async () => {
    for (const phase of ["ping", "wait", "click"]) {
        const { request, sent, touched } = inactiveHarness(({ action }, tab) => {
            if (action === phase) tab.active = true;
        });
        const result = phase === "wait" ? await request("wait", { text: "Ready" }) : await request("click", { uid: "f0e1" });
        assert.equal(result.errorCode, phase === "click" ? "outcome_unverified" : "background_unavailable");
        assert.equal(sent.length, phase === "ping" ? 1 : 2);
        assert.deepEqual(touched, []);
    }
});

test("inactive guards reject incompatible edits before messaging, and timeouts never advise activation", async () => {
    const { request, sent, touched } = inactiveHarness(({ action }) => action === "wait"
        ? { error: "bring the tab forward", errorCode: "page_hidden", pageVisibility: "hidden" } : null);
    for (const args of [{ native: true }, { trace: true }, { x: 1, y: 2 }, { selector: "#extra" }, { expectTimeout: 4 },
        { frameId: 2 }, { contextClick: true }, { transfer: { frameId: 8 } }]) {
        assert.equal((await request("click", { uid: "f0e1", ...args })).success, false);
    }
    assert.deepEqual(sent, []);
    const result = await request("wait", { selector: "#ready" });
    assert.equal(result.errorCode, "page_hidden");
    assert.equal(result.recoveryAction, "inspect_error");
    assert.doesNotMatch(result.error, /bring|activate|select_tab/);
    assert.deepEqual(touched, []);
});

test("frame listing withholds ungranted origins, URLs and excess entries", async () => {
    const { evaluate, browser, request } = loadBackground();
    evaluate('grantedOrigins.add("https://blocked.example"); ensureTabAccess = async () => {}');
    browser.webNavigation.getAllFrames = async () => Array.from({ length: 202 }, (_, i) => ({
        frameId: i, parentFrameId: i ? 0 : -1, url: i ? "https://private.test/path" : "https://blocked.example/path",
    }));
    const result = await request("read_page", { format: "frames" });
    assert.equal(result.success, true, result.error);
    const frames = JSON.parse(result.data);
    assert.equal(frames.truncated, true);
    assert.equal(frames.items.length, 200);
    assert.equal(frames.items[0].origin, "https://blocked.example");
    assert.equal(frames.items[1].origin, null);
    assert.doesNotMatch(result.data, /private|path/);
});

test("explicit reload bypass requests the browser cache option only once", async () => {
    const harness = loadBackground();
    const calls = [];
    harness.browser.tabs.reload = async (id, options) => calls.push([id, options?.bypassCache]);
    const reply = await harness.request("navigate", { action: "reload", bypassCache: true });
    assert.equal(reply.success, true);
    assert.deepEqual(calls, [[1, true]]);
});

test("detailed frame reads require a matching URL and listener at a granted origin", async () => {
    const { evaluate, browser, request } = loadBackground();
    evaluate('grantedOrigins.add("https://blocked.example"); ensureTabAccess = async () => {}');
    const url = "https://blocked.example/title?token=secret";
    browser.webNavigation.getAllFrames = async () => [url, url, "https://private.example/"].map((url, frameId) =>
        ({ frameId, parentFrameId: frameId ? 0 : -1, url }));
    const probes = [];
    browser.tabs.sendMessage = async (_, message) => {
        probes.push(message.frameId);
        assert.equal(message.params.permittedOrigins[0], "https://blocked.example");
        return { data: { href: message.frameId ? "https://blocked.example/changed" : url, textLength: 345 } };
    };
    const data = JSON.parse((await request("read_page", { format: "frames", details: true })).data);
    assert.deepEqual(probes, [0, 1]);
    assert.equal(data.items[0].textLength, 345);
    assert.equal(data.items[0].href, "https://blocked.example/title?token=[redacted]");
    assert.equal(data.items[1].href, null);
    assert.equal(data.items[1].textLength, null);
    assert.equal(data.items[2].origin, null);
});
