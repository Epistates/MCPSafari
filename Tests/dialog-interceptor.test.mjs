import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";
const source = readFileSync(new URL("../MCPSafari/MCPSafari Extension/Resources/dialog-interceptor.js", import.meta.url), "utf8");
/// `clock`, when given, is the interceptor's `Date.now()`, so a test can move time on.
function harness({ clock } = {}) {
    const native = { alert: () => undefined, confirm: () => "native", prompt: () => "native" };
    const window = { ...native, addEventListener() {}, postMessage() {} };
    let expire;
    const now = clock ? { now: () => clock.now } : Date;
    vm.runInNewContext(source, { window, Date: now, setTimeout: (fn) => { expire = fn; }, clearTimeout() {} });
    return { window, native, expire: () => expire() };
}
test("ordinary browsing keeps native dialogs and one armed dialog restores them", () => {
    const { window, native } = harness();
    assert.equal(window.confirm, native.confirm);
    assert.equal(window.confirm("normal"), "native");
    assert.equal(window.__mcpHandleDialog({ action: "accept" }).armed, true);
    assert.equal(window.confirm("automated"), true);
    assert.equal(window.confirm, native.confirm);
    const result = window.__mcpHandleDialog({ action: "dismiss" });
    assert.equal(result.handled, true);
    assert.equal(result.message, "automated");
    assert.equal(window.confirm, native.confirm, "reading a result must not arm another policy");
});
test("expiry restores native APIs without overwriting subsequent page patches", () => {
    const h = harness();
    h.window.__mcpHandleDialog({ action: "dismiss" });
    const pagePatch = () => "page";
    h.window.confirm = pagePatch;
    h.expire();
    assert.equal(h.window.confirm, pagePatch);
    assert.equal(h.window.prompt, h.native.prompt);
});
test("captured dialog text is bounded and reports truncation", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "accept", promptText: "answer" });
    assert.equal(window.prompt("x".repeat(100_000), "y".repeat(100_000)), "answer");
    const result = window.__mcpHandleDialog({ action: "dismiss" });
    assert.equal(result.message.length, 4096);
    assert.equal(result.defaultValue.length, 4096);
    assert.equal(result.truncated, true);
});

// Every call carries an action, the read included, so the record has to say
// which one answered the page rather than leave the reader's to be assumed.
test("a captured dialog records the action that handled it", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "accept" });
    assert.equal(window.confirm("Delete everything?"), true);

    const result = window.__mcpHandleDialog({ action: "dismiss" });

    assert.equal(result.action, "accept");
    assert.equal(result.result, true);
});

// The agent arms dismiss for a destructive confirm, then reads before the page
// has asked. The read must not turn the answer into accept.
test("a call while a dialog is armed does not replace the policy", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "dismiss" });

    const read = window.__mcpHandleDialog({ action: "accept", promptText: "other" });

    assert.equal(read.armed, true);
    assert.equal(read.alreadyArmed, true);
    assert.equal(read.action, "dismiss");
    assert.equal(window.confirm("Delete everything?"), false);
});

test("a call while a dialog is armed does not extend it", () => {
    const clock = { now: 1_000_000 };
    const { window, native } = harness({ clock });
    window.__mcpHandleDialog({ action: "accept" });

    clock.now += 20_000;
    assert.equal(window.__mcpHandleDialog({ action: "accept" }).expiresInMs, 10_000);
    clock.now += 10_000;

    assert.equal(window.confirm("late"), "native");
    assert.equal(window.confirm, native.confirm);
});

test("once an armed dialog has expired, a call arms afresh", () => {
    const clock = { now: 1_000_000 };
    const { window } = harness({ clock });
    window.__mcpHandleDialog({ action: "dismiss" });
    clock.now += 30_000;

    const armed = window.__mcpHandleDialog({ action: "accept" });

    assert.equal(armed.alreadyArmed, undefined);
    assert.equal(armed.action, "accept");
    assert.equal(window.confirm("x"), true);
});

// ─── What handle_dialog tells the agent ──────────────────────────────

// The content scripts and the interceptor share one window, as they do in a
// page, so the reply is the one the agent would read.
function page() {
    const listeners = [];
    const window = {
        alert: () => undefined,
        confirm: () => "native",
        prompt: () => "native",
        addEventListener: (type, fn) => { if (type === "message") listeners.push(fn); },
        removeEventListener: (type, fn) => {
            const at = listeners.indexOf(fn);
            if (at >= 0) listeners.splice(at, 1);
        },
        postMessage: (data) => queueMicrotask(() => {
            for (const fn of [...listeners]) fn({ source: window, data });
        }),
    };
    vm.runInNewContext(source, { window, Date, setTimeout, clearTimeout });
    let listener;
    vm.runInNewContext(contentScriptSource(), {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        crypto: globalThis.crypto,
        document: { querySelectorAll: () => [], visibilityState: "visible" },
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        window,
    });
    const handleDialog = async (params) => {
        const response = await new Promise((resolve) => listener({ action: "handle_dialog", params }, {}, resolve));
        assert.equal(response.error, null);
        return response.data;
    };
    return { window, handleDialog };
}

test("arming says what it armed and for how long", async () => {
    const { handleDialog } = page();

    assert.equal(await handleDialog({ action: "dismiss" }), "Armed to dismiss the next dialog for 30 s");
});

test("the result names the action that handled the dialog, not the one the read carried", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept" });
    window.confirm("Delete everything?");

    assert.equal(
        await handleDialog({ action: "dismiss" }),
        'Accepted confirm dialog: "Delete everything?" (dialog was already auto-handled)'
    );
});

test("a prompt's result says what it answered", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept", promptText: "Ada" });
    window.prompt("Your name?", "");

    assert.equal(
        await handleDialog({ action: "accept" }),
        'Accepted prompt dialog: "Your name?", answered "Ada" (dialog was already auto-handled)'
    );
});

test("a read before the dialog says it is still armed, and how", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "dismiss" });

    const reply = await handleDialog({ action: "accept" });

    assert.match(reply, /^No dialog yet\. Still armed to dismiss the next dialog for \d+ s/);
    assert.equal(window.confirm("Delete everything?"), false);
});
