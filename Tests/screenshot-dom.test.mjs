import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../MCPSafari/MCPSafari Extension/Resources/background-page.js", import.meta.url), "utf8");

function fixture() {
    const calls = [];
    const root = { isConnected: true, scrollWidth: 1300, scrollHeight: 2400 };
    const article = { isConnected: true, getBoundingClientRect: () => ({ width: 300, height: 100 }) };
    const context = vm.createContext({
        SCREENSHOT_TOP_FRAME_ONLY: "top", requireTopFrameTarget() {},
        ownershipFailure: () => Error("restricted"),
        ensureTabAccess: async id => calls.push(id),
        withDeadline: async promise => promise,
        window: { innerWidth: 800, innerHeight: 600, scrollX: 10, scrollY: 50 },
        document: { URL: "https://example.org", documentElement: root,
            querySelectorAll: selector => selector === "article" ? [article] : [] },
        html2canvas: async (node, options) => {
            calls.push(options);
            return { toDataURL: () => "data:image/png;base64,TEST" };
        },
        browser: { scripting: { executeScript: async request => {
            assert.equal(request.world, "ISOLATED");
            assert.equal(request.target.tabId, 7);
            if (request.files) {
                calls.push(request.files[0]);
                return [];
            }
            return [{ result: await request.func(...request.args) }];
        } } },
    });
    vm.runInContext(source, context);
    return { calls, root, context, capture: args => context.handleDOMCapture({ tabId: 7, ...args }) };
}

test("DOM capture uses only isolated scripts, with no tab activation or visible capture API", async () => {
    for (const [args, width, height, x, y] of [
        [{}, 800, 600, 10, 50], [{ selector: "article" }, 300, 100, 0, 0], [{ fullPage: true }, 1300, 2400, 0, 0],
    ]) {
        const { calls, capture } = fixture();
        const reply = await capture(args);
        assert.equal(reply.image, "TEST");
        assert.equal(reply.source, "dom");
        assert.deepEqual(calls.slice(0, 2), [7, "vendor/html2canvas-pro.min.js"]);
        const options = calls[2];
        assert.deepEqual([options.width, options.height, options.x, options.y], [width, height, x, y]);
        assert.equal(options.ignoreElements({ tagName: "IFRAME" }), true);
    }
});

test("DOM capture fails closed on restricted sessions, missing targets, oversized pages and navigation", async () => {
    const { calls, capture, root, context } = fixture();
    await assert.rejects(capture({ permittedOrigins: ["https://example.org"] }), /restricted/);
    assert.equal(calls.length, 0);
    await assert.rejects(capture({ selector: "missing" }), /exactly one/);
    root.scrollHeight = 15000;
    await assert.rejects(capture({ fullPage: true }), /12 million/);
    context.html2canvas = async () => { context.document.URL += "/new"; };
    await assert.rejects(capture({}), /changed/);
});
