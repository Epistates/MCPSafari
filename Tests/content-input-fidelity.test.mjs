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
