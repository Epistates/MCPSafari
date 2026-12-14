import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

function harness() {
    let listener;
    const calls = [];
    const panel = {
        scrollTo({ top, left, behavior }) {
            calls.push({ top, left, behavior, target: "panel" });
            this.scrollTop = Math.min(50, top);
            this.scrollLeft = left;
        },
    };
    const context = vm.createContext({
        browser: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
        document: {
            visibilityState: "visible",
            querySelector: selector => selector === "#panel" ? panel : null,
            querySelectorAll: selector => selector === "#panel" ? [panel] : [],
        },
        window: {
            addEventListener() {},
            scrollTo({ top, left, behavior }) {
                calls.push({ top, left, behavior, target: "window" });
                this.scrollX = left;
                this.scrollY = top;
            },
        },
        setTimeout, clearTimeout,
    });
    vm.runInContext(source, context);
    return { calls, run: params => new Promise(resolve => listener({ action: "scroll_to", params }, {}, resolve)) };
}

test("absolute scrolling accepts zero and fractional offsets and measures the requested scroller", async () => {
    const { calls, run } = harness();
    const windowResult = await run({ x: 0, y: 80.5 });
    assert.equal(windowResult.data.matched, true);
    assert.equal(windowResult.data.actual.y, 80.5);
    const panelResult = await run({ x: -8, y: 200, selector: "#panel" });
    assert.equal(panelResult.data.partial, true);
    assert.equal(panelResult.data.actual.y, 50);
    assert.equal(panelResult.data.requested.y, 200);
    assert.deepEqual(calls, [
        { target: "window", left: 0, top: 80.5, behavior: "instant" },
        { target: "panel", left: -8, top: 200, behavior: "instant" },
    ]);
});

test("incomplete or mixed absolute scroll commands do not dispatch", async () => {
    const { calls, run } = harness();
    for (const input of [{ x: 1 }, { y: 2 }, { x: 0, y: 2, direction: "down" }, { x: 0, y: Infinity }]) {
        assert.equal((await run(input)).errorCode, "invalid_input");
    }
    assert.deepEqual(calls, []);
});

function listFixture({ pages = [[]], clipped = false, recycle = false, duplicate = false } = {}) {
    let listener;
    const calls = [];
    let page = 0;
    const align = ({ block, behavior }) => calls.push([block, behavior]);
    const rows = pages.map(items => items.map(innerText => ({
        innerText, getClientRects: () => [{}], scrollIntoView: align,
    })));
    const root = {
        isConnected: true, clientHeight: 100, scrollTop: 0,
        scrollIntoView: align,
        querySelectorAll: selector => selector === ".row" ? rows[page] : [],
        scrollBy({ top }) {
            calls.push(top);
            if (page + 1 < pages.length) {
                page++;
                this.scrollTop += top;
            }
        },
    };
    const context = vm.createContext({
        browser: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
        document: {
            visibilityState: "visible", scrollingElement: root,
            querySelectorAll: selector => selector === "#feed" ? (duplicate ? [root, {}] : [root]) : [],
        },
        window: { addEventListener() {} },
        getComputedStyle: () => ({ visibility: "visible" }),
        IntersectionObserver: class {
            constructor(callback) { this.callback = callback; }
            observe(row) {
                if (recycle) row.innerText = "Reassigned";
                this.callback([{ intersectionRect: { width: 20, height: clipped ? 0 : 8 } }]);
            }
            disconnect() {}
        },
        setTimeout, clearTimeout,
    });
    vm.runInContext(source, context);
    const uid = context.window.__mcpSafari.getUid(root);
    const run = async args => {
        const params = { actionDeadlineMs: Date.now() + 3000, ...args };
        const reply = await new Promise(resolve => listener({ action: "scroll_into_view", params }, {}, resolve));
        assert.equal(reply.error, null);
        return reply.data;
    };
    return { calls, uid, run };
}

const search = { itemSelector: ".row", findText: "Final row" };

test("intoView aligns a unique selector or UID and checks positive viewport intersection", async () => {
    const { run, uid, calls } = listFixture();
    assert.equal((await run({ intoView: true, selector: "#feed", block: "end" })).matched, true);
    assert.equal((await run({ intoView: true, uid })).matched, true);
    assert.deepEqual(calls, [["end", "instant"], ["center", "instant"]]);
    const clipped = listFixture({ clipped: true });
    assert.equal((await clipped.run({ intoView: true, uid: clipped.uid })).reason, "not_visible");
});

test("search verifies the exact normalized row text after a virtual list renders", async () => {
    const fixture = listFixture({ pages: [["Final row 2"], [" Final\nrow "]] });
    const result = await fixture.run({ ...search, selector: "#feed" });
    assert.equal(result.matched, true);
    assert.equal(result.steps, 1);
    assert.deepEqual(fixture.calls, [80, ["center", "instant"]]);
    const recycled = listFixture({ pages: [["Final row"]], recycle: true });
    assert.equal((await recycled.run(search)).reason, "target_changed");
});

test("search stops on ambiguous selectors or rows and reports prior scrolling", async () => {
    const duplicate = listFixture({ duplicate: true });
    assert.equal((await duplicate.run({ ...search, selector: "#feed" })).reason, "ambiguous");
    assert.deepEqual(duplicate.calls, []);
    const rows = listFixture({ pages: [[], ["Final row", "Final row"]] });
    const result = await rows.run(search);
    assert.equal(result.reason, "ambiguous");
    assert.equal(result.partial, true);
    assert.equal(result.steps, 1);
    assert.deepEqual(rows.calls, [80]);
});

test("deadlines and row budgets stop scrolling, and steps and stalled lists stop retries", async () => {
    const limit = listFixture({ pages: [Array(201).fill("x")] });
    assert.equal((await limit.run({ ...search, actionDeadlineMs: 1 })).reason, "deadline");
    assert.equal((await limit.run(search)).reason, "row_limit");
    assert.deepEqual(limit.calls, []);
    assert.equal((await listFixture().run(search)).reason, "no_progress");
    const steps = listFixture({ pages: [[], [], ["Final row"]] });
    assert.equal((await steps.run({ ...search, maxSteps: 1 })).reason, "step_limit");
    assert.deepEqual(steps.calls, [80]);
});
