import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

function inspection({ window = {}, nodes = [], styleSheets = [] } = {}) {
    let listener;
    let visited = 0;
    const blocked = [];
    const timers = new Map();
    const unexpected = (key) => {
        blocked.push(key);
        throw new Error("private-fixture");
    };
    const document = {
        styleSheets,
        get cookie() { return unexpected("cookie"); },
        set cookie(_) { unexpected("cookie"); },
        createElement() { unexpected("createElement"); },
        querySelectorAll() { unexpected("querySelectorAll"); },
        createTreeWalker(root, mask) {
            assert.equal(root, document);
            assert.equal(mask, 1);
            let index = 0;
            return { nextNode: () => { visited++; return nodes[index++] ?? null; } };
        },
    };
    window.addEventListener = () => {};
    window.removeEventListener = () => {};
    Object.defineProperties(window, {
        indexedDB: { get: () => unexpected("indexedDB") },
        caches: { get: () => unexpected("caches") },
        location: { get: () => unexpected("location") },
    });
    vm.runInNewContext(source, {
        window, document, NodeFilter: { SHOW_ELEMENT: 1 },
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; },
        clearTimeout: (fn) => timers.delete(fn),
    });
    return {
        timers, visited: () => visited,
        async inspect(format, options = {}) {
            const result = await new Promise((resolve) => listener({ action: "read_page", params: { format, ...options } }, {}, resolve));
            assert.equal(result.error, null);
            assert.deepEqual(blocked, []);
            assert.equal(timers.size, 0);
            assert.doesNotMatch(JSON.stringify(result.data), /private-fixture/);
            return JSON.parse(JSON.stringify(result.data));
        },
    };
}

test("storage reads length and estimate only, without requesting persistence or exposing service details", async () => {
    const calls = [];
    const counted = (n) => new Proxy({}, {
        get(_, key) { calls.push(key); return n; },
        set(_, key) { calls.push(key); return true; },
        ownKeys() { calls.push("keys"); return []; },
    });
    const harness = inspection({ window: {
        localStorage: counted(0), sessionStorage: counted(4),
        navigator: { storage: {
            estimate: async () => {
                calls.push("estimate");
                return { usage: 12500, quota: 50000, usageDetails: { "private-fixture": 1000 } };
            },
            persist() { calls.push("persist"); },
        } },
    } });
    assert.deepEqual(await harness.inspect("storage"), {
        localStorageEntries: 0, sessionStorageEntries: 4, usageBytes: 12500, quotaBytes: 50000, estimate: "available",
    });
    assert.deepEqual(calls, ["length", "length", "estimate"]);
});

test("storage reports withheld and invalid measurements independently", async () => {
    const unavailable = {
        localStorageEntries: null, sessionStorageEntries: 1, usageBytes: null, quotaBytes: null, estimate: "unavailable",
    };
    const read = (storage) => inspection({ window: {
        get localStorage() { throw new Error("private-fixture"); },
        sessionStorage: { length: 1 }, navigator: { storage },
    } }).inspect("storage");
    assert.deepEqual(await read(undefined), unavailable);
    assert.deepEqual(await read({ estimate: async () => { throw new Error("private-fixture"); } }), unavailable);
    assert.deepEqual(await read({ estimate: () => ({ quota: -1, usage: "private-fixture" }) }), unavailable);
    assert.deepEqual(await read({ estimate: () => ({ quota: 300, usage: Infinity }) }),
        { ...unavailable, quotaBytes: 300, estimate: "partial" });
});

test("a stalled storage manager cannot hold the report open indefinitely", async () => {
    const harness = inspection({ window: {
        localStorage: { length: 3 }, navigator: { storage: { estimate: () => new Promise(() => {}) } },
    } });
    const result = harness.inspect("storage");
    assert.equal(harness.timers.size, 1);
    for (const [fn, ms] of harness.timers) {
        assert.equal(ms, 500);
        fn();
    }
    assert.deepEqual(await result, {
        localStorageEntries: 3, sessionStorageEntries: null, usageBytes: null, quotaBytes: null, estimate: "timeout",
    });
});

function element(tagName, attrs = {}, parentElement = null) {
    return {
        tagName, parentElement,
        type: attrs.type || "text",
        getAttribute: (name) => attrs[name] ?? null,
        get value() { throw new Error("inspected field value"); },
        get textContent() { throw new Error("inspected text"); },
        get labels() { throw new Error("unbounded label lookup"); },
        get shadowRoot() { throw new Error("crossed shadow root"); },
    };
}

test("compatibility distinguishes CSS parsing from media matches and reports only aggregate markup observations", async () => {
    const nodes = [
        element("H1"), element("H3"), element("H2"), element("H3"),
        element("IMG"), element("IMG", { alt: "" }), element("IMG", { alt: "private-fixture" }),
        element("INPUT", { type: "hidden" }), element("INPUT", { type: "submit" }),
        element("INPUT", { id: "private-fixture" }), element("LABEL", { for: "private-fixture" }),
        element("SELECT", {}, element("LABEL")), element("TEXTAREA", { "aria-labelledby": "private-fixture" }),
        element("INPUT", { "aria-label": "private-fixture" }), element("INPUT", { type: "password" }),
    ];
    const harness = inspection({ nodes, window: {
        CSS: { supports: (syntax) => {
            if (syntax.includes("subgrid")) throw new Error("private-fixture");
            return syntax.includes("env(") || syntax === "(display: grid)";
        } },
        matchMedia: (query) => ({ matches: query.includes("reduced-motion") }),
    } });
    const report = await harness.inspect("compatibility");
    assert.equal(report.cssSupports.grid, true);
    assert.equal(report.cssSupports.safeAreaSyntax, true);
    assert.equal(report.cssSupports.subgrid, null);
    assert.equal(report.cssSupports.hasSelector, false);
    assert.equal(report.mediaMatches.reducedMotion, true);
    assert.equal(report.mediaMatches.hover, false);
    assert.deepEqual(report.markup, {
        scope: "light-dom", scanned: nodes.length, truncated: false,
        headings: { total: 4, h1: 1, levelSkips: 1 },
        images: { total: 3, missingAlt: 1, emptyAlt: 1 },
        controls: { total: 5, withLabelHint: 4, withoutLabelHint: 1, unknown: 0 },
    });
});

test("markup sampling has a hard cap and treats incomplete label associations as unknown", async () => {
    const first = element("INPUT", { id: "private-fixture" });
    const label = element("LABEL", { for: "private-fixture" });
    const limited = inspection({ nodes: [first, label] });
    const report = await limited.inspect("compatibility", { maxNodes: 1 });
    assert.equal(report.markup.truncated, true);
    assert.equal(report.markup.controls.unknown, 1);
    assert.equal(report.markup.controls.withoutLabelHint, 0);
    assert.equal(report.cssSupports.grid, null);
    assert.equal(report.mediaMatches.dark, null);
    const harness = inspection({ nodes: new Array(5000).fill(element("H1")) });
    const { markup } = await harness.inspect("compatibility", { maxNodes: 10000 });
    assert.equal(markup.scanned, 2000);
    assert.equal(markup.headings.h1, 2000);
    assert.equal(markup.truncated, true);
    assert.equal(harness.visited(), 2001);
});

test("WebKit declaration probes report unsupported and prefixed properties without CSS values", async () => {
    const style = Object.assign(["color", "appearance", "obsolete", "--private-fixture"], {
        getPropertyValue: () => "private-fixture",
    });
    const harness = inspection({
        window: { CSS: { supports: (name) => name === "color" || name === "-webkit-appearance" } },
        styleSheets: [{ cssRules: [{ cssRules: [{ style }] }] }, { get cssRules() { throw Error("private-fixture"); } }],
    });
    const { declarations } = await harness.inspect("compatibility");
    assert.equal(declarations.properties, 3);
    assert.equal(declarations.inaccessible, 1);
    assert.deepEqual(declarations.requiresWebkit, ["appearance"]);
    assert.deepEqual(declarations.unsupported, ["obsolete"]);
});
