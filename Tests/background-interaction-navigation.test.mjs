import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// An interaction used to answer the moment its event was dispatched. When the
// event started a page load, the next read saw the page being left, and a
// `wait` sent straight after was polling inside a document that was about to be
// replaced: nothing ever answered it, so it ended at the server's 30-second
// bridge timeout although the new page had loaded.
//
// Time here is a virtual clock the test advances, because the behaviour under
// test is a window measured in hundreds of milliseconds and a real one would
// make every case slow and, worse, racy.

const WINDOW_MS = 400;
const OLD_URL = "https://ok.example/results";
const NEW_URL = "https://ok.example/article/7";

function loadBackground({ onMessage, url = OLD_URL } = {}) {
    const clock = { now: 1_000_000 };
    let timers = [];
    let nextTimer = 1;
    const listeners = [];
    const created = new Set();
    const sent = [];
    const tabs = new Map([
        [1, { id: 1, active: true, windowId: 1, url, title: "Results", status: "complete" }],
        [2, { id: 2, active: false, windowId: 1, url: "https://other.example/", title: "Other", status: "complete" }],
    ]);

    const flush = () => new Promise((resolve) => setImmediate(resolve));

    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: { executeScript: async () => [{ result: true }] },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async (id) => {
                const tab = tabs.get(id);
                if (!tab) throw new Error(`No tab with id: ${id}`);
                return { ...tab };
            },
            query: async () => [...tabs.values()].map((tab) => ({ ...tab })),
            sendMessage: async (tabId, message, options) => {
                // Asked before an action that must not run twice, and answered
                // by any page that has the content script.
                if (message.action === "ping") return { data: { ready: true, generation: 3 }, error: null };
                sent.push({ tabId, message, at: clock.now, loading: tabs.get(tabId).status === "loading" });
                return onMessage
                    ? onMessage(message, harness, options)
                    : { data: "Clicked <a>", error: null };
            },
            update: async () => {},
            onCreated: {
                addListener: (listener) => created.add(listener),
                removeListener: (listener) => created.delete(listener),
            },
            onUpdated: {
                addListener: (listener) => listeners.push(listener),
                removeListener: (listener) => {
                    const at = listeners.indexOf(listener);
                    if (at >= 0) listeners.splice(at, 1);
                },
            },
            onRemoved: { addListener() {} },
        },
        webNavigation: { getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url }] },
        windows: { update: async () => {} },
    };

    class FakeDate extends Date {
        static now() { return clock.now; }
    }

    const context = vm.createContext({
        browser,
        clearTimeout: (id) => { timers = timers.filter((timer) => timer.id !== id); },
        console: { error() {}, log() {}, warn() {} },
        Date: FakeDate,
        Error,
        Promise,
        URL,
        setTimeout: (fn, ms) => {
            const id = nextTimer++;
            timers.push({ id, fn, at: clock.now + (ms || 0) });
            return id;
        },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);
    // The background registers listeners of its own at load; only the ones a
    // request adds and fails to remove are of interest.
    const loadedListeners = listeners.length + created.size;

    const harness = {
        sent,
        tabs,
        clock,
        flush,
        // What Safari reports to `tabs.onUpdated`: the change, then the tab.
        emit(changeInfo, patch = {}, tabId = 1) {
            const tab = tabs.get(tabId);
            Object.assign(tab, patch);
            for (const listener of [...listeners]) listener(tabId, changeInfo, { ...tab });
        },
        // Runs something at a later virtual time, which is how a page is made
        // to finish loading in the middle of the request.
        later(ms, fn) {
            timers.push({ id: nextTimer++, fn, at: clock.now + ms });
        },
        async advance(ms) {
            const end = clock.now + ms;
            await flush();
            for (;;) {
                const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
                if (!due) break;
                timers = timers.filter((timer) => timer !== due);
                clock.now = Math.max(clock.now, due.at);
                due.fn();
                await flush();
            }
            clock.now = end;
            await flush();
        },
        createTab(tab) {
            for (const listener of [...created]) listener(tab);
        },
        listenerCount: () => listeners.length + created.size - loadedListeners,
        evaluate: (expression) => vm.runInContext(expression, context),
        request(action, params = {}) {
            const outcome = { done: false, response: null };
            vm.runInContext(
                `handleRequest(${JSON.stringify({ id: "r1", action, params: { tabId: 1, ...params } })})`,
                context
            ).then((response) => { outcome.done = true; outcome.response = response; });
            return outcome;
        },
    };
    return harness;
}

// A navigation the way Safari reports it: loading first, the URL once the new
// document commits, and complete when it has loaded.
function navigateLater(harness, { after = 50, commitAfter = 100, completeAfter = 300, url = NEW_URL, title = "Article" } = {}) {
    harness.emit({ status: "loading" }, { status: "loading" });
    harness.later(commitAfter, () => harness.emit({ url }, { url }));
    harness.later(completeAfter, () => harness.emit({ status: "complete" }, { status: "complete", title }));
}

test("a click that starts a navigation answers once the new page has loaded, and says where it went", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h);
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });

    await harness.advance(250);
    assert.equal(click.done, false, "answered while the page was still loading");
    await harness.advance(1000);

    assert.equal(click.done, true);
    assert.equal(click.response.success, true);
    assert.equal(click.response.data, `Clicked <a>\nPage navigated to ${NEW_URL} (Article)`);
    assert.equal(harness.tabs.get(1).status, "complete");
    assert.equal(harness.listenerCount(), 0, "the load watcher must not outlive the request");
});

test("a click that navigates nowhere answers when the watch window closes, with no note", async () => {
    const harness = loadBackground();
    const click = harness.request("click", { selector: "button" });

    await harness.advance(WINDOW_MS - 1);
    assert.equal(click.done, false);
    await harness.advance(1);

    assert.equal(click.done, true);
    assert.equal(click.response.data, "Clicked <a>");
    assert.equal(harness.listenerCount(), 0);
});

test("a slow dispatch does not use up the watch window", async () => {
    let reply;
    const harness = loadBackground({
        onMessage: (message) => new Promise((resolve) => { reply = () => resolve({ data: "Clicked <a>", error: null }); }),
    });
    const click = harness.request("click", { selector: "a" });
    await harness.advance(5000);
    assert.equal(click.done, false, "the content script has not answered yet");

    // The navigation begins just after the reply, as it does for a handler that
    // yields before assigning location.
    reply();
    await harness.flush();
    harness.later(100, () => navigateLater(harness));
    await harness.advance(WINDOW_MS - 1);
    assert.equal(click.done, false);
    await harness.advance(2000);

    assert.match(click.response.data, /Page navigated to https:\/\/ok\.example\/article\/7/);
});

test("a wait sent after a navigating click reaches the new document, not the one being left", async () => {
    // The page the content script is in is gone while the tab is loading, so a
    // message sent then is never answered.
    const harness = loadBackground({
        onMessage: async (message, h) => {
            if (message.action === "click") {
                navigateLater(h);
                return { data: "Clicked <a>", error: null };
            }
            return { data: "Element found: #abstract", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });
    while (!click.done) await harness.advance(25);
    const wait = harness.request("wait", { selector: "#abstract" });
    await harness.advance(100);

    assert.equal(wait.response.success, true);
    assert.equal(wait.response.data, "Element found: #abstract");
    const waitSend = harness.sent.find((entry) => entry.message.action === "wait");
    assert.equal(waitSend.loading, false, "the wait was sent into a document that was being replaced");
});

test("a click that changes the URL without a load is a same-document navigation and settles on it", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            h.emit({ url: "https://ok.example/results?page=2" }, { url: "https://ok.example/results?page=2" });
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a.next" });

    await harness.advance(WINDOW_MS);
    assert.equal(click.done, false, "the route change had not settled yet");
    await harness.advance(500);

    assert.equal(click.done, true);
    assert.equal(
        click.response.data,
        "Clicked <a>\nPage navigated to https://ok.example/results?page=2 (Results)"
    );
});

test("a click that opens a new tab leaves this one alone and is not held for the new one", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            // The other tab loads; this one never does.
            h.emit({ status: "loading" }, { status: "loading" }, 2);
            h.later(10_000, () => h.emit({ status: "complete" }, { status: "complete" }, 2));
            return { data: "Clicked <a target=_blank>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a[target=_blank]" });

    await harness.advance(WINDOW_MS);

    assert.equal(click.done, true);
    assert.equal(click.response.data, "Clicked <a target=_blank>");
});

test("only interactions that can start a load pay the watch window", async () => {
    for (const [action, params] of [
        ["hover", { selector: "a" }],
        ["scroll", { direction: "down" }],
        ["type_text", { selector: "input", text: "hello" }],
    ]) {
        const harness = loadBackground({ onMessage: async () => ({ data: "done", error: null }) });
        const outcome = harness.request(action, params);
        await harness.flush();
        assert.equal(outcome.done, true, `${action} waited for a navigation it cannot start`);
    }
});

for (const [action, params] of [
    ["click", { selector: "a" }],
    ["press_key", { key: "Enter" }],
    ["type_text", { selector: "input", text: "query", submitKey: "Enter" }],
    ["form_input", { selector: "input", value: "x" }],
    ["select_option", { selector: "select", value: "2" }],
]) {
    test(`${action} waits for the load it starts`, async () => {
        const harness = loadBackground({
            onMessage: async (message, h) => {
                navigateLater(h);
                return { data: "done", error: null };
            },
        });
        const outcome = harness.request(action, params);

        await harness.advance(200);
        assert.equal(outcome.done, false);
        await harness.advance(1000);

        assert.match(outcome.response.data, /Page navigated to /);
    });
}

test("an interaction that fails is reported at once, not after a load it did not start", async () => {
    const harness = loadBackground({
        onMessage: async () => ({
            data: null,
            error: "No element matches a.missing",
            errorCode: "target_not_found",
            retryable: false,
            recoveryAction: "take_snapshot",
        }),
    });
    const click = harness.request("click", { selector: "a.missing" });
    await harness.flush();

    assert.equal(click.done, true);
    assert.equal(click.response.success, false);
    assert.equal(click.response.errorCode, "target_not_found");
    await harness.advance(WINDOW_MS);
    assert.equal(harness.listenerCount(), 0, "the watcher outlived a failed action");
});

test("a click that closes its own tab still succeeds", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            h.emit({ status: "loading" }, { status: "loading" });
            h.later(50, () => h.tabs.delete(1));
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a.close" });
    // The load watcher ends at its own 15 seconds, and then finds the tab gone.
    await harness.advance(20_000);

    assert.equal(click.done, true);
    assert.equal(click.response.success, true);
});

test("a load that never finishes is given 15 seconds and then reported as unfinished", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            h.emit({ status: "loading" }, { status: "loading" });
            h.later(100, () => h.emit({ url: NEW_URL }, { url: NEW_URL }));
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });

    await harness.advance(14_000);
    assert.equal(click.done, false);
    await harness.advance(1_100);

    assert.equal(click.done, true);
    assert.equal(
        click.response.data,
        `Clicked <a>\nPage navigated to ${NEW_URL} (Results); it was still loading`
    );
});

test("a landing on a site that was not granted names its origin and nothing else", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h, { url: "https://elsewhere.example/cb?token=hunter2&page=1", title: "Private inbox" });
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });
    await harness.advance(2000);

    assert.equal(
        click.response.data,
        "Clicked <a>\nPage navigated to https://elsewhere.example "
            + "(URL and title withheld: MCPSafari hasn't confirmed access to this site)"
    );
});

test("a landing on a granted site keeps its redacted URL and title", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h, { url: "https://ok.example/cb?token=hunter2&page=1", title: "Article" });
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });
    await harness.advance(2000);

    assert.equal(
        click.response.data,
        "Clicked <a>\nPage navigated to https://ok.example/cb?token=[redacted]&page=1 (Article)"
    );
});

test("an object result gets the new origin as a field instead of a trailing line", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h, { url: "https://elsewhere.example/?session=abc123" });
            return { data: { clicked: true }, error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });
    await harness.advance(2000);

    const data = JSON.parse(click.response.data);
    assert.equal(data.clicked, true);
    assert.equal(data.navigatedTo, "https://elsewhere.example");
});

test("an object result keeps the redacted URL for a granted site", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h, { url: "https://ok.example/?session=abc123" });
            return { data: { clicked: true }, error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });
    await harness.advance(2000);

    assert.equal(JSON.parse(click.response.data).navigatedTo, "https://ok.example/?session=[redacted]");
});

test("back and forward name only the origin when they land on a site that was not granted", async () => {
    const harness = loadBackground({ url: "https://ok.example/results" });
    for (const action of ["back", "forward"]) {
        const navigation = harness.request("navigate", { action });
        await harness.flush();
        harness.emit({ status: "loading" }, { status: "loading" });
        harness.emit({ url: "https://elsewhere.example/inbox?token=hunter2" }, { url: "https://elsewhere.example/inbox?token=hunter2", title: "Private inbox" });
        harness.emit({ status: "complete" }, { status: "complete" });
        await harness.advance(100);

        assert.match(navigation.response.data, /^Navigated (back|forward) to https:\/\/elsewhere\.example \(URL and title withheld/, action);
        assert.doesNotMatch(navigation.response.data, /inbox|hunter2|Private/);
        harness.tabs.get(1).url = "https://ok.example/results";
    }
});

// ─── A tab with no content script ────────────────────────────────────

test("a click on a tab with no content script injects it and is delivered exactly once", async () => {
    // Safari resolves undefined for a message nobody is listening for, the same
    // as for a reply the page went away before sending. The click must not be
    // taken for either of them: not skipped for want of an injection, and not
    // sent twice.
    const harness = loadBackground();
    harness.evaluate(`
        globalThis.__listening = false;
        globalThis.__clicks = 0;
        globalThis.__injections = 0;
        browser.scripting.executeScript = async (options) => {
            if (options.files) {
                __injections += 1;
                if (options.files.includes("content.js")) __listening = true;
            }
            return [{ result: true }];
        };
        browser.tabs.sendMessage = async (tabId, message) => {
            if (!__listening) return undefined;
            if (message.action === "ping") return { data: { ready: true, generation: 3 }, error: null };
            if (message.action === "click") __clicks += 1;
            return { data: "Clicked <a>", error: null };
        };
    `);
    const click = harness.request("click", { selector: "a" });

    await harness.advance(WINDOW_MS + 500);

    assert.equal(click.response.success, true, click.response.error);
    assert.equal(click.response.data, "Clicked <a>");
    assert.equal(harness.evaluate("__clicks"), 1);
    assert.equal(harness.evaluate("__injections"), 2);
});

test("a click that a listening page takes and does not answer is not delivered again", async () => {
    const harness = loadBackground({ onMessage: async () => undefined });
    harness.evaluate("globalThis.__injections = 0; browser.scripting.executeScript = async (o) => { if (o.files) __injections += 1; return [{ result: true }]; }");
    const click = harness.request("click", { selector: "a" });

    await harness.advance(WINDOW_MS + 500);

    assert.equal(click.response.errorCode, "reply_lost");
    assert.equal(clicksSent(harness), 1);
    assert.equal(harness.evaluate("__injections"), 0, "re-injected into a page that was listening");
});

// ─── A settle that cannot read the tab ───────────────────────────────

// On an origin Safari has not decided, `tabs.get` parks on the permission dialog
// like every other call that touches the tab. The load itself is reported by
// events, which still arrive, so the settle has already seen where the tab went.
const parkTabReads = (harness) => harness.evaluate("browser.tabs.get = () => new Promise(() => {})");

test("navigate on a tab whose reads are parked on the dialog answers from the last update", async () => {
    const harness = loadBackground();
    const navigation = harness.request("navigate", { url: NEW_URL });
    await harness.flush();
    parkTabReads(harness);
    navigateLater(harness);

    await harness.advance(1000);
    assert.equal(navigation.done, false, "answered before the settle's read had its deadline");
    await harness.advance(2500);

    assert.equal(navigation.done, true, "the settle rode the bridge timeout");
    assert.equal(navigation.response.success, true);
    // No call has reached this site, so it is named by origin.
    assert.match(navigation.response.data, /^Navigated to https:\/\/ok\.example \(URL and title withheld/);
    assert.equal(harness.listenerCount(), 0);
});

test("a click whose settle cannot read the tab still reports where the page went", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            parkTabReads(h);
            navigateLater(h);
            return { data: "Clicked <a>", error: null };
        },
    });
    const click = harness.request("click", { selector: "a" });

    await harness.advance(4000);

    assert.equal(click.done, true);
    assert.match(click.response.data, new RegExp(`\\nPage navigated to ${NEW_URL} `));
});

test("navigate that never saw the tab and cannot read it names the permission dialog", async () => {
    const harness = loadBackground();
    harness.evaluate("browser.tabs.get = () => new Promise(() => {})");
    const navigation = harness.request("navigate", { url: NEW_URL });

    await harness.advance(15_000);

    assert.equal(navigation.done, true);
    assert.equal(navigation.response.errorCode, "permission_required");
});

// ─── A reply that never comes ────────────────────────────────────────

// When a click navigates, the document it ran in goes away before it can answer,
// and Safari resolves the message with undefined. That says the click was
// delivered and nothing about whether it did anything, so it is never sent
// again. Sending it again made a pagination "Next" go two pages on, and a click
// by uid then failed on the new document with target_not_found.

const clicksSent = (harness) => harness.sent.filter((entry) => entry.message.action === "click").length;

test("a click whose reply is lost to its own navigation reports the landing and is sent once", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h);
            return undefined;
        },
    });
    const click = harness.request("click", { uid: "f0e12" });

    await harness.advance(250);
    assert.equal(click.done, false, "answered while the page was still loading");
    await harness.advance(1000);

    assert.equal(click.response.success, true);
    assert.match(click.response.data, /^The click was dispatched/);
    assert.match(click.response.data, new RegExp(`\\nPage navigated to ${NEW_URL} \\(Article\\)$`));
    assert.equal(clicksSent(harness), 1);
    assert.equal(harness.listenerCount(), 0, "a watcher outlived the request");
});

test("a click whose reply is lost to a navigation that lands on the same address still reports it", async () => {
    // A form that posts back to its own URL: the address never changes, so the
    // load itself is what says the click did something.
    const harness = loadBackground({
        onMessage: async (message, h) => {
            h.emit({ status: "loading" }, { status: "loading" });
            h.later(200, () => h.emit({ status: "complete" }, { status: "complete" }));
            return undefined;
        },
    });
    const click = harness.request("click", { selector: "button[type=submit]" });
    await harness.advance(2000);

    assert.equal(click.response.success, true);
    assert.match(click.response.data, new RegExp(`Page navigated to ${OLD_URL} `));
    assert.equal(clicksSent(harness), 1);
});

test("a click whose reply is lost with no navigation is an error that is not retryable", async () => {
    const harness = loadBackground({ onMessage: async () => undefined });
    const click = harness.request("click", { uid: "f0e12" });

    await harness.advance(WINDOW_MS);

    assert.equal(click.done, true);
    assert.equal(click.response.success, false);
    assert.equal(click.response.errorCode, "reply_lost");
    assert.equal(click.response.retryable, false);
    assert.equal(clicksSent(harness), 1, "the click was sent again");
    assert.equal(harness.listenerCount(), 0);
});

for (const [action, params] of [
    ["press_key", { key: "Enter" }],
    ["type_text", { selector: "input", text: "query", submitKey: "Enter" }],
    ["form_input", { selector: "input", value: "x" }],
    ["select_option", { selector: "select", value: "2" }],
]) {
    test(`${action} whose reply is lost to its own navigation reports the landing and is sent once`, async () => {
        const harness = loadBackground({
            onMessage: async (message, h) => {
                navigateLater(h);
                return undefined;
            },
        });
        const outcome = harness.request(action, params);
        await harness.advance(2000);

        assert.equal(outcome.response.success, true);
        assert.match(outcome.response.data, /\nPage navigated to /);
        assert.equal(harness.sent.filter((entry) => entry.message.action === action).length, 1);
    });
}

test("a click whose reply is lost to a navigation never reads the landing page's title when the site is not granted", async () => {
    const harness = loadBackground({
        onMessage: async (message, h) => {
            navigateLater(h, { url: "https://elsewhere.example/inbox", title: "Private inbox" });
            return undefined;
        },
    });
    const click = harness.request("click", { uid: "f0e12" });
    await harness.advance(2000);

    assert.doesNotMatch(click.response.data, /Private inbox/);
});

// ─── wait ────────────────────────────────────────────────────────────

// A wait whose document is replaced gets no answer, ever. This is that
// document: the first message is swallowed, the way the old page takes it down
// with it, and later ones are answered by the new one.
function swallowFirstWait() {
    let waits = 0;
    return async (message, h) => {
        waits += 1;
        if (waits === 1) return new Promise(() => {});
        return { data: `Element found: ${message.params.selector}`, error: null };
    };
}

test("a wait pending when the page navigates is sent again to the new document", async () => {
    const harness = loadBackground({ onMessage: swallowFirstWait() });
    const wait = harness.request("wait", { selector: "#abstract", timeout: 10 });

    await harness.advance(2000);
    assert.equal(wait.done, false);
    // The page the user script started navigating away from.
    harness.emit({ status: "loading" }, { status: "loading" });
    await harness.advance(1000);
    assert.equal(wait.done, false, "answered before the new page had loaded");
    harness.emit({ url: NEW_URL }, { url: NEW_URL });
    harness.emit({ status: "complete" }, { status: "complete" });
    await harness.advance(10);

    assert.equal(wait.response.success, true);
    assert.equal(wait.response.data, "Element found: #abstract");
    const waits = harness.sent.filter((entry) => entry.message.action === "wait");
    assert.equal(waits.length, 2);
    assert.equal(waits[1].loading, false, "re-sent into a document that was still loading");
    // 10 seconds, less the 3 spent: the budget is the caller's, not a fresh one.
    assert.equal(waits[1].message.params.timeout, 7);
    assert.equal(harness.listenerCount(), 0);
});

test("a wait whose request fails because the document went away is sent again", async () => {
    let waits = 0;
    const harness = loadBackground({
        onMessage: async (message, h) => {
            waits += 1;
            if (waits > 1) return { data: "Text found: \"Done\"", error: null };
            h.emit({ status: "loading" }, { status: "loading" });
            h.later(500, () => h.emit({ status: "complete" }, { status: "complete" }));
            throw new Error("The message channel closed before a response was received");
        },
    });
    const wait = harness.request("wait", { text: "Done", timeout: 10 });
    await harness.advance(2000);

    assert.equal(wait.response.success, true);
    assert.equal(wait.response.data, "Text found: \"Done\"");
    assert.equal(waits, 2);
});

test("a wait whose reply is lost because the document went away is sent again", async () => {
    // Unlike a click, a wait changes nothing, so asking again is the right answer.
    let waits = 0;
    const harness = loadBackground({
        onMessage: async (message, h) => {
            waits += 1;
            if (waits > 1) return { data: "Text found: \"Done\"", error: null };
            h.emit({ status: "loading" }, { status: "loading" });
            h.later(500, () => h.emit({ status: "complete" }, { status: "complete" }));
            return undefined;
        },
    });
    const wait = harness.request("wait", { text: "Done", timeout: 10 });
    await harness.advance(2000);

    assert.equal(wait.response.success, true);
    assert.equal(wait.response.data, "Text found: \"Done\"");
    // Asked again once by the send itself and once more when the navigation is
    // noticed. Harmless for a wait, which is why it is allowed to be.
    assert.ok(waits >= 2);
});

test("a wait that times out on its own page is not sent again", async () => {
    const harness = loadBackground({
        onMessage: async () => ({
            data: null,
            error: "Timeout waiting for selector: #nope",
            errorCode: "wait_timeout",
            retryable: true,
            recoveryAction: "retry",
        }),
    });
    const wait = harness.request("wait", { selector: "#nope", timeout: 1 });
    await harness.advance(10);

    assert.equal(wait.response.success, false);
    assert.equal(wait.response.errorCode, "wait_timeout");
    assert.equal(harness.sent.filter((entry) => entry.message.action === "wait").length, 1);
});

test("a wait that is still pending when the navigation uses up its time fails as a retryable wait_timeout", async () => {
    const harness = loadBackground({ onMessage: async () => new Promise(() => {}) });
    const wait = harness.request("wait", { selector: "#abstract", timeout: 3 });

    await harness.advance(2000);
    harness.emit({ status: "loading" }, { status: "loading" });
    await harness.advance(5000);

    // Well inside the bridge timeout, with a reason, instead of the generic one.
    assert.equal(wait.done, true);
    assert.equal(wait.response.success, false);
    assert.equal(wait.response.errorCode, "wait_timeout");
    assert.equal(wait.response.retryable, true);
    assert.match(wait.response.error, /navigated while waiting/);
});

test("a wait that finishes before any navigation is untouched", async () => {
    const harness = loadBackground({
        onMessage: async () => ({ data: "Element found: #x", error: null }),
    });
    const wait = harness.request("wait", { selector: "#x" });
    await harness.flush();

    assert.equal(wait.response.data, "Element found: #x");
    assert.equal(harness.sent.length, 1);
    assert.equal(harness.listenerCount(), 0);
});

test("a sleep that a navigation outlasts has still slept, and does not fail as a timeout", async () => {
    // A sleep waits for nothing, so it has nothing to time out on: when the
    // navigation uses up the time, the time has been waited.
    const harness = loadBackground({ onMessage: async () => new Promise(() => {}) });
    const sleep = harness.request("wait", { seconds: 2 });

    await harness.advance(1000);
    harness.emit({ status: "loading" }, { status: "loading" });
    await harness.advance(5000);

    assert.equal(sleep.done, true);
    assert.equal(sleep.response.success, true, sleep.response.error);
    assert.equal(sleep.response.data, "Waited 2 seconds");
    assert.equal(harness.listenerCount(), 0);
});

test("a sleep resumed after a navigation reports the time it was asked for", async () => {
    let sleeps = 0;
    const harness = loadBackground({
        onMessage: async (message) => {
            sleeps += 1;
            if (sleeps === 1) return new Promise(() => {});
            return { data: `Waited ${message.params.seconds} seconds`, error: null };
        },
    });
    const sleep = harness.request("wait", { seconds: 4 });
    await harness.advance(1000);
    harness.emit({ status: "loading" }, { status: "loading" });
    harness.emit({ status: "complete" }, { status: "complete" });
    await harness.advance(10);

    assert.equal(sleep.response.data, "Waited 4 seconds", "the remainder leaked into the answer");
});

test("a timed wait that a navigation interrupts is sent again for the time that is left", async () => {
    let waits = 0;
    const harness = loadBackground({
        onMessage: async (message) => {
            waits += 1;
            if (waits === 1) return new Promise(() => {});
            return { data: `Waited ${message.params.seconds} seconds`, error: null };
        },
    });
    const wait = harness.request("wait", { seconds: 4 });
    await harness.advance(1000);
    harness.emit({ status: "loading" }, { status: "loading" });
    harness.emit({ status: "complete" }, { status: "complete" });
    await harness.advance(10);

    const waitsSent = harness.sent.filter((entry) => entry.message.action === "wait");
    assert.equal(waitsSent[1].message.params.seconds, 3);
    assert.equal(wait.response.success, true);
});

test("dispatch settling returns without waiting for a possible navigation", async () => {
    const harness = loadBackground({ onMessage: async () => ({ data: "Clicked", error: null }) });
    const click = harness.request("click", { selector: "button", settle: "dispatch" });
    await harness.advance(1);
    assert.equal(click.done, true);
    assert.equal(click.response.data, "Clicked");
});

test("a URL wait matches SPA changes without revealing a redacted query value", async () => {
    const harness = loadBackground();
    const route = harness.request("wait", { urlContains: "/dashboard", timeout: 1 });
    const secret = harness.request("wait", { urlContains: "withheld", timeout: 1 });
    const url = "https://ok.example/dashboard?access_token=withheld";
    harness.later(50, () => harness.emit({ url }, { url }));
    await harness.advance(1100);
    assert.equal(route.response.data, "URL matched");
    assert.equal(secret.response.errorCode, "wait_timeout");
});

test("an observed action catches a synchronous popup only with a verified opener", async () => {
    for (const action of ["click", "type_text", "press_key", "form_input", "select_option"]) {
        const harness = loadBackground({ onMessage(message, h) {
            assert.equal(message.frameId, 0);
            assert.equal(message.observation, undefined);
            assert.equal(message.params.expectNewTab, undefined);
            h.createTab({ id: 3, windowId: 1 });
            h.createTab({ id: 4, windowId: 1, openerTabId: 2 });
            h.createTab({ id: 5, windowId: 1, openerTabId: 1, incognito: true });
            h.createTab({ id: 6, windowId: 1, openerTabId: 1, url: "https://private.example/" });
            return { data: { changed: true }, error: null };
        } });
        const outcome = harness.request(action, { expectNewTab: true });
        await harness.advance(WINDOW_MS);
        assert.deepEqual(JSON.parse(outcome.response.data), {
            action: { changed: true },
            observation: { kind: "new_tab", newTabId: 6, openerVerified: true, verified: true },
        });
        assert.equal(harness.sent.length, 1);
        assert.equal(harness.listenerCount(), 0);
    }
});

test("a popup with no opener does not verify a click, and action timeouts release all observers", async () => {
    for (const hang of [false, true]) {
        const harness = loadBackground({ onMessage(message, h) {
            h.createTab({ id: 3, windowId: 1 });
            return hang ? new Promise(() => {}) : { data: "Clicked", error: null };
        } });
        const outcome = harness.request("click", { expectNewTab: true, expectTimeout: 1 });
        await harness.advance(1000);
        assert.equal(outcome.response.errorCode, "outcome_unverified");
        assert.equal(outcome.response.retryable, false);
        assert.match(outcome.response.error, /may already have run/);
        assert.equal(harness.sent.length, 1);
        assert.equal(harness.listenerCount(), 0);
    }
});

test("a blocked observed action never dispatches if the page becomes ready after timeout", async () => {
    const harness = loadBackground();
    harness.evaluate("ensureListener = () => delay(1500)");
    const outcome = harness.request("click", { expectNewTab: true, expectTimeout: 1 });
    await harness.advance(1000);
    assert.equal(outcome.response.errorCode, "wait_timeout");
    assert.match(outcome.response.error, /No action was sent/);
    assert.equal(harness.listenerCount(), 0);
    await harness.advance(2000);
    assert.equal(harness.sent.length, 0);
    assert.equal(harness.listenerCount(), 0);
});

test("observations do not replay a lost send or mask an explicit action refusal", async () => {
    for (const refusal of [true, false]) {
        const harness = loadBackground({ onMessage() {
            if (refusal) return { error: "missing", errorCode: "target_not_found" };
            throw new Error("Receiving end does not exist");
        } });
        const outcome = harness.request("click", { expectNewTab: true });
        await harness.advance(0);
        assert.equal(outcome.response.errorCode, refusal ? "target_not_found" : "outcome_unverified");
        assert.equal(harness.sent.length, 1);
        assert.equal(harness.listenerCount(), 0);
    }
});

function journalPage(cursor, rows = [], gap = false) {
    return { data: [{ cursor, count: rows.length, more: false, gap, evicted: 0 }, ...rows], error: null };
}

test("an observed click checkpoints before dispatch and matches only a redacted response URL", async () => {
    let clicked = false;
    const harness = loadBackground({ onMessage(message) {
        if (message.action === "click") {
            clicked = true;
            return { data: "Clicked", error: null };
        }
        assert.equal(message.params.after, clicked ? "doc.n.1" : "latest");
        assert.equal(message.params.expectResponsePattern, undefined);
        assert.deepEqual([...message.params.permittedOrigins], ["https://ok.example"]);
        return clicked ? journalPage("doc.n.3", [
            { type: "xhr", cursor: "doc.n.2", url: "https://ok.example/orders?token=SECRET", status: 403 },
            { type: "fetch", cursor: "doc.n.3", url: "https://ok.example/orders?token=SECRET", status: 201 },
        ]) : journalPage("doc.n.1");
    } });
    const outcome = harness.request("click", {
        expectResponsePattern: "redacted", expectResponseStatus: 201, permittedOrigins: ["https://ok.example"],
    });
    await harness.advance(WINDOW_MS);
    assert.deepEqual(harness.sent.map((row) => row.message.action), ["get_network_requests", "click", "get_network_requests"]);
    const { action, observation } = JSON.parse(outcome.response.data);
    assert.equal(action, "Clicked");
    assert.equal(observation.kind, "response");
    assert.equal(observation.response.status, 201);
    assert.equal(observation.cursor, "doc.n.3");
    assert.equal(observation.source, "page");
    assert.equal(observation.verified, true);
    assert.doesNotMatch(outcome.response.data, /SECRET/);
    assert.equal(harness.listenerCount(), 0);
});

test("a missing checkpoint prevents mutation and history loss after dispatch reports uncertainty", async () => {
    const row = { type: "fetch", url: "https://ok.example/orders", status: 201, cursor: "doc.n.2" };
    for (const next of [
        null, journalPage("doc.n.2", [row], true), journalPage("doc.n.1", [{ ...row, cursor: "doc.n.1" }]),
        journalPage("new.n.2", [{ ...row, cursor: "new.n.2" }]), journalPage("doc.n.2", []),
    ]) {
        const harness = loadBackground({ onMessage(message) {
            if (message.action === "click") return { data: "Clicked", error: null };
            if (!next) return { data: [{ stale: true }], error: null };
            return message.params.after === "latest" ? journalPage("doc.n.1") : next;
        } });
        const outcome = harness.request("click", { expectResponsePattern: "orders" });
        await harness.advance(WINDOW_MS);
        assert.equal(outcome.response.errorCode, next ? "outcome_unverified" : "network_cursor_lost");
        assert.equal(harness.sent.filter(({ message }) => message.action === "click").length, next ? 1 : 0);
        assert.equal(harness.listenerCount(), 0);
    }
});

test("invalid or unsupported expectations reject before mutation", async () => {
    for (const params of [
        { frameId: 2 }, { uid: "f1e1" }, { native: true }, { expectTimeout: 21 }, { expectResponsePattern: "orders" },
        { expectNewTab: false, expectResponsePattern: "a*" }, { expectResponseStatus: 201 },
    ]) {
        const harness = loadBackground();
        const outcome = harness.request("click", { expectNewTab: true, ...params });
        await harness.advance(0);
        assert.equal(outcome.response.errorCode, "invalid_input");
        assert.equal(harness.sent.length, 0);
        assert.equal(harness.listenerCount(), 0);
    }
});

test("one tab cannot attribute the same popup to two simultaneous actions", async () => {
    const harness = loadBackground();
    const first = harness.request("click", { expectNewTab: true });
    const competing = harness.request("click", { expectNewTab: true });
    const other = harness.request("click", { tabId: 2, expectNewTab: true });
    await harness.advance(0);
    assert.equal(competing.response.errorCode, "observation_busy");
    assert.deepEqual(harness.sent.map(({ tabId }) => tabId), [1, 2]);
    harness.createTab({ id: 5, windowId: 1, openerTabId: 2 });
    harness.createTab({ id: 6, windowId: 1, openerTabId: 1 });
    await harness.advance(WINDOW_MS);
    assert.equal(JSON.parse(first.response.data).observation.newTabId, 6);
    assert.equal(JSON.parse(other.response.data).observation.newTabId, 5);
    assert.equal(harness.listenerCount(), 0);
    assert.equal(harness.evaluate("observedActionTabs.size"), 0);
});

test("a delayed network checkpoint cannot trigger a late mutation", async () => {
    const harness = loadBackground({
        onMessage: (message, h) => new Promise((resolve) => h.later(2000, () => resolve(journalPage("doc.n.0")))),
    });
    const outcome = harness.request("click", { expectResponsePattern: "orders", expectTimeout: 1 });
    await harness.advance(3000);
    assert.equal(outcome.response.errorCode, "wait_timeout");
    assert.deepEqual(harness.sent.map(({ message }) => message.action), ["get_network_requests"]);
    assert.equal(harness.listenerCount(), 0);
    assert.equal(harness.evaluate("observedActionTabs.size"), 0);
});

test("hidden credentials cannot satisfy a redacted-pattern wait and polling stops at its deadline", async () => {
    const harness = loadBackground({
        onMessage(message) {
            if (message.action === "click") return { data: "Clicked", error: null };
            return message.params.after === "latest" ? journalPage("doc.n.0") :
                journalPage("doc.n.1", message.params.after === "doc.n.1" ? [] : [
                    { type: "xhr", url: "https://ok.example/orders?token=SECRET", cursor: "doc.n.1", status: 201 },
                ]);
        },
    });
    const outcome = harness.request("click", { settle: "dispatch", expectResponsePattern: "SECRET", expectTimeout: 1 });
    await harness.advance(1000);
    assert.equal(outcome.response.errorCode, "outcome_unverified");
    assert.doesNotMatch(outcome.response.error, /SECRET/);
    assert.equal(harness.sent.filter(({ message }) => message.action === "click").length, 1);
    const count = harness.sent.length;
    await harness.advance(1000);
    assert.equal(harness.sent.length, count);
    assert.equal(harness.listenerCount(), 0);
});

test("a stale or malformed readiness answer blocks observation and dispatch", async () => {
    for (const data of [{ ready: true }, { ready: true, generation: 2 }, { generation: 3 }, "pong"]) {
        const harness = loadBackground();
        harness.evaluate("browser.tabs.sendMessage = async (id, message) => message.action === 'ping' ? { data: " +
            JSON.stringify(data) + " } : Promise.reject(new Error('unexpected send'))");
        const result = harness.request("click", { expectNewTab: true });
        await harness.advance(0);
        assert.equal(result.response.errorCode, "page_needs_reload");
        assert.equal(harness.listenerCount(), 0);
    }
});

test("the bridge deadline bounds observed readiness, including time spent in transit", async () => {
    const harness = loadBackground();
    const expired = harness.request("click", { expectNewTab: true, expectDeadline: harness.clock.now - 1 });
    await harness.advance(0);
    assert.equal(expired.response.errorCode, "wait_timeout");
    assert.equal(harness.sent.length, 0);
    const deadline = harness.clock.now + 1000;
    const pending = harness.request("click", { expectNewTab: true, expectDeadline: deadline, actionTimeout: 3 });
    await harness.advance(1000);
    assert.equal(harness.sent[0].message.params.actionDeadlineMs, deadline);
    assert.equal(pending.response.errorCode, "outcome_unverified");
    assert.equal(harness.listenerCount(), 0);
});

test("a strict click discards popup events received before the final readiness sample", async () => {
    const harness = loadBackground({ onMessage(message, h) {
        h.createTab({ id: 3, openerTabId: 1 });
        return new Promise((resolve) => h.later(200, () => {
            h.createTab({ id: 4, openerTabId: 1 });
            resolve({ data: "Clicked", actionStartedAt: h.clock.now });
        }));
    } });
    const outcome = harness.request("click", { expectNewTab: true, role: "button" });
    await harness.advance(600);
    assert.equal(JSON.parse(outcome.response.data).observation.newTabId, 4);
    assert.equal(harness.listenerCount(), 0);
});

test("a strict click cannot claim a matching response that completed during target preparation", async () => {
    const harness = loadBackground({ onMessage(message, h) {
        if (message.action === "click") return new Promise((resolve) => h.later(200, () => {
            resolve({ data: "Clicked", actionStartedAt: h.clock.now });
        }));
        if (message.params.after === "latest") return journalPage("doc.n.0");
        const row = { type: "fetch", url: "https://ok.example/save", status: 200, timestamp: 1_000_001 };
        return journalPage("doc.n.2", [
            { ...row, cursor: "doc.n.1", duration: 20 }, { ...row, cursor: "doc.n.2", duration: 250 },
        ]);
    } });
    const outcome = harness.request("click", { expectResponsePattern: "save", selector: "#save", actionTimeout: 2 });
    await harness.advance(600);
    assert.equal(JSON.parse(outcome.response.data).observation.cursor, "doc.n.2");
    assert.equal(harness.listenerCount(), 0);
});

test("selector assertions check one frame even for zero or false", async () => {
    for (const [options, expectedFrame] of [[{ expectCount: 0 }, 0], [{ expectVisible: false, frameId: 7 }, 7]]) {
        const harness = loadBackground({ onMessage: async () => ({ data: { matched: true }, error: null }) });
        const wait = harness.request("wait", { selector: "#node", ...options });
        await harness.flush();
        assert.ok(wait.done && wait.response.success);
        assert.deepEqual(harness.sent.map(({ message }) => message.frameId), [expectedFrame]);
    }
});

test("context click, ARIA selection and file paste keep distinct commands and never retry after transport failure", async () => {
    for (const [action, params] of [["context_click", { selector: "#target" }], ["select_aria_option", { selector: "#combo", label: "One", aria: true }],
        ["traverse_aria_options", { selector: "#combo", aria: true, traverse: true, frameId: 8 }],
        ["paste_file", { transfer: { frameId: 4 } }]]) {
        const harness = loadBackground({ onMessage: async () => { throw Error("Receiving end does not exist"); } });
        const outcome = harness.request(action, params);
        await harness.advance(WINDOW_MS + 100);
        assert.ok(outcome.done && !outcome.response.success);
        assert.deepEqual(harness.sent.map(({ message }) => message.action), [action]);
        assert.equal(harness.sent[0].message.frameId, params.transfer?.frameId ?? params.frameId ?? 0);
        if (action === "context_click") assert.equal(harness.sent[0].message.params.contextClick, true);
    }
});
