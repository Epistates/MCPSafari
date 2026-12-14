import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../MCPSafari/MCPSafari Extension/Resources/background-page.js", import.meta.url), "utf8");

function harness({ zoom = 1, minWidth = 0, maxHeight = 10000, hidden = false, moved = false, reload = false } = {}) {
    const updates = [];
    let outer = { width: 1010, height: 880 };
    const context = vm.createContext({
        ensureTabAccess: async id => assert.equal(id, 6),
        ownerForPort: async port => port === 0 ? "port-0" : "run-" + port,
        assertTabShowing: async (tabId, windowId) => {
            assert.equal(tabId, 6);
            assert.equal(windowId, 14);
            if (moved && updates.length) throw Object.assign(new Error(), { code: "tab_not_showing" });
        },
        withDeadline: async promise => promise,
        browser: {
            tabs: { get: async () => ({ windowId: 14 }) },
            windows: {
                get: async id => {
                    assert.equal(id, 14);
                    return outer;
                },
                update: async (id, requested) => {
                    assert.equal(id, 14);
                    updates.push({ ...requested });
                    outer = { width: Math.max(minWidth, requested.width), height: Math.min(maxHeight, requested.height) };
                    return outer;
                },
            },
            scripting: {
                executeScript: async ({ func, world, target }) => {
                    assert.equal(world, "ISOLATED");
                    assert.deepEqual({ ...target }, { tabId: 6 });
                    const result = await vm.runInNewContext("(" + func.toString() + ")()", {
                        requestAnimationFrame: cb => cb(),
                        document: { visibilityState: hidden ? "hidden" : "visible" },
                        performance: { timeOrigin: reload ? 1 + updates.length : 1 },
                        window: { innerWidth: Math.round((outer.width - 10) / zoom),
                            innerHeight: Math.round((outer.height - 80) / zoom) },
                    });
                    return [{ result }];
                },
            },
        },
    });
    vm.runInContext(source, context);
    const resize = (params, port = 1) => context.handleResizeWindow({ tabId: 6, ...params }, port);
    return { resize, updates, userSize(size) { outer = size; },
        boundsChanged(size) { context.invalidateChangedViewport({ id: 14, ...size }); } };
}

test("viewport resizing compensates for window decorations and repeated calls avoid updates", async () => {
    const { resize, updates } = harness();
    const params = { device: "tablet", viewportWidth: 768, viewportHeight: 1024 };
    const result = await resize(params);
    assert.equal(result.device, "tablet");
    assert.equal(result.matched, true);
    assert.equal(result.partial, false);
    assert.deepEqual(updates, [{ width: 778, height: 1104 }]);
    assert.equal((await resize(params)).attempts, 0);
    assert.equal(updates.length, 1);
});

test("the second correction uses measured CSS-to-window scale at non-default zoom", async () => {
    const { resize } = harness({ zoom: 2 });
    const result = await resize({ viewportWidth: 700, viewportHeight: 450 });
    assert.equal(result.attempts, 2);
    assert.equal(result.matched, true);
    assert.deepEqual({ ...result.viewport }, { width: 700, height: 450 });
});

test("a clamped viewport reports partial success and stops when the outer frame stops changing", async () => {
    const { resize, updates } = harness({ minWidth: 600, maxHeight: 900 });
    const result = await resize({ viewportWidth: 390, viewportHeight: 844 });
    assert.equal(result.matched, false);
    assert.equal(result.partial, true);
    assert.equal(result.reason, "size_limit");
    assert.deepEqual({ ...result.viewport }, { width: 590, height: 820 });
    assert.deepEqual({ ...result.outer }, { width: 600, height: 900 });
    assert.equal(updates.length, 2);
});

test("viewport sizing refuses invisible documents and stops after a tab switch or navigation", async () => {
    for (const options of [{ hidden: true }, { moved: true }, { reload: true }]) {
        const { resize, updates } = harness(options);
        await assert.rejects(resize({ viewportWidth: 600, viewportHeight: 500 }), {
            code: options.moved ? "tab_not_showing" : "viewport_unavailable",
        });
        assert.equal(updates.length, options.hidden ? 0 : 1);
    }
});

test("legacy dimensions still resize the addressed outer window directly", async () => {
    const { resize, updates } = harness({ hidden: true });
    assert.equal(await resize({ width: 900, height: 600 }), "Resized window to 900x600");
    assert.deepEqual(updates, [{ width: 900, height: 600 }]);
});

function probeHarness({ top = "0px", hidden = false, throws = false } = {}) {
    const events = [];
    const styles = {};
    const probe = {
        style: { setProperty(key, value) { styles[key] = value; } },
        remove() { events.push("remove"); },
    };
    const context = vm.createContext({
        ensureTabAccess: async () => {},
        assertTabShowing: async (id) => assert.equal(id, 6),
        withDeadline: async promise => promise,
        browser: {
            tabs: { get: async () => ({ windowId: 14 }) },
            scripting: { executeScript: async ({ func, target, world }) => {
                assert.equal(target.tabId, 6);
                assert.equal(world, "ISOLATED");
                return [{ result: func() }];
            } },
        },
        document: {
            visibilityState: hidden ? "hidden" : "visible",
            createElement: () => probe, documentElement: { appendChild() { events.push("append"); } },
        },
        CSS: { supports: () => true },
        window: { getComputedStyle() {
            if (throws) throw new Error("unavailable");
            return { ...styles, getPropertyValue: key => key === "margin-top" ? top : "0px" };
        } },
    });
    vm.runInContext(source, context);
    return { events, styles, run: () => context.handleMeasureInsets({ tabId: 6 }) };
}

test("the explicit safe-area probe measures zero and fractional CSS pixels and leaves no node", async () => {
    const { events, styles, run } = probeHarness({ top: "12.5px" });
    const result = await run();
    assert.deepEqual({ ...result.insets }, { top: 12.5, bottom: 0, left: 0, right: 0 });
    assert.equal(styles["margin-top"], "env(safe-area-inset-top, -1px)");
    assert.deepEqual(events, ["append", "remove"]);
});

test("safe-area rejects missing or unknown insets and cleans up on exceptions", async () => {
    for (const options of [{ top: "-1px" }, { top: "auto" }, { hidden: true }, { throws: true }]) {
        const { events, run } = probeHarness(options);
        await assert.rejects(run());
        assert.deepEqual(events, options.hidden ? [] : ["append", "remove"]);
    }
});

test("viewport restoration is single-use and preserves the original size across a series", async () => {
    const { resize, updates } = harness();
    const initial = await resize({ viewportWidth: 900, viewportHeight: 800 });
    assert.equal(initial.restoreAvailable, true);
    await resize({ viewportWidth: 700, viewportHeight: 600 });
    await assert.rejects(resize({ restore: true }, 2), { code: "restore_unavailable" });
    const result = await resize({ restore: true });
    assert.equal(result.matched, true);
    assert.deepEqual(updates.at(-1), { width: 1010, height: 880 });
    await assert.rejects(resize({ restore: true }), { code: "restore_unavailable" });
});

test("manual changes, explicit outer sizes and missing run identities invalidate restoration", async () => {
    for (const cause of ["bounds", "user", "outer", "identity"]) {
        const page = harness();
        const port = cause === "identity" ? 0 : 1;
        const result = await page.resize({ viewportWidth: 900, viewportHeight: 800 }, port);
        assert.equal(result.restoreAvailable, cause !== "identity");
        if (cause === "bounds") page.boundsChanged({ width: 902, height: 820 });
        if (cause === "user") page.userSize({ width: 888, height: 777 });
        if (cause === "outer") await page.resize({ width: 880, height: 630 });
        const count = page.updates.length;
        await assert.rejects(page.resize({ restore: true }, port), { code: "restore_unavailable" });
        assert.equal(page.updates.length, count);
    }
});
