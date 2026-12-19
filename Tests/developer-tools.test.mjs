import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { extensionSource } from "./helpers/extension-sources.mjs";

const origin = "https://qa.example";
function setup() {
    const calls = [];
    const window = { origin, fetch: async (...args) => { calls.push(args); return "original"; } };
    const context = vm.createContext({
        window, location: { origin }, document: { baseURI: origin + "/" }, navigator: { geolocation: {} },
        URL, Request, Response, AbortController, TextEncoder, btoa, setTimeout, clearTimeout,
    });
    vm.runInContext(extensionSource("background-developer.js"), context);
    return { context, calls, window, configure: (args) => context.configureTestPage(origin, args) };
}

test("test storage verifies a mutation without leaking values on writes", () => {
    const { window, context } = setup();
    const values = new Map();
    window.sessionStorage = { setItem: (k, v) => values.set(k, v), getItem: (k) => values.get(k) ?? null, removeItem: (k) => values.delete(k) };
    const send = (operation, value) => context.testStorage(origin, { area: "session", key: "demo", operation, value });
    assert.equal(send("set", "test").result.value, undefined);
    assert.equal(send("get").result.value, "test");
    assert.equal(send("set", "x".repeat(8193)), null);
    assert.equal(send("remove").ok, true);
    assert.equal(send("get").result.value, null);
    const bulk = (args) => context.testStorage(origin, { area: "session", ...args });
    assert.equal(bulk({ operation: "import", values: { one: "1", invalid: "x".repeat(8193) } }), null);
    assert.equal(values.size, 0);
    assert.equal(bulk({ operation: "import", values: { one: "1", two: "2" } }).result.count, 2);
    const result = bulk({ operation: "export", keys: ["two", "absent"] }).result;
    assert.deepEqual({ ...result.values }, { two: "2" });
    assert.deepEqual([...result.missing], ["absent"]);
    values.clear();
    window.origin = "null";
    assert.equal(send("set", "test").denied, true);
    assert.equal(values.size, 0);
});

test("fetch fixtures are exact GET rules, bounded in time, and reversible", async (t) => {
    const { configure, window, calls, context } = setup();
    const original = window.fetch;
    const reset = () => configure({ operation: "reset" });
    t.after(reset);
    assert.ok(configure({ operation: "mock", path: "/api?id=2", body: '{"ok":true}', status: 201 }).ok);
    assert.equal(configure({ operation: "offline", path: "/api" }), null);
    const response = await window.fetch(new Request(origin + "/api?id=2"));
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(await window.fetch("/api?id=2", { method: "POST" }), "original");
    assert.equal(await window.fetch("/api?id=3"), "original");
    assert.equal(await window.fetch("https://elsewhere.example/api?id=2"), "original");
    assert.equal(configure({ operation: "status" }).hits, 1);
    assert.equal(calls.length, 3);
    reset();
    assert.equal(window.fetch, original);
    configure({ operation: "offline", path: "/api" });
    await assert.rejects(window.fetch("/api"), /Offline/);
    reset();
    configure({ operation: "delay", path: "/api", delayMs: 1 });
    assert.equal(await window.fetch("/api"), "original");
    const later = window.fetch = async () => "later";
    reset();
    assert.equal(window.fetch, later);
    assert.equal(configure({ operation: "mock", path: "//other.example/" }), null);
    context.location.origin = "https://other.example";
    assert.ok(configure({ operation: "status" }).denied);
});

test("the location override expires and restores inherited methods", async (t) => {
    const { configure, context } = setup();
    const geo = Object.create({ getCurrentPosition: () => "original" });
    context.navigator.geolocation = geo;
    t.after(() => configure({ operation: "reset" }));
    const result = configure({ operation: "location", latitude: 12, longitude: -20 });
    const position = await new Promise((resolve) => geo.getCurrentPosition(resolve));
    assert.equal(position.coords.longitude, -20);
    context.Date = { now: () => result.expires + 1 };
    assert.equal(geo.getCurrentPosition(), "original");
    assert.equal(Object.hasOwn(geo, "getCurrentPosition"), false);
});

test("downloads reject redirects, excess bytes, non-200 and mismatched origins", async () => {
    const { context } = setup();
    let calls = 0;
    let response = new Response("hello");
    context.fetch = async (url, options) => {
        calls++;
        assert.equal(options.redirect, "error");
        assert.equal(options.credentials, "same-origin");
        assert.equal(options.mode, "same-origin");
        return response;
    };
    const download = (path = "/file") => context.downloadFromPage(origin, { path });
    assert.equal((await download("//untrusted.test/file")).denied, true);
    assert.equal(calls, 0);
    assert.deepEqual({ ...(await download()).result }, { base64: "aGVsbG8=", bytes: 5 });
    for (response of [{ status: 200, redirected: true }, new Response("partial", { status: 206 }),
        new Response("huge", { headers: { "Content-Length": "4200000" } }), new Response(new Uint8Array(4194305))]) {
        assert.equal(await download(), null);
    }
    context.window.origin = "null";
    assert.equal((await download()).denied, true);
});

test("test cookies use the reserved HTTPS host namespace and ignore other cookies", () => {
    const { context } = setup();
    let current = "other=hidden";
    let assignment;
    Object.defineProperty(context.document, "cookie", {
        get() { return current; },
        set(value) {
            assignment = value;
            current = "other=hidden" + (value.includes("Max-Age=0") ? "" : "; " + value.split(";")[0]);
        },
    });
    const call = (operation, value, key = "cookie/theme") => context.testStorage(origin, { area: "cookie", key, operation, value });
    assert.equal(call("get").result.value, null);
    assert.equal(call("get", undefined, "other"), null);
    assert.ok(call("set", "value; x=1").ok);
    assert.equal(assignment, "__Host-MCPSafari-theme=value%3B%20x%3D1; Path=/; Secure; SameSite=Strict");
    assert.equal(call("get").result.value, "value; x=1");
    assert.equal(call("set", "é".repeat(513)), null);
    assert.ok(call("remove").ok);
    assert.equal(current, "other=hidden");
});

test("read only one approved IndexedDB string and avoid creating missing databases", async () => {
    const { context, window } = setup();
    let opened = 0;
    let closed = 0;
    let value = "hello";
    const db = {
        transaction(store, mode) {
            assert.equal(mode, "readonly");
            assert.equal(store, "items");
            return { objectStore: () => ({ get(id) {
                assert.equal(id, "test");
                const read = { result: value };
                queueMicrotask(() => read.onsuccess());
                return read;
            } }) };
        },
        close() { closed++; },
    };
    window.indexedDB = {
        databases: async () => [{ name: "qa", version: 2 }, { name: "not-approved" }],
        open(name) {
            opened++;
            assert.equal(name, "qa");
            const request = { result: db };
            queueMicrotask(() => request.onsuccess());
            return request;
        },
    };
    const list = await context.testStorage(origin, { area: "indexedDB", operation: "list", databases: ["qa"] });
    assert.deepEqual(JSON.parse(JSON.stringify(list.result.databases)), [{ name: "qa", version: 2 }]);
    const call = (key, operation = "get") => context.testStorage(origin, { area: "indexedDB", key, operation });
    assert.equal(await call("idb/other/items/test"), null);
    assert.equal(await call("idb/qa/items/test", "remove"), null);
    assert.equal(opened, 0);
    assert.equal((await call("idb/qa/items/test")).result.value, "hello");
    value = { note: "unsupported" };
    assert.equal(await call("idb/qa/items/test"), null);
    assert.equal(closed, 2);
});

function qaBridge() {
    const { context } = setup();
    const tab = { url: origin + "/item", incognito: false };
    const calls = [];
    const probes = [];
    const params = { tabId: 7, ownedOnly: true, managed: true, permittedOrigins: [origin] };
    Object.assign(context, {
        agentTabs: new Set([7]),
        ownershipFailure: () => Object.assign(Error("denied"), { code: "tab_not_owned" }),
        PERMISSION_DEADLINE_MS: 1,
        withDeadline: (result) => result,
        originOfUrl: (url) => new URL(url).origin,
        ensureTabAccess: async (id) => { probes.push(id); },
        browser: {
            tabs: { get: async () => tab },
            scripting: { executeScript: async (input) => {
                calls.push(input);
                return [{ result: { ok: true, result: {}, operation: input.args[1].operation,
                    hits: 0, expires: Date.now() + 10000 } }];
            } },
        },
    });
    return { context, tab, calls, probes, send: (action, args) => context.runDeveloperTool(action, { ...params, ...args }) };
}

test("QA checks tab grants before any access probe, rechecks redirects and refuses expired storage steps", async () => {
    const { context, tab, calls, probes, send } = qaBridge();
    const args = { operation: "get", area: "local", key: "test" };
    const read = (overrides) => send("site_storage", { ...args, ...overrides });
    for (const overrides of [{ managed: false }, { tabId: 8 }, { frameId: 1 }, { permittedOrigins: ["https://other.example"] }]) {
        await assert.rejects(read(overrides), { code: "tab_not_owned" });
    }
    tab.incognito = true;
    await assert.rejects(read(), { code: "tab_not_owned" });
    tab.incognito = false;
    await assert.rejects(read({ qaDeadlineMs: Date.now() - 1 }), { code: "batch_timeout" });
    assert.deepEqual(probes, []);
    context.ensureTabAccess = async () => { tab.url = "https://different.example/"; };
    await assert.rejects(read(), { code: "tab_not_owned" });
    assert.deepEqual(calls, []);
    assert.equal(context.testStorage(origin, { ...args, operation: "set", value: "demo" }, Date.now() - 1), null);
    assert.equal(context.configureTestPage(origin, { operation: "device", device: "phone" }, Date.now() - 1), null);
});

test("QA sends only serializable operation arguments into the intended top-frame world", async () => {
    const { calls, send } = qaBridge();
    const values = { demo: "", second: "🌿" };
    for (const [tool, world, args] of [
        ["site_storage", "ISOLATED", { area: "session", operation: "import", values }],
        ["site_storage", "ISOLATED", { area: "session", operation: "export", keys: ["demo", "second"] }],
        ["download", "ISOLATED", { path: "/report" }],
        ["page_fixture", "MAIN", { operation: "location", latitude: 0, longitude: -0.5 }],
        ["page_fixture", "MAIN", { operation: "mock", body: "false", path: "/data", status: 202 }],
    ]) {
        await send(tool, { ...args, filename: "secret.txt", auth: "secret", sha256: "ignored" });
        const input = calls.at(-1);
        assert.equal(input.world, world);
        assert.deepEqual({ ...input.target }, { tabId: 7 });
        assert.deepEqual(JSON.parse(JSON.stringify(input.args)), [origin, args]);
        assert.ok(Object.values(input.args[1]).every((v) => v !== undefined));
    }
});

test("malformed and oversized QA requests are rejected without probing or injecting", async () => {
    const { send, probes, calls } = qaBridge();
    for (const [action, args] of [
        ["download", { path: "/\\elsewhere" }], ["download", { path: "//other.example" }],
        ["download", { path: "/" + "é".repeat(1024) }],
        ["page_fixture", { operation: "location", latitude: false, longitude: 1 }],
        ["page_fixture", { operation: "delay", path: "/report", delayMs: 5001 }],
        ["page_fixture", { operation: "mock", path: "/report", body: "secret" }],
        ["page_fixture", { operation: "mock", path: "/report", body: "true", status: 204 }],
        ["site_storage", { area: "cookie", key: "test", operation: "get" }],
        ["site_storage", { area: "local", operation: "import", values: { a: "ok", b: "é".repeat(4097) } }],
        ["site_storage", { area: "session", operation: "export", keys: ["a", "a"] }],
    ]) {
        await assert.rejects(send(action, args), { code: "invalid_input" });
    }
    assert.deepEqual(probes, []);
    assert.deepEqual(calls, []);
});

test("page errors and malformed fixture acknowledgments cannot leak data or cause replay", async () => {
    for (const result of [{ operation: "private" }, { operation: "offline", hits: -1 }, null]) {
        const { context, send } = qaBridge();
        let calls = 0;
        context.browser.scripting.executeScript = async () => {
            calls++;
            if (!result) throw Error("private");
            return [{ result: { ok: true, ...result, data: "private" } }];
        };
        await assert.rejects(send("page_fixture", { operation: "status" }), (error) => {
            assert.doesNotMatch(error.message, /private/);
            return error.code === "outcome_unverified" && error.retryable === false;
        });
        assert.equal(calls, 1);
    }
});

test("downloads refuse short streams and cross-origin response URLs", async () => {
    const { context } = setup();
    const download = () => context.downloadFromPage(origin, { path: "/file" });
    context.fetch = async () => new Response("abc", { headers: { "Content-Length": "4" } });
    assert.equal(await download(), null);
    context.fetch = async () => Object.defineProperty(new Response("abc"), "url", { value: "https://other.example/" });
    assert.equal(await download(), null);
    context.fetch = async () => new Response("abc", { headers: { "Content-Length": "12", "Content-Encoding": "gzip" } });
    assert.equal((await download()).result.bytes, 3);
});

test("directory mocks handle async GET XHR and fetch without matching siblings, foreign origins or POST", async (t) => {
    const { window, configure, context, calls } = setup();
    Object.assign(context, { Event, DOMException });
    const Native = window.XMLHttpRequest = class extends EventTarget {
        open() {}
        send() { calls.push("xhr"); }
    };
    t.after(() => configure({ operation: "reset" }));
    assert.ok(configure({ operation: "mock", path: "/api/", pathMatch: "prefix", body: '{"id":2}', status: 201 }).ok);
    const xhr = new window.XMLHttpRequest();
    xhr.open("GET", "/api/order?test=1");
    xhr.responseType = "json";
    const done = new Promise(resolve => xhr.addEventListener("loadend", resolve, { once: true }));
    xhr.send();
    assert.throws(() => xhr.send(), { name: "InvalidStateError" });
    await done;
    assert.equal(xhr.status, 201);
    assert.equal(xhr.response.id, 2);
    assert.equal(xhr.getResponseHeader("Content-Type"), "application/json");
    xhr.open("GET", "/api/");
    xhr.send();
    xhr.abort();
    assert.equal(xhr.status, 0);
    xhr.open("POST", "/api/");
    xhr.send();
    assert.equal((await window.fetch("/api/sub?test=1")).status, 201);
    await window.fetch("https://elsewhere.example/api/");
    await window.fetch("/api-other/");
    assert.equal(calls.length, 3);
    assert.equal(configure({ operation: "status" }).hits, 3);
    configure({ operation: "reset" });
    assert.equal(window.XMLHttpRequest, Native);
});

test("throttled fetch respects abort and adds capped size-based delay only to same-origin responses", async (t) => {
    const { window, configure, context } = setup();
    t.after(() => configure({ operation: "reset" }));
    const delays = [];
    let url = origin + "/items";
    window.fetch = async () => ({ url, headers: new Headers({ "Content-Length": "500000" }) });
    assert.ok(configure({ operation: "delay", path: "/items", profile: "4g" }).ok);
    const controller = new AbortController();
    const pending = window.fetch("/items", { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    context.setTimeout = (fn, ms) => { delays.push(ms); queueMicrotask(fn); };
    await window.fetch("/items");
    url = "https://elsewhere.example/items";
    await window.fetch("/items");
    assert.deepEqual(delays, [170, 5000, 170]);
});

test("location watches deliver a static fix, allow cancellation and restore original methods", async (t) => {
    const { configure, context } = setup();
    const geo = context.navigator.geolocation;
    const original = () => 42;
    Object.assign(geo, { getCurrentPosition: original, watchPosition: original, clearWatch: original });
    t.after(() => configure({ operation: "reset" }));
    assert.ok(configure({ operation: "location", latitude: 1, longitude: 2, accuracy: 0 }).ok);
    geo.clearWatch(geo.watchPosition(() => assert.fail("cancelled")));
    const point = await new Promise(resolve => geo.watchPosition(resolve));
    assert.equal(point.coords.accuracy, 0);
    assert.equal(point.coords.longitude, 2);
    configure({ operation: "reset" });
    assert.equal(geo.watchPosition, original);
    assert.equal(geo.clearWatch, original);
});

test("device sizing requires a dedicated single-tab QA window, with identity and sizing restored on reset", async (t) => {
    const { context, tab, send } = qaBridge();
    const args = { operation: "device", device: "phone", viewportWidth: 390, viewportHeight: 844, userAgent: "QA" };
    Object.assign(tab, { id: 7, active: true, windowId: 5 });
    const nav = context.navigator;
    t.after(() => context.configureTestPage(origin, { operation: "reset" }));
    Object.assign(context, {
        qaWindows: new Map(), tabOwners: new Map([[7, "run"]]), sizingWindows: new Set(), viewportRestores: new Map(),
        resizeViewport: async () => ({ restoreAvailable: true }), restoreViewport: async () => ({ matched: true }),
    });
    context.browser.scripting.executeScript = async input => [{ result: context.configureTestPage(...input.args) }];
    await assert.rejects(send("page_fixture", args), { code: "tab_not_owned" });
    context.qaWindows.set(7, { windowId: 5, owner: "run" });
    context.browser.tabs.query = async () => [tab, { id: 9 }];
    await assert.rejects(send("page_fixture", args), { code: "tab_not_owned" });
    assert.equal(nav.platform, undefined);
    context.browser.tabs.query = async () => [tab];
    assert.ok((await send("page_fixture", args)).window.restoreAvailable);
    assert.equal(nav.platform, "iPhone");
    assert.equal(nav.userAgent, "QA");
    assert.equal(nav.maxTouchPoints, 5);
    assert.ok((await send("page_fixture", { operation: "reset" })).window.matched);
    assert.equal(nav.platform, undefined);
    for (const [device, platform] of [["iphone-18-pro", "iPhone"], ["ipad-air-11", "MacIntel"], ["pixel-7", "Linux armv8l"]]) {
        await send("page_fixture", { ...args, device, userAgent: undefined });
        assert.equal(nav.platform, platform);
        assert.equal(nav.maxTouchPoints, 5);
        await send("page_fixture", { operation: "reset" });
    }
    Object.defineProperty(nav, "userAgent", { value: "locked" });
    await assert.rejects(send("page_fixture", args), { code: "outcome_unverified" });
    assert.equal(nav.platform, undefined);
    assert.equal(nav.userAgent, "locked");
});

test("multi-key reads and confirmed clearing stay inside the approved keys", () => {
    const { context, window } = setup();
    const map = new Map([["other", "preserve"], ["demo", "value"], ["__proto__", "text"]]);
    window.localStorage = { getItem: k => map.get(k) ?? null, removeItem: k => map.delete(k) };
    const send = (operation, extra = {}) => context.testStorage(origin, {
        area: "local", operation, keys: ["demo", "absent", "__proto__"], ...extra,
    });
    assert.deepEqual([...send("list").result.keys], ["demo", "__proto__"]);
    assert.deepEqual({ ...send("get").result.values }, { demo: "value", ["__proto__"]: "text" });
    assert.equal(send("clear"), null);
    assert.equal(map.size, 3);
    assert.equal(send("clear", { confirm: true }).ok, true);
    assert.deepEqual([...map], [["other", "preserve"]]);
});

test("synthetic cookie import checks every name before any write", () => {
    const { context } = setup();
    let assigned = "";
    Object.defineProperty(context.document, "cookie", {
        get: () => "real=preserve; " + assigned.split(";")[0],
        set: value => { assigned = value; },
    });
    const send = args => context.testStorage(origin, { area: "cookie", ...args });
    const key = "cookie/theme";
    assert.equal(send({ operation: "import", values: { [key]: "light", real: "x" } }), null);
    assert.equal(assigned, "");
    assert.ok(send({ operation: "import", values: { [key]: "light" } }).ok);
    assert.deepEqual({ ...send({ operation: "export", keys: [key] }).result.values }, { [key]: "light" });
    assert.ok(send({ operation: "set", key, value: "dark", maxAge: 120 }).ok);
    assert.match(assigned, /Max-Age=120; Path=\/; Secure; SameSite=Strict/);
    assert.equal(send({ operation: "set", key, value: "dark", maxAge: "120; Domain=bad" }), null);
});

test("store sampling bounds cursors and declines non-JSON values", async () => {
    const { context, window } = setup();
    let first = { color: "blue" };
    const calls = [];
    window.indexedDB = {
        databases: async () => [{ name: "demo" }],
        open: () => {
            const open = { result: { close() {}, transaction(store, mode) {
                calls.push([store, mode]);
                return { objectStore: () => ({ openCursor() {
                    const read = {};
                    const advance = key => queueMicrotask(() => {
                        read.result = { key, value: first, continue: () => advance(key + 1) };
                        read.onsuccess();
                    });
                    advance(1);
                    return read;
                } }) };
            } } };
            queueMicrotask(() => open.onsuccess());
            return open;
        },
    };
    const scan = limit => context.testStorage(origin, { area: "indexedDB", operation: "get", key: "idb/demo/sample", limit });
    assert.equal(await scan(51), null);
    const { result } = await scan(2);
    assert.equal(result.records.length, 2);
    assert.equal(result.records[1].value.color, "blue");
    assert.equal(result.truncated, true);
    assert.deepEqual(calls, [["sample", "readonly"]]);
    first.self = first;
    assert.equal(await scan(1), null);
    first = new Date();
    assert.equal(await scan(1), null);
});

function mockPage(t, routes) {
    const page = setup();
    const { context, window, configure, calls } = page;
    Object.assign(context, { Event, DOMException, Blob });
    window.XMLHttpRequest = class extends EventTarget {
        open(method) {
            if (method === "invalid") throw new Error("invalid method");
            this.dispatchEvent(new Event("readystatechange"));
        }
        send() { calls.push("native XHR"); }
    };
    t.after(() => configure({ operation: "reset" }));
    const report = configure({ operation: "mock", routes });
    assert.equal(report.ok, true);
    return { ...page, report };
}

test("ordered method templates and bodyless responses use a single fixture with bounded counters", async t => {
    const { window, configure, calls } = mockPage(t, [
        { path: "/orders/test", method: "POST", status: 409, body: '{"exists":true}' },
        { path: "/orders/:id", method: "POST", pathMatch: "template", status: 201, body: '{"ok":true}' },
        { path: "/orders/", pathMatch: "prefix", method: "HEAD" },
        { path: "/orders/1", method: "DELETE", status: 204 },
    ]);
    const body = { get body() { throw new Error("must never read request body"); } };
    const result = await window.fetch("/orders/test#ignored", Object.assign(body, { method: "post" }));
    assert.equal(result.status, 409);
    assert.equal(result.url, origin + "/orders/test");
    const request = new Request(origin + "/orders/item-1?qty=3", { method: "POST", body: "private" });
    assert.equal((await window.fetch(request)).status, 201);
    assert.equal(request.bodyUsed, false);
    assert.equal((await window.fetch("/orders/1", { method: "HEAD" })).body, null);
    assert.equal((await window.fetch("/orders/1", { method: "DELETE" })).body, null);
    for (const url of ["/orders/", "/orders/a/b", "/orders/%2F", "https://other.example/orders/id", "/order/id"]) {
        await assert.rejects(window.fetch(url, { method: "POST" }), /Blocked/);
    }
    const status = configure({ operation: "status" });
    assert.deepEqual([...status.routeHits], [1, 1, 1, 1]);
    assert.equal(status.hits, 4);
    assert.equal(status.blocked, 5);
    assert.ok(!JSON.stringify(status).includes("private"));
    assert.deepEqual(calls, []);
});

test("write mocks never replay sync, expired, invalidated or reset requests against the network", async t => {
    const { window, context, calls, report, configure } = mockPage(t, [
        { path: "/orders/:id", method: "PATCH", pathMatch: "template", body: "{}" },
    ]);
    const xhr = new window.XMLHttpRequest();
    assert.throws(() => xhr.open("PATCH", "/orders/1", false), /Blocked/);
    assert.throws(() => xhr.send(), { name: "InvalidStateError" });
    assert.throws(() => xhr.open("PATCH", "/no-match"), /Blocked/);
    assert.throws(() => xhr.send(), { name: "InvalidStateError" });
    const controller = new AbortController();
    const pending = window.fetch("/orders/1", { method: "PATCH", signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    const held = window.fetch;
    let reads = 0;
    await assert.rejects(held("/elsewhere", { get method() { return reads++ === 0 ? "GET" : "PATCH"; } }), /Blocked/);
    xhr.open("PATCH", "/orders/1");
    context.Date = { now: () => report.expires + 1 };
    assert.throws(() => xhr.send(), /Blocked/);
    await assert.rejects(held("/orders/1", { method: "PATCH" }), /Blocked/);
    assert.equal(configure({ operation: "status" }).operation, undefined);
    assert.deepEqual(calls, []);
});

test("mock XHR delivers headers, loading and progress, permits reentrant reuse and respects cancellation", async t => {
    const { window, calls, configure } = mockPage(t, [
        { method: "PUT", path: "/order/1", body: '{"id":1}', status: 201 },
        { method: "DELETE", path: "/order/1", status: 204 },
    ]);
    const xhr = new window.XMLHttpRequest();
    const events = [];
    xhr.addEventListener("readystatechange", () => events.push(xhr.readyState));
    for (const event of ["loadstart", "load", "abort", "error", "loadend", "progress"]) {
        xhr.addEventListener(event, () => events.push(event));
    }
    let headers;
    xhr.addEventListener("readystatechange", () => {
        if (xhr.readyState === 2) headers = xhr.getResponseHeader("content-type");
    });
    xhr.open("PUT", "/order/1");
    xhr.responseType = "json";
    const completed = new Promise(resolve => xhr.addEventListener("loadend", resolve, { once: true }));
    xhr.send("private");
    await completed;
    assert.deepEqual(events, [1, "loadstart", 2, 3, "progress", 4, "load", "loadend"]);
    assert.equal(headers, "application/json");
    assert.equal(xhr.response.id, 1);
    assert.throws(() => xhr.responseText, { name: "InvalidStateError" });

    events.length = 0;
    xhr.addEventListener("load", () => {
        xhr.open("DELETE", "/order/1");
        xhr.send();
    }, { once: true });
    const deleted = new Promise(resolve => xhr.addEventListener("loadend", resolve, { once: true }));
    xhr.open("PUT", "/order/1");
    xhr.send();
    await deleted;
    assert.deepEqual(events.slice(-5), ["loadstart", 2, 4, "load", "loadend"]);
    assert.equal(xhr.status, 204);
    assert.equal(xhr.response, null);

    events.length = 0;
    const aborted = new Promise(resolve => xhr.addEventListener("loadend", resolve, { once: true }));
    xhr.open("PUT", "/order/1");
    xhr.send();
    configure({ operation: "reset" });
    await aborted;
    assert.deepEqual(events, [1, "loadstart", 4, "abort", "loadend"]);
    assert.equal(xhr.readyState, 0);
    assert.equal(xhr.status, 0);
    assert.deepEqual(calls, []);
});

test("bridge rejects malformed route tables before touching the page and validates mock counters", async () => {
    const { send, context, probes, calls } = qaBridge();
    const route = { method: "POST", pathMatch: "template", path: "/orders/:id", body: "{}" };
    const large = { ...route, contentType: "text/plain", body: "é".repeat(9000) };
    for (const routes of [
        [], Array(9).fill(route), [null], [large, large], [{ ...route, method: "TRACE" }],
        [route, { ...route, path: "//elsewhere/orders/:id" }], [route, { ...route, headers: { private: "secret" } }],
        ...["/:id", "/orders/:id.:type", "/orders/:id/:id", "/orders/:id?", "/orders/../:id",
            "/orders/:id/.*", "/orders/:id/%2f"].map(path => [{ ...route, path }]),
    ]) {
        await assert.rejects(send("page_fixture", { operation: "mock", routes }), { code: "invalid_input" });
    }
    assert.deepEqual(probes, []);
    assert.deepEqual(calls, []);
    await assert.rejects(send("page_fixture", { operation: "status", routes: [route] }), { code: "invalid_input" });
    const args = { operation: "mock", routes: [route] };
    await send("page_fixture", args);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].args[1])), args);
    const result = { ok: true, operation: "mock", hits: 1, expires: Date.now() + 10000, routeHits: [1], blocked: 2 };
    context.browser.scripting.executeScript = async () => [{ result }];
    assert.equal((await send("page_fixture", args)).blocked, 2);
    result.routeHits = ["secret"];
    await assert.rejects(send("page_fixture", args), { code: "outcome_unverified" });
});

test("combined test state is origin-bound, merges changed entries once and verifies without disclosure", () => {
    const { context, window } = setup();
    const local = new Map([["theme", "light"], ["other", "ignored"]]);
    const session = new Map([["cart", "42"]]);
    let writes = 0;
    for (const [area, map] of [["localStorage", local], ["sessionStorage", session]]) {
        window[area] = { getItem: key => map.get(key) ?? null, setItem(key, value) { writes++; map.set(key, value); } };
    }
    let cookie = "__Host-MCPSafari-layout=compact";
    Object.defineProperty(context.document, "cookie", {
        get: () => "other=ignored; " + cookie,
        set(value) { writes++; cookie = value.split(";")[0]; }
    });
    const send = (operation, args) => context.testStorage(origin, { area:"state", operation, ...args });
    const output = send("export", { keys: ["theme", "cart", "cookie/layout"] }).result;
    const state = JSON.parse(JSON.stringify(output.state));
    assert.deepEqual(state, { origin, local:{ theme:"light" }, session:{ cart:"42" }, cookie:{"cookie/layout":"compact"} });
    assert.deepEqual([...output.missing.session], ["theme"]);
    assert.equal(send("verify", { state }).result.matched, true);
    local.set("theme", "sensitive fixture");
    cookie = "";
    const report = send("verify", { state }).result;
    assert.equal(report.matched, false);
    assert.equal(report.mismatches.length, 2);
    assert.doesNotMatch(JSON.stringify(report), /sensitive|light|compact/);
    for (const bad of [{ ...state, origin:"https://other.example" }, { ...state, cookie:{ invalid:"no" } },
        { ...state, session:{ cart:4 } }, { ...state, cookie:{ "cookie/layout":"a".repeat(1025) } }]) {
        assert.equal(send("import", { state:bad }), null);
        assert.equal(context.developerInputAllowed("site_storage", { area:"state", operation:"import", state:bad }, origin), false);
    }
    assert.equal(writes, 0);
    assert.equal(send("import", { state }).result.changed, 2);
    assert.equal(writes, 2);
    assert.equal(local.get("other"), "ignored");
    assert.equal(send("import", { state }).result.changed, 0);
    assert.equal(writes, 2);
    assert.equal(send("verify", { state }).result.matched, true);
});

test("reentrant fixture cleanup at XHR headers aborts before any response body and a failed reopen cannot send", async t => {
    const { window, calls, configure } = mockPage(t, [{ path: "/orders/1", body: '{"id":1}' }]);
    const xhr = new window.XMLHttpRequest();
    xhr.open("GET", "/orders/1");
    assert.throws(() => xhr.open("invalid", "/miss"), /invalid method/);
    assert.throws(() => xhr.send(), { name: "InvalidStateError" });
    xhr.open("GET", "/orders/1");
    const events = [];
    xhr.addEventListener("readystatechange", () => {
        events.push(xhr.readyState);
        if (xhr.readyState === 2) configure({ operation: "reset" });
    });
    xhr.addEventListener("abort", () => events.push("abort"));
    const ended = new Promise(resolve => xhr.addEventListener("loadend", resolve, { once: true }));
    xhr.send();
    await ended;
    assert.deepEqual(events, [2, 4, "abort"]);
    assert.equal(xhr.status, 0);
    assert.equal(xhr.responseText, "");
    assert.deepEqual(calls, []);
});

test("test namespaces page only valid names, disclose only selected values and refuse partial clearing", () => {
    const { window, context } = setup();
    const store = new Map([["other:x", "ignored"], ["demo2:a", "ignored"], ["demo:", "ignored"],
        ["demo:b", "second"], ["demo:a", "first"], ["demo:a/b", "ignored"]]);
    const reads = [];
    const changes = [];
    window.localStorage = {
        get length() { return store.size; },
        key: index => [...store.keys()][index],
        getItem: name => { reads.push(name); return store.get(name) ?? null; },
        removeItem(name) { changes.push(name); store.delete(name); },
    };
    const send = (operation, extra = {}) => context.testStorage(origin, { area: "local", prefix: "demo:", operation, ...extra });
    const first = send("export", { limit: 1 }).result;
    assert.deepEqual({ ...first.values }, { "demo:a": "first" });
    assert.equal(first.truncated, true);
    assert.equal(first.nextOffset, 1);
    assert.deepEqual(reads, ["demo:a"]);
    const second = send("get", { offset: first.nextOffset, limit: 1 }).result;
    assert.deepEqual({ ...second.values }, { "demo:b": "second" });
    assert.equal(second.nextOffset, null);
    assert.equal(second.truncated, false);
    assert.deepEqual([...send("list").result.keys], ["demo:a", "demo:b"]);
    assert.deepEqual([...send("list", { offset: 2 }).result.keys], []);
    assert.deepEqual(reads, ["demo:a", "demo:b"]);
    assert.equal(send("clear"), null);
    assert.equal(send("clear", { confirm: true, offset: 1 }), null);
    assert.equal(send("clear", { confirm: true, keys: ["other:x"] }), null);
    assert.deepEqual(changes, []);
    assert.equal(send("clear", { confirm: true }).result.count, 2);
    assert.deepEqual(changes, ["demo:a", "demo:b"]);
    assert.equal(send("clear", { confirm: true }).result.count, 0);
    for (let i = 0; i < 33; i++) store.set("demo:" + i, String(i));
    assert.equal(send("clear", { confirm: true }).scanLimit, true);
    assert.deepEqual(changes, ["demo:a", "demo:b"]);
    window.localStorage = { length: 4097, key() { assert.fail("Should not scan names"); } };
    assert.equal(send("list").scanLimit, true);
});

test("namespace cookie inspection stays inside the synthetic HTTPS host namespace", () => {
    const { context } = setup();
    const jar = new Map([["__Host-MCPSafari-demo-color", "sea%20green"], ["__Host-MCPSafari-other", "ignored"],
        ["demo-color", "ignored"], ["__Host-MCPSafari-demo-", "ignored"]]);
    const writes = [];
    Object.defineProperty(context.document, "cookie", {
        get() { return [...jar].map(([key, value]) => key + "=" + value).join("; "); },
        set(value) {
            const name = value.split("=")[0];
            assert.match(value, /Max-Age=0; Path=\/; Secure; SameSite=Strict$/);
            writes.push(name);
            jar.delete(name);
        },
    });
    const send = (operation, extra) => context.testStorage(origin, { area: "cookie", operation, prefix: "cookie/demo-", ...extra });
    assert.deepEqual({ ...send("get").result.values }, { "cookie/demo-color": "sea green" });
    assert.equal(send("clear", { confirm: true }).ok, true);
    assert.deepEqual(writes, ["__Host-MCPSafari-demo-color"]);
    assert.equal(jar.size, 3);
    assert.equal(send("get", { prefix: "cookie/" }), null);
});

test("invalid page requests fail before dispatch and a refused scan cannot signal success", async () => {
    const { probes, send, context } = qaBridge();
    for (const args of [
        { area: "local", operation: "list", prefix: "*" },
        { area: "local", operation: "list", prefix: "demo:", keys: ["other"] },
        { area: "local", operation: "clear", prefix: "demo:", limit: 1, confirm: true },
        { area: "local", operation: "export", prefix: "demo:", limit: 33 },
        { area: "session", operation: "import", prefix: "demo:", values: { other: "no" } },
        { area: "cookie", operation: "list", prefix: "demo:" },
        { area: "indexedDB", operation: "list", catalog: true, databases: ["demo"] },
        { area: "indexedDB", operation: "list", offset: 0, databases: [] },
        { area: "indexedDB", operation: "get", key: "idb/demo/items/row", offset: 5 },
        { area: "indexedDB", operation: "get", key: "idb/demo/items", offset: 1.5 },
        { area: "indexedDB", operation: "get", key: "idb/demo/items", offset: 1000001 },
    ]) {
        await assert.rejects(send("site_storage", args), { code: "invalid_input" });
    }
    assert.deepEqual(probes, []);
    context.browser.scripting.executeScript = async info => {
        assert.equal(info.args[1].prefix, "demo:");
        return [{ result: { scanLimit: true } }];
    };
    await assert.rejects(send("site_storage", { area: "local", operation: "list", prefix: "demo:" }),
        { code: "invalid_input", retryable: false });
});

test("database catalog is optional and store paging skips serialized rows using a read-only cursor", async () => {
    const { window, context } = setup();
    const visited = [];
    let opens = 0;
    window.indexedDB = {
        databases: async () => [{ name: "other", version: 1 }, { name: "demo", version: 5 }, { name: "ignored/unaddressable" }],
        open() {
            opens++;
            const db = {
                close() {},
                transaction(store, mode) {
                    assert.equal(mode, "readonly");
                    assert.equal(store, "items");
                    return { objectStore: () => ({ openCursor() {
                        const req = {};
                        const move = key => queueMicrotask(() => {
                            req.result = key > 4 ? null : {
                                key, get value() { visited.push(key); return "v" + key; },
                                advance: count => move(key + count), continue: () => move(key + 1),
                            };
                            req.onsuccess();
                        });
                        move(1);
                        return req;
                    } }) };
                },
            };
            const req = { result: db };
            queueMicrotask(() => req.onsuccess());
            return req;
        },
    };
    const call = extra => context.testStorage(origin, { area: "indexedDB", ...extra });
    const filtered = await call({ operation: "list", databases: ["other"] });
    assert.equal(filtered.result.databases.length, 1);
    assert.equal(filtered.result.unsupportedNames, 0);
    const first = await call({ operation: "list", catalog: true, limit: 1 });
    assert.equal(first.result.databases[0].name, "demo");
    assert.equal(first.result.unsupportedNames, 1);
    const next = await call({ operation: "list", catalog: true, limit: 1, offset: first.result.nextOffset });
    assert.equal(next.result.databases[0].name, "other");
    assert.equal(next.result.nextOffset, null);
    assert.equal(opens, 0);
    const read = offset => call({ operation: "get", key: "idb/demo/items", limit: 2, offset });
    const page = await read(1);
    assert.deepEqual(visited, [2, 3]);
    assert.equal(page.result.nextOffset, 3);
    assert.equal(page.result.records[0].value, "v2");
    const end = await read(page.result.nextOffset);
    assert.deepEqual(visited, [2, 3, 4]);
    assert.equal(end.result.nextOffset, null);
    assert.equal(end.result.truncated, false);
    assert.equal((await read(4)).result.records.length, 0);
});

test("state pages cover the sorted union of granted web keys and keep both values together", () => {
    const { window, context } = setup();
    const reads = [];
    function store(entries) {
        const values = new Map(entries);
        return {
            get length() { return values.size; },
            key: i => [...values.keys()][i],
            getItem(k) { reads.push(k); return values.get(k) ?? null; },
            removeItem(k) { values.delete(k); },
        };
    }
    window.localStorage = store([["other", "hidden"], ["demo:b", "L"], ["demo:a", "A"]]);
    window.sessionStorage = store([["demo:c", "C"], ["demo:b", "S"]]);
    const request = { area: "state", operation: "export", prefix: "demo:", limit: 2 };
    assert.equal(context.developerInputAllowed("site_storage", request, origin), true);
    const first = context.testStorage(origin, request).result;
    assert.deepEqual({ ...first.state.local }, { "demo:a": "A", "demo:b": "L" });
    assert.deepEqual({ ...first.state.session }, { "demo:b": "S" });
    assert.deepEqual([...first.missing.session], ["demo:a"]);
    assert.equal(first.nextOffset, 2);
    assert.deepEqual(reads, ["demo:a", "demo:b", "demo:a", "demo:b"]);
    assert.equal(context.testStorage(origin, { area: "state", operation: "verify", state: first.state }).result.matched, true);
    const last = context.testStorage(origin, { ...request, offset: first.nextOffset }).result;
    assert.deepEqual({ ...last.state.session }, { "demo:c": "C" });
    assert.equal(last.nextOffset, null);
    for (const extra of [{ keys: ["other"] }, { operation: "clear", confirm: true }, { state: first.state }, { limit: 33 }]) {
        assert.equal(context.developerInputAllowed("site_storage", { ...request, ...extra }, origin), false);
        assert.equal(context.testStorage(origin, { ...request, ...extra }), null);
    }
    const clear = { area: "local", operation: "clear", confirm: true, keys: ["demo:b"] };
    assert.equal(context.testStorage(origin, clear).result.count, 1);
    assert.equal(window.localStorage.getItem("demo:a"), "A");
    assert.equal(window.localStorage.getItem("other"), "hidden");
    assert.equal(window.sessionStorage.getItem("demo:b"), "S");
});

test("cookie state pages stay synthetic and SameSite is an exact set-only enum", () => {
    const { context } = setup();
    let assignment = "";
    Object.defineProperty(context.document, "cookie", {
        set(value) { assignment = value; },
        get() { return "unrelated=hidden; " + assignment.split(";")[0]; },
    });
    const set = { area: "cookie", key: "cookie/demo-layout", operation: "set", value: "ok" };
    for (const sameSite of ["Lax", "Strict", "None"]) {
        const args = { ...set, sameSite };
        assert.equal(context.developerInputAllowed("site_storage", args, origin), true);
        assert.equal(context.testStorage(origin, args).ok, true);
        assert.equal(assignment, "__Host-MCPSafari-demo-layout=ok; Path=/; Secure; SameSite=" + sameSite);
    }
    const request = { area: "state", operation: "export", prefix: "cookie/demo-" };
    assert.equal(context.developerInputAllowed("site_storage", request, "http://qa.example"), false);
    const result = context.testStorage(origin, request).result;
    assert.deepEqual({ ...result.state.cookie }, { "cookie/demo-layout": "ok" });
    assert.deepEqual(Object.keys(result.state.local), []);
    for (const args of [{ ...set, sameSite: "Lax; Domain=qa.example" }, { ...request, sameSite: "None" }]) {
        assert.equal(context.developerInputAllowed("site_storage", args, origin), false);
        assert.equal(context.testStorage(origin, args), null);
    }
});

function disposableStorage() {
    const { context, window } = setup();
    const site = "http://127.0.0.1:53001";
    window.origin = context.location.origin = site;
    const values = new Map([["__proto__", "own"], ["e\u0301", "decomposed"], ["é", "composed"], ["", "empty"]]);
    window.localStorage = {
        get length() { return values.size; },
        key: i => [...values.keys()][i],
        getItem: k => values.get(k) ?? null,
        setItem: (k, v) => values.set(k, v),
        removeItem: k => values.delete(k),
        clear: () => values.clear(),
    };
    const base = { fixtureOrigin: site, area: "fixture", store: "local" };
    const run = (input, deadline = null) => context.fixtureStorage(site, { ...base, ...input }, deadline);
    return { context, values, site, base, run };
}

test("disposable storage pages preserve exact keys, verify without values and round trip a confirmed clear", () => {
    const { values, run, context, base, site } = disposableStorage();
    const before = new Map(values);
    const args = { operation: "export", limit: 2, offset: 0 };
    assert.equal(context.developerInputAllowed("site_storage", { ...base, ...args }, site), true);
    const first = run(args).result;
    const second = run({ ...args, offset: first.nextOffset }).result;
    assert.equal(second.nextOffset, null);
    assert.equal(run({ operation: "get", key: "" }).result.value, "empty");
    assert.equal(run({ operation: "clear", confirm: true }).result.count, 4);
    assert.equal(values.size, 0);
    for (const { fixturePage } of [first, second]) {
        const verify = { operation: "verify", fixturePage };
        const mismatch = run(verify).result;
        assert.equal(mismatch.matched, false);
        assert.equal(mismatch.mismatches.length, 2);
        assert.equal(mismatch.entries, undefined);
        assert.equal(run({ operation: "import", fixturePage }).result.changed, 2);
        assert.equal(run({ operation: "import", fixturePage }).result.changed, 0);
        assert.equal(run(verify).result.matched, true);
    }
    assert.deepEqual(values, before);
});

test("disposable storage never crosses areas, launch scopes or document changes", () => {
    const { context, values, site, base, run } = disposableStorage();
    const clear = { operation: "clear", confirm: true };
    const pair = { key: "x", value: "a" };
    const fixturePage = { origin: site, area: "local", entries: [pair] };
    for (const input of [
        { operation: "clear" }, { ...clear, offset: 0 }, { ...clear, store: "cookie" },
        { ...clear, keys: ["x"] }, { ...clear, fixtureOrigin: site + "0" },
        { operation: "export", limit: 33, offset: 0 },
        { operation: "import", fixturePage, store: "session" },
        { operation: "import", fixturePage: { ...fixturePage, origin: "https://other.example" } },
        { operation: "import", fixturePage: { ...fixturePage, entries: [pair, pair] } },
        { operation: "import", fixturePage: { ...fixturePage, entries: [pair, { key: "y", value: "é".repeat(4097) }] } },
    ]) {
        assert.equal(context.developerInputAllowed("site_storage", { ...base, ...input }, site), false);
        assert.equal(run(input), null);
    }
    for (const fixtureOrigin of ["http://localhost:53001", "http://127.0.0.1:80", "https://qa.example:53001"]) {
        assert.equal(context.developerInputAllowed("site_storage", { ...base, ...clear, fixtureOrigin }, fixtureOrigin), false);
    }
    assert.equal(run(clear, Date.now() - 1).denied, true);
    context.location.origin = "https://other.example";
    assert.equal(run(clear).denied, true);
    assert.equal(values.size, 4);
});

test("the isolated fixture bridge checks quota failures without replaying completed writes", async () => {
    const { tab, send, context } = qaBridge();
    const { site, base, values, context: page } = disposableStorage();
    tab.url = site + "/fixture";
    const writes = [];
    page.window.localStorage.setItem = (key, value) => {
        writes.push(key);
        if (key === "last") throw new Error("Quota exceeded");
        values.set(key, value);
    };
    context.browser.scripting.executeScript = async ({ func, args, world }) => {
        assert.equal(world, "ISOLATED");
        const injected = vm.runInContext("(" + func.toString() + ")", page);
        return [{ result: injected(...args) }];
    };
    const args = { ...base, permittedOrigins: [site], fixturePage: { area: "local", origin: site,
        entries: [{ key: "first", value: "saved" }, { key: "last", value: "rejected" }] } };
    await assert.rejects(send("site_storage", { ...args, operation: "import" }),
        { code: "outcome_unverified", retryable: false });
    assert.deepEqual(writes, ["first", "last"]);
    assert.equal(values.get("first"), "saved");
    const result = await send("site_storage", { ...args, operation: "verify" });
    assert.deepEqual([...result.mismatches], ["last"]);
    assert.deepEqual(writes, ["first", "last"]);
});

test("confirmed HTTPS Web Storage checks the grant, expiry and exact origin before disclosure or clear", async () => {
    const { context, send, probes } = qaBridge();
    const { context: page, values } = disposableStorage();
    page.window.origin = page.location.origin = origin;
    const request = {
        area: "fixture", store: "local", operation: "export", fixtureOrigin: origin,
        confirmedStorage: true, qaDeadlineMs: Date.now() + 15000, limit: 2, offset: 0,
    };
    for (const invalid of [
        { confirmedStorage: undefined }, { confirmedStorage: false }, { qaDeadlineMs: undefined },
        { qaDeadlineMs: Date.now() + 60000 }, { fixtureOrigin: "https://wrong.example" },
        { store: "cookie" }, { area: "session" }, { prefix: "test:" },
    ]) {
        await assert.rejects(send("site_storage", { ...request, ...invalid }), { code: "invalid_input" });
    }
    assert.deepEqual(probes, []);
    for (const site of ["http://qa.example", "https://qa.example:443", "https://localhost", "https://user@qa.example",
        "https://.example", "https://127.0.0.1:80", "https://qa.example/", "https://qa.example:0"]) {
        assert.equal(context.developerInputAllowed("site_storage", { ...request, fixtureOrigin: site }, site), false);
    }
    context.browser.scripting.executeScript = async ({ func, args, world }) => {
        assert.equal(world, "ISOLATED");
        assert.equal(args[2], request.qaDeadlineMs);
        return [{ result: vm.runInContext("(" + func.toString() + ")", page)(...args) }];
    };
    const first = await send("site_storage", request);
    assert.equal(first.fixturePage.origin, origin);
    assert.equal(first.fixturePage.entries.length, 2);
    const write = { ...request, operation: "set", offset: undefined, limit: undefined, key: " demo ", value: "synthetic" };
    const changed = await send("site_storage", write);
    assert.equal(changed.changed, true);
    assert.equal(JSON.stringify(changed).includes("synthetic"), false);
    assert.equal(values.get(write.key), "synthetic");
    assert.equal((await send("site_storage", write)).changed, false);
    const remove = { ...write, operation: "remove", value: undefined };
    for (const invalid of [{ ...remove, key: undefined }, { ...remove, value: "" }, { ...write, value: "é".repeat(4097) }]) {
        await assert.rejects(send("site_storage", invalid), { code: "invalid_input" });
    }
    assert.equal((await send("site_storage", remove)).changed, true);
    assert.equal(values.has(write.key), false);
    assert.equal(values.get(""), "empty");
    const clear = { ...request, operation: "clear", offset: undefined, limit: undefined, confirm: true };
    page.window.origin = "https://redirect.example";
    await assert.rejects(send("site_storage", clear), { code: "policy_denied" });
    assert.equal(values.size, 4);
    page.window.origin = origin;
    assert.equal(page.fixtureStorage(origin, clear, Date.now() - 1), null);
    assert.equal(values.size, 4);
    assert.equal((await send("site_storage", clear)).count, 4);
    assert.equal(values.size, 0);
});

test("combined grant pages round trip mixed areas without reading unapproved values", () => {
    const { window, context } = setup();
    function store(values) {
        return { get length() { return values.size; }, key: i => [...values.keys()][i],
            getItem(k) { assert.notEqual(k, "other"); return values.get(k) ?? null; },
            setItem(k, v) { values.set(k, v); } };
    }
    const local = new Map([["cart:a","L"],["other","private"]]);
    const session = new Map([["cart:a","S"],["theme","blue"]]);
    window.localStorage = store(local);
    window.sessionStorage = store(session);
    let cookie = "__Host-MCPSafari-demo-one=wide";
    Object.defineProperty(context.document, "cookie", {
        get: () => "other=private; " + cookie, set: line => { cookie = line.split(";")[0]; },
    });
    const request = { area:"approvedPage", store:"state", operation:"export", keys:["theme","cart:a"],
        prefixes:["cart:","cookie/demo-"], limit:2, offset:0 };
    const run = params => context.testStorage(origin, params).result;
    assert.equal(context.developerInputAllowed("site_storage", request, origin), true);
    const first = run(request);
    assert.equal(first.nextOffset, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(first.state)), { origin, local:{"cart:a":"L"}, session:{"cart:a":"S"},
        cookie:{"cookie/demo-one":"wide"} });
    const second = run({ ...request, offset:first.nextOffset });
    assert.deepEqual({ ...second.state.session }, { theme:"blue" });
    assert.equal(second.nextOffset, null);
    session.clear();
    cookie = "";
    for (const { state } of [first, second]) {
        assert.equal(run({ area:"state", operation:"import", state }).changed > 0, true);
        assert.equal(run({ area:"state", operation:"verify", state }).matched, true);
    }
    assert.equal(local.get("other"), "private");
    assert.equal(cookie, "__Host-MCPSafari-demo-one=wide");
});

test("state restore reads cookies a constant number of times and detects eviction without replay", () => {
    const { context } = setup();
    const jar = new Map();
    let reads = 0, writes = 0, evict = false;
    Object.defineProperty(context.document, "cookie", {
        get() { reads++; return [...jar].map(([k,v]) => k + "=" + v).join("; "); },
        set(line) {
            writes++;
            const [k, v] = line.split(";")[0].split("=");
            jar.set(k,v);
            if (evict) jar.delete("__Host-MCPSafari-test-0");
        },
    });
    const cookie = Object.fromEntries(Array.from({ length:32 }, (_, i) => ["cookie/test-" + i, String(i)]));
    const state = { origin, local:{}, session:{}, cookie };
    const run = operation => context.testStorage(origin, { area:"state", operation, state });
    assert.equal(run("import").result.changed, 32);
    assert.equal(writes, 32);
    assert.equal(reads, 4);
    assert.equal(run("verify").result.matched, true);
    assert.equal(run("import").result.changed, 0);
    assert.equal(reads, 6);
    evict = true;
    cookie["cookie/test-1"] = "updated";
    assert.equal(run("import").ok, false);
    assert.equal(writes, 33);
    const report = run("verify").result;
    assert.equal(report.mismatches[0].key, "cookie/test-0");
    assert.equal(JSON.stringify(report).includes("updated"), false);
});

test("each fixture pins the matching origin across permission checks and keeps storage single-site", async () => {
    const { send, context, tab, calls } = qaBridge();
    const permittedOrigins = ["https://staging.example", origin];
    await send("page_fixture", { operation: "delay", path: "/cart", delayMs: 50, permittedOrigins });
    assert.equal(calls[0].args[0], origin);
    await assert.rejects(send("site_storage", { operation: "get", area: "local", key: "key", permittedOrigins }), { code: "tab_not_owned" });
    await assert.rejects(send("download", { path: "/fixture", permittedOrigins }), { code: "tab_not_owned" });
    context.ensureTabAccess = async () => { tab.url = permittedOrigins[0]; };
    await assert.rejects(send("page_fixture", { operation: "reset", permittedOrigins }), { code: "tab_not_owned" });
    assert.equal(calls.length, 1);
});
