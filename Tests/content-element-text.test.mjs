import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Minimal DOM stand-ins: enough for snapshot tree building and find(), which
// only need node types, children, text, attributes, and visibility.
function text(value) {
    return { nodeType: TEXT_NODE, textContent: value };
}

function el(tag, options = {}, children = []) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: options.attributes || {},
        hidden: options.hidden === true,
        // What the fake `getComputedStyle` reports for `visibility`.
        computedVisibility: options.visibility || "visible",
        id: options.id || "",
        childNodes: children,
        getAttribute(name) {
            return name in this.attributes ? this.attributes[name] : null;
        },
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 10, height: 10 }),
        // Enough for a click to reach the element: nothing covers it.
        getClientRects: () => [{}],
        scrollIntoView() {},
        focus() {},
        dispatchEvent: () => true,
        closest: () => null,
        contains: (other) => other === node,
        getRootNode: () => ({ elementFromPoint: () => node, querySelector: () => null }),
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(node, "textContent", {
        get: () => node.childNodes.map((c) => c.textContent).join(""),
    });
    return node;
}

const INLINE_TAGS = new Set(["SPAN", "B", "A"]);

class FakeEvent {
    constructor(type, options = {}) {
        this.type = type;
        Object.assign(this, options);
    }
}

function loadContent(body) {
    let runtimeListener;

    const document = {
        body,
        documentElement: body,
        getElementById: () => null,
        querySelector: () => null,
        // Shadow-root discovery asks each root for its elements so it can spot
        // hosts. These fixtures are light DOM only, so every descendant counts.
        querySelectorAll: () => {
            const all = [];
            const collect = (node) => {
                for (const child of node.children) {
                    all.push(child);
                    collect(child);
                }
            };
            collect(body);
            return all;
        },
        createTreeWalker(root, _whatToShow, filter) {
            const queue = [];
            const collect = (node) => {
                for (const child of node.children) {
                    queue.push(child);
                    collect(child);
                }
            };
            collect(root);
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
        browser: {
            runtime: {
                onMessage: { addListener: (fn) => { runtimeListener = fn; } },
            },
        },
        document,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        MouseEvent: FakeEvent,
        PointerEvent: FakeEvent,
        WeakRef,
        setTimeout,
        clearTimeout,
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
            innerWidth: 1200,
            innerHeight: 800,
            // Inline elements run on in the text; everything else is a block.
            getComputedStyle: (element) => ({
                display: INLINE_TAGS.has(element.tagName) ? "inline" : "block",
                visibility: element.computedVisibility,
                opacity: "1",
            }),
        },
    });

    return (action, params) => new Promise((resolve) => {
        runtimeListener({ action, params }, {}, resolve);
    });
}

test("snapshot keeps an element's own text when it also has element children", async () => {
    const call = loadContent(
        el("body", {}, [
            el("h2", {}, [text("Trash"), el("span", {}, [text(".")])]),
            el("button", {}, [el("span", {}, [text("9")]), text("All")]),
        ])
    );

    const { data } = await call("snapshot", {});
    const [heading, button] = data.children;

    assert.equal(heading.text, "Trash");
    assert.equal(heading.children[0].text, ".");
    assert.equal(button.text, "All");
    assert.equal(button.children[0].text, "9");
});

test("snapshot still reports full text for leaf elements", async () => {
    const call = loadContent(el("body", {}, [el("p", {}, [text("only text")])]));

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].text, "only text");
});

test("find matches an accessible name that is not visible text", async () => {
    const call = loadContent(
        el("body", {}, [
            el("button", { attributes: { "aria-label": "Open Trash" }, id: "icon" }, [
                text("🗑"),
            ]),
        ])
    );

    const { data } = await call("find", { text: "Open Trash" });

    assert.equal(data.length, 1);
    assert.equal(data[0].id, "icon");
    assert.equal(data[0].name, "Open Trash");
});

test("find still matches visible text", async () => {
    const call = loadContent(
        el("body", {}, [el("button", { id: "restore" }, [text("Restore")])])
    );

    const { data } = await call("find", { text: "restore" });

    assert.equal(data.length, 1);
    assert.equal(data[0].id, "restore");
});

// A click is resolved by the text a user sees, so the result has to describe
// the element the same way. Its raw text content named a button the agent had
// not clicked.
test("click reports the text a user sees, not hidden text", async () => {
    const call = loadContent(el("body", {}, [
        el("button", {}, [text("Cancel"), el("span", { hidden: true }, [text("Delete account")])]),
    ]));

    const { data, error } = await call("click", { text: "Cancel" });

    assert.equal(error, null);
    assert.equal(data, 'Clicked <button>: "Cancel"');
});

test("find describes an element by its rendered text", async () => {
    const call = loadContent(el("body", {}, [
        el("div", { id: "total" }, [
            text("Total:"),
            el("script", {}, [text("var price = 42;")]),
            el("style", {}, [text(".price { color: red }")]),
            el("span", {}, [text(" 4")]),
            el("b", {}, [text("2")]),
            el("p", {}, [text("incl. VAT")]),
            el("span", { hidden: true }, [text("coupon SAVE10")]),
        ]),
    ]));

    const { data } = await call("find", { text: "incl. VAT" });
    const total = data.find((match) => match.id === "total");

    assert.equal(total.text, "Total: 42 incl. VAT");
});

test("find reads a visible child inside a visibility: hidden element, and not the hidden text", async () => {
    const call = loadContent(el("body", {}, [
        el("div", { id: "status" }, [
            el("span", { visibility: "hidden" }, [text("Draft "), el("span", { visibility: "visible" }, [text("Saved")])]),
        ]),
    ]));

    const { data } = await call("find", { text: "Saved" });
    const status = data.find((match) => match.id === "status");

    assert.equal(status.text, "Saved");
});

test("find rejects a call with no target argument", async () => {
    const call = loadContent(el("body", {}, []));

    const response = await call("find", { query: "Restore" });

    assert.equal(response.data, null);
    assert.equal(response.errorCode, "invalid_input");
    assert.equal(response.recoveryAction, "fix_input");
    assert.match(response.error, /selector, text, or role/);
});
