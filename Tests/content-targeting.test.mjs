import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function text(value) {
    return { nodeType: TEXT_NODE, textContent: value };
}

// Enough selector matching for tags, [role="x"], and bare [attr].
function matchesPart(node, part) {
    const role = part.match(/^\[role="(.+)"\]$/);
    if (role) return node.attributes.role === role[1];
    const attr = part.match(/^\[([a-z-]+)\]$/);
    if (attr) return attr[1] in node.attributes;
    return node.tagName.toLowerCase() === part;
}

let fakeDocument;
// Uncovered by default: a hit lands on whatever was just scrolled to.
let lastScrolled = null;

function el(tag, options = {}, children = []) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: options.attributes || {},
        hidden: options.hidden === true,
        opacity: options.opacity ?? "1",
        visibility: options.visibility,
        id: options.id || "",
        childNodes: children,
        parentElement: null,
        rendered: options.rendered !== false,
        events: [],
        getAttribute(name) {
            return name in this.attributes ? this.attributes[name] : null;
        },
        getBoundingClientRect: () => options.rect || { x: 0, y: 0, left: 0, top: 0, width: 100, height: 20 },
        getClientRects() {
            let n = this;
            for (; n; n = n.parentElement) if (!n.rendered) return [];
            return [{}];
        },
        getRootNode: () => fakeDocument,
        contains(other) {
            for (let n = other; n; n = n.parentElement) if (n === this) return true;
            return false;
        },
        closest(selector) {
            const parts = selector.split(/,\s*/);
            for (let n = this; n; n = n.parentElement) {
                if (parts.some((part) => matchesPart(n, part))) return n;
            }
            return null;
        },
        scrollIntoView() { lastScrolled = node; },
        focus() { node.focused = true; },
        dispatchEvent(event) {
            node.events.push(event.type);
            return true;
        },
    };
    for (const child of children) if (child.nodeType === ELEMENT_NODE) child.parentElement = node;
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(node, "textContent", {
        get: () => node.childNodes.map((c) => c.textContent).join(""),
    });
    return node;
}

// `visibility` is inherited, as in CSS: a node has its parent's unless it sets
// its own, and a child may set `visible` inside a hidden parent.
function inheritedVisibility(node) {
    for (let n = node; n; n = n.parentElement) if (n.visibility) return n.visibility;
    return "visible";
}

function descendants(root) {
    const all = [];
    const collect = (node) => {
        for (const child of node.children) {
            all.push(child);
            collect(child);
        }
    };
    collect(root);
    return all;
}

function loadContent(body, { hit = () => lastScrolled, maxArity = Infinity } = {}) {
    let listener;
    class FakeMouseEvent {
        constructor(type, options = {}) {
            this.type = type;
            Object.assign(this, options);
        }
    }
    const document = fakeDocument = {
        body,
        documentElement: body,
        activeElement: null,
        getElementById: () => null,
        querySelector: (selector) => document.querySelectorAll(selector)[0] || null,
        querySelectorAll: (selector) => descendants(body).filter(
            (node) => selector === "*" || `#${node.id}` === selector
        ),
        elementFromPoint: hit,
        createTreeWalker(root, _whatToShow, filter) {
            const queue = descendants(root);
            return {
                nextNode() {
                    while (queue.length) {
                        const node = queue.shift();
                        if (filter.acceptNode(node) === 1) return node;
                    }
                    return null;
                },
            };
        },
    };
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        // Engines cap how many arguments one spread call may pass, and the real
        // ceiling needs a six-figure fixture to reach. Lowering it here reaches
        // the same failure for the price of a few thousand nodes.
        Math: Object.assign(Object.create(Math), {
            max: (...values) => {
                if (values.length > maxArity) throw new RangeError("Maximum call stack size exceeded");
                return Math.max(...values);
            },
        }),
        WeakRef,
        setTimeout,
        clearTimeout,
        MouseEvent: FakeMouseEvent,
        PointerEvent: FakeMouseEvent,
        window: {
            addEventListener() {},
            removeEventListener() {},
            postMessage() {},
            innerWidth: 1200,
            innerHeight: 800,
            getComputedStyle: (node) => ({ display: "block", visibility: inheritedVisibility(node), opacity: node.opacity }),
        },
    });
    return (action, params) => new Promise((resolve) => listener({ action, params }, {}, resolve));
}

const clicked = (node) => node.events.includes("click");

test("text that matches two equally good controls is refused with their uids", async () => {
    const first = el("button", {}, [text("Delete")]);
    const second = el("button", {}, [text("Delete")]);
    const call = loadContent(el("body", {}, [el("li", {}, [first]), el("li", {}, [second])]));

    const response = await call("click", { text: "delete" });

    assert.equal(response.errorCode, "ambiguous_target");
    assert.equal(response.recoveryAction, "fix_input");
    assert.match(response.error, /matches 2 elements/);
    assert.match(response.error, /f0e\d+ <button>.*; f0e\d+ <button>/);
    assert.ok(!clicked(first) && !clicked(second));
});

test("the listed uids target the candidates they name", async () => {
    const first = el("button", { id: "a" }, [text("Delete")]);
    const second = el("button", { id: "b" }, [text("Delete")]);
    const call = loadContent(el("body", {}, [first, second]));

    const { error } = await call("click", { text: "Delete" });
    const uid = error.match(/f0e\d+/g)[1];
    const response = await call("click", { uid });

    assert.equal(response.error, null);
    assert.ok(clicked(second) && !clicked(first));
});

test("a page full of equal candidates is refused rather than overflowing the stack", async () => {
    const buttons = Array.from({ length: 2000 }, () => el("button", {}, [text("Delete")]));
    const call = loadContent(el("body", {}, buttons), { maxArity: 1000 });

    const response = await call("click", { text: "Delete" });

    assert.equal(response.errorCode, "ambiguous_target");
    assert.match(response.error, /matches 2000 elements/);
    assert.match(response.error, /and 1995 more/);
    assert.ok(buttons.every((button) => !clicked(button)));
});

test("an exact match wins over a longer label containing the text", async () => {
    const save = el("button", {}, [text("Save")]);
    const draft = el("button", {}, [text("Save as draft")]);
    const call = loadContent(el("body", {}, [draft, save]));

    assert.equal((await call("click", { text: "Save" })).error, null);
    assert.ok(clicked(save) && !clicked(draft));
});

test("a control wins over plain text with the same words", async () => {
    const heading = el("h2", {}, [text("Delete")]);
    const button = el("div", { attributes: { role: "button" } }, [text("Delete")]);
    const call = loadContent(el("body", {}, [heading, button]));

    assert.equal((await call("click", { text: "Delete" })).error, null);
    assert.ok(clicked(button) && !clicked(heading));
});

test("text wrapped inside a button targets and focuses the button", async () => {
    const label = el("span", {}, [text("Save")]);
    const button = el("button", {}, [label]);
    const call = loadContent(el("body", {}, [el("li", {}, [button])]));

    assert.equal((await call("click", { text: "Save" })).error, null);
    assert.ok(clicked(button) && button.focused);
});

test("a copy inside an unrendered subtree is not a candidate", async () => {
    const hidden = el("button", {}, [text("Menu")]);
    const shown = el("button", {}, [text("Menu")]);
    const call = loadContent(el("body", {}, [el("nav", { rendered: false }, [hidden]), shown]));

    assert.equal((await call("click", { text: "Menu" })).error, null);
    assert.ok(clicked(shown) && !clicked(hidden));
});

test("click refuses a target covered by another element and names it", async () => {
    const target = el("button", { id: "buy" }, [text("Buy")]);
    const overlay = el("div", { id: "cookie-banner" });
    const call = loadContent(el("body", {}, [target, overlay]), { hit: () => overlay });

    const response = await call("click", { selector: "#buy" });

    assert.equal(response.errorCode, "target_covered");
    assert.match(response.error, /<div>#cookie-banner/);
    assert.deepEqual(target.events, []);
});

test("force dispatches to a covered target", async () => {
    const target = el("button", {}, [text("Buy")]);
    const overlay = el("div");
    const call = loadContent(el("body", {}, [target, overlay]), { hit: () => overlay });

    assert.equal((await call("click", { text: "Buy", force: true })).error, null);
    assert.ok(clicked(target));
});

test("a hit on the control's own content is not covered", async () => {
    const icon = el("span", { id: "icon" }, [text("Buy")]);
    const target = el("button", {}, [icon]);
    const call = loadContent(el("body", {}, [target]), { hit: () => icon });

    assert.equal((await call("click", { selector: "#icon" })).error, null);
    assert.equal((await call("click", { text: "Buy" })).error, null);
});

test("a hit that falls through to an ancestor is covered", async () => {
    // A pointer-events:none button: the real click lands on what is behind it.
    const target = el("button", { id: "buy" }, [text("Buy")]);
    const body = el("body", {}, [el("div", {}, [target])]);
    const call = loadContent(body, { hit: () => body });

    assert.equal((await call("click", { selector: "#buy" })).errorCode, "target_covered");
    assert.deepEqual(target.events, []);
});

test("a focusable container is not a control that swallows its children", async () => {
    const child = el("span", { id: "child" }, [text("Open")]);
    const overlay = el("div", { id: "cover" });
    const card = el("div", { attributes: { tabindex: "0" } }, [child, overlay]);
    const call = loadContent(el("body", {}, [card]), { hit: () => overlay });

    assert.equal((await call("click", { text: "Open" })).errorCode, "target_covered");
    assert.equal((await call("click", { text: "Open", force: true })).error, null);
    assert.ok(clicked(child) && card.events.length === 0);
});

test("an element with no area in the viewport is not visible", async () => {
    const target = el("button", { id: "tiny", rect: { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0 } });
    const call = loadContent(el("body", {}, [target]));

    const response = await call("click", { selector: "#tiny" });

    assert.equal(response.errorCode, "target_not_visible");
    assert.deepEqual(target.events, []);
});

test("an element wider than the viewport is aimed inside it", async () => {
    const rect = { x: -500, y: 100, left: -500, top: 100, width: 3000, height: 40 };
    const target = el("div", { id: "wide", rect }, [text("Banner")]);
    let aimed;
    const call = loadContent(el("body", {}, [target]), { hit: (x, y) => { aimed = { x, y }; return target; } });

    assert.equal((await call("click", { selector: "#wide" })).error, null);
    assert.deepEqual(aimed, { x: 600, y: 120 });
});

test("a styled checkbox under its own label is not covered", async () => {
    const input = el("input", { id: "terms", attributes: { type: "checkbox" } });
    const box = el("span", {}, [text("I agree")]);
    const label = el("label", {}, [input, box]);
    label.control = input;
    const call = loadContent(el("body", {}, [label]), { hit: () => box });

    assert.equal((await call("click", { selector: "#terms" })).error, null);
    assert.ok(clicked(input));
});

// ─── Text is what a user sees ────────────────────────────────────────

test("text in a hidden child does not make its control match", async () => {
    const cancel = el("button", { id: "cancel" }, [text("Cancel"), el("span", { hidden: true }, [text("Delete account")])]);
    const call = loadContent(el("body", {}, [cancel]));

    const response = await call("click", { text: "Delete account" });

    assert.equal(response.errorCode, "target_not_found");
    assert.ok(!clicked(cancel));
    assert.equal((await call("click", { text: "Cancel" })).error, null);
    assert.ok(clicked(cancel));
});

test("script and style text is not text on the page", async () => {
    const go = el("button", {}, [
        text("Go"),
        el("script", {}, [text("var label = 'Delete account'")]),
        el("style", {}, [text(".Delete account { color: red }")]),
    ]);
    const call = loadContent(el("body", {}, [go]));

    assert.equal((await call("click", { text: "Delete account" })).errorCode, "target_not_found");
    assert.equal((await call("find", { text: "delete account" })).data.length, 0);
    assert.equal((await call("click", { text: "Go" })).error, null);
});

test("a copy inside an aria-hidden or transparent container is not a candidate", async () => {
    const hidden = el("button", {}, [text("Menu")]);
    const faded = el("button", {}, [text("Menu")]);
    const shown = el("button", {}, [text("Menu")]);
    const call = loadContent(el("body", {}, [
        el("div", { attributes: { "aria-hidden": "true" } }, [hidden]),
        el("div", { opacity: "0" }, [faded]),
        shown,
    ]));

    assert.equal((await call("click", { text: "Menu" })).error, null);
    assert.ok(clicked(shown) && !clicked(hidden) && !clicked(faded));
});

test("find skips hidden subtrees by text and by role", async () => {
    const hidden = el("button", { id: "hidden" }, [text("Menu")]);
    const shown = el("button", { id: "shown" }, [text("Menu")]);
    const call = loadContent(el("body", {}, [
        el("div", { attributes: { "aria-hidden": "true" } }, [hidden]),
        shown,
    ]));

    const byText = await call("find", { text: "menu" });
    const byRole = await call("find", { role: "button" });

    assert.deepEqual(Array.from(byText.data, (match) => match.id), ["shown"]);
    assert.deepEqual(Array.from(byRole.data, (match) => match.id), ["shown"]);
});

// `visibility: hidden` hides an element and its text, but unlike `display:
// none` it does not take its children with it: one that sets `visibility:
// visible` shows, can be hit by a pointer, and is in the page's innerText.
function visibleInsideHidden() {
    const button = el("button", { id: "shown", visibility: "visible" }, [text("Visible child button")]);
    const wrapper = el("div", { id: "wrapper", visibility: "hidden" }, [
        el("span", { id: "words" }, [text("Hidden words")]),
        button,
    ]);
    return { button, wrapper, body: el("body", {}, [el("h1", {}, [text("Settings")]), wrapper]) };
}

function flatten(node, out = []) {
    out.push(node);
    for (const child of node.children || []) flatten(child, out);
    return out;
}

test("a visible child of a visibility: hidden parent is in the snapshot, and the parent is not", async () => {
    const { body } = visibleInsideHidden();
    const call = loadContent(body);

    const { data } = await call("snapshot", {});
    const nodes = flatten(data);

    const button = nodes.find((node) => node.tag === "button");
    assert.ok(button, "the visible child is missing");
    assert.equal(button.text, "Visible child button");
    // Hoisted into the hidden element's place, which contributes nothing itself.
    assert.ok(data.children.includes(button));
    assert.equal(nodes.some((node) => node.tag === "div" || node.tag === "span"), false);
    assert.doesNotMatch(JSON.stringify(data), /Hidden words/);
});

// A common way to stop a page flashing before its script runs: the body is
// hidden and the app's root shown. The root holds the whole tree, so it has a
// node, but nothing of its own that is hidden.
test("a snapshot of a visibility: hidden body reports the app it shows", async () => {
    const button = el("button", {}, [text("Sign in")]);
    const body = el("body", { visibility: "hidden" }, [
        text("Loading"),
        el("div", { id: "app", visibility: "visible" }, [button]),
        el("p", {}, [text("Placeholder")]),
    ]);
    const call = loadContent(body);

    const { data } = await call("snapshot", {});

    assert.ok(data, "the snapshot came back empty");
    assert.equal(data.tag, "body");
    const shown = flatten(data).find((node) => node.tag === "button");
    assert.equal(shown?.text, "Sign in");
    assert.deepEqual(Array.from(data.children, (node) => node.tag), ["div"]);
    assert.doesNotMatch(JSON.stringify(data), /Loading|Placeholder/);
});

test("a visible child of a visibility: hidden parent is found and clicked by its text", async () => {
    const { body, button, wrapper } = visibleInsideHidden();
    const call = loadContent(body);

    const found = await call("find", { text: "Visible child button" });
    assert.deepEqual(Array.from(found.data, (match) => match.id), ["shown"]);
    assert.equal((await call("find", { text: "Hidden words" })).data.length, 0);

    assert.equal((await call("click", { text: "Visible child button" })).error, null);
    assert.ok(clicked(button) && !clicked(wrapper));
    assert.equal((await call("click", { text: "Hidden words" })).errorCode, "target_not_found");
});

test("visibility: collapse hides an element as visibility: hidden does", async () => {
    const call = loadContent(el("body", {}, [
        el("div", { visibility: "collapse" }, [text("Folded row")]),
        el("p", {}, [text("Shown")]),
    ]));

    assert.equal((await call("find", { text: "Folded row" })).data.length, 0);
    assert.doesNotMatch(JSON.stringify((await call("snapshot", {})).data), /Folded row/);
});

// Every child hidden leaves a node with no children, which is how a leaf looks,
// but its text is still only the words that show.
test("a snapshot node whose children are all hidden reports only its own text", async () => {
    const call = loadContent(el("body", {}, [
        el("button", {}, [text("Cancel"), el("span", { hidden: true }, [text("Delete account")])]),
        el("p", {}, [
            text("Shown"),
            el("span", { attributes: { "aria-hidden": "true" } }, [text(" icon")]),
            el("span", { opacity: "0" }, [text(" faded")]),
            el("span", { visibility: "hidden" }, [text(" folded")]),
        ]),
    ]));

    const { data } = await call("snapshot", {});
    const nodes = flatten(data);

    const button = nodes.find((node) => node.tag === "button");
    assert.equal(button.text, "Cancel");
    assert.equal(button.children, undefined);
    assert.equal(nodes.find((node) => node.tag === "p").text, "Shown");
    assert.doesNotMatch(JSON.stringify(data), /Delete account|icon|faded|folded/);
});

test("a name from content leaves out what visibility hides and keeps a visible child", async () => {
    const call = loadContent(el("body", {}, [
        el("button", { id: "b" }, [
            el("span", { visibility: "hidden" }, [text("Secret "), el("b", { visibility: "visible" }, [text("Save")])]),
            text(" now"),
        ]),
    ]));

    const [match] = (await call("find", { selector: "#b" })).data;

    assert.equal(match.name, "Save now");
});

test("text split across blocks is not joined into a phrase", async () => {
    const call = loadContent(el("body", {}, [
        el("div", {}, [el("div", {}, [text("Delete")]), el("div", {}, [text("account")])]),
    ]));

    assert.equal((await call("click", { text: "Deleteaccount" })).errorCode, "target_not_found");
});

test("hover refuses a covered target", async () => {
    const target = el("a", {}, [text("Help")]);
    const overlay = el("div");
    const call = loadContent(el("body", {}, [target, overlay]), { hit: () => overlay });

    const response = await call("hover", { text: "Help" });

    assert.equal(response.errorCode, "target_covered");
    assert.deepEqual(target.events, []);
});

test("selector assertions preserve false, zero and empty values without changing the target", async () => {
    const input = Object.assign(el("input", { id: "a" }), { type: "checkbox", value: "", checked: false, matches: () => true });
    const call = loadContent(el("body", {}, [input]));
    for (const [key, value] of Object.entries({ expectChecked: false, expectValue: "", expectVisible: true, expectEnabled: false, expectCount: 1 })) {
        const result = await call("wait", { selector: "#a", [key]: value, timeout: 0.3 });
        assert.equal(result.error, null, key + " " + result.error);
        assert.equal(result.data.assertion, key.slice(6).toLowerCase());
        assert.equal(result.data.matched, true);
    }
    assert.equal((await call("wait", { selector: "#b", expectCount: 0 })).data.matched, true);
    assert.deepEqual(input.events, []);
    assert.ok(!input.focused);
});

test("text assertion waits for a unique visible match and normalizes whitespace", async () => {
    const first = Object.assign(el("p", { id: "a" }), { innerText: "Saved\n  item" });
    const second = el("p", { id: "a" });
    const body = el("body", {}, [first, second]);
    const call = loadContent(body);
    const match = () => call("wait", { selector: "#a", expectText: " Saved item ", timeout: 0.01 });
    assert.match((await match()).error, /Timeout/);
    first.rendered = false;
    body.childNodes.pop();
    assert.match((await match()).error, /Timeout/);
    setTimeout(() => { first.rendered = true; }, 5);
    assert.equal((await call("wait", { selector: "#a", expectText: " Saved item ", timeout: 1 })).data.matched, true);
});

test("selector assertions retry property-only changes and mask expected values", async () => {
    const input = Object.assign(el("input", { id: "a" }), { type: "text", value: "prior" });
    const call = loadContent(el("body", {}, [input]));
    setTimeout(() => { input.value = "next"; }, 5);
    assert.equal((await call("wait", { selector: "#a", expectValue: "next", timeout: 1 })).data.matched, true);
    const result = await call("wait", { selector: "#a", expectValue: "private", timeout: 0.01 });
    assert.match(result.error, /Timeout/);
    assert.doesNotMatch(result.error, /private|next/);
    for (const type of ["hidden", "file", "password"]) {
        input.type = type;
        input.attributes.type = type;
        Object.defineProperty(input, "value", { configurable: true, get() { throw Error("Value read!"); } });
        assert.equal((await call("wait", { selector: "#a", expectValue: "private", timeout: 0.01 })).errorCode, "sensitive_target");
    }
    assert.equal((await call("wait", { selector: "#a", expectCount: 1, expectText: "" })).errorCode, "invalid_input");
});
