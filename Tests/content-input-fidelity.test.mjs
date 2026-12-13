import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Minimal DOM stand-ins, same shape as content-tool-safety.test.mjs, plus the
// event constructors and MutationObserver the input handlers use.
function text(value) {
    return { nodeType: TEXT_NODE, textContent: value };
}

function el(tag, options = {}, children = []) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: options.attributes || {},
        hidden: false,
        id: options.id || "",
        childNodes: children,
        getAttribute(name) {
            return name in this.attributes ? this.attributes[name] : null;
        },
        getBoundingClientRect: () => ({ left: 0, top: 0, x: 0, y: 0, width: 10, height: 10 }),
        scrollIntoView() {},
        focus() {},
        dispatchEvent() { return true; },
        // Accessible-name lookup reaches for `label[for=...]` on the root, so a
        // root that only hit-tests breaks any code path that describes a node.
        getRootNode: () => ({ elementFromPoint: () => node, querySelector: () => null }),
        closest: () => null,
        contains: (other) => other === node,
        ...options.extra,
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    if (!("textContent" in (options.extra || {}))) {
        Object.defineProperty(node, "textContent", {
            get: () => node.childNodes.map((c) => c.textContent).join(""),
        });
    }
    return node;
}

class FakeDataTransfer {
    constructor() {
        this.items = [];
    }
}

class FakeMutationObserver {
    constructor(callback) {
        this.callback = callback;
        this.records = [];
    }
    observe() {
        FakeMutationObserver.active = this;
    }
    disconnect() {
        if (FakeMutationObserver.active === this) FakeMutationObserver.active = null;
    }
    takeRecords() {
        // Mirror the real DOM: queued records are delivered to the callback,
        // not held for takeRecords, so the handler must count callback deliveries.
        const records = this.records;
        this.records = [];
        if (records.length > 0) this.callback(records);
        return [];
    }
    // Test hook: simulate the page reacting to the synthetic gesture.
    mutate(record = { type: "childList" }) {
        this.records.push(record);
    }
}
FakeMutationObserver.active = null;

function loadContent(body, documentOverrides = {}, windowOverrides = {}) {
    let listener;
    const document = {
        body,
        documentElement: body,
        activeElement: null,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        elementFromPoint: () => null,
        execCommand: () => false,
        createRange: () => ({ selectNodeContents() {}, collapse() {} }),
        createTreeWalker(root, _show, filter) {
            const queue = [];
            const collect = (n) => { for (const c of n.children) { queue.push(c); collect(c); } };
            collect(root);
            return {
                nextNode() {
                    while (queue.length) {
                        const n = queue.shift();
                        if (filter.acceptNode(n) === 1) return n;
                    }
                    return null;
                },
            };
        },
        ...documentOverrides,
    };

    class FakeEvent {
        constructor(type, options = {}) {
            this.type = type;
            Object.assign(this, options);
        }
    }

    const scrolls = [];
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        Event: FakeEvent,
        KeyboardEvent: FakeEvent,
        MouseEvent: FakeEvent,
        PointerEvent: FakeEvent,
        DragEvent: FakeEvent,
        InputEvent: FakeEvent,
        DataTransfer: FakeDataTransfer,
        MutationObserver: FakeMutationObserver,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
            innerWidth: 1200,
            innerHeight: 800,
            scrollBy: (options) => scrolls.push(options),
            getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
            getSelection: () => ({
                rangeCount: 0,
                removeAllRanges() {},
                addRange() {},
                getRangeAt() { return null; },
            }),
            ...windowOverrides,
        },
    });

    const call = (action, params) => new Promise((r) => listener({ action, params }, {}, r));
    call.scrolls = scrolls;
    return call;
}

function pressedKeys() {
    const events = [];
    const body = el("body", {}, []);
    body.dispatchEvent = (event) => { events.push(event.type); return true; };
    const call = loadContent(body, { activeElement: null, body });
    return { events, call };
}

// ─── press_key keypress fidelity ─────────────────────────────────────

test("press_key fires keypress only for character-producing keys", async () => {
    const { events, call } = pressedKeys();

    await call("press_key", { key: "a" });
    await call("press_key", { key: "Escape" });
    await call("press_key", { key: "ArrowDown" });
    await call("press_key", { key: "Tab" });

    assert.deepEqual(events, [
        "keydown", "keypress", "keyup",
        "keydown", "keyup",
        "keydown", "keyup",
        "keydown", "keyup",
    ]);
});

test("press_key keeps keypress for Enter but drops it for Ctrl/Meta combos", async () => {
    const { events, call } = pressedKeys();

    await call("press_key", { key: "Enter" });
    await call("press_key", { key: "Control+a" });
    await call("press_key", { key: "Meta+c" });

    assert.deepEqual(events, [
        "keydown", "keypress", "keyup",
        "keydown", "keyup",
        "keydown", "keyup",
    ]);
});

// `+` both joins the parts of a combination and is a key. It joins only once
// there is a part before it, as Playwright reads it, so `Meta++` is Meta with
// `+`. Splitting on every `+` dispatched an empty key and reported it pressed.
test("press_key can press the plus key alone or with modifiers", async () => {
    const events = [];
    const body = el("body", {}, []);
    body.dispatchEvent = (event) => { events.push(event); return true; };
    const call = loadContent(body, { activeElement: null, body });

    const alone = await call("press_key", { key: "+" });
    assert.equal(alone.error, null);
    assert.equal(alone.data, "Pressed +");
    assert.deepEqual(events.map((e) => [e.type, e.key, e.metaKey]), [
        ["keydown", "+", false], ["keypress", "+", false], ["keyup", "+", false],
    ]);

    events.length = 0;
    const zoom = await call("press_key", { key: "Meta++" });
    assert.equal(zoom.error, null);
    assert.deepEqual(events.map((e) => [e.type, e.key, e.metaKey]), [
        ["keydown", "+", true], ["keyup", "+", true],
    ]);
});

test("press_key refuses a combination that ends in a separator, with nothing sent", async () => {
    const { events, call } = pressedKeys();

    const response = await call("press_key", { key: "Meta+" });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "invalid_input");
    assert.equal(response.recoveryAction, "fix_input");
    assert.deepEqual(events, []);
});

test("type_text submitKey follows the same keypress rule", async () => {
    const events = [];
    const field = el("input", {
        id: "a",
        extra: {
            type: "text",
            value: "",
            dispatchEvent(event) { events.push(event.type); return true; },
        },
    });
    const call = loadContent(el("body", {}, [field]), { querySelector: () => field });

    await call("type_text", { selector: "#a", text: "x", submitKey: "Tab" });
    assert.deepEqual(events.slice(-2), ["keydown", "keyup"]);

    events.length = 0;
    await call("type_text", { selector: "#a", text: "x", submitKey: "Enter" });
    assert.deepEqual(events.slice(-3), ["keydown", "keypress", "keyup"]);
});

// ─── type_text Enter: implicit submission ────────────────────────────

// A form with `siblings` as the rest of its controls. `submissions` collects
// what reached the page: a requestSubmit, or a click on a submit button.
function formHarness({ tag = "input", type = "text", siblings = () => [], cancel = null } = {}) {
    const submissions = [];
    const field = el(tag, {
        id: "f",
        extra: {
            type,
            value: "",
            dispatchEvent(event) {
                return !(cancel && event.type === cancel);
            },
        },
    });
    field.form = {
        elements: [field, ...siblings(submissions)],
        requestSubmit() { submissions.push("requestSubmit"); },
    };
    const call = loadContent(el("body", {}, [field]), { querySelector: () => field });
    return { call, submissions, enter: () => call("type_text", { selector: "#f", text: "x", submitKey: "Enter" }) };
}

const textField = () => ({ tagName: "INPUT", type: "text" });
const submitButton = (submissions, extra = {}) => ({
    tagName: "BUTTON",
    type: "submit",
    disabled: false,
    click() { submissions.push("click"); },
    ...extra,
});

test("Enter in a lone text field submits the form", async () => {
    const { enter, submissions } = formHarness();

    assert.equal((await enter()).error, null);
    assert.deepEqual(submissions, ["requestSubmit"]);
});

test("Enter clicks the form's default button rather than submitting around it", async () => {
    const { enter, submissions } = formHarness({
        siblings: (log) => [textField(), submitButton(log), submitButton(log)],
    });

    await enter();

    assert.deepEqual(submissions, ["click"], "the first submit button, once");
});

test("a disabled default button means Enter submits nothing", async () => {
    const { enter, submissions } = formHarness({ siblings: (log) => [submitButton(log, { disabled: true })] });

    await enter();

    assert.deepEqual(submissions, []);
});

test("Enter in a form with several text fields and no submit button submits nothing", async () => {
    const { enter, submissions } = formHarness({ siblings: () => [textField()] });

    await enter();

    assert.deepEqual(submissions, []);
});

test("Enter in a textarea does not submit", async () => {
    const { enter, submissions } = formHarness({ tag: "textarea", type: "textarea" });

    await enter();

    assert.deepEqual(submissions, []);
});

test("Enter in a field that does not block implicit submission does not submit", async () => {
    const { enter, submissions } = formHarness({ type: "checkbox" });

    await enter();

    assert.deepEqual(submissions, []);
});

test("a page that cancels the keydown or keypress is left to handle Enter itself", async () => {
    for (const cancel of ["keydown", "keypress"]) {
        const { enter, submissions } = formHarness({ cancel });

        assert.equal((await enter()).error, null);
        assert.deepEqual(submissions, [], `a cancelled ${cancel} must not submit`);
    }
});

test("a cancelled keydown suppresses the keypress", async () => {
    const events = [];
    const field = el("input", {
        id: "f",
        extra: { type: "text", value: "", dispatchEvent(event) { events.push(event.type); return event.type !== "keydown"; } },
    });
    const call = loadContent(el("body", {}, [field]), { querySelector: () => field });

    await call("type_text", { selector: "#f", text: "x", submitKey: "Enter" });

    assert.deepEqual(events.slice(-2), ["keydown", "keyup"]);
});

// ─── hover pointer events and parity ─────────────────────────────────

test("hover dispatches pointer and mouse families in real pointer order", async () => {
    const events = [];
    const target = el("a", {
        id: "t",
        extra: { dispatchEvent(event) { events.push(event); return true; } },
    });
    const call = loadContent(el("body", {}, [target]), { querySelector: () => target });

    const response = await call("hover", { selector: "#t" });

    assert.equal(response.error, null);
    assert.deepEqual(events.map((e) => e.type), [
        "pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove",
    ]);
    assert.equal(events[0].pointerType, "mouse");
    assert.match(response.data, /CSS :hover is not applied/);
});

test("hover's enter events do not bubble, where its over and move events do", async () => {
    const events = [];
    const target = el("a", {
        id: "t",
        extra: { dispatchEvent(event) { events.push(event); return true; } },
    });
    const call = loadContent(el("body", {}, [target]), { querySelector: () => target });

    await call("hover", { selector: "#t" });

    const byType = Object.fromEntries(events.map((event) => [event.type, event]));
    for (const type of ["pointerenter", "mouseenter"]) {
        assert.equal(byType[type].bubbles, false, `${type} does not bubble`);
        assert.equal(byType[type].cancelable, false, `${type} cannot be cancelled`);
    }
    for (const type of ["pointerover", "mouseover", "pointermove", "mousemove"]) {
        assert.equal(byType[type].bubbles, true, `${type} bubbles`);
    }
});

test("hover accepts x and y like click", async () => {
    const events = [];
    const target = el("div", {
        extra: { dispatchEvent(event) { events.push(event.type); return true; } },
    });
    const call = loadContent(el("body", {}, [target]), { elementFromPoint: () => target });

    const response = await call("hover", { x: 10, y: 20 });

    assert.equal(response.error, null);
    assert.ok(events.length > 0, "the element at the point received the hover");

    const missing = await loadContent(el("body", {}, []))("hover", { x: 10, y: 20 });
    assert.equal(missing.errorCode, "target_not_found");
});

// ─── point targeting: x/y dispatches at the requested point ──────────

function pointTarget() {
    const events = [];
    const target = el("canvas", {
        extra: {
            getBoundingClientRect: () => ({ left: 100, top: 100, x: 100, y: 100, width: 200, height: 100 }),
            dispatchEvent(event) { events.push(event); return true; },
        },
    });
    return { events, target };
}

test("click with x/y dispatches at the requested point, not the element center", async () => {
    const { events, target } = pointTarget();
    let scrolled = false;
    target.scrollIntoView = () => { scrolled = true; };
    const call = loadContent(el("body", {}, [target]), { elementFromPoint: () => target });

    assert.equal((await call("click", { x: 110, y: 105 })).error, null);
    assert.equal((await call("click", { x: 250, y: 180 })).error, null);

    const clicks = events.filter((e) => e.type === "click");
    assert.deepEqual(
        clicks.map((e) => [e.clientX, e.clientY]),
        [[110, 105], [250, 180]],
        "two requested points produce two distinct dispatch points"
    );
    assert.equal(scrolled, false, "the hit-tested point is already visible; scrolling would move it");
});

test("x/y reaches into open shadow roots instead of stopping at the host", async () => {
    // document.elementFromPoint answers with the host; the button the user sees
    // is only found by asking the host's own root, and again for a nested one.
    const recording = (tag) => {
        const events = [];
        const node = el(tag, { extra: { dispatchEvent(event) { events.push(event.type); return true; } } });
        return { events, node };
    };
    const button = recording("button");
    const nested = recording("my-nested");
    nested.node.shadowRoot = { elementFromPoint: () => button.node };
    const host = recording("my-widget");
    host.node.shadowRoot = { elementFromPoint: () => nested.node };
    const call = loadContent(el("body", {}, [host.node]), { elementFromPoint: () => host.node });

    const click = await call("click", { x: 10, y: 20 });
    const hover = await call("hover", { x: 10, y: 20 });

    assert.equal(click.error, null);
    assert.equal(hover.error, null);
    assert.match(click.data, /<button>/);
    assert.ok(button.events.includes("click") && button.events.includes("pointermove"));
    assert.equal(host.events.length, 0);
    assert.equal(nested.events.length, 0);
});

test("a shadow root with nothing under the point leaves the host as the target", async () => {
    const events = [];
    const host = el("my-widget", { extra: { dispatchEvent(event) { events.push(event.type); return true; } } });
    host.shadowRoot = { elementFromPoint: () => host };
    const call = loadContent(el("body", {}, [host]), { elementFromPoint: () => host });

    assert.equal((await call("click", { x: 10, y: 20 })).error, null);
    assert.ok(events.includes("click"));
});

test("click without x/y still dispatches at the element center", async () => {
    const { events, target } = pointTarget();
    const call = loadContent(el("body", {}, [target]), { querySelector: () => target });

    const response = await call("click", { selector: "canvas" });

    assert.equal(response.error, null);
    const click = events.find((e) => e.type === "click");
    assert.equal(click.clientX, 200);
    assert.equal(click.clientY, 150);
});

test("hover with x/y dispatches at the requested point, not the element center", async () => {
    const { events, target } = pointTarget();
    let scrolled = false;
    target.scrollIntoView = () => { scrolled = true; };
    const call = loadContent(el("body", {}, [target]), { elementFromPoint: () => target });

    const response = await call("hover", { x: 130, y: 190 });

    assert.equal(response.error, null);
    const move = events.find((e) => e.type === "pointermove");
    assert.equal(move.clientX, 130);
    assert.equal(move.clientY, 190);
    assert.equal(scrolled, false, "the hit-tested point is already visible; scrolling would move it");
});

test("hover without x/y still dispatches at the element center", async () => {
    const { events, target } = pointTarget();
    const call = loadContent(el("body", {}, [target]), { querySelector: () => target });

    const response = await call("hover", { selector: "canvas" });

    assert.equal(response.error, null);
    const move = events.find((e) => e.type === "pointermove");
    assert.equal(move.clientX, 200);
    assert.equal(move.clientY, 150);
});

// ─── drag pointer path and no-op detection ───────────────────────────

// Both ends default to a small on-screen rect with nothing covering them.
// `coverFrom` and `coverTo` stand in for an overlay the hit test lands on.
function dragHarness({ throwOn, fromRect, toRect, coverFrom, coverTo } = {}) {
    const fromEvents = [];
    const toEvents = [];
    const scrolled = [];
    const fromEl = el("div", {
        id: "from",
        extra: {
            getBoundingClientRect: () => fromRect || { left: 0, top: 0, x: 0, y: 0, width: 10, height: 10 },
            scrollIntoView: () => scrolled.push("from"),
            getRootNode: () => ({ elementFromPoint: () => coverFrom || fromEl, querySelector: () => null }),
            dispatchEvent(event) {
                if (event.type === throwOn) throw new Error(`dispatch failed on ${event.type}`);
                fromEvents.push(event);
                return true;
            },
        },
    });
    const toEl = el("div", {
        id: "to",
        extra: {
            getBoundingClientRect: () => toRect || { left: 100, top: 100, x: 100, y: 100, width: 10, height: 10 },
            scrollIntoView: () => scrolled.push("to"),
            getRootNode: () => ({ elementFromPoint: () => coverTo || toEl, querySelector: () => null }),
            dispatchEvent(event) { toEvents.push(event); return true; },
        },
    });
    const call = loadContent(el("body", {}, [fromEl, toEl]), {
        querySelector: (selector) => (selector === "#from" ? fromEl : toEl),
        elementFromPoint: (x) => x < 50 ? fromEl : toEl,
    });
    return { fromEvents, toEvents, scrolled, call };
}

test("every drag event is composed, and only dragend cannot be cancelled", async () => {
    const { fromEvents, toEvents, call } = dragHarness();
    const done = call("drag", { fromSelector: "#from", toSelector: "#to" });
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);
    await done;

    const events = [...fromEvents, ...toEvents];
    assert.ok(events.some((event) => event.type === "drop"));
    for (const event of events) {
        assert.equal(event.composed, true, `${event.type} is composed`);
        assert.equal(event.bubbles, true, `${event.type} bubbles`);
        assert.equal(event.cancelable, event.type !== "dragend", `${event.type} cancelable`);
    }
});

test("drag moves along an interpolated pointer path and completes at the target", async () => {
    const { fromEvents, toEvents, call } = dragHarness();
    const done = call("drag", { fromSelector: "#from", toSelector: "#to" });
    // The page reacts mid-gesture, as a drag library mounting an overlay would.
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);

    const response = await done;

    assert.equal(response.error, null);
    assert.equal(response.data, "Dragged <div> to <div>");

    const types = fromEvents.map((e) => e.type);
    assert.equal(types[0], "pointerdown");
    assert.equal(types[1], "mousedown");
    assert.ok(types.includes("dragstart"), "HTML5 dragstart still fires for native draggable handlers");
    assert.equal(types.at(-1), "dragend");

    const moves = fromEvents.filter((e) => e.type === "pointermove");
    assert.ok(moves.length >= 8, "the pointer path is interpolated, not a single jump");
    assert.ok(moves.every((e) => e.buttons === 1), "moves carry the pressed button");
    const xs = moves.map((e) => e.clientX);
    assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]), "moves advance toward the target");
    const last = moves.at(-1);
    assert.equal(last.clientX, 105);
    assert.equal(last.clientY, 105);

    const toTypes = toEvents.map((e) => e.type);
    assert.deepEqual(toTypes.slice(0, 3), ["dragenter", "dragover", "drop"]);
    assert.ok(toTypes.includes("pointerup"), "pointer-sensor libraries see the gesture end");
    const up = toEvents.find((e) => e.type === "pointerup");
    assert.equal(up.clientX, 105);
    assert.equal(up.buttons, 0);
});

test("drag fails with input_not_applied when nothing reacts to the gesture", async () => {
    const { call } = dragHarness();

    const response = await call("drag", { fromSelector: "#from", toSelector: "#to" });

    assert.equal(response.errorCode, "input_not_applied");
    assert.equal(response.recoveryAction, "use_native_input");
    assert.match(response.error, /no DOM change/);
});

test("drag disconnects its observer even when the gesture throws partway", async () => {
    // The observer watches the whole document with subtree, attributes, and
    // characterData; leaking one would keep firing for the life of the page.
    const { call } = dragHarness({ throwOn: "dragstart" });

    const response = await call("drag", { fromSelector: "#from", toSelector: "#to" });

    assert.match(response.error, /dispatch failed on dragstart/);
    assert.equal(FakeMutationObserver.active, null, "the observer is disconnected on the throwing path");
});

test("drag refuses a covered source and never starts the gesture", async () => {
    const overlay = el("div", { id: "modal" });
    const { fromEvents, toEvents, call } = dragHarness({ coverFrom: overlay });

    const response = await call("drag", { fromSelector: "#from", toSelector: "#to" });

    assert.equal(response.errorCode, "target_covered");
    assert.match(response.error, /<div>#modal/);
    assert.deepEqual(fromEvents, []);
    assert.deepEqual(toEvents, []);
});

test("drag refuses a covered destination before touching the source", async () => {
    // Checking both ends up front is the point: half a drag leaves the page
    // holding a pointer down with nothing to drop.
    const overlay = el("div", { id: "banner" });
    const { fromEvents, toEvents, call } = dragHarness({ coverTo: overlay });

    const response = await call("drag", { fromSelector: "#from", toSelector: "#to" });

    assert.equal(response.errorCode, "target_covered");
    assert.match(response.error, /<div>#banner/);
    assert.deepEqual(fromEvents, [], "the source never receives pointerdown");
    assert.deepEqual(toEvents, []);
});

test("drag refuses a destination with no area in the viewport", async () => {
    const below = { left: 0, top: 900, x: 0, y: 900, width: 10, height: 10 };
    const { call } = dragHarness({ toRect: below });

    const response = await call("drag", { fromSelector: "#from", toSelector: "#to" });

    assert.equal(response.errorCode, "target_not_visible");
});

test("drag scrolls the destination into view, not only the source", async () => {
    const { scrolled, call } = dragHarness();
    const done = call("drag", { fromSelector: "#from", toSelector: "#to" });
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);

    assert.equal((await done).error, null);
    assert.deepEqual(scrolled, ["from", "to"]);
});

test("drag aims inside the viewport for a destination wider than it", async () => {
    // Midpoint of the full rect would be x=1000, which is off the 1200px
    // viewport once the element starts 500px to its left.
    const wide = { left: -500, top: 100, x: -500, y: 100, width: 3000, height: 40 };
    const { toEvents, call } = dragHarness({ toRect: wide });
    const done = call("drag", { fromSelector: "#from", toSelector: "#to" });
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);

    assert.equal((await done).error, null);
    const drop = toEvents.find((event) => event.type === "drop");
    assert.equal(drop.clientX, 600);
    assert.equal(drop.clientY, 120);
});

test("force drags to a covered destination", async () => {
    const { toEvents, call } = dragHarness({ coverTo: el("div", { id: "banner" }) });
    const done = call("drag", { fromSelector: "#from", toSelector: "#to", force: true });
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);

    assert.equal((await done).error, null);
    assert.ok(toEvents.some((event) => event.type === "drop"));
});

test("inactive typing edits a writable control once without focus, keyboard or selection", async () => {
    const events = [];
    const field = el("input", { extra: {
        type: "text", value: "old", isConnected: true, matches: () => false,
        focus() { events.push("focus"); },
        dispatchEvent(event) { events.push(event.type); return true; },
    } });
    const call = loadContent(el("body", {}, [field]), {
        activeElement: field, visibilityState: "hidden", hasFocus: () => false,
        querySelectorAll: (s) => s === "#target" ? [field] : [],
        execCommand() { events.push("execCommand"); },
    });
    const uid = (await call("find", { selector: "#target" })).data[0].uid;
    const params = { uid, requireHidden: true, clearFirst: true, text: "new" };
    const result = await call("type_text", params);
    assert.equal(result.error, null);
    assert.equal(field.value, "new");
    assert.deepEqual(events, ["input", "change"]);
    for (const override of [{ readOnly: true }, { isContentEditable: true }, { maxLength: 2 }]) {
        Object.assign(field, { readOnly: false, isContentEditable: false }, override);
        assert.equal((await call("type_text", params)).errorCode, "invalid_input");
    }
    assert.deepEqual(events, ["input", "change"]);
});

test("inactive click sends the press without manually shifting focus", async () => {
    const events = [];
    const button = el("button", { extra: {
        isConnected: true,
        focus() { events.push("focus"); },
        dispatchEvent(event) { events.push(event.type); return true; },
    } });
    const call = loadContent(el("body", {}, [button]), {
        visibilityState: "hidden", hasFocus: () => false, querySelectorAll: (s) => s === "#target" ? [button] : [],
    });
    const uid = (await call("find", { selector: "#target" })).data[0].uid;
    const result = await call("click", { uid, requireHidden: true });
    assert.equal(result.error, null);
    assert.ok(events.includes("click"));
    assert.ok(!events.includes("focus"));
});

function openMenu({ onChoose, standalone = false } = {}) {
    const menuNode = (tag, attributes = {}, extra = {}) => el(tag, { attributes, extra: {
        isConnected: true, getClientRects: () => [{}], matches: () => false,
        querySelector: () => null, ...extra,
    } });
    const combo = menuNode("input", { role: "combobox", "aria-expanded": "true", "aria-controls": "portal" },
        { type: "text", value: "", getRootNode: () => ({ querySelectorAll: (s) => s === '[id="portal"]' ? [list] : [] }) });
    const list = menuNode("div", { role: "listbox" }, { querySelectorAll: () => options });
    const events = [];
    const option = (innerText) => {
        const node = menuNode("div", { role: "option", "aria-selected": "false" }, {
            innerText, parentElement: list,
            closest: (s) => s === '[role="listbox"]' ? list : s.includes("aria-disabled") && node.disabled ? node : null,
            dispatchEvent(event) {
                events.push(event.type);
                if (event.type === "click") onChoose?.(node, combo);
                return true;
            },
        });
        return node;
    };
    const options = [option("One"), option("Two\n  words")];
    const targets = [standalone ? list : combo];
    const call = loadContent(el("body"), { visibilityState: "visible", activeElement: combo, querySelectorAll: (s) => s === "#combo" ? targets : [] });
    const read = () => call("read_page", { format: "options", selector: "#combo" });
    const choose = (label = "Two words") => call("select_aria_option", {
        selector: "#combo", label, aria: true, actionDeadlineMs: Date.now() + 2000,
    });
    return { call, read, choose, combo, list, options, events, option, targets };
}

test("open menu inspection reads bounded visible labels from the linked portal and never clicks", async () => {
    const { read, options, option, events } = openMenu();
    options[0].disabled = true;
    options[1].attributes["aria-selected"] = "true";
    options.push(Object.assign(option("secret"), { hidden: true }), option("x".repeat(257)));
    Object.defineProperty(options[0], "value", { get() { throw Error("must not inspect hidden values"); } });
    const result = await read();
    assert.equal(result.error, null);
    assert.deepEqual(JSON.parse(JSON.stringify(result.data)), { source: "rendered", truncated: true, multiple: false, items: [
        { label: "One", selected: false, disabled: true }, { label: "Two words", selected: true, disabled: false },
    ] });
    assert.deepEqual(events, []);
});

test("one ARIA option click verifies a selected marker or a changed combobox display", async () => {
    for (const via of ["aria-selected", "input", "display", "direct"]) {
        const sibling = el("div", { extra: { isConnected: true, getClientRects: () => [{}], matches: () => false, querySelector: () => null, innerText: "Select…" } });
        const menu = openMenu({ standalone: via === "aria-selected", onChoose(node, combo) {
            if (via === "aria-selected") node.attributes["aria-selected"] = "true";
            else {
                combo.attributes["aria-expanded"] = "false";
                if (via === "input") combo.value = "Two words";
                else sibling.innerText = "Two words";
            }
        } });
        if (via === "display") {
            const wrapper = el("div");
            menu.combo.parentElement = wrapper;
            wrapper.parentElement = el("div", { extra: { querySelectorAll: () => [menu.combo] } }, [sibling, wrapper]);
        }
        if (via === "direct") {
            menu.combo.parentElement = el("div", { extra: { querySelectorAll: () => [menu.combo] } }, [sibling, menu.combo]);
        }
        const result = await menu.choose();
        assert.equal(result.error, null, result.error);
        assert.equal(result.data.verifiedBy, via === "direct" ? "display" : via);
        assert.equal(result.data.dispatched, true);
        if (via === "aria-selected") assert.equal((await menu.choose()).data.dispatched, false);
        assert.equal(menu.events.filter((type) => type === "click").length, 1);
    }
});

test("icon-only ARIA options use the direct label and still reject duplicates", async () => {
    const menu = openMenu({ onChoose(node) { node.attributes["aria-selected"] = "true"; } });
    menu.options[1].innerText = " ";
    menu.options[1].attributes["aria-label"] = " Two   words ";
    menu.options[0].attributes["aria-label"] = "Two words";
    assert.deepEqual(Array.from((await menu.read()).data.items, row => row.label), ["One", "Two words"]);
    menu.options[0].innerText = "";
    assert.equal((await menu.choose()).errorCode, "ambiguous_target");
    assert.deepEqual(menu.events, []);
    menu.options[0].innerText = "One";
    assert.equal((await menu.choose()).data.verifiedBy, "aria-selected");
});

test("ARIA actions reject hidden, unlinked, ambiguous, sensitive, disabled or incomplete menus without dispatch", async () => {
    for (const change of [
        ({ targets }) => targets.push(targets[0]),
        ({ options, option }) => options.push(option("Two words")),
        ({ options }) => { options[1].disabled = true; },
        ({ options }) => { options[1].hidden = true; },
        ({ combo }) => { combo.attributes["aria-controls"] = "missing"; },
        ({ combo }) => { combo.attributes["aria-expanded"] = "false"; },
        ({ combo }) => { combo.type = "password"; },
        ({ combo }) => { combo.tagName = "SELECT"; },
        ({ list }) => { list.attributes["aria-multiselectable"] = "true"; },
        ({ option, options }) => { while (options.length <= 200) options.push(option("Extra")); },
    ]) {
        const menu = openMenu();
        change(menu);
        assert.ok((await menu.choose()).error, change.toString());
        assert.deepEqual(menu.events, []);
    }
});

test("ARIA dispatch never claims success just because the menu closed or query already matched", async () => {
    const menu = openMenu({ onChoose(_node, combo) { combo.attributes["aria-expanded"] = "false"; } });
    menu.combo.value = "Two words";
    const outcome = await menu.choose();
    assert.equal(outcome.errorCode, "outcome_unverified");
    assert.equal(outcome.retryable, false);
    assert.equal(menu.events.filter((type) => type === "click").length, 1);
});

test("per-key input verifies edits and stops on a canceled event", async () => {
    for (const cancel of [true, false]) {
        const events = [];
        const field = el("input", { extra: {
            type: "text", isConnected: true, value: "", matches: () => false, getClientRects: () => [{}],
            dispatchEvent(event) {
                events.push(event.type);
                return !(cancel && event.type === "keydown" && event.key === "b");
            },
        } });
        const call = loadContent(el("body"), { activeElement: field, visibilityState: "visible", querySelectorAll: s => s === "#field" ? [field] : [] });
        const result = await call("type_keys", { selector: "#field", perKey: true, text: "ab", actionDeadlineMs: Date.now() + 2000 });
        assert.equal(result.errorCode ?? null, cancel ? "input_not_applied" : null, result.error);
        assert.equal(field.value, cancel ? "a" : "ab");
        const key = ["keydown", "keypress", "beforeinput", "input", "keyup"];
        assert.deepEqual(events, [...key, ...(cancel ? ["keydown", "keyup"] : [...key, "change"])]);
    }
});

test("form submission requires one unchanged submitter and retained field values", async () => {
    for (const scenario of ["ok", "ambiguous", "invalid", "checkbox"]) {
        const form = { isConnected: true };
        let clicks = 0;
        const common = { form, isConnected: true, matches: () => false, getClientRects: () => [{}] };
        const field = el("input", { extra: { ...common, type: scenario === "checkbox" ? "checkbox" : "text", value: "", willValidate: true, validity: { valid: scenario !== "invalid" } } });
        const button = el("button", { extra: { ...common, type: "submit", click() { clicks++; } } });
        form.elements = [field, button];
        if (scenario === "ambiguous") form.elements.push(button);
        const call = loadContent(el("body"), { visibilityState: "visible", querySelector: () => field, querySelectorAll: s => s === "#field" ? [field] : [] });
        const result = await call("form_submit", { fields: { "#field": "done" }, submit: true, strict: true, actionDeadlineMs: Date.now() + 2000 });
        assert.equal(clicks, scenario === "ok" ? 1 : 0, result.error);
        assert.equal(field.value, ["ambiguous", "checkbox"].includes(scenario) ? "" : "done");
    }
});

test("open uses ArrowDown once and reads rendered combobox options", async () => {
    const { call, combo } = openMenu();
    combo.attributes["aria-expanded"] = "false";
    const keys = [];
    combo.dispatchEvent = (e) => {
        keys.push(e.key);
        combo.attributes["aria-expanded"] = "true";
        return true;
    };
    const reply = await call("open_aria_option", { selector: "#combo", aria: true, open: true, actionDeadlineMs: Date.now() + 2000 });
    assert.equal(reply.error, null, reply.error);
    assert.equal(reply.data.items.length, 2);
    assert.deepEqual(keys, ["ArrowDown", "ArrowDown"]);
});

function openForSelection(menu, label = "Two words") {
    return menu.call("open_aria_option", {
        selector: "#combo", aria: true, open: true, label, actionDeadlineMs: Date.now() + 2000,
    });
}

test("open waits for the requested label even when a prior search still has results", async () => {
    const menu = openMenu({ onChoose(node) { node.attributes["aria-selected"] = "true"; } });
    const next = menu.option("New result");
    const pending = openForSelection(menu, "New result");
    setTimeout(() => menu.options.splice(0, 2, next), 75);
    assert.equal((await pending).data?.verifiedBy, "aria-selected");
    assert.equal(menu.events.filter(type => type === "click").length, 1);
});

test("a busy combobox keeps stale choices ineligible while the portal refreshes", async () => {
    const menu = openMenu({ onChoose(node) { node.attributes["aria-selected"] = "true"; } });
    menu.combo.attributes["aria-busy"] = "true";
    assert.equal((await menu.read()).data.truncated, true);
    assert.equal((await menu.choose()).errorCode, "invalid_input");
    const pending = openForSelection(menu);
    const next = menu.option("Two words");
    setTimeout(() => {
        menu.options[1] = next;
        menu.combo.attributes["aria-busy"] = "false";
    }, 75);
    assert.equal((await pending).data?.verifiedBy, "aria-selected");
    assert.equal(next.attributes["aria-selected"], "true");
    assert.equal(menu.events.filter(type => type === "click").length, 1);
});

test("a search change cancels opening and pointer dispatch without clicking a recycled label", async () => {
    const menu = openMenu();
    const pending = openForSelection(menu);
    menu.combo.value = "changed";
    assert.equal((await pending).errorCode, "target_changed");
    assert.deepEqual(menu.events, []);
    const option = menu.options[1];
    const send = option.dispatchEvent;
    option.dispatchEvent = event => {
        if (event.type === "pointerdown") menu.combo.value = "another search";
        return send(event);
    };
    assert.equal((await menu.choose()).errorCode, "outcome_unverified");
    assert.ok(!menu.events.includes("click"));
});

test("a portal can unmount before the selected label renders without replaying the click", async () => {
    const menu = openMenu({ onChoose(_node, combo) {
        menu.list.isConnected = false;
        setTimeout(() => {
            combo.attributes["aria-expanded"] = "false";
            combo.value = "Two words";
        }, 75);
    } });
    assert.equal((await menu.choose()).data?.verifiedBy, "input");
    assert.equal(menu.events.filter(type => type === "click").length, 1);
});

test("mixed drag endpoints preserve viewport coordinates", async () => {
    const { call, scrolled, toEvents } = dragHarness();
    const done = call("drag_points", { fromSelector: "#from", toX: 103, toY: 106 });
    setTimeout(() => FakeMutationObserver.active?.mutate(), 100);
    const result = await done;
    assert.equal(result.error, null, result.error);
    assert.deepEqual(scrolled, []);
    assert.equal(toEvents.find(e => e.type === "drop").clientX, 103);
    assert.ok((await call("drag_points", { fromSelector: "#from", toX: 1800, toY: 106 })).error);
});

// A virtual listbox recycles the same three nodes. Consecutive windows
// overlap, so counting distinct elements or labels would both be wrong.
function virtualMenu({ names = ["A", "B", "C", "D", "E", "F", "G"], indexed = true,
    size = names.length, onScroll, onChoose, start = 20, standalone = false } = {}) {
    let selected = 0;
    const menu = openMenu({ standalone, onChoose(node, combo) {
        selected = Number(node.attributes["aria-posinset"]);
        if (onChoose) onChoose(node, combo);
        else node.attributes["aria-selected"] = "true";
    } });
    const { list, options, option } = menu;
    options.push(option(""));
    const scrolls = [];
    const rect = (top, height) => ({ left: 0, top, width: 100, height });
    function render(top) {
        list.scrollTop = top;
        options.forEach((node, i) => {
            const row = Math.floor(top / 10) + i;
            node.innerText = names[row];
            node.attributes["aria-selected"] = String(selected === row + 1);
            if (indexed) {
                node.attributes["aria-posinset"] = String(row + 1);
                node.attributes["aria-setsize"] = String(size);
            }
            node.getBoundingClientRect = () => rect(40 + row * 10 - list.scrollTop, 10);
        });
    }
    Object.assign(list, {
        getBoundingClientRect: () => rect(40, 30),
        clientHeight: 30, scrollHeight: names.length * 10,
        scrollTo({ top, behavior }) {
            assert.equal(behavior, "instant");
            scrolls.push(top);
            render(top);
            onScroll?.(menu, top);
        },
    });
    render(start);
    const scan = (extra = {}) => menu.call("traverse_aria_options", {
        selector: "#combo", traverse: true, aria: true, actionDeadlineMs: Date.now() + 3000, ...extra,
    });
    return { ...menu, scan, scrolls };
}

test("passive option inspection marks partial ARIA windows without scrolling or selecting", async () => {
    const menu = virtualMenu();
    const data = (await menu.read()).data;
    assert.equal(data.total, 7);
    assert.equal(data.truncated, true);
    assert.deepEqual(Array.from(data.items, item => item.position), [3, 4, 5]);
    assert.equal((await menu.choose("D")).errorCode, "incomplete_options");
    assert.deepEqual(menu.scrolls, []);
    assert.deepEqual(menu.events, []);
});

test("traversal lists the indexed set in order and restores the list's original scroll", async () => {
    const names = ["A", "Dup", "C", "D", "Dup", "F", "G"];
    const { scan, scrolls, list, events } = virtualMenu({ names });
    const result = await scan({ open: true });
    assert.equal(result.error, null, result.error);
    assert.equal(result.data.truncated, false);
    assert.equal(result.data.total, 7);
    assert.equal(result.data.restored, true);
    assert.equal(list.scrollTop, 20);
    assert.deepEqual(Array.from(result.data.items, row => row.label), names);
    assert.deepEqual(scrolls, [0, 24, 40, 20]);
    assert.equal((await scan({ label: "Dup" })).errorCode, "ambiguous_target");
    assert.equal(list.scrollTop, 20);
    assert.deepEqual(events, []);
});

test("a recycled indexed row is reacquired and verified exactly once", async () => {
    const menu = virtualMenu({ standalone: true });
    const result = await menu.scan({ label: "B" });
    assert.equal(result.error, null, result.error);
    assert.equal(result.data.verifiedBy, "aria-selected");
    assert.equal(result.data.position, 2);
    assert.equal(result.data.restored, true);
    assert.deepEqual(menu.scrolls, [0, 24, 40, 0, 20]);
    assert.equal((await menu.scan({ label: "B" })).data.dispatched, false);
    assert.equal(menu.events.filter(e => e === "click").length, 1);
});

test("verification accepts an updated display without scrolling a closed menu", async () => {
    const menu = virtualMenu({ onChoose(node, combo) {
        combo.value = node.innerText;
        combo.attributes["aria-expanded"] = "false";
    } });
    const result = await menu.scan({ label: "G" });
    assert.equal(result.error, null, result.error);
    assert.equal(result.data.verifiedBy, "input");
    assert.equal(result.data.restored, false);
    assert.equal(menu.scrolls.at(-1), 40);
});

test("traversal cannot infer a complete set from offsets or an unknown or overstated count", async () => {
    for (const [settings, reason] of [[{ indexed: false }, "unindexed"], [{ size: -1 }, "unknown_size"], [{ size: 8 }, "missing_positions"]]) {
        const menu = virtualMenu(settings);
        const result = await menu.scan();
        assert.equal(result.data.truncated, true);
        assert.equal(result.data.reason, reason);
        assert.equal(result.data.items.length, 7);
        assert.equal((await menu.scan({ label: "B" })).errorCode, "incomplete_options");
        assert.deepEqual(menu.events, []);
    }
});

test("traversal aborts on a changed collection, label or list and never overrides a competing scroll", async () => {
    for (const [change, reason, restore] of [
        [({ options }) => { options[0].attributes["aria-posinset"] = "4"; }, "invalid_positions", true],
        [({ options }) => { options[0].innerText = "changed"; }, "set_changed", true],
        [({ combo }) => { combo.value = "another query"; }, "target_changed", false],
        [({ targets, list }) => { targets[0] = list; }, "target_changed", false],
        [({ list }) => { setTimeout(() => { list.scrollTop = 23; }, 0); }, "target_changed", false],
    ]) {
        const menu = virtualMenu({ onScroll(menu, top) { if (top === 24) change(menu); } });
        const result = await menu.scan();
        assert.equal(result.data.reason, reason);
        assert.equal(result.data.restored, restore);
        assert.equal(menu.scrolls.at(-1), restore ? 20 : 24);
        assert.deepEqual(menu.events, []);
    }
});

test("a traversal deadline bounds busy lists and restores the original offset", async () => {
    const menu = virtualMenu();
    menu.list.attributes["aria-busy"] = "true";
    const result = await menu.scan({ actionDeadlineMs: Date.now() + 90 });
    assert.equal(result.data.reason, "deadline");
    assert.equal(result.data.restored, true);
    assert.deepEqual(menu.events, []);
});

test("an option recycled during pointerdown is never clicked", async () => {
    const menu = virtualMenu();
    const target = menu.options[1];
    const dispatch = target.dispatchEvent;
    target.dispatchEvent = event => {
        if (event.type === "pointerdown") target.innerText = "different";
        return dispatch(event);
    };
    const reply = await menu.scan({ label: "B" });
    assert.equal(reply.errorCode, "outcome_unverified");
    assert.equal(reply.retryable, false);
    assert.equal(menu.events.includes("click"), false);
});

test("the 200 option cap bounds untrusted declared totals", async () => {
    const menu = virtualMenu({ names: Array.from({ length: 260 }, (_, i) => String(i)), start: 0 });
    // Simulate a larger window with overscan.
    const { list, options, option } = menu;
    const render = top => {
        list.scrollTop = top;
        options.length = 0;
        const first = Math.floor(top / 10);
        for (let i = first; i < Math.min(first + 110, 260); ++i) {
            const node = option(String(i));
            node.attributes["aria-posinset"] = String(i + 1);
            node.attributes["aria-setsize"] = "260";
            options.push(node);
        }
    };
    list.clientHeight = 1000;
    list.scrollTo = ({ top }) => render(top);
    render(0);
    const { data } = await menu.scan();
    assert.equal(data.items.length, 200);
    assert.equal(data.total, 260);
    assert.equal(data.reason, "option_limit");
    assert.equal(data.truncated, true);
    assert.equal(data.restored, true);
});

function perKeyEditor({ nested = false, scenario = "", clearFirst = false } = {}) {
    const events = [];
    const props = { isContentEditable: true, isConnected: true, matches: () => false, getClientRects: () => [{}] };
    const leaf = el(nested ? "p" : "div", { extra: { ...props, textContent: "prior" } }, [text("prior")]);
    const host = nested ? el("div", { extra: props }, [leaf]) : leaf;
    if (scenario === "sensitive") host.attributes["aria-label"] = "Password";
    if (scenario === "formatted") leaf.childNodes = [el("strong", {}, [text("prior")])];
    host.dispatchEvent = event => {
        events.push([event.type, event.key ?? event.data]);
        if (event.type === "beforeinput") {
            if (scenario === "cancelled") return false;
            if (scenario === "remounted") host.childNodes = [];
            if (scenario === "markup") leaf.childNodes.push(el("img"));
        }
        if (scenario === "rejected" && event.type === "input") leaf.textContent = "prior";
        return true;
    };
    const call = loadContent(el("body"), {
        activeElement: host, visibilityState: "visible", querySelectorAll: s => s === "#message" ? [host] : [],
        addEventListener() {}, removeEventListener() {},
    }, {
        requestAnimationFrame(callback) {
            return setTimeout(() => {
                if (scenario === "rerender") leaf.textContent = "prior";
                callback();
            }, 0);
        },
        cancelAnimationFrame: clearTimeout,
    });
    const result = call("type_keys", {
        selector: "#message", perKey: true, clearFirst, text: "a🌍", actionDeadlineMs: Date.now() + 2000,
    });
    return { events, leaf, result };
}

test("per-key typing into a text-only editor appends or replaces and dispatches each code point once", async () => {
    for (const nested of [false, true]) {
        const { events, leaf, result } = perKeyEditor({ nested, clearFirst: nested });
        const reply = await result;
        assert.equal(reply.error, null, reply.error);
        assert.equal(reply.data.characters, 2);
        assert.equal(leaf.textContent, nested ? "a🌍" : "priora🌍");
        assert.deepEqual(events, Array.from("a🌍").flatMap(key =>
            ["keydown", "keypress", "beforeinput", "input", "keyup"].map(type => [type, key])));
    }
});

test("per-key editor typing detects a render that reverts the entire edit without retrying", async () => {
    const { events, leaf, result } = perKeyEditor({ scenario: "rerender" });
    assert.equal((await result).errorCode, "input_not_applied");
    assert.equal(leaf.textContent, "prior");
    assert.equal(events.filter(([type]) => type === "input").length, 2);
});

test("per-key editor typing refuses rich or sensitive fields and stops on cancellation, remount or rejected input", async () => {
    for (const scenario of ["formatted", "sensitive", "cancelled", "remounted", "markup", "rejected"]) {
        const { events, leaf, result } = perKeyEditor({ nested: true, scenario });
        const reply = await result;
        const refused = ["formatted", "sensitive"].includes(scenario);
        assert.equal(reply.errorCode, refused ? "invalid_input" : "input_not_applied", scenario);
        assert.equal(leaf.textContent, "prior");
        assert.equal(events.filter(([type]) => type === "input").length, scenario === "rejected" ? 1 : 0);
        assert.equal(events.filter(([type]) => type === "keydown").length, refused ? 0 : 1);
    }
});
