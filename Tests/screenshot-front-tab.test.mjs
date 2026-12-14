import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

const DATA_URL = "data:image/png;base64,AAAB";

// One window showing the user's tab 1, with the agent's tab 7 behind it. Safari
// shows one tab per window, so `active` is kept to one tab as `update` moves it.
function loadBackground({ duringCapture, page } = {}) {
    const tabs = [
        { id: 1, windowId: 1, active: true, url: "https://user.example/", title: "User" },
        { id: 7, windowId: 1, active: false, url: "https://agent.example/", title: "Agent" },
        { id: 3, windowId: 1, active: false, url: "https://other.example/", title: "Other" },
    ];
    const activations = [];
    const activate = (id) => {
        activations.push(id);
        for (const tab of tabs) tab.active = tab.id === id;
    };
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: { executeScript: async ({ func, args }) => [{
            result: func.name === "positionCapture" ? await func(...args) : { visible: true, hasFocus: true },
        }] },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async (id) => ({ ...tabs.find((tab) => tab.id === id) }),
            query: async (filter = {}) => tabs.filter((tab) =>
                (filter.active === undefined || tab.active === filter.active)
                && (filter.windowId === undefined || tab.windowId === filter.windowId)),
            update: async (id, info) => { if (info.active) activate(id); },
            captureVisibleTab: async () => {
                if (duringCapture) duringCapture(activate);
                return DATA_URL;
            },
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
    };

    const context = vm.createContext({
        browser,
        crypto,
        window: page,
        document: page?.document,
        requestAnimationFrame: queueMicrotask,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        Error,
        Promise,
        URL,
        setTimeout: (callback, ms) => { if ((ms || 0) <= 400) queueMicrotask(callback); return 0; },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);

    return {
        activations,
        showing: () => tabs.find((tab) => tab.active).id,
        screenshot: (params) => vm.runInContext(`handleScreenshot(${JSON.stringify(params)})`, context),
    };
}

test("a screenshot of a tab behind another puts the tab that was showing back", async () => {
    const harness = loadBackground();

    const result = await harness.screenshot({ tabId: 7 });

    assert.equal(result.image, "AAAB");
    assert.deepEqual(harness.activations, [7, 1]);
    assert.equal(harness.showing(), 1);
});

test("a screenshot of the tab already showing moves nothing", async () => {
    const harness = loadBackground();

    await harness.screenshot({ tabId: 1 });

    assert.deepEqual(harness.activations, []);
    assert.equal(harness.showing(), 1);
});

// The user, or another agent, chose a tab while the capture ran. Their choice
// stands, and the capture of the wrong page is refused as before.
test("a tab switched to during the capture is left showing", async () => {
    const harness = loadBackground({ duringCapture: (activate) => activate(3) });

    await assert.rejects(harness.screenshot({ tabId: 7 }), (err) => err.code === "tab_not_showing");

    assert.equal(harness.showing(), 3);
});

test("a capture that fails still gives the front tab back", async () => {
    const harness = loadBackground({ duringCapture: () => { throw new Error("capture failed"); } });

    await assert.rejects(harness.screenshot({ tabId: 7 }), /capture failed/);

    assert.equal(harness.showing(), 1);
});

function documentPage() {
    const moves = [];
    return {
        innerWidth: 100, innerHeight: 80, devicePixelRatio: 2, scrollX: 4, scrollY: 5, moves,
        document: {
            hasFocus: () => true,
            visibilityState: "visible",
            scrollingElement: { clientWidth: 100, clientHeight: 80, scrollWidth: 125, scrollHeight: 195 },
        },
        scrollTo({ left, top }) { this.scrollX = left; this.scrollY = top; moves.push([left, top]); },
    };
}

test("fullPage captures a grid, clamps the last viewport and restores both axes and the active tab", async () => {
    const page = documentPage();
    const harness = loadBackground({ page });
    const capture = await harness.screenshot({ tabId: 7, fullPage: true });
    const expected = [[0, 0], [25, 0], [0, 80], [25, 80], [0, 115], [25, 115]];
    assert.deepEqual(Array.from(capture.tiles, ({ x, y }) => [x, y]), expected);
    assert.deepEqual(page.moves, [...expected, [4, 5]]);
    assert.equal(harness.showing(), 1);
    assert.equal(capture.pageHeight, 195);
    assert.equal(page.__mcpSafariCapture, undefined);
});

test("fullPage rejects growth after the first tile and restores the earlier position", async () => {
    const page = documentPage();
    const harness = loadBackground({ page, duringCapture: () => { page.document.scrollingElement.scrollHeight++; } });
    await assert.rejects(harness.screenshot({ tabId: 7, fullPage: true }), (e) => e.code === "capture_incomplete");
    assert.deepEqual(page.moves, [[0, 0], [4, 5]]);
    assert.equal(harness.showing(), 1);
});

test("fullPage never scrolls a replacement document or overrides a user's tab switch", async () => {
    const page = documentPage();
    const harness = loadBackground({ page, duringCapture: (show) => {
        page.document.scrollingElement = { ...page.document.scrollingElement };
        show(3);
    } });
    await assert.rejects(harness.screenshot({ tabId: 7, fullPage: true }), (e) => e.code === "tab_not_showing");
    assert.deepEqual(page.moves, [[0, 0]]);
    assert.equal(harness.showing(), 3);
});

test("fullPage rejects oversize surfaces before scrolling and rejects changed scroll positions", async () => {
    const page = documentPage();
    page.document.scrollingElement.scrollHeight = 20000;
    let harness = loadBackground({ page });
    await assert.rejects(harness.screenshot({ tabId: 7, fullPage: true }), /12 viewports/);
    assert.deepEqual(page.moves, []);
    page.document.scrollingElement.scrollHeight = 200;
    harness = loadBackground({ page, duringCapture: () => { page.scrollY = 52; } });
    await assert.rejects(harness.screenshot({ tabId: 7, fullPage: true }), /changed independently/);
    assert.equal(page.scrollY, 52);
});
