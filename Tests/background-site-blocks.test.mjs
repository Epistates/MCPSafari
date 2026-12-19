import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();
const origin = "https://pay.example";
const block = { type: "setSiteBlock", blocked: true, origin };

function worker(state = {}, options = {}) {
    const tab = { id: 4, url: origin + "/private", title: "hidden", active: true, incognito: false, windowId: 1 };
    const frames = [{ frameId: 0, url: tab.url }];
    const calls = [];
    const event = { addListener() {}, removeListener() {} };
    let receive, change;
    const browser = {
        alarms: { create() {}, onAlarm: event },
        runtime: {
            getManifest: () => ({ version: "test" }), getURL: path => "safari-web-extension://app/" + path,
            onMessage: { addListener(f) { receive = f; } },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        storage: {
            local: {
                async get(key) {
                    if (key === "blockedHostsV1") await options.read?.();
                    return { [key]: state[key] };
                },
                async set(data) {
                    if (options.reject) throw new Error("quota");
                    Object.assign(state, data);
                },
            },
            onChanged: { addListener(f) { change = f; } },
            session: { get: async () => ({}), set() {}, remove() {} },
        },
        tabs: {
            query: async () => [tab], get: async () => tab, onRemoved: event, onUpdated: event,
            create: async () => calls.push("create"), update: async () => calls.push("update"),
            sendMessage: async () => calls.push("message"),
        },
        webNavigation: { getAllFrames: async () => frames },
        scripting: { executeScript: async () => { calls.push("probe"); return [{ result: true }]; } },
    };
    const context = vm.createContext({ browser, URL, Error, console: { log() {}, warn() {}, error() {} },
        setTimeout, clearTimeout, WebSocket: class {} });
    vm.runInContext(source, context);
    const popup = message => new Promise(resolve => receive(message, { url: browser.runtime.getURL("popup.html") }, resolve));
    const send = (action, params = {}) => context.handleRequest({ id: "1", action, params }, 8089);
    return { tab, frames, calls, context, popup, send, receive, change };
}

test("blocks survive a worker replacement and override granted origins before probing", async () => {
    const saved = { manualPorts: [9001], grantedOrigins: [origin] };
    const first = worker(saved);
    assert.equal((await first.popup({ type: "tabAccess", checkOrigin: origin })).allowed, true);
    assert.equal((await first.popup(block)).ok, true);
    assert.deepEqual([...saved.blockedHostsV1], ["pay.example"]);
    assert.deepEqual(saved.manualPorts, [9001]);
    assert.equal((await first.popup({ type: "tabAccess" })).blocked, true);
    const next = worker(saved);
    assert.deepEqual(JSON.parse((await next.send("tabs_query")).data), []);
    assert.equal((await next.popup({ type: "tabAccess" })).blocked, true);
    for (const [action, params] of [
        ["snapshot", {}], ["read_page", { tabId: 4, backgroundOnly: true }], ["native_pointer", { tabId: 4 }],
        ["select_tab", { tabId: 4 }], ["javascript_tool", { tabId: 4 }],
        ["tabs_create", { url: "http://PAY.example.:3012/a" }], ["clear_cookies", { domain: "example" }],
        ["clear_cookies", { target: { domain: "pay.example" } }],
        ["clear_cookies", { host: { domain: "pay.example", confirm: true } }],
    ]) {
        const result = await next.send(action, params);
        assert.equal(result.errorCode, "policy_denied", action);
        assert.equal(result.retryable, false);
    }
    assert.deepEqual(next.calls, []);
    assert.equal(next.context.describeUrl(origin), null);
    assert.ok(!next.context.describeLanding(next.tab).includes("pay.example"));
    next.tab.url = "https://shop.pay.example";
    assert.equal((await next.send("navigate", { tabId: 4, url: origin })).errorCode, "policy_denied");
    assert.equal((await next.send("snapshot", { tabId: 4 })).errorCode, "policy_denied");
    assert.deepEqual(next.calls, []);
    assert.equal((await next.popup({ type: "tabAccess", checkOrigin: "https://shop.pay.example" })).allowed, true);
    assert.deepEqual([...(await next.popup({ type: "listSiteBlocks" })).hosts], ["pay.example"]);
    assert.equal((await next.popup({ type: "removeSiteBlock", host: "pay.example" })).ok, true);
    assert.equal(saved.blockedHostsV1.length, 0);
});

test("a page evaluation refusal preserves a popup block across worker restarts", async () => {
    const saved = {};
    const w = worker(saved);
    assert.equal((await w.popup(block)).ok, true);
    w.tab.url = w.frames[0].url = "https://other.example/";
    const injections = [];
    w.context.browser.scripting.executeScript = async ({ func, world }) => {
        if (func.name === "probeTabAccess") return [{ result: true }];
        injections.push([func.name, world]);
        return [{ result: "refused" }];
    };
    const request = { tabId: 4, code: "document.title" };
    const result = await w.send("javascript_tool", request);
    assert.match(result.error, /Content Security Policy/);
    assert.deepEqual(injections, [["probeUserCode", "MAIN"]]);
    assert.deepEqual([...saved.blockedHostsV1], ["pay.example"]);
    w.tab.url = w.frames[0].url = origin;
    for (const session of [w, worker(saved)]) {
        assert.equal((await session.send("javascript_tool", request)).errorCode, "policy_denied");
    }
});

test("only the extension popup on a matching regular site can save a decision", async () => {
    const saved = {};
    const w = worker(saved);
    assert.equal(w.receive(block, { url: origin }, assert.fail), false);
    assert.equal((await w.popup({ ...block, origin: "https://other.example" })).ok, false);
    w.tab.incognito = true;
    assert.equal((await w.popup(block)).ok, false);
    assert.equal((await w.popup({ type: "listSiteBlocks" })).hosts, undefined);
    assert.equal(saved.blockedHostsV1, undefined);
    const failed = worker({}, { reject: true });
    assert.equal((await failed.popup(block)).ok, false);
    assert.equal((await failed.popup({ type: "tabAccess", checkOrigin: origin })).allowed, true);
});

test("a stale storage read cannot undo a newer block, and malformed lists fail closed", async () => {
    const gate = Promise.withResolvers();
    const w = worker({}, { read: () => gate.promise });
    const result = w.send("snapshot", { tabId: 4 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(w.calls, []);
    w.change({ blockedHostsV1: { newValue: ["pay.example"] } }, "local");
    gate.resolve();
    assert.equal((await result).errorCode, "policy_denied");
    assert.equal((await w.popup({ type: "tabAccess" })).blocked, true);
    for (const broken of [worker({ blockedHostsV1: ["https://pay.example"] }),
        worker({}, { read() { throw new Error("unavailable"); } })]) {
        assert.equal((await broken.send("tabs_query")).errorCode, "policy_denied");
        assert.equal((await broken.popup({ type: "tabAccess" })).rulesUnavailable, true);
        assert.deepEqual(broken.calls, []);
    }
});

test("passive mode never enumerates frames to resolve a host block", async () => {
    const w = worker({ blockedHostsV1: ["pay.example"], grantedOrigins: ["https://other.example"] });
    w.tab.url = "https://other.example";
    w.context.browser.webNavigation.getAllFrames = async () => w.calls.push("enumerated");
    await w.context.sessionRestored;
    await w.send("snapshot", { tabId: 4, backgroundOnly: true });
    const frame = await w.send("snapshot", { tabId: 4, backgroundOnly: true, frameId: 2 });
    assert.equal(frame.errorCode, "policy_denied");
    assert.ok(!w.calls.includes("enumerated"));
    assert.ok(!w.calls.includes("probe"));
});

test("popup polls and stale or private check requests cannot raise a Safari permission dialog", async () => {
    const w = worker();
    const check = { type: "tabAccess", checkOrigin: origin };
    assert.equal((await w.popup({ type: "tabAccess" })).unchecked, true);
    assert.equal((await w.popup({ ...check, checkOrigin: "https://elsewhere.example" })).unchecked, true);
    for (const flag of [true, undefined]) {
        w.tab.incognito = flag;
        assert.equal((await w.popup(check)).privateWindow, true);
        assert.equal((await w.popup(block)).ok, false);
        assert.equal((await w.popup({ type: "listSiteBlocks" })).hosts, undefined);
    }
    w.tab.incognito = false;
    assert.equal((await w.popup(block)).ok, true);
    assert.equal((await w.popup(check)).blocked, true);
    assert.equal((await w.popup({ ...block, blocked: false })).ok, true);
    assert.equal((await w.popup({ type: "tabAccess" })).unchecked, true);
    assert.deepEqual(w.calls, []);
    assert.equal((await w.popup(check)).allowed, true);
    assert.deepEqual(w.calls, ["probe"]);
});

test("transient storage errors recover through one delayed read without a grant gap", async () => {
    let reads = 0;
    let now = Date.now();
    const w = worker({ blockedHostsV1: ["pay.example"] }, { read() {
        if (++reads === 1) throw new Error("busy");
    } });
    w.context.Date = { now: () => now };
    assert.equal((await w.send("tabs_query")).errorCode, "policy_denied");
    assert.equal((await w.popup({ type: "tabAccess" })).rulesUnavailable, true);
    assert.equal(reads, 1);
    now += 5100;
    const [a, b] = await Promise.all([w.send("tabs_query"), w.popup({ type: "tabAccess" })]);
    assert.deepEqual(JSON.parse(a.data), []);
    assert.equal(b.blocked, true);
    assert.equal(reads, 2);
    assert.deepEqual(w.calls, []);
});

test("only a regular-window popup can add a canonical host without visiting it", async () => {
    const saved = {};
    const w = worker(saved);
    const add = { type: "addSiteBlock", host: "other.example" };
    assert.equal(w.receive(add, { url: origin }, assert.fail), false);
    w.tab.incognito = true;
    assert.equal((await w.popup(add)).ok, false);
    w.tab.incognito = false;
    for (const host of ["*.example", "example.org:443", "https://example.org/", "a..test", "user@host", ""]) {
        assert.equal((await w.popup({ ...add, host })).ok, false);
    }
    assert.equal((await w.popup(add)).ok, true);
    assert.deepEqual([...saved.blockedHostsV1], [add.host]);
    assert.equal((await w.send("tabs_create", { url: "http://other.example:3000/" })).errorCode, "policy_denied");
    assert.deepEqual(w.calls, []);
});
