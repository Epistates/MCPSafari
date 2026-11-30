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
    // Read the way every agent written before `action` was optional reads.
    const result = window.__mcpHandleDialog({ action: "dismiss" });
    assert.equal(result.handled, true);
    assert.equal(result.message, "automated");
    assert.equal(window.confirm, native.confirm, "reading a result must not arm another policy");
});

// A call with no action is a read, and a read with nothing to report must not
// arm anything: the page's next dialog stays the browser's own.
test("a read with nothing armed arms nothing", () => {
    const { window, native } = harness();

    const read = window.__mcpHandleDialog({});

    assert.equal(read.handled, false);
    assert.equal(read.armed, false);
    assert.equal(window.confirm, native.confirm);
    assert.equal(window.confirm("normal"), "native");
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
    const result = window.__mcpHandleDialog({});
    assert.equal(result.message.length, 4096);
    assert.equal(result.defaultValue.length, 4096);
    assert.equal(result.truncated, true);
});

// The record says which action answered the page, so a call that arms while
// reading it is not taken for the answer.
test("a captured dialog records the action that handled it", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "accept" });
    assert.equal(window.confirm("Delete everything?"), true);

    const result = window.__mcpHandleDialog({ action: "dismiss" });

    assert.equal(result.action, "accept");
    assert.equal(result.result, true);
});

// The agent arms dismiss for a destructive confirm, then reads before the page
// has asked. The read must not change the answer.
test("a read while a dialog is armed leaves the policy as it is", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "dismiss" });

    const read = window.__mcpHandleDialog({});

    assert.equal(read.armed, true);
    assert.equal(read.alreadyArmed, true);
    assert.equal(read.action, "dismiss");
    assert.equal(window.confirm("Delete everything?"), false);
});

// The agent armed accept, then decided the confirm deletes something it must
// not. Saying so has to reach the page.
test("a call with an action replaces the armed one", () => {
    const { window } = harness();
    window.__mcpHandleDialog({ action: "accept", promptText: "yes" });

    const armed = window.__mcpHandleDialog({ action: "dismiss" });

    assert.equal(armed.armed, true);
    assert.equal(armed.alreadyArmed, undefined);
    assert.equal(armed.action, "dismiss");
    assert.equal(window.confirm("Delete everything?"), false);
});

test("a read while a dialog is armed does not extend it", () => {
    const clock = { now: 1_000_000 };
    const { window, native } = harness({ clock });
    window.__mcpHandleDialog({ action: "accept" });

    clock.now += 20_000;
    assert.equal(window.__mcpHandleDialog({}).expiresInMs, 10_000);
    clock.now += 10_000;

    assert.equal(window.confirm("late"), "native");
    assert.equal(window.confirm, native.confirm);
});

test("arming again restarts the 30 seconds", () => {
    const clock = { now: 1_000_000 };
    const { window } = harness({ clock });
    window.__mcpHandleDialog({ action: "accept" });

    clock.now += 20_000;
    assert.equal(window.__mcpHandleDialog({ action: "accept" }).expiresInMs, 30_000);
    clock.now += 20_000;

    assert.equal(window.confirm("still armed"), true);
});

// Agents written while `action` was required pass one on every read. Arming
// then would open a window in which the next dialog, one nobody expected, is
// answered for them.
test("a call that finds a captured dialog returns it and arms nothing, whatever it says", () => {
    const { window, native } = harness();
    window.__mcpHandleDialog({ action: "accept" });
    window.confirm("First?");

    const result = window.__mcpHandleDialog({ action: "accept" });

    assert.equal(result.handled, true);
    assert.equal(result.message, "First?");
    assert.equal(window.confirm, native.confirm);
    assert.equal(window.confirm("Unexpected"), "native");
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
    const ask = async (action, params) => {
        const response = await new Promise((resolve) => listener({ action, params }, {}, resolve));
        assert.equal(response.error, null);
        return response.data;
    };
    return {
        window,
        handleDialog: (params) => ask("handle_dialog", params),
        readDialog: (params = {}) => ask("read_dialog", params),
    };
}

// The server sends a read as its own action, so an extension older than reading
// without arming refuses it instead of arming. It reads whatever it is given.
test("read_dialog reads and never arms", async () => {
    const { window, handleDialog, readDialog } = page();

    assert.equal(
        await readDialog({ action: "accept" }),
        "No dialog has been captured, and none is armed. Call handle_dialog with action to arm the next one."
    );
    assert.equal(window.confirm("normal"), "native");

    await handleDialog({ action: "dismiss" });
    assert.match(await readDialog(), /^No dialog yet\. Still armed to dismiss the next dialog for \d+ s\.$/);
    window.confirm("Delete everything?");
    assert.equal(await readDialog(), 'Dismissed confirm dialog: "Delete everything?" (dialog was already auto-handled)');
});

test("arming says what it armed and for how long", async () => {
    const { handleDialog } = page();

    assert.equal(await handleDialog({ action: "dismiss" }), "Armed to dismiss the next dialog for 30 s");
});

test("the result names the action that handled the dialog", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept" });
    window.confirm("Delete everything?");

    assert.equal(
        await handleDialog({}),
        'Accepted confirm dialog: "Delete everything?" (dialog was already auto-handled)'
    );
});

test("a prompt's result says what it answered", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept", promptText: "Ada" });
    window.prompt("Your name?", "");

    assert.equal(
        await handleDialog({}),
        'Accepted prompt dialog: "Your name?", answered "Ada" (dialog was already auto-handled)'
    );
});

test("a read before the dialog says it is still armed, and how", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "dismiss" });

    const reply = await handleDialog({});

    assert.match(reply, /^No dialog yet\. Still armed to dismiss the next dialog for \d+ s\.$/);
    assert.equal(window.confirm("Delete everything?"), false);
});

test("a read with nothing captured or armed says both", async () => {
    const { window, handleDialog } = page();

    assert.equal(
        await handleDialog({}),
        "No dialog has been captured, and none is armed. Call handle_dialog with action to arm the next one."
    );
    assert.equal(window.confirm("normal"), "native");
});

test("changing the armed action says what is armed now", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept" });

    assert.equal(await handleDialog({ action: "dismiss" }), "Armed to dismiss the next dialog for 30 s");
    assert.equal(window.confirm("Delete everything?"), false);
});

test("a call with an action that finds a result says it armed nothing", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept" });
    window.confirm("First?");

    assert.equal(
        await handleDialog({ action: "dismiss" }),
        'Accepted confirm dialog: "First?" (dialog was already auto-handled). '
        + "Nothing is armed: call handle_dialog with action again to arm the next dialog."
    );
    assert.equal(window.confirm("Second?"), "native");
});

test("a read without an action that finds a result says nothing more", async () => {
    const { window, handleDialog } = page();
    await handleDialog({ action: "accept" });
    window.confirm("First?");

    assert.equal(await handleDialog({}), 'Accepted confirm dialog: "First?" (dialog was already auto-handled)');
});
