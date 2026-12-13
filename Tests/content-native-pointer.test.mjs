import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;

// Geometry: window at screen (100, 125), 100 px of top chrome, no side
// borders. Element rect center (60, 65) must land at screen (160, 290).
const WINDOW = {
    screenX: 100,
    screenY: 125,
    outerWidth: 1000,
    innerWidth: 1000,
    outerHeight: 900,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
};

// The screen guess each point carries, which the tests below were written for.
// Where the point is on the page is checked on its own further down.
function screenPoints(data) {
    const plain = JSON.parse(JSON.stringify(data));
    const screen = (p) => p && { x: p.x, y: p.y };
    return plain.to ? { from: screen(plain.from), to: screen(plain.to) } : { from: screen(plain.from) };
}

// `covering` stands in for what the hit test lands on: the element itself
// unless something is on top of it.
function el(rect, covering) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: "DIV",
        hidden: false,
        id: "",
        childNodes: [],
        getAttribute: () => null,
        scrollIntoView() {},
        getBoundingClientRect: () => rect,
        getRootNode: () => ({ elementFromPoint: () => covering || node, querySelector: () => null }),
        closest: () => null,
        contains: (other) => other === node,
    };
    return node;
}

function loadContent({ target, toTarget, window: windowValues, hasFocus = true, scrollingElement } = {}) {
    let listener;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document: {
            body: null,
            documentElement: null,
            activeElement: null,
            scrollingElement,
            hasFocus: () => hasFocus,
            querySelector: (selector) => {
                if (selector === "#to") return toTarget || null;
                return target || null;
            },
        },
        Node: { ELEMENT_NODE, TEXT_NODE: 3 },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            ...WINDOW,
            ...windowValues,
        },
    });
    return (action, params) => new Promise((r) => listener({ action, params }, {}, r));
}

test("native_pointer_points converts an element center to screen points", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target });

    const { data, error } = await call("native_pointer_points", { selector: "#target" });

    assert.equal(error, null);
    assert.deepEqual(screenPoints(data), { from: { x: 160, y: 290 } });
});

// Safari measures screenY from the top of the window's own display, so the
// server places a point from where the page is, and needs the point on the page.
test("native_pointer_points says where each point is on the page, scroll included", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const toTarget = el({ left: 200, top: 300, width: 40, height: 20 });
    const call = loadContent({ target, toTarget, window: { scrollX: 30, scrollY: 500 } });

    const { data } = await call("native_pointer_points", { fromSelector: "#from", toSelector: "#to" });

    const plain = JSON.parse(JSON.stringify(data));
    assert.deepEqual([plain.from.pageX, plain.from.pageY], [60 + 30, 65 + 500]);
    assert.deepEqual([plain.to.pageX, plain.to.pageY], [220 + 30, 310 + 500]);
});

// Safari zooms a page per website by drawing its CSS pixels larger, and the
// page points are CSS pixels. The page's width in CSS pixels, against the width
// Accessibility shows the page at on screen, is how the server tells the zoom.
test("native_pointer_points says how wide the page is in CSS pixels", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target, scrollingElement: { scrollWidth: 1185 } });

    const { data } = await call("native_pointer_points", { selector: "#target" });

    assert.equal(JSON.parse(JSON.stringify(data)).pageWidth, 1185);
});

test("native_pointer_points leaves the page's width out when nothing scrolls the page", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target, scrollingElement: null });

    const { data } = await call("native_pointer_points", { selector: "#target" });

    assert.equal("pageWidth" in JSON.parse(JSON.stringify(data)), false);
});

test("native_pointer_points passes x/y through the same conversion", async () => {
    const call = loadContent();

    const { data } = await call("native_pointer_points", { x: 10, y: 20 });

    assert.deepEqual(screenPoints(data), { from: { x: 110, y: 245 } });
});

test("native_pointer_points resolves drag endpoints", async () => {
    const target = el({ left: 0, top: 0, width: 10, height: 10 });
    const toTarget = el({ left: 200, top: 300, width: 40, height: 20 });
    const call = loadContent({ target, toTarget });

    const { data } = await call("native_pointer_points", {
        fromSelector: "#from",
        toSelector: "#to",
    });

    assert.deepEqual(screenPoints(data), { from: { x: 105, y: 230 }, to: { x: 320, y: 535 } });
});

test("native_pointer_points rejects calls without a target", async () => {
    const call = loadContent();

    const response = await call("native_pointer_points", {});

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "invalid_input");
});

test("native_pointer_points measures both drag endpoints after all scrolling", async () => {
    // A distant drag target scrolls the source off-screen; the source point
    // must be measured after all scrolling (and here fails the bounds check
    // rather than dragging whatever sits at the stale point).
    let scrollOffset = 0;
    const scrollingEl = (baseTop) => {
        const node = el({ left: 0, top: 0, width: 10, height: 10 });
        node.scrollIntoView = () => { scrollOffset = baseTop; };
        node.getBoundingClientRect = () => ({
            left: 0,
            top: baseTop - scrollOffset,
            width: 10,
            height: 10,
        });
        return node;
    };
    const target = scrollingEl(100);
    const toTarget = scrollingEl(2000);
    const call = loadContent({ target, toTarget });

    const response = await call("native_pointer_points", {
        fromSelector: "#from",
        toSelector: "#to",
    });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "target_not_visible");
    assert.equal(scrollOffset, 2000);
});

// An element scrolling can't bring into view, such as a fixed one placed off
// screen, is out of a real pointer's reach, as the synthetic path says. It
// used to be reported as the caller's own bad input.
test("native_pointer_points refuses an element that stays outside the viewport as not visible", async () => {
    const target = el({ left: 50, top: -500, width: 20, height: 10 });
    const call = loadContent({ target });

    const plain = await call("native_pointer_points", { selector: "#target" });
    const forced = await call("native_pointer_points", { selector: "#target", force: true });

    assert.equal(plain.data, null);
    assert.equal(plain.errorCode, "target_not_visible");
    assert.equal(plain.recoveryAction, "take_snapshot");
    assert.equal(forced.errorCode, "target_not_visible");
});

test("native_pointer_points puts the full side-chrome width on the left", async () => {
    // Safari's sidebar shrinks innerWidth from the left only.
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({
        target,
        window: { outerWidth: 1320, innerWidth: 1000 },
    });

    const { data } = await call("native_pointer_points", { selector: "#target" });

    assert.deepEqual(screenPoints(data), {
        from: { x: 100 + 320 + 60, y: 290 },
    });
});

test("native_pointer_points rejects points outside the viewport", async () => {
    const call = loadContent();

    const response = await call("native_pointer_points", { x: 5000, y: -50 });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "invalid_input");
});

test("x/y overrides a resolvable selector, matching the synthetic path", async () => {
    // The schema states x/y takes precedence over uid/selector/text. Synthetic
    // hover honours that; the native path must land on the same point rather
    // than the element's centre.
    const target = el({ left: 10, top: 10, x: 10, y: 10, width: 100, height: 100 });
    const call = loadContent({ target });

    const { data } = await call("native_pointer_points", { selector: "#target", x: 400, y: 300 });

    assert.deepEqual(screenPoints(data), {
        from: { x: 100 + 400, y: 125 + 100 + 300 },
    });
});

// ─── Reachability ────────────────────────────────────────────────────
//
// A real pointer lands on whatever is at the point. The synthetic path refuses
// a covered target; the native path used to answer with its centre and let the
// click land on the overlay, reporting success for it.

test("native_pointer_points refuses a target covered by an overlay and names it", async () => {
    const overlay = el({ left: 0, top: 0, width: 1000, height: 800 });
    overlay.id = "cookie-banner";
    const target = el({ left: 50, top: 60, width: 20, height: 10 }, overlay);
    const call = loadContent({ target });

    const response = await call("native_pointer_points", { selector: "#target" });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "target_covered", response.error);
    assert.match(response.error, /<div>#cookie-banner/);
});

test("force waives the cover for native points", async () => {
    const overlay = el({ left: 0, top: 0, width: 1000, height: 800 });
    const target = el({ left: 50, top: 60, width: 20, height: 10 }, overlay);
    const call = loadContent({ target });

    const { data, error } = await call("native_pointer_points", { selector: "#target", force: true });

    assert.equal(error, null);
    assert.deepEqual(screenPoints(data), { from: { x: 160, y: 290 } });
});

test("native_pointer_points checks both ends of a drag", async () => {
    const overlay = el({ left: 0, top: 0, width: 1000, height: 800 });
    const target = el({ left: 0, top: 0, width: 10, height: 10 });
    const toTarget = el({ left: 200, top: 300, width: 40, height: 20 }, overlay);
    const call = loadContent({ target, toTarget });

    const covered = await call("native_pointer_points", { fromSelector: "#from", toSelector: "#to" });
    const forced = await call("native_pointer_points", { fromSelector: "#from", toSelector: "#to", force: true });

    assert.equal(covered.data, null);
    assert.equal(covered.errorCode, "target_covered");
    assert.equal(forced.error, null);
});

test("native_pointer_points refuses an element with no area, forced or not", async () => {
    const target = el({ left: 50, top: 60, width: 0, height: 0 });
    const call = loadContent({ target });

    const plain = await call("native_pointer_points", { selector: "#target" });
    const forced = await call("native_pointer_points", { selector: "#target", force: true });

    assert.equal(plain.errorCode, "target_not_visible");
    assert.equal(forced.errorCode, "target_not_visible");
    assert.equal(plain.data, null);
});

test("native_pointer_points aims at the visible part of an element larger than the viewport", async () => {
    const target = el({ left: -500, top: 100, width: 3000, height: 40 });
    const call = loadContent({ target });

    const { data, error } = await call("native_pointer_points", { selector: "#target" });

    assert.equal(error, null);
    assert.deepEqual(screenPoints(data), { from: { x: 100 + 500, y: 125 + 100 + 120 } });
});

// The points are screen coordinates. If Safari is not the window in front, they
// land on whatever is, in another application.
test("native_pointer_points refuses when the page does not hold focus", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target, hasFocus: false });

    const response = await call("native_pointer_points", { selector: "#target" });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "native_input_focus_failed");
    assert.equal(response.retryable, true);
    assert.equal(response.recoveryAction, "retry");
    assert.match(response.error, /native mouse events/);
});

// Safari's address bar holding the keyboard leaves the page without focus while
// its window is in front. Once the server has confirmed through Accessibility
// that the window in front is this tab's, a click is safe, and it's what gives
// the page focus.
test("native_pointer_points goes on without page focus once the server has verified the window", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target, hasFocus: false });

    const { data, error } = await call("native_pointer_points", { selector: "#target", windowVerified: true });

    assert.equal(error, null);
    assert.deepEqual(screenPoints(data), { from: { x: 160, y: 290 } });
});

// Anything but an explicit true from the server leaves the check in place.
test("native_pointer_points keeps the focus check for anything but windowVerified true", async () => {
    const target = el({ left: 50, top: 60, width: 20, height: 10 });
    const call = loadContent({ target, hasFocus: false });

    const response = await call("native_pointer_points", { selector: "#target", windowVerified: "true" });

    assert.equal(response.errorCode, "native_input_focus_failed");
});

test("direct press measures only an enabled, unambiguous and reachable button without scrolling", async () => {
    const rect = { left: 20, top: 15, width: 50, height: 35 };
    let listener, covered = false, duplicate = false, disabled = false;
    const target = {
        ...el(rect), tagName: "BUTTON", id: "save", isConnected: true,
        matches: () => disabled, getRootNode: () => document, contains: (node) => node === target,
        scrollIntoView() { assert.fail("must not scroll"); },
    };
    const document = {
        URL: "https://example.org/app", scrollingElement: { scrollWidth: 800 },
        querySelectorAll: () => duplicate ? [target, target] : [target],
        elementFromPoint: () => covered ? {} : target,
    };
    const window = { ...WINDOW, scrollY: 100, getComputedStyle: () => ({}), addEventListener() {}, removeEventListener() {} };
    window.top = window;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        window, document, URL, crypto, WeakRef, setTimeout, clearTimeout, Node: { ELEMENT_NODE, TEXT_NODE: 3 },
    });
    const uid = window.__mcpSafari.getUid(target);
    const measure = () => new Promise((r) => listener({ action: "measure_ax_button", params: { uid } }, {}, r));
    const result = await measure();
    assert.equal(result.error, null);
    assert.deepEqual(JSON.parse(JSON.stringify(result.data)), {
        href: document.URL, id: "save", kind: "button", x: 20, y: 115, width: 50, height: 35, pageWidth: 800,
    });
    const attrs = { href: "/order" };
    document.visibilityState = "visible";
    document.querySelector = () => null;
    const link = "https://example.org/order";
    Object.assign(target, { tagName: "A", href: link, getAttribute: key => attrs[key] ?? null,
        hasAttribute: key => Object.hasOwn(attrs, key) });
    assert.equal((await measure()).data?.destination, link);
    for (const address of ["https://other.example/order", "https://user@example.org/order", "http://example.org/order", "mailto:user@example.org"]) {
        target.href = address;
        assert.equal((await measure()).errorCode, "native_press_unavailable");
    }
    target.href = link;
    for (const [key, value] of [["download", ""], ["target", "_blank"], ["ping", "/ping"]]) {
        attrs[key] = value;
        assert.equal((await measure()).errorCode, "native_press_unavailable");
        delete attrs[key];
    }
    document.querySelector = () => ({ getAttribute: () => "_blank" });
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    target.tagName = "DIV";
    target.tabIndex = 0;
    target.querySelector = () => null;
    for (const role of ["button", "checkbox", "radio"]) {
        attrs.role = role;
        if (role !== "button") {
            delete attrs["aria-checked"];
            assert.equal((await measure()).errorCode, "native_press_unavailable");
            attrs["aria-checked"] = "false";
        }
        assert.equal((await measure()).data.kind, role);
    }
    target.querySelector = () => ({ tagName: "INPUT" });
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    target.querySelector = () => null;
    target.tabIndex = -1;
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    delete attrs.role;
    target.tagName = "BUTTON";
    target.id = "";
    attrs["aria-label"] = "Save this page";
    const labelled = await measure();
    assert.equal(labelled.data.label, attrs["aria-label"]);
    assert.equal(labelled.data.id, undefined);
    assert.equal(labelled.data.token.length, 36);
    duplicate = true;
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    duplicate = false;
    attrs["aria-labelledby"] = "other";
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    delete attrs["aria-labelledby"];
    for (const value of ["", " Save", "x".repeat(257)]) {
        attrs["aria-label"] = value;
        assert.equal((await measure()).errorCode, "native_press_unavailable");
    }
    delete attrs["aria-label"];
    target.id = "save";
    for (const change of [
        () => { covered = true; }, () => { covered = false; duplicate = true; },
        () => { duplicate = false; disabled = true; }, () => { disabled = false; rect.top = -10; },
        () => { rect.top = 15; target.id = ""; }, () => { target.id = "save"; target.tagName = "DIV"; },
    ]) {
        change();
        assert.equal((await measure()).errorCode, "native_press_unavailable");
    }
});

test("direct AX measurements protect field identity, text, sensitivity and role", async () => {
    let listener;
    const rect = { left: 20, top: 15, width: 50, height: 35 };
    const target = {
        ...el(rect), tagName: "INPUT", type: "text", id: "description", isConnected: true,
        maxLength: 20, value: "Résumé 📄", readOnly: false,
        matches: () => false, getRootNode: () => document, contains: (node) => node === target,
        focus() { assert.fail("must not focus"); },
        scrollIntoView() { assert.fail("must not scroll"); },
    };
    const document = {
        URL: "https://example.org/app", visibilityState: "visible", scrollingElement: { scrollWidth: 800 },
        querySelectorAll: () => [target], elementFromPoint: () => target,
    };
    const window = { ...WINDOW, getComputedStyle: () => ({}), addEventListener() {}, removeEventListener() {} };
    window.top = window;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        window, document, crypto, TextEncoder, WeakRef, setTimeout, clearTimeout, Node: { ELEMENT_NODE, TEXT_NODE: 3 },
    });
    const uid = window.__mcpSafari.getUid(target);
    const { createHash } = await import("node:crypto");
    const valueDigest = createHash("sha256").update(target.value).digest("hex");
    const measure = (options, action = "measure_ax_text") => new Promise((r) => listener({
        action, params: { uid, targetLength: 10, multiline: false, valueDigest, ...options },
    }, {}, r));
    const first = await measure();
    assert.equal(first.error, null, first.error);
    assert.equal(first.data.kind, "text");
    assert.equal(first.data.token, (await measure()).data.token);
    assert.equal(JSON.stringify(first.data).includes(target.value), false);
    target.id = "";
    let label = "Notes";
    target.getAttribute = key => key === "aria-label" ? label : null;
    assert.equal((await measure()).data.label, label);
    label = "Credit card number";
    assert.equal((await measure()).errorCode, "native_edit_unavailable");
    target.getAttribute = () => null;
    target.id = "description";
    target.type = "search";
    assert.equal((await measure()).data.kind, "search");
    assert.equal((await measure({ multiline: true })).errorCode, "native_edit_unavailable");
    const switched = measure();
    target.type = "text";
    assert.equal((await switched).errorCode, "native_edit_unavailable");
    const span = { axSelectionStart: 7, axSelectionEnd: 9,
        valueDigest: createHash("sha256").update(target.value + "\0" + "7:9").digest("hex") };
    target.selectionStart = 7;
    target.selectionEnd = 9;
    assert.equal((await measure(span)).errorCode, "native_edit_unavailable");
    document.activeElement = target;
    assert.equal((await measure(span)).data.token, first.data.token);
    assert.equal((await measure({ ...span, valueDigest })).errorCode, "native_edit_unavailable");
    assert.equal((await measure({ valueDigest: span.valueDigest })).errorCode, "native_edit_unavailable");
    const movedDuringDigest = measure(span);
    target.selectionEnd = 7;
    assert.equal((await movedDuringDigest).errorCode, "native_edit_unavailable");
    assert.equal((await measure(span)).errorCode, "native_edit_unavailable");
    assert.equal((await measure({ axSelectionStart: 7, axSelectionEnd: 7,
        valueDigest: createHash("sha256").update(target.value + "\0" + "7:7").digest("hex") })).data.token, first.data.token);
    assert.equal((await measure({ valueDigest: "0".repeat(64) })).errorCode, "native_edit_unavailable");
    assert.equal((await measure({ multiline: true })).errorCode, "native_edit_unavailable");
    // An Accessibility Enter edit needs both a matching range and a textarea.
    target.selectionEnd = 9;
    assert.equal((await measure({ ...span, multiline: true })).errorCode, "native_edit_unavailable");
    target.tagName = "TEXTAREA";
    assert.equal((await measure({ multiline: true })).data.kind, "textarea");
    assert.equal((await measure({ ...span, multiline: true })).data.kind, "textarea");
    target.selectionEnd = 7;
    assert.equal((await measure({ ...span, multiline: true })).errorCode, "native_edit_unavailable");
    target.tagName = "INPUT";
    for (const change of [
        { readOnly: true }, { type: "password" }, { id: "creditCardNumber" }, { type: "file" }, { type: "checkbox" },
        { maxLength: 4 }, { list: {} },
    ]) {
        const before = { ...target };
        Object.assign(target, change);
        assert.equal((await measure()).errorCode, "native_edit_unavailable", JSON.stringify(change));
        Object.assign(target, before);
    }
    document.visibilityState = "hidden";
    assert.equal((await measure()).errorCode, "native_edit_unavailable");
    document.visibilityState = "visible";
    for (const type of ["radio", "checkbox", "button", "submit", "reset"]) {
        target.type = type;
        assert.equal((await measure({}, "measure_ax_button")).data.kind, ["radio", "checkbox"].includes(type) ? type : "button");
    }
    target.type = "file";
    assert.equal((await measure({}, "measure_ax_button")).errorCode, "native_press_unavailable");
    target.isConnected = false;
    assert.equal((await measure()).errorCode, "stale_uid");
});

test("AX point lookup binds the visible top-frame control and never synthesizes a click", async () => {
    let listener;
    const rect = { left: 20, top: 15, width: 50, height: 35 };
    const point = { x: 21, y: 16 };
    const icon = { closest: () => target };
    let target = {
        ...el(rect), tagName: "BUTTON", id: "save", isConnected: true,
        matches: () => false, getRootNode: () => document, contains: node => node === target || node === icon,
        click() { assert.fail("no synthetic click"); },
        scrollIntoView() { assert.fail("no scroll"); },
    };
    let hit = icon;
    const document = {
        URL: "https://example.org/app", visibilityState: "visible", scrollingElement: { scrollWidth: 800 },
        querySelectorAll: () => [target], elementFromPoint: x => x === point.x ? hit : target,
    };
    const window = { ...WINDOW, scrollX: 5, scrollY: 100, getComputedStyle: () => ({}), addEventListener() {}, removeEventListener() {} };
    window.top = window;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: fn => { listener = fn; } } } },
        window, document, crypto, URL, WeakRef, setTimeout, clearTimeout, Node: { ELEMENT_NODE, TEXT_NODE: 3 },
    });
    const measure = (params = point) => new Promise(resolve => listener({ action: "measure_ax_button", params }, {}, resolve));
    const reply = await measure();
    assert.equal(reply.error, null);
    const bySelector = { selector: "button.save" };
    assert.equal((await measure(bySelector)).data.token, reply.data.token);
    const query = document.querySelectorAll;
    document.querySelectorAll = () => [target, target];
    assert.equal((await measure(bySelector)).errorCode, "native_press_unavailable");
    document.querySelectorAll = query;
    assert.equal((await measure({ ...point, ...bySelector })).errorCode, "native_press_unavailable");
    assert.deepEqual({ ...reply.data.point }, { ...point, scrollX: 5, scrollY: 100 });
    assert.equal(reply.data.token, (await measure()).data.token);
    target = { ...target };
    assert.notEqual(reply.data.token, (await measure()).data.token);
    for (const extra of [{ x: -1 }, { x: 1000 }, { y: 800 }, { uid: "f0e12" }, { y: 60 }]) {
        assert.equal((await measure({ ...point, ...extra })).errorCode, "native_press_unavailable");
    }
    document.visibilityState = "hidden";
    assert.equal((await measure()).errorCode, "native_press_unavailable");
    document.visibilityState = "visible";
    hit = { closest: () => null };
    assert.equal((await measure()).errorCode, "native_press_unavailable");
});
