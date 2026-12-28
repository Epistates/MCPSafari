import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;

function el(tag, id) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        attributes: {},
        hidden: false,
        id: id || "",
        childNodes: [],
        textContent: "",
        getAttribute: () => null,
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        scrollIntoView() {},
        focus() {},
        dispatchEvent() { return true; },
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    return node;
}

function loadContent(body, documentOverrides = {}, runtime = {}, windowOverrides = {}, clock = Date) {
    let listener;
    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } }, ...runtime } },
        document: {
            body,
            documentElement: body,
            activeElement: null,
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            createTreeWalker(root, _show, filter) {
                const queue = [...root.childNodes];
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
        },
        Node: { ELEMENT_NODE, TEXT_NODE: 3 },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        Date: clock,
        crypto: globalThis.crypto,
        setTimeout: (fn, delay) => {
            const timer = setTimeout(fn, delay);
            if (delay === 60000) timer.unref();
            return timer;
        },
        clearTimeout,
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
            innerHeight: 800,
            ...windowOverrides,
            getComputedStyle: windowOverrides.getComputedStyle ?? (() => ({ display: "block", visibility: "visible", opacity: "1" })),
        },
    });

    return { call: (action, params) => new Promise((r) => listener({ action, params }, {}, r)) };
}

function tree(width) {
    const body = el("body");
    body.childNodes = Array.from({ length: width }, () => el("button"));
    return body;
}

test("snapshot stops at maxNodes and marks where it cut", async () => {
    const { call } = loadContent(tree(10));

    const { data } = await call("snapshot", { maxNodes: 4 });

    assert.equal(data.truncated, true, "the root says the tree is incomplete");
    assert.equal(data.childrenTruncated, true, "and the parent whose children were dropped says so");
    assert.equal(data.children.length, 3, "root plus three children fills a budget of four");
});

test("a tree inside the budget is not marked", async () => {
    const { call } = loadContent(tree(3));

    const { data } = await call("snapshot", { maxNodes: 100 });

    assert.equal(data.truncated, undefined);
    assert.equal(data.childrenTruncated, undefined);
    assert.equal(data.children.length, 3);
});

/** `levels` nested divs under body, the deepest holding a button. */
function chain(levels) {
    const button = el("button");
    button.childNodes = [{ nodeType: 3, textContent: "Deep button" }];
    button.textContent = "Deep button";
    let top = button;
    for (let level = 0; level < levels; level += 1) {
        const div = el("div");
        div.childNodes = [top];
        div.textContent = top.textContent;
        top = div;
    }
    const body = el("body");
    body.childNodes = [top];
    return body;
}

const nodeAtDepth = (tree, depth) => {
    let node = tree;
    for (let level = 0; level < depth; level += 1) node = node.children[0];
    return node;
};

// The snapshot stops 30 levels down, to spare the call stack. It used to stop
// there silently: nothing was marked, and the node at the limit reported its
// whole subtree's text as its own, so a button below it read as a plain div.
test("a tree cut at the depth limit is marked where it was cut", async () => {
    const { call } = loadContent(chain(40));

    const { data } = await call("snapshot", {});
    const cut = nodeAtDepth(data, 30);

    assert.equal(data.truncated, true, "the root says the tree is incomplete");
    assert.equal(cut.childrenTruncated, true, "and the node at the limit says it has more");
    assert.equal(cut.children, undefined);
    assert.equal(cut.text, undefined, "its descendants' text is not reported as its own");
});

test("a tree that ends at the depth limit is not marked", async () => {
    const { call } = loadContent(chain(29));

    const { data } = await call("snapshot", {});
    const button = nodeAtDepth(data, 30);

    assert.equal(button.tag, "button");
    assert.equal(button.text, "Deep button");
    assert.equal(data.truncated, undefined);
    assert.equal(button.childrenTruncated, undefined);
});

test("read_page text is capped and reports the full size", async () => {
    const body = el("body");
    body.innerText = "x".repeat(500);
    const { call } = loadContent(body);

    const { data } = await call("read_page", { format: "text", maxChars: 100 });

    assert.equal(data.slice(0, 100), "x".repeat(100));
    assert.match(data, /truncated: 500 characters total, 100 returned/);
    assert.match(data, /find or snapshot/, "and points at a way to get less");
});

test("read_page text under the cap comes back whole", async () => {
    const body = el("body");
    body.innerText = "short page";
    const { call } = loadContent(body);

    const { data } = await call("read_page", { format: "text", maxChars: 100 });

    assert.equal(data, "short page");
});

test("text and html scope reads to one element across shadow roots before clipping", async () => {
    const body = Object.assign(el("body"), { innerText: "navigation", outerHTML: "<body>navigation</body>" });
    const host = el("comment-thread");
    const article = Object.assign(el("article"), {
        innerText: "comment".repeat(100), outerHTML: "<article>comment</article>", getClientRects: () => [{}],
    });
    host.shadowRoot = { host, querySelectorAll: (query) => query === "article" ? [article] : [] };
    let duplicate = false;
    const { call } = loadContent(body, {
        querySelectorAll: (query) => query === "*" ? [host] : duplicate && query === "article" ? [body] : [],
    });
    const read = (params) => call("read_page", { selector: "article", ...params });
    assert.equal((await read({})).data, article.innerText);
    for (const format of ["text", "html"]) {
        const expected = format === "text" ? article.innerText : article.outerHTML;
        assert.equal((await read({ format })).data, expected);
        const clipped = (await read({ format, maxChars: 5 })).data;
        assert.ok(clipped.startsWith(expected.slice(0, 5)));
        assert.ok(clipped.includes("[truncated: " + expected.length));
        assert.equal((await read({ format, selector: "#missing" })).errorCode, "target_not_found");
        duplicate = true;
        assert.equal((await read({ format })).errorCode, "ambiguous_target");
        duplicate = false;
    }
});

test("text_page resumes exactly at Unicode boundaries and can start at a literal", async () => {
    const body = el("body");
    body.innerText = "intro ***😀12345";
    const { call } = loadContent(body);
    const read = (extra) => call("read_page", { format: "text_page", maxChars: 4, ...extra });
    const first = (await read({ startAt: "***" })).data;
    assert.equal(first.offset, 6);
    assert.equal(first.total, body.innerText.length);
    assert.equal(first.text, "***");
    assert.match(first.nextCursor, /^text-[0-9a-f]{32}$/);
    const second = (await read({ cursor: first.nextCursor })).data;
    assert.equal(second.offset, 9);
    assert.equal(second.text, "😀12");
    const last = (await read({ cursor: second.nextCursor })).data;
    assert.equal(last.text, "345");
    assert.equal(last.nextCursor, null);
    assert.equal((await read({ cursor: second.nextCursor })).errorCode, "target_changed");
    assert.equal((await read({ startAt: "missing" })).errorCode, "target_not_found");
    assert.equal((await read({ maxChars: 1 })).errorCode, "invalid_input");
    assert.equal((await read({ startAt: "intro", cursor: first.nextCursor })).errorCode, "invalid_input");
});

test("text_page rejects changed content, navigation, wrong frame and replaced containers", async () => {
    const body = el("body");
    body.innerText = "unrelated";
    const article = Object.assign(el("article"), { innerText: "abcdef", getClientRects: () => [{}] });
    let matches = [article];
    const doc = { querySelectorAll: (query) => query === "article" ? matches : [] };
    const hide = [];
    const { call } = loadContent(body, doc, {}, { addEventListener: (name, handler) => {
        if (name === "pagehide") hide.push(handler);
    } });
    const params = { format: "text_page", selector: "article", maxChars: 3 };
    const read = (cursor) => call("read_page", { ...params, cursor });
    const first = (await read()).data;
    assert.equal(first.text, "abc");
    const other = loadContent(body, doc);
    assert.equal((await other.call("read_page", { ...params, cursor: first.nextCursor })).errorCode, "target_changed");
    assert.equal((await call("read_page", { format: "text_page", cursor: first.nextCursor })).errorCode, "target_changed");
    body.innerText = "ticker changed";
    assert.equal((await read(first.nextCursor)).data.text, "def");
    const beforeEdit = (await read()).data.nextCursor;
    article.innerText = "abcXYZ";
    assert.equal((await read(beforeEdit)).errorCode, "target_changed");
    const beforeReplace = (await read()).data.nextCursor;
    matches = [{ ...article }];
    assert.equal((await read(beforeReplace)).errorCode, "target_changed");
    const beforeHide = (await read()).data.nextCursor;
    for (const handler of hide) handler();
    assert.equal((await read(beforeHide)).errorCode, "target_changed");
    matches.push(article);
    assert.equal((await read()).errorCode, "ambiguous_target");
    matches = [];
    assert.equal((await read()).errorCode, "target_not_found");
});

test("text_page rejects an expired cursor even if Safari delayed the cleanup timer", async () => {
    const body = el("body");
    body.innerText = "abcdef";
    let now = 0;
    const { call } = loadContent(body, {}, {}, {}, { now: () => now });
    const params = { format: "text_page", maxChars: 2 };
    const first = (await call("read_page", params)).data;
    now = 60000;
    const expired = await call("read_page", { ...params, cursor: first.nextCursor });
    assert.equal(expired.errorCode, "target_changed");
    assert.equal(expired.data, null);
});

test("text_page bounds the baseline and the default page size", async () => {
    const body = el("body");
    body.innerText = "a".repeat(4001);
    const { call } = loadContent(body);
    const first = (await call("read_page", { format: "text_page" })).data;
    assert.equal(first.text.length, 4000);
    assert.equal((await call("read_page", { format: "text_page", cursor: first.nextCursor })).data.text, "a");
    body.innerText = "x".repeat(4000001);
    assert.equal((await call("read_page", { format: "text_page" })).errorCode, "invalid_input");
});

test("get_page_text is bounded like read_page text", async () => {
    const body = el("body");
    body.innerText = "x".repeat(250000);
    const { call } = loadContent(body);

    const byDefault = (await call("get_page_text", {})).data;
    const asked = (await call("get_page_text", { maxChars: 100 })).data;
    const raised = (await call("get_page_text", { maxChars: 5000000 })).data;

    assert.equal(byDefault.slice(0, 100000), "x".repeat(100000));
    assert.match(byDefault, /truncated: 250000 characters total, 100000 returned/);
    assert.match(asked, /truncated: 250000 characters total, 100 returned/);
    assert.equal(raised, "x".repeat(250000), "a raised limit that the page fits inside returns it whole");
    body.innerText = "x".repeat(1500000);
    const huge = (await call("get_page_text", { maxChars: 5000000 })).data;
    assert.match(huge, /1500000 characters total, 1000000 returned/);
});

test("get_page_text under the cap comes back whole", async () => {
    const body = el("body");
    body.innerText = "short page";
    const { call } = loadContent(body);

    assert.equal((await call("get_page_text", {})).data, "short page");
});

// ─── Strings a node carries ──────────────────────────────────────────

const MEGABYTE = "x".repeat(1024 * 1024);

// An element whose attributes and properties come from the page, which is the
// only place the strings in a snapshot can come from.
function pageEl(tag, { attributes = {}, ...props } = {}) {
    const node = el(tag);
    node.getAttribute = (name) => (name in attributes ? attributes[name] : null);
    // Its text sits in a text node, as a page's does, which is where the
    // snapshot reads a node's own text from.
    if (typeof props.textContent === "string") node.childNodes = [{ nodeType: 3, textContent: props.textContent }];
    return Object.assign(node, props);
}

test("every string a snapshot node carries is capped", async () => {
    const field = pageEl("input", { value: MEGABYTE, attributes: { "aria-label": MEGABYTE } });
    const link = pageEl("a", { href: `https://example.test/${MEGABYTE}`, textContent: MEGABYTE });
    const frame = pageEl("iframe", { src: `https://example.test/${MEGABYTE}` });
    const labelled = pageEl("div", { attributes: { "aria-labelledby": "big" } });
    const body = el("body");
    body.childNodes = [field, link, frame, labelled];
    const { call } = loadContent(body, { getElementById: () => ({ textContent: MEGABYTE }) });

    const { data } = await call("snapshot", {});

    const [input, anchor, iframe, byReference] = data.children;
    assert.equal(input.value.length, 500);
    assert.equal(input.name.length, 500);
    assert.equal(anchor.href.length, 2048);
    assert.equal(anchor.text.length, 500);
    assert.equal(iframe.frameSrc.length, 2048);
    assert.equal(byReference.name.length, 500);
    assert.ok(JSON.stringify(data).length < 10000);
});

test("a snapshot marks each iframe with the id Safari lists its frame under", async () => {
    const ids = new Map();
    const frames = [pageEl("iframe", { src: "" }), pageEl("iframe", { src: "" }), pageEl("iframe", { src: "" })];
    ids.set(frames[0], 7).set(frames[1], 4);
    const body = el("body");
    body.childNodes = frames;
    const getFrameId = (element) => {
        if (!ids.has(element)) throw new Error("Invalid target");
        return ids.get(element);
    };
    const { call } = loadContent(body, {}, { getFrameId });

    const { data } = await call("snapshot", {});

    assert.deepEqual(Array.from(data.children, (node) => node.frameId), [7, 4, undefined]);
});

test("find caps the strings it describes", async () => {
    const big = pageEl("button", { id: MEGABYTE, attributes: { "aria-label": MEGABYTE }, className: MEGABYTE });
    big.textContent = MEGABYTE;
    big.childNodes = [{ nodeType: 3, textContent: MEGABYTE }];
    const body = el("body");
    body.childNodes = [big];
    const { call } = loadContent(body, { querySelectorAll: () => [big] });

    const { data } = await call("find", { selector: "button" });

    assert.equal(data[0].id.length, 500);
    assert.equal(data[0].name.length, 500);
    assert.equal(data[0].text.length, 100);
    assert.equal(data[0].className.length, 100);
});

test("a snapshot stops at its character budget and says so", async () => {
    // Each link carries about 3,000 characters, so a thousand of them are three
    // million: well past the budget but nowhere near the node limit.
    const body = el("body");
    body.childNodes = Array.from({ length: 1000 }, () => pageEl("a", {
        href: `https://example.test/${MEGABYTE}`,
        textContent: "y".repeat(500),
        attributes: { "aria-label": MEGABYTE },
    }));
    const { call } = loadContent(body);

    const { data } = await call("snapshot", { maxNodes: 5000 });

    assert.equal(data.truncated, true);
    assert.equal(data.childrenTruncated, true);
    assert.ok(data.children.length > 100 && data.children.length < 1000, `kept ${data.children.length}`);
    // The budget counts the strings, not the keys around them.
    assert.ok(JSON.stringify(data).length < 2200000, "stopped near the budget, not at the end");
});

// A page's frames share one budget. The background asks each frame after the
// first with what the ones before it left, and needs to hear what is left.
test("a snapshot reports what it left of its budget", async () => {
    const { call } = loadContent(tree(3));

    const { data } = await call("snapshot", { maxNodes: 10 });

    assert.deepEqual({ ...data.budgetLeft }, { nodes: 6, chars: 1999960 });
});

test("a snapshot asked with what earlier frames left stops there", async () => {
    const body = el("body");
    body.childNodes = Array.from({ length: 50 }, () => pageEl("a", { textContent: "y".repeat(500) }));
    const { call } = loadContent(body);

    const { data } = await call("snapshot", { charsLeft: 1200 });

    assert.equal(data.truncated, true);
    assert.equal(data.children.length, 3, "500 characters a link: the third goes over and stops it");
    assert.ok(data.budgetLeft.chars <= 0);
});

test("a snapshot well inside the character budget is not cut by it", async () => {
    const body = el("body");
    body.childNodes = Array.from({ length: 1500 }, () => pageEl("a", {
        href: "https://example.test/some/path?with=query",
        textContent: "z".repeat(200),
    }));
    const { call } = loadContent(body);

    const { data } = await call("snapshot", {});

    assert.equal(data.truncated, undefined);
    assert.equal(data.children.length, 1500);
});

test("document identity survives snapshots but never crosses reloads", async () => {
    const body = el("body");
    body.getAttribute = (name) => name === "role" ? "x".repeat(700) : null;
    const first = loadContent(body);
    const a = (await first.call("snapshot", {})).data;
    const b = (await first.call("snapshot", {})).data;
    assert.equal(a.uid, b.uid);
    assert.ok(a.role.length <= 501);
    assert.ok(a.budgetLeft.chars <= 2000000 - a.role.length);
    const second = loadContent(el("body"));
    assert.notEqual((await second.call("snapshot", {})).data.uid, a.uid);
    assert.equal((await second.call("click", { uid: a.uid, selector: "body" })).errorCode, "stale_uid");
});

test("recycled UID targets and redirected frame reads fail before acting", async () => {
    const body = el("body");
    const { call } = loadContent(body);
    const { data } = await call("snapshot", {});
    assert.equal((await call("click", { uid: data.uid, expectRole: "button" })).errorCode, "target_changed");
    assert.equal((await call("snapshot", { permittedOrigins: ["https://trusted.example"] })).errorCode, "policy_denied");
});

test("form inspection bounds the control list and omits entered values", async () => {
    const controls = Array.from({ length: 203 }, () => Object.assign(el("input"), {
        type: "password", value: "secret-fixture", required: true, matches: () => false,
    }));
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s.startsWith("input") ? controls : [] });
    const { data } = await call("read_page", { format: "forms" });
    assert.equal(data.items.length, 200);
    assert.equal(data.truncated, true);
    assert.equal(data.items[0].required, true);
    assert.match(data.items[0].uid, /^f0e\d+$/);
    assert.ok(!JSON.stringify(data).includes("secret-fixture"));
    assert.equal((await call("read_page", { format: "forms", maxChars: 5 })).data.items.length, 0);
});

test("style inspection requires an unambiguous target", async () => {
    const body = tree(2);
    const { call } = loadContent(body, { querySelectorAll: (s) => s === "button" ? body.children : s === "#a" ? [body.children[0]] : [] });
    const inspect = (selector) => call("read_page", { format: "style", selector });
    assert.equal((await inspect("button")).errorCode, "ambiguous_target");
    assert.equal((await inspect("#absent")).errorCode, "target_not_found");
    const { data } = await inspect("#a");
    assert.equal(data.rect.width, 10);
    assert.equal(data.style.display, "block");
    assert.ok(!("content" in data.style));
});

test("viewport and load diagnostics return measured values without resource names", async () => {
    const { call } = loadContent(tree(0), { readyState: "loading" }, {}, {
        innerWidth: 320, visualViewport: { width: 160, height: 400, scale: 2 },
        performance: { getEntriesByType: () => [{ name: "secret-fixture", domInteractive: 21, loadEventEnd: 0 }] },
    });
    const viewport = (await call("read_page", { format: "viewport" })).data;
    assert.equal(viewport.width, 320);
    assert.equal(viewport.visual.scale, 2);
    const { data } = await call("read_page", { format: "performance" });
    assert.equal(data.navigation.domInteractive, 21);
    assert.equal(data.navigation.loadEventEnd, 0);
    assert.equal(data.resourcesRecorded, 1);
    assert.ok(!JSON.stringify(data).includes("secret-fixture"));
});

test("compact forms include editor mode, maxLength and ARIA state without field text", async () => {
    const controls = [
        Object.assign(el("div"), { isContentEditable: true, contentEditable: "plaintext-only" }),
        Object.assign(el("input"), { maxLength: 12, type: "text", value: "private-fixture" }),
    ];
    for (const control of controls) {
        control.matches = () => false;
        control.getAttribute = (name) => name === "aria-readonly" ? "true" : null;
    }
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s.includes("[contenteditable]") ? controls : [] });
    const { data } = await call("read_page", { format: "forms" });
    assert.equal(data.items[0].editor, "plaintext");
    assert.equal(data.items[0].readOnly, true);
    assert.equal(data.items[1].maxLength, 12);
    assert.ok(!JSON.stringify(data).includes("private-fixture"));
});

test("inactive guard rechecks visibility and document focus immediately before dispatch", async () => {
    for (const [visibilityState, focused] of [["visible", false], ["hidden", true], ["hidden", false]]) {
        const { call } = loadContent(tree(0), { visibilityState, hasFocus: () => focused });
        const reply = await call("snapshot", { requireHidden: true });
        assert.equal(reply.errorCode, focused || visibilityState === "visible" ? "background_unavailable" : undefined);
    }
});

test("image inventory omits inline data and limits returned entries", async () => {
    const images = Array.from({ length: 201 }, () => Object.assign(el("img"), {
        src: "data:image/png;base64,private-fixture", alt: "example", naturalWidth: 12, naturalHeight: 8,
    }));
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s === "img" ? images : [] });
    const { data } = await call("read_page", { format: "images" });
    assert.equal(data.truncated, true);
    assert.equal(data.items.length, 200);
    assert.equal(data.items[0].src, null);
    assert.equal(data.items[0].width, 12);
    assert.equal((await call("read_page", { format: "images", maxChars: 10 })).data.items.length, 0);
});

test("CSS samples stop at the budget, skip unavailable sheets and keep selectors private", async () => {
    const styleSheets = [{ get cssRules() { throw new Error("blocked"); } },
        { cssRules: [{ selectorText: ".private" }, {}, { selectorText: "div" }] }];
    const { call } = loadContent(tree(0), { styleSheets, querySelector: (s) => s === ".private" ? {} : null });
    const { data } = await call("read_page", { format: "css", maxNodes: 2 });
    const { sheets, ...overall } = data;
    assert.deepEqual(overall, { scanned: 2, matched: 1, inaccessible: 1, skipped: 1, truncated: true });
    assert.deepEqual({ ...sheets[0] }, { index: 1, rules: 3, scanned: 2, matched: 1, skipped: 1, matchPercent: 100 });
    assert.equal((await call("read_page", { format: "pwa" })).data.manifest, false);
});

test("images report viewport intersection independently from rendered dimensions", async () => {
    const images = [0, 900].map((y) => Object.assign(el("img"), {
        src: "https://fixture.example/test.png", loading: "lazy",
        getBoundingClientRect: () => ({ x: 2, y, width: 100, height: 50 }),
    }));
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s === "img" ? images : [] }, {}, { innerWidth: 300 });
    const { data } = await call("read_page", { format: "images" });
    assert.equal(data.items[0].inViewport, true);
    assert.equal(data.items[1].inViewport, false);
    assert.equal(data.items[1].visible, true);
    assert.equal(data.items[0].loading, "lazy");
    assert.equal((await call("read_page", { format: "images", maxNodes: 1 })).data.items.length, 1);
});

test("link relationship and table headers stay associated with the right row", async () => {
    const tables = [{}, {}];
    const rows = [0,0,1].map((i, index) => Object.assign(el("tr"), {
        closest: () => tables[i],
        cells: [Object.assign(el(index === 1 ? "td" : "th"), { rowSpan: 1, colSpan: 2 })],
    }));
    const anchor = Object.assign(el("a"), { href: "https://elsewhere.example",
        origin: "https://elsewhere.example", protocol: "https:", relList: { contains: (s) => s === "nofollow" } });
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s === "tr" ? rows : s === "a[href]" ? [anchor] : [] },
        {}, { origin: "https://fixture.example" });
    const tablesReport = await call("read_page", { format: "tables" });
    const data = JSON.parse(JSON.stringify(tablesReport)).data;
    assert.deepEqual(data.rows.map((r) => r.table), [0,0,1]);
    assert.deepEqual(data.rows[0].headerCells, [0]);
    assert.deepEqual(data.rows[1].headerCells, []);
    assert.deepEqual(data.rows[2].spans, [[1,2]]);
    const links = await call("read_page", { format: "links" });
    assert.equal(links.data.items[0].external, true);
    assert.equal(links.data.items[0].nofollow, true);
});

test("metadata and viewport hints use only recognized elements", async () => {
    const { call } = loadContent(tree(0), { querySelector: (s) => {
        if (s === 'meta[name="viewport"]') return { getAttribute: () => "width=device-width, maximum-scale=1" };
        if (s === 'meta[property="og:title"]') return { getAttribute: () => "Preview" };
        return null;
    } });
    const viewport = (await call("read_page", { format: "viewport" })).data;
    assert.ok(viewport.deviceWidth && viewport.restrictsZoom);
    assert.ok(viewport.issues.some((item) => item.code === "limited_zoom"));
    const meta = (await call("read_page", { format: "metadata" })).data;
    assert.equal(meta.openGraph.title, "Preview");
    assert.equal(meta.structuredDataPresent, false);
});

test("buffered performance samples omit attribution and release both observers", async () => {
    let closed = 0;
    class Observer {
        static supportedEntryTypes = ["layout-shift", "largest-contentful-paint"];
        constructor(report) { this.report = report; }
        observe({ type, buffered }) {
            assert.ok(buffered);
            const entries = type === "layout-shift" ? [
                { startTime: 0, value: 0.1 }, { startTime: 100, value: 0.3, hadRecentInput: true },
                { startTime: 500, value: 0.1 }, { startTime: 1500, value: 0.15 },
            ] : [{ startTime: 50 }, { startTime: 90, url: "private-url" }];
            queueMicrotask(() => this.report({ getEntries: () => entries }));
        }
        disconnect() { closed++; }
    }
    const { call } = loadContent(tree(0), {}, {}, { PerformanceObserver: Observer });
    const { data } = await call("read_page", { format: "performance" });
    assert.equal(data.buffered.largestContentfulPaint, 90);
    assert.equal(data.buffered.layoutShiftWindow, 0.2);
    assert.equal(closed, 2);
    assert.doesNotMatch(JSON.stringify(data), /private-url/);
});

test("inspection details respect control privacy, result limits and requested CSS properties", async () => {
    const controls = ["text", "password", "file", "hidden"].map((type, index) =>
        Object.assign(el("input", "test" + index), {
            type, value: index ? "private-value" : "hello", matches: () => false, form: null,
            getAttribute: (key) => key === "name" ? "choice" : null,
        }));
    const { call } = loadContent(tree(0), { querySelectorAll: (s) =>
        s.startsWith("input") ? controls : s === "#one" ? [controls[0]] : [] }, {}, { innerWidth: 100 });
    const query = (args) => call("find", { selector: "input", ...args });
    assert.equal((await query({ limit: 1 })).data.length, 1);
    const { data } = await query({ details: true });
    assert.equal(data[0].attributes.name, "choice");
    assert.equal(data[0].value, "hello");
    assert.equal(data[0].inViewport, true);
    assert.ok(!JSON.stringify(data).includes("private-value"));
    const style = await call("read_page", { format: "style", selector: "#one", properties: ["display"] });
    assert.deepEqual({ ...style.data.style }, { display: "block" });
    assert.equal((await call("read_page", { format: "style", selector: "#one", properties: ["--x"] })).errorCode, "invalid_input");
    const listing = (await call("read_page", { format: "forms" })).data;
    assert.equal(listing.items[0].selector, 'input[name="choice"]');
    assert.ok(!JSON.stringify(listing).includes("hello"));
});

test("grouping forms exposes UID and submit controls without exporting field contents", async () => {
    const form = el("form");
    const controls = ["text", "submit"].map((type) => Object.assign(el("input"), {
        type, form, value: "private-user", matches: () => false, getAttribute: (key) =>
            key === "aria-label" ? "Label" : null,
    }));
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s.startsWith("input") ? controls : [] });
    const { data } = await call("read_page", { format: "forms" });
    assert.match(data.items[0].formUid, /^f0e/);
    assert.equal(data.items[0].label, "Label");
    assert.equal(data.items[0].formUid, data.items[1].formUid);
    assert.equal(data.items[1].submit, true);
    assert.doesNotMatch(JSON.stringify(data), /private-user/);
});

test("metadata bounds JSON-LD and page analysis aggregates without reading hidden fields", async () => {
    const scripts = ['{"name":"useful","secret":"private"}', '{', 'x'.repeat(20000)].map((textContent) => ({ textContent }));
    const icons = new Set(['link[rel~="apple-touch-icon"][sizes~="180x180"][href]', 'link[rel~="manifest"][href]']);
    const { call } = loadContent(tree(0), {
        title: "Test",
        querySelector: (s) => icons.has(s) ? {} : s.includes("ld+json") ? scripts[0] : null,
        querySelectorAll: (s) => s.includes("ld+json") ? scripts : s.includes("h1,") ? [el("form"), el("img"), el("h1")] : [],
    });
    const read = async (format, details) => (await call("read_page", { format, details })).data;
    assert.equal((await read("metadata")).jsonLd, undefined);
    const meta = await read("metadata", true);
    assert.equal(meta.skippedJsonLd, 2);
    assert.deepEqual({ ...meta.jsonLd[0] }, { name: "useful" });
    const analysis = await read("analysis");
    assert.equal(analysis.forms, 1);
    assert.equal(analysis.metadata.title, "Test");
    assert.equal(analysis.images.missingAlt, 1);
    assert.equal(analysis.headings[0].level, 1);
    const pwa = await read("pwa");
    assert.ok(pwa.manifest && pwa.icon180);
    assert.ok(pwa.issues.some((issue) => issue.code === "secureContext"));
});

test("CSS coverage locates unmatched nested rules without disclosing style contents", async () => {
    const styleSheets = [{ cssRules: [{ cssRules: [{ selectorText: ".private" }, { selectorText: ".present" }] }] }];
    const { call } = loadContent(tree(0), { styleSheets, querySelector: (s) => s === ".present" ? {} : null });
    const { data } = await call("read_page", { format: "css", details: true });
    assert.equal(data.sheets[0].matchPercent, 50);
    assert.equal(JSON.stringify(data.sheets[0].unmatched), "[[0,0]]");
    assert.doesNotMatch(JSON.stringify(data), /private/);
});

test("heap reporting uses browser-exposed numbers only", async () => {
    const { call } = loadContent(tree(0), {}, {}, {
        performance: { getEntriesByType: () => [], memory: { usedJSHeapSize: 50, totalJSHeapSize: 80, jsHeapSizeLimit: 120, secret: "private" } },
    });
    const { data } = await call("read_page", { format: "performance" });
    assert.deepEqual({ ...data.heap }, { usedBytes: 50, allocatedBytes: 80, limitBytes: 120 });
});

test("full style mode omits generated content, custom variables and URL values", async () => {
    const raw = { color: "red", content: "secret", "--private": "secret", "background-image": "url(https://secret)" };
    const style = Object.assign(Object.keys(raw), { getPropertyValue: (key) => raw[key] });
    const { call } = loadContent(tree(0), { querySelectorAll: (s) => s === "button" ? [el("button")] : [] }, {}, {
        getComputedStyle: () => style,
    });
    const read = async (maxChars) => (await call("read_page", { format: "style", selector: "button", details: true, maxChars })).data;
    const report = await read(1000);
    assert.equal(report.style["background-image"], null);
    assert.equal(report.style.color, "red");
    assert.doesNotMatch(JSON.stringify(report), /secret|content|private/);
    assert.equal((await read(5)).truncated, true);
});
