import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function textNode(value) {
    return { nodeType: TEXT_NODE, textContent: value };
}

// Enough of a selector engine for the fixtures below: tag, #id, and .class.
function matchesSelector(node, selector) {
    if (selector === "*") return true;
    if (selector.startsWith("#")) return node.id === selector.slice(1);
    if (selector.startsWith(".")) {
        return String(node.attributes.class || "").split(/\s+/).includes(selector.slice(1));
    }
    return node.tagName.toLowerCase() === selector.toLowerCase();
}

function descendants(root) {
    const found = [];
    const collect = (node) => {
        for (const child of node.children) {
            found.push(child);
            collect(child);
        }
    };
    collect(root);
    return found;
}

// querySelectorAll stops at the shadow boundary in a real browser, and so does
// this: descendants() never crosses into a host's shadowRoot. That boundary is
// the whole point of the fixtures.
function addQueries(node) {
    node.querySelectorAll = (selector) =>
        descendants(node).filter((el) => matchesSelector(el, selector));
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    return node;
}

function el(tag, options = {}, children = []) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        hidden: false,
        id: options.id || "",
        attributes: options.attributes || {},
        childNodes: children,
        shadowRoot: null,
        clicked: 0,
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this.attributes, name)
                ? this.attributes[name]
                : null;
        },
        getBoundingClientRect: () => options.rect || { x: 0, y: 0, left: 0, top: 0, width: 10, height: 10 },
        scrollIntoView() { lastScrolled = node; },
        closest: () => null,
        contains: (other) => other === node,
        focus() { focused = node; },
        select() { node.setSelectionRange(0, (node.value ?? "").length); },
        setSelectionRange(start, end) { node.selectionStart = start; node.selectionEnd = end; },
        dispatchEvent(event) {
            node.clicked += 1;
            node.events.push(event.type);
            return true;
        },
        listeners: new Set(),
        addEventListener(type, listener) { if (type === "beforeinput") node.listeners.add(listener); },
        removeEventListener(_type, listener) { node.listeners.delete(listener); },
        events: [],
        ...options.props,
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(node, "textContent", {
        get: () => node.childNodes.map((c) => c.textContent ?? "").join(""),
    });
    // WebKit's innerText reads the light tree only: nothing inside an open
    // shadow root is in it, which is what these fixtures are about.
    Object.defineProperty(node, "innerText", { get: () => node.textContent, configurable: true });
    for (const child of children) if (child.nodeType === ELEMENT_NODE) child.parentElement = node;
    node.getRootNode = () => node.ownerRoot || documentRef;
    if (options.slot) {
        // `assigned` may hold text nodes as well as elements, as a slot's
        // assigned nodes do. Flattened, a slot with nothing assigned gives its
        // own children, its fallback content.
        const assigned = options.assigned || [];
        const flattened = (flatten) => (assigned.length ? assigned : (flatten ? node.childNodes : []));
        node.assignedNodes = ({ flatten } = {}) => flattened(flatten);
        node.assignedElements = ({ flatten } = {}) =>
            flattened(flatten).filter((child) => child.nodeType === ELEMENT_NODE);
    }
    return addQueries(node);
}

// An open shadow root: a container that answers queries about its own tree.
function shadowRoot(children) {
    const root = { nodeType: 11, childNodes: children };
    Object.defineProperty(root, "children", {
        get: () => root.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(root, "textContent", {
        get: () => root.childNodes.map((c) => c.textContent ?? "").join(""),
    });
    root.elementFromPoint = () => lastScrolled;
    return addQueries(root);
}

function attachShadow(host, children) {
    host.shadowRoot = shadowRoot(children);
    host.shadowRoot.host = host;
    const root = host.shadowRoot;
    Object.defineProperty(root, "activeElement", { get: () => retarget(focused, root) });
    for (const child of children) {
        markRoot(child, host.shadowRoot);
        // A shadow root's top-level elements have no parent element; their
        // parent node is the root.
        child.parentNode = host.shadowRoot;
    }
    return host;
}

// What `activeElement` reports, per the HTML spec: the focused element
// retargeted against the root that asks, so the document sees the shadow host
// and never the field inside it that has the keyboard.
function retarget(node, scope) {
    for (let current = node; current; current = current.ownerRoot?.host) {
        if ((current.ownerRoot || documentRef) === scope) return current;
    }
    return null;
}

function markRoot(node, root) {
    node.ownerRoot = root;
    for (const child of node.children) markRoot(child, root);
}

let documentRef;
// Nothing covers anything in these fixtures: a hit lands on the scrolled-to element.
let lastScrolled = null;
// The element that has the keyboard, wherever it is.
let focused = null;

// The click path constructs real event objects; only the type and the options
// matter to these fixtures.
class FakeEvent {
    constructor(type, options = {}) {
        this.type = type;
        Object.assign(this, options);
    }
}

// As in the DOM, an observer hears of a change only through a node it
// observes, and observing the document's subtree does not reach into a shadow
// root: each root has to be observed in its own right.
class FakeMutationObserver {
    static all = new Set();
    constructor(callback) {
        this.callback = callback;
        this.targets = new Set();
        this.records = [];
        FakeMutationObserver.all.add(this);
    }
    observe(target) { this.targets.add(target); }
    disconnect() { this.targets.clear(); }
    takeRecords() { return this.records.splice(0); }
}

/** The page changes something inside `root`, the body or a shadow root. */
function mutateIn(root) {
    for (const observer of FakeMutationObserver.all) {
        if (observer.targets.has(root)) observer.records.push({ type: "childList", target: root });
    }
}

// `subframe` loads the script as an iframe's; `hasFocus` is whether the
// document holds the keyboard.
function loadContent(body, { subframe = false, hasFocus = true, dom } = {}) {
    let listener;
    focused = null;
    const document = {
        body,
        documentElement: body,
        get activeElement() { return retarget(focused, documentRef); },
        hasFocus: () => hasFocus,
        // Edits the focused control at its selection, as the browser does.
        execCommand(command, _ui, value) {
            const field = focused;
            if (!field || typeof field.value !== "string") return false;
            for (const heard of field.listeners) heard({ type: "beforeinput", isTrusted: true });
            const insert = command === "insertText" ? value : "";
            const start = field.selectionStart ?? field.value.length;
            field.value = field.value.slice(0, start) + insert + field.value.slice(field.selectionEnd ?? start);
            field.setSelectionRange(start + insert.length, start + insert.length);
            return true;
        },
        elementFromPoint: () => null,
        getElementById: () => null,
        createTreeWalker(root, _show, filter) {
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
    addQueries({ ...document, children: body.children });
    // Queries on the document run against the light tree rooted at body.
    document.querySelectorAll = (selector) =>
        descendants(body)
            .concat(matchesSelector(body, selector) ? [body] : [])
            .filter((element) => matchesSelector(element, selector));
    document.querySelector = (selector) => document.querySelectorAll(selector)[0] || null;
    document.elementFromPoint = () => lastScrolled;
    documentRef = document;

    const windowRef = {
        addEventListener: () => {},
        removeEventListener: () => {},
        postMessage: () => {},
        innerWidth: 1200,
        innerHeight: 800,
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    };
    windowRef.top = subframe ? {} : windowRef;
    vm.runInNewContext(source, {
        browser: { dom, runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        Event: FakeEvent,
        MouseEvent: FakeEvent,
        PointerEvent: FakeEvent,
        KeyboardEvent: FakeEvent,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        DragEvent: FakeEvent,
        DataTransfer: class {},
        MutationObserver: FakeMutationObserver,
        WeakRef,
        setTimeout,
        clearTimeout,
        window: windowRef,
    });

    return (action, params) => new Promise((r) => listener({ action, params }, {}, r));
}

// <my-card> hides a button behind an open shadow root, which is exactly what a
// Lit or Stencil component looks like from the outside.
function cardFixture() {
    const shadowButton = el("button", { id: "inner" }, [textNode("Submit order")]);
    const host = attachShadow(el("my-card"), [shadowButton]);
    const body = el("body", {}, [el("h1", {}, [textNode("Checkout")]), host]);
    return { body, shadowButton, host };
}

function flatten(node, out = []) {
    if (!node) return out;
    out.push(node);
    for (const child of node.children || []) flatten(child, out);
    return out;
}

test("snapshot descends an open shadow root", async () => {
    const { body, shadowButton } = cardFixture();
    const call = loadContent(body);

    const { data: tree } = await call("snapshot", {});
    const nodes = flatten(tree);

    const button = nodes.find((n) => n.tag === "button");
    assert.ok(button, "the shadow button is missing from the snapshot");
    assert.equal(button.text, "Submit order");
    assert.equal(shadowButton.clicked, 0);
});

test("find reaches a shadow element by selector, text, and role", async () => {
    const { body } = cardFixture();
    const call = loadContent(body);

    const { data: bySelector } = await call("find", { selector: "button" });
    assert.equal(bySelector.length, 1);
    assert.equal(bySelector[0].tag, "button");

    const { data: byText } = await call("find", { text: "Submit order" });
    assert.ok(byText.some((r) => r.tag === "button"), "text search missed the shadow button");

    const { data: byRole } = await call("find", { role: "button" });
    assert.ok(byRole.some((r) => r.tag === "button"), "role search missed the shadow button");
});

test("a uid minted inside a shadow root still resolves for a click", async () => {
    const { body, shadowButton } = cardFixture();
    const call = loadContent(body);

    const { data: tree } = await call("snapshot", {});
    const button = flatten(tree).find((n) => n.tag === "button");

    const response = await call("click", { uid: button.uid });

    assert.equal(response.errorCode, undefined);
    assert.ok(shadowButton.clicked > 0, "click never reached the shadow element");
});

test("click and form_input resolve a selector across the shadow boundary", async () => {
    const { body, shadowButton } = cardFixture();
    const call = loadContent(body);

    const response = await call("click", { selector: "#inner" });

    assert.equal(response.errorCode, undefined);
    assert.ok(shadowButton.clicked > 0, "selector click never reached the shadow element");
});

test("slotted light content is reported once, not twice", async () => {
    // The host slots its light child, so the flattened tree shows the label
    // exactly where the slot puts it and nowhere else.
    const lightLabel = el("span", { id: "label" }, [textNode("Buy now")]);
    const slot = el("slot", { slot: true, assigned: [lightLabel] });
    const host = attachShadow(el("my-button", {}, [lightLabel]), [slot]);
    const body = el("body", {}, [host]);
    const call = loadContent(body);

    const { data: tree } = await call("snapshot", {});
    const spans = flatten(tree).filter((n) => n.tag === "span");

    assert.equal(spans.length, 1, "slotted content was reported twice");
    assert.equal(spans[0].text, "Buy now");
});

// `<my-btn>Save</my-btn>`, whose shadow root is `<button><slot></slot></button>`:
// the slot shows the host's text, not its own fallback children.
test("slotted text is reported where the slot puts it", async () => {
    const label = textNode("Save");
    const slot = el("slot", { slot: true, assigned: [label] });
    const button = el("button", {}, [slot]);
    const host = attachShadow(el("my-btn", {}, [label]), [button]);
    const call = loadContent(el("body", {}, [host]));

    const { data: tree } = await call("snapshot", {});
    const withText = flatten(tree).filter((node) => node.text);

    assert.deepEqual(withText.map((node) => [node.tag, node.text]), [["slot", "Save"]]);
});

test("a slot with nothing assigned reports its fallback text", async () => {
    const slot = el("slot", { slot: true }, [textNode("Default label")]);
    const host = attachShadow(el("my-btn"), [el("button", {}, [slot])]);
    const call = loadContent(el("body", {}, [host]));

    const { data: tree } = await call("snapshot", {});

    assert.equal(flatten(tree).find((node) => node.tag === "slot")?.text, "Default label");
});

test("a closed shadow root is marked instead of reading as an empty element", async () => {
    // A custom element that occupies space while reporting no content of its
    // own is rendering something behind a closed root.
    const closed = el("x-secret", { rect: { x: 0, y: 0, left: 0, top: 0, width: 40, height: 20 } });
    const body = el("body", {}, [closed]);
    const call = loadContent(body);

    const { data: tree } = await call("snapshot", {});
    const node = flatten(tree).find((n) => n.tag === "x-secret");

    assert.ok(node, "the host itself should still be reported");
    assert.equal(node.shadowClosed, true);
});

// <my-field> wraps its input in an open shadow root, as Shoelace, Lightning and
// most design-system text fields do.
function fieldFixture() {
    const input = el("input", { id: "inner", props: { type: "text", value: "", disabled: false, readOnly: false } });
    const host = attachShadow(el("my-field"), [input]);
    return { body: el("body", {}, [host]), input, host };
}

test("native typing focuses a field inside a shadow root", async () => {
    const { body } = fieldFixture();
    const call = loadContent(body);

    const response = await call("prepare_native_input", { selector: "#inner" });

    // The document's activeElement is the host, so checking it alone refused
    // every such field as one that would not take focus, and called that retryable.
    assert.equal(response.errorCode, undefined, response.error);
    assert.equal(response.data, "Focused <input> for native typing");
});

test("typing with no target reaches the field inside a shadow root that has focus", async () => {
    const { body, input, host } = fieldFixture();
    const call = loadContent(body);
    input.focus();

    const native = await call("prepare_native_input", {});
    const synthetic = await call("type_text", { text: "hi" });

    assert.equal(native.data, "Focused <input> for native typing");
    assert.equal(synthetic.data, "Typed 2 character(s) into <input>");
    assert.equal(input.value, "hi");
    assert.equal(host.value, undefined);
});

test("native typing with no target leaves it to the frames when the focus is on an iframe", async () => {
    const frame = el("iframe");
    const call = loadContent(el("body", {}, [frame]));
    frame.focus();

    const response = await call("prepare_native_input", {});

    assert.equal(response.errorCode, "focus_elsewhere");
});

test("native typing with no target treats a focused body as nothing focused, unless the body is the editor", async () => {
    for (const [editable, expected] of [[false, "target_not_found"], [true, undefined]]) {
        const body = el("body", { props: { isContentEditable: editable } }, [el("p")]);
        const call = loadContent(body);
        body.focus();

        const response = await call("prepare_native_input", {});

        assert.equal(response.errorCode, expected, `editable ${editable}`);
    }
});

test("the top frame says the page lacks the keyboard, even with the focus on an iframe", async () => {
    // Safari's address bar or find bar holds the keyboard, and the page's own
    // focus was last in an iframe. No frame can answer for it, and an iframe
    // MCPSafari can't reach must not turn this into a question about that
    // site: the server's retry needs this refusal to move the keyboard back.
    const frame = el("iframe");
    const call = loadContent(el("body", {}, [frame]), { hasFocus: false });
    frame.focus();

    const response = await call("prepare_native_input", {});

    assert.equal(response.errorCode, "native_input_focus_failed");
});

test("a subframe takes native typing with no target only while it holds the keyboard", async () => {
    // A frame keeps its active element after the keyboard leaves it.
    for (const [hasFocus, expected] of [[true, undefined], [false, "focus_elsewhere"]]) {
        const { body, input } = fieldFixture();
        const call = loadContent(body, { subframe: true, hasFocus });
        input.focus();

        const response = await call("prepare_native_input", {});

        assert.equal(response.errorCode, expected, `hasFocus ${hasFocus}`);
    }
});

test("the top frame without the keyboard still says the page lacks it", async () => {
    const { body, input } = fieldFixture();
    const call = loadContent(body, { hasFocus: false });
    input.focus();

    const response = await call("prepare_native_input", {});

    assert.equal(response.errorCode, "native_input_focus_failed");
});

test("press_key goes to the field inside a shadow root that has focus", async () => {
    const { body, input, host } = fieldFixture();
    const call = loadContent(body);
    input.focus();

    await call("press_key", { key: "a" });

    assert.deepEqual(input.events, ["keydown", "keypress", "keyup"]);
    assert.deepEqual(host.events, []);
});

test("an ordinary element with no shadow root is not marked closed", async () => {
    const body = el("body", {}, [el("div", {}, [textNode("plain")]), el("span")]);
    const call = loadContent(body);

    const { data: tree } = await call("snapshot", {});
    for (const node of flatten(tree)) {
        assert.equal(node.shadowClosed, undefined, `${node.tag} was wrongly marked closed`);
    }
});

// ─── Page text ───────────────────────────────────────────────────────

// WebKit's `body.innerText` leaves out open shadow roots, and `wait` and
// `read_page` read the page through it: a wait for a component's text ran out
// its whole timeout, and the page's text read as if its components were empty.
function statusFixture() {
    const status = el("p", { id: "status" }, [textNode("Shadow status text")]);
    const host = attachShadow(el("status-bar"), [status]);
    const body = el("body", {}, [el("h1", {}, [textNode("Checkout")]), host, el("p", {}, [textNode("Footer")])]);
    return body;
}

test("wait for text inside an open shadow root finds it", async () => {
    const call = loadContent(statusFixture());

    const response = await call("wait", { text: "Shadow status text", timeout: 0.5 });

    assert.equal(response.error, null);
    assert.equal(response.data, 'Text found: "Shadow status text"');
});

test("wait for text matches as find does, ignoring case and line wrapping", async () => {
    const call = loadContent(el("body", {}, [el("p", {}, [textNode("Order\n      PLACED")])]));

    assert.equal((await call("wait", { text: "order placed", timeout: 0.5 })).error, null);
    const missing = await call("wait", { text: "Order shipped", timeout: 0.3 });
    assert.equal(missing.errorCode, "wait_timeout");
});

test("wait for text does not see text the page hides", async () => {
    const hidden = el("p", {}, [textNode("Saved")]);
    hidden.hidden = true;
    const call = loadContent(el("body", {}, [hidden]));

    assert.equal((await call("wait", { text: "Saved", timeout: 0.3 })).errorCode, "wait_timeout");
});

test("read_page text includes open shadow roots, where they sit on the page", async () => {
    const call = loadContent(statusFixture());

    const { data } = await call("read_page", { format: "text" });

    assert.equal(data, "Checkout\nShadow status text\nFooter");
});

test("read_page text on a page without shadow roots is the page's own innerText", async () => {
    const body = el("body", {}, [el("p", {}, [textNode("Plain")])]);
    Object.defineProperty(body, "innerText", { value: "Plain\n\nas laid out" });
    const call = loadContent(body);

    assert.equal((await call("read_page", { format: "text" })).data, "Plain\n\nas laid out");
});

// An app shell often puts its slot inside another element of its shadow root:
// `<x-app>` renders `<x-wrap><slot></slot></x-wrap>`. The wrapper hosts nothing
// itself, and its `innerText` leaves out what the slot shows.
function wrappedSlotFixture() {
    const comment = el("article", { id: "comment" }, [textNode("First comment")]);
    const main = el("main", {}, [el("h1", {}, [textNode("Post title")]), comment]);
    const wrap = el("x-wrap", {}, [el("slot", { slot: true, assigned: [main] })]);
    const app = attachShadow(el("x-app", {}, [main]), [wrap]);
    return el("body", {}, [el("a", {}, [textNode("Skip link")]), app]);
}

test("read_page text follows a slot nested in another element of the shadow root", async () => {
    const call = loadContent(wrappedSlotFixture());

    const { data } = await call("read_page", { format: "text" });

    assert.equal(data, "Skip link\nPost titleFirst comment");
});

test("read_page preserves blank lines in preformatted text beside a shadow host", async () => {
    const code = "First\n\n\n\nSecond";
    const host = attachShadow(el("x-status"), [el("span", {}, [textNode("Ready")])]);
    const call = loadContent(el("body", {}, [host, el("pre", {}, [textNode(code)])]));

    const { data } = await call("read_page", { format: "text" });

    assert.equal(data, "Ready\n" + code);
});

test("read_page ignores source indentation between empty component blocks", async () => {
    // Source indentation around empty blocks, as a templating engine leaves it.
    const gap = () => [textNode("\n  "), el("div"), textNode("\n  "), el("div"), textNode("\n")];
    const row = (name) => {
        const slot = el("slot", { slot: true, assigned: [el("p", {}, [textNode(name)])] });
        return attachShadow(el("x-row"), [el("div", {}, [...gap(), slot, ...gap()])]);
    };
    const call = loadContent(el("body", {}, [row("First"), row("Second")]));

    const { data } = await call("read_page", { format: "text" });

    assert.equal(data, "First\nSecond");
});

// ─── Drag ────────────────────────────────────────────────────────────

// A drag that nothing reacted to fails, so that a page which ignored the
// synthetic gesture is not reported as dragged. It watched the document only,
// and a list that reorders itself inside its own shadow root was reported as
// not reacting, with native input as the recovery: a second drag on an item
// that had already moved.
function listFixture({ dropChanges }) {
    const a = el("li", { id: "a" }, [textNode("a")]);
    const b = el("li", { id: "b" }, [textNode("b")]);
    const host = attachShadow(el("my-list"), [a, b]);
    const body = el("body", {}, [host]);
    b.dispatchEvent = (event) => {
        if (event.type === "drop") mutateIn(dropChanges === "shadow" ? host.shadowRoot : body);
        return true;
    };
    return body;
}

test("a drag whose drop changes only a shadow root succeeds", async () => {
    const call = loadContent(listFixture({ dropChanges: "shadow" }));

    const response = await call("drag", { fromSelector: "#a", toSelector: "#b", force: true });

    assert.equal(response.error, null);
    assert.equal(response.data, "Dragged <li> to <li>");
});

test("a drag still hears a change in the document, and lets go of every root it watched", async () => {
    const call = loadContent(listFixture({ dropChanges: "document" }));
    const before = new Set(FakeMutationObserver.all);

    const response = await call("drag", { fromSelector: "#a", toSelector: "#b", force: true });

    assert.equal(response.error, null);
    const dragObservers = [...FakeMutationObserver.all].filter((observer) => !before.has(observer));
    assert.equal(dragObservers.length, 1);
    assert.equal(dragObservers[0].targets.size, 0);
});

test("Safari's extension API resolves closed roots for snapshots, search and clicks", async () => {
    const { body, host, shadowButton } = cardFixture();
    const root = host.shadowRoot;
    host.shadowRoot = null;
    const call = loadContent(body, { dom: { openOrClosedShadowRoot: node => node === host ? root : null } });
    const { data } = await call("snapshot", {});
    const button = flatten(data).find(node => node.tag === "button");
    assert.equal(button?.text, "Submit order");
    assert.equal((await call("find", { selector: "button" })).data[0].uid, button.uid);
    assert.equal((await call("click", { uid: button.uid })).errorCode, undefined);
    assert.ok(shadowButton.clicked > 0);
    assert.equal(host.shadowRoot, null);
});

test("an unavailable closed root still reports a boundary", async () => {
    const { body, host } = cardFixture();
    host.shadowRoot = null;
    const call = loadContent(body, { dom: { openOrClosedShadowRoot() { throw Error("unavailable"); } } });
    const { data } = await call("snapshot", {});
    assert.ok(flatten(data).some(node => node.shadowClosed));
});

test("closed roots keep focused typing on the nested field and redact password values", async () => {
    const { body, host, input } = fieldFixture();
    const root = host.shadowRoot;
    host.shadowRoot = null;
    const call = loadContent(body, { dom: { openOrClosedShadowRoot: node => node === host ? root : null } });
    input.focus();
    assert.equal((await call("type_text", { text: "hello" })).errorCode, undefined);
    assert.equal(input.value, "hello");
    input.type = "password";
    input.attributes.type = "password";
    input.value = "secret-fixture";
    const { data } = await call("snapshot", {});
    assert.ok(flatten(data).some(node => node.tag === "input"));
    assert.doesNotMatch(JSON.stringify(data), /secret-fixture/);
});
