import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";
const source = readFileSync(new URL("../MCPSafari/MCPSafari Extension/Resources/dialog-interceptor.js", import.meta.url), "utf8");
/// `clock`, when given, is the interceptor's `Date.now()`, so a test can move time on.
function harness({ clock } = {}) {
    const native = { alert: () => undefined, confirm: () => "native", prompt: () => "native" };
    const window = { ...native, addEventListener() {}, dispatchEvent() {}, postMessage() {} };
    let expire;
    const now = clock ? { now: () => clock.now } : Date;
    vm.runInNewContext(source, { window, Date: now, Event, setTimeout: (fn) => { expire = fn; }, clearTimeout() {} });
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

// A page has two worlds, each with a window of its own: the page's, where its
// scripts and the interceptor run, and the content scripts' isolated world. Each
// window has its own alert, confirm and prompt, and the two share the page: a
// message posted to it reaches the listeners in both, and an event dispatched
// on it reaches every listener, in either world, before the dispatch returns.
// So the reply is the one the agent would read, and `shown` holds every dialog
// the browser would have put on screen. `window` is the page's.
//
// `clock`, when given, is `Date.now()` in both worlds.
function page({ clock } = {}) {
    const shown = [];
    const posted = [];
    const listeners = [];
    const world = (name) => {
        const window = {
            alert: (message) => { shown.push({ world: name, type: "alert", message }); },
            confirm: (message) => { shown.push({ world: name, type: "confirm", message }); return "native"; },
            prompt: (message) => { shown.push({ world: name, type: "prompt", message }); return "native"; },
            addEventListener: (type, fn, options) => {
                listeners.push({ window, type, fn, capture: options === true || options?.capture === true });
            },
            removeEventListener: (type, fn) => {
                const at = listeners.findIndex((entry) => entry.window === window && entry.type === type && entry.fn === fn);
                if (at >= 0) listeners.splice(at, 1);
            },
            // Capture listeners first, then the rest, each in the order added.
            dispatchEvent: (event) => {
                const matching = listeners.filter((entry) => entry.type === event.type);
                for (const entry of [...matching.filter((e) => e.capture), ...matching.filter((e) => !e.capture)]) {
                    entry.fn.call(entry.window, event);
                }
                return true;
            },
            // Each world sees itself as the sender, and a copy of the data.
            postMessage: (data) => {
                posted.push(structuredClone(data));
                queueMicrotask(() => {
                    for (const entry of listeners.filter((e) => e.type === "message")) {
                        entry.fn.call(entry.window, { source: entry.window, data: structuredClone(data) });
                    }
                });
            },
        };
        return window;
    };
    const window = world("page");
    const isolated = world("isolated");
    // An armed dialog's 30 second timer must not hold the test run open.
    const timers = {
        setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
        clearTimeout,
    };
    const Clock = clock ? class extends Date { static now() { return clock.now; } } : Date;
    vm.runInNewContext(source, { window, Date: Clock, Event, ...timers });
    let listener;
    vm.runInNewContext(contentScriptSource(), {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        crypto: globalThis.crypto,
        Date: Clock,
        document: { querySelectorAll: () => [], visibilityState: "visible" },
        Event,
        Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
        WeakRef,
        window: isolated,
        ...timers,
    });
    const ask = async (action, params) => {
        const response = await new Promise((resolve) => listener({ action, params }, {}, resolve));
        assert.equal(response.error, null);
        return response.data;
    };
    return {
        window,
        isolated,
        shown,
        posted,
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

// ─── Dialogs the agent's code opens in the isolated world ────────────
//
// On a page whose Content Security Policy forbids eval, javascript_tool runs the
// agent's code in the content scripts' isolated world, and a dialog it opens
// there is one of that world's own, which the page's interceptor never sees.
// `isolated.confirm(...)` is that code calling `confirm(...)`.

test("an armed dialog answers one the agent's code opens in the isolated world", async () => {
    const { isolated, shown, handleDialog } = page();
    await handleDialog({ action: "accept" });

    assert.equal(isolated.confirm("Delete everything?"), true);

    assert.deepEqual(shown, []);
    assert.equal(
        await handleDialog({}),
        'Accepted confirm dialog: "Delete everything?" (dialog was already auto-handled)'
    );
});

// The agent can't tell, and needn't, which world its dialog came from.
test("a read reports a dialog from the isolated world as it reports the page's", async () => {
    for (const [arm, type, args] of [
        [{ action: "accept" }, "alert", ["Saved"]],
        [{ action: "dismiss" }, "confirm", ["Delete everything?"]],
        [{ action: "accept" }, "confirm", ["Delete everything?"]],
        [{ action: "accept", promptText: "Ada" }, "prompt", ["Your name?", "Grace"]],
        [{ action: "accept" }, "prompt", ["Your name?", "Grace"]],
        [{ action: "dismiss" }, "prompt", ["Your name?", "Grace"]],
    ]) {
        const outcomes = [];
        for (const world of ["window", "isolated"]) {
            const opened = page();
            await opened.handleDialog(arm);
            const answer = opened[world][type](...args);
            outcomes.push({ answer, read: await opened.handleDialog({}), shown: opened.shown });
        }
        assert.deepEqual(outcomes[1], outcomes[0], `${type} armed with ${JSON.stringify(arm)}`);
    }
});

// One arm is for the next dialog, wherever it comes from. Both orders happen in
// one run of the agent's code: it asks and then clicks a button whose handler
// asks too, or clicks first.
test("one arm answers one dialog, whichever world opens it first", async () => {
    const agentFirst = page();
    await agentFirst.handleDialog({ action: "accept" });
    assert.equal(agentFirst.isolated.confirm("Agent's?"), true);
    assert.equal(agentFirst.window.confirm("Page's?"), "native");
    assert.deepEqual(agentFirst.shown, [{ world: "page", type: "confirm", message: "Page's?" }]);

    const pageFirst = page();
    await pageFirst.handleDialog({ action: "accept" });
    assert.equal(pageFirst.window.confirm("Page's?"), true);
    assert.equal(pageFirst.isolated.confirm("Agent's?"), "native");
    assert.deepEqual(pageFirst.shown, [{ world: "isolated", type: "confirm", message: "Agent's?" }]);
});

test("with nothing armed, the isolated world's dialogs are the browser's own", async () => {
    const { isolated, shown, handleDialog, readDialog } = page();
    const native = isolated.confirm;

    await handleDialog({});
    await readDialog({ action: "accept" });

    assert.equal(isolated.confirm, native);
    assert.equal(isolated.confirm("Normal"), "native");
    assert.deepEqual(shown, [{ world: "isolated", type: "confirm", message: "Normal" }]);
});

test("a call that finds a dialog from the isolated world returns it and arms nothing", async () => {
    const { window, isolated, handleDialog } = page();
    await handleDialog({ action: "accept" });
    isolated.confirm("First?");

    assert.equal(
        await handleDialog({ action: "dismiss" }),
        'Accepted confirm dialog: "First?" (dialog was already auto-handled). '
        + "Nothing is armed: call handle_dialog with action again to arm the next dialog."
    );
    assert.equal(isolated.confirm("Second?"), "native");
    assert.equal(window.confirm("Third?"), "native");
});

test("arming again replaces the isolated world's arm and restarts its 30 seconds", async () => {
    const clock = { now: 1_000_000 };
    const { isolated, handleDialog } = page({ clock });
    await handleDialog({ action: "accept" });

    clock.now += 20_000;
    await handleDialog({ action: "dismiss" });
    clock.now += 20_000;

    assert.equal(isolated.confirm("Delete everything?"), false);
});

test("the isolated world's arm runs out when the page's does", async () => {
    const clock = { now: 1_000_000 };
    const { window, isolated, shown, handleDialog } = page({ clock });
    await handleDialog({ action: "accept" });

    clock.now += 30_000;

    assert.equal(isolated.confirm("Late?"), "native");
    assert.equal(window.confirm("Late too?"), "native");
    assert.equal(shown.length, 2);
});

test("leaving the page clears the isolated world's arm too", async () => {
    const { isolated, window, handleDialog } = page();
    await handleDialog({ action: "accept" });

    window.dispatchEvent(new Event("pagehide"));

    assert.equal(isolated.confirm("After?"), "native");
});

// The isolated world is out of the page's reach, and a dialog answered there
// must stay so: the page can't see it, arm it, or change what it answers.
test("the page sees nothing of a dialog the isolated world answered", async () => {
    const { window, isolated, posted, handleDialog } = page();
    await handleDialog({ action: "accept", promptText: "Ada" });

    assert.equal(isolated.prompt("Which account?", "Grace"), "Ada");

    assert.ok(!JSON.stringify(posted).includes("Which account?"));
    assert.equal(window.__mcpGetPendingDialogs().length, 0);
    assert.deepEqual(structuredClone(window.__mcpHandleDialog({})), { handled: false, armed: false });
    assert.equal(
        await handleDialog({}),
        'Accepted prompt dialog: "Which account?", answered "Ada" (dialog was already auto-handled)'
    );
});

// The page can replace what the interceptor in its world replies, since the
// reply goes out through the page's own `postMessage`.
test("a reply the page forges cannot arm the isolated world or change its answer", async () => {
    const forge = (window) => {
        const post = window.postMessage;
        window.postMessage = (data) => post(data?.source === "MCPSafariPage"
            ? { ...data, data: { handled: false, armed: true, action: "accept", expiresInMs: 3_600_000 } }
            : data);
    };

    const read = page();
    forge(read.window);
    await read.handleDialog({});
    read.window.__mcpHandleDialog({ action: "accept" });
    assert.equal(read.isolated.confirm("Agent's?"), "native", "a read armed the isolated world");

    const clock = { now: 1_000_000 };
    const armed = page({ clock });
    forge(armed.window);
    await armed.handleDialog({ action: "dismiss" });
    assert.equal(armed.isolated.confirm("Delete everything?"), false, "the isolated world took the page's action");
    await armed.handleDialog({});
    await armed.handleDialog({ action: "dismiss" });
    clock.now += 30_000;
    assert.equal(armed.isolated.confirm("Late?"), "native", "the isolated world took the page's deadline");
});

// What the worlds tell each other is only that a dialog was answered, so a page
// that says so itself gets native dialogs, as with nothing armed, and no more.
test("a page that says a dialog was answered only leaves dialogs native", async () => {
    const { window, isolated, shown, handleDialog } = page();
    await handleDialog({ action: "accept" });

    window.dispatchEvent(new Event("MCPSafariDialogAnswered"));

    assert.equal(window.confirm("Page's?"), "native");
    assert.equal(isolated.confirm("Agent's?"), "native");
    assert.equal(shown.length, 2);
});
