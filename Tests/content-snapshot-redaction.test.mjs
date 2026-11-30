import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const REDACTED = "[redacted]";

function textNode(value) {
    return { nodeType: TEXT_NODE, textContent: value };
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

// Tag selectors and `*` are all the content script's root discovery asks for.
function addQueries(node) {
    node.querySelectorAll = (selector) =>
        descendants(node).filter((el) => selector === "*" || el.tagName.toLowerCase() === selector);
    node.querySelector = (selector) => node.querySelectorAll(selector)[0] || null;
    return node;
}

function el(tag, { id = "", attributes = {}, props = {} } = {}, children = []) {
    const node = {
        nodeType: ELEMENT_NODE,
        tagName: tag.toUpperCase(),
        hidden: false,
        id,
        attributes,
        childNodes: children,
        shadowRoot: null,
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
        },
        getBoundingClientRect: () => ({ x: 0, y: 0, left: 0, top: 0, width: 10, height: 10 }),
        // Enough for `type_text` and `click` to reach a field: nothing covers it.
        scrollIntoView() {},
        focus() {},
        dispatchEvent: () => true,
        closest: () => null,
        contains: (other) => other === node,
        getRootNode: () => ({ elementFromPoint: () => node, querySelector: () => null }),
        ...props,
    };
    Object.defineProperty(node, "children", {
        get: () => node.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    Object.defineProperty(node, "textContent", {
        get: () => node.childNodes.map((c) => c.textContent ?? "").join(""),
    });
    return addQueries(node);
}

function field(tag, { type = "text", value = "s3cret", id = "", attributes = {} } = {}, children = []) {
    return el(tag, { id, attributes, props: { type, value } }, children);
}

function attachShadow(host, children) {
    const root = { nodeType: 11, childNodes: children };
    Object.defineProperty(root, "children", {
        get: () => root.childNodes.filter((c) => c.nodeType === ELEMENT_NODE),
    });
    host.shadowRoot = addQueries(root);
    return host;
}

function loadContent(body) {
    let listener;
    const observers = [];
    class FakeMutationObserver {
        constructor(callback) {
            this.callback = callback;
            this.observed = [];
            observers.push(this);
        }
        observe(root, options) { this.observed.push({ root, options }); }
        disconnect() {}
    }
    const document = {
        body,
        documentElement: body,
        activeElement: null,
        getElementById: () => null,
        querySelectorAll: (selector) =>
            descendants(body).concat([body]).filter((e) => selector === "*" || e.tagName.toLowerCase() === selector),
    };
    document.querySelector = (selector) => document.querySelectorAll(selector)[0] || null;

    class FakeEvent {
        constructor(type, options = {}) {
            this.type = type;
            Object.assign(this, options);
        }
    }

    vm.runInNewContext(source, {
        browser: { runtime: { onMessage: { addListener: (fn) => { listener = fn; } } } },
        document,
        Event: FakeEvent,
        KeyboardEvent: FakeEvent,
        MouseEvent: FakeEvent,
        PointerEvent: FakeEvent,
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        MutationObserver: FakeMutationObserver,
        Node: { ELEMENT_NODE, TEXT_NODE },
        NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
        WeakRef,
        setTimeout,
        clearTimeout,
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
            innerWidth: 1200,
            innerHeight: 800,
            getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        },
    });

    const call = (action, params) => new Promise((resolve) => listener({ action, params }, {}, resolve));
    call.observers = observers;
    return call;
}

async function snapshotValues(...fields) {
    const call = loadContent(el("body", {}, fields));
    const { data, error } = await call("snapshot", {});
    assert.equal(error, null);
    return data.children.map((child) => child.value);
}

// Every token the browser vocabulary uses for a secret. Pinning all eight
// matters because a typo in one is invisible until that field type is filled.
for (const token of [
    "current-password", "new-password", "one-time-code",
    "cc-number", "cc-csc", "cc-exp", "cc-exp-month", "cc-exp-year",
]) {
    test(`autocomplete="${token}" is redacted`, async () => {
        const [value] = await snapshotValues(field("input", { attributes: { autocomplete: token } }));
        assert.equal(value, REDACTED);
    });
}

test("a sensitive token among section and hint tokens is still found", async () => {
    const [value] = await snapshotValues(field("input", { attributes: { autocomplete: "section-x cc-csc" } }));
    assert.equal(value, REDACTED);
});

test("an upper-case type=PASSWORD is redacted", async () => {
    const [value] = await snapshotValues(field("input", { type: "PASSWORD" }));
    assert.equal(value, REDACTED);
});

test("a password input inside a shadow root is redacted", async () => {
    const host = attachShadow(el("login-form"), [field("input", { type: "password" })]);
    const call = loadContent(el("body", {}, [host]));

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].children[0].value, REDACTED);
});

test("a textarea marked sensitive is redacted and does not leak through its default text", async () => {
    const secret = field("textarea", { value: "recovery words", attributes: { name: "recovery_secret" } }, [
        textNode("recovery words"),
    ]);
    const call = loadContent(el("body", {}, [secret]));

    const { data } = await call("snapshot", {});
    const node = data.children[0];

    assert.equal(node.value, REDACTED);
    assert.equal(node.text, undefined);
});

// find and click describe the element they reached from the page, so they are
// the other place a sensitive textarea's default text could come back.
test("find and click withhold a sensitive textarea's text as the snapshot does", async () => {
    const secret = () => field("textarea", { value: "recovery words", attributes: { name: "recovery_secret" } }, [
        textNode("recovery words"),
    ]);

    for (const params of [{ selector: "textarea" }, { role: "textbox" }]) {
        const { data } = await loadContent(el("body", {}, [secret()]))("find", params);
        assert.equal(data.length, 1);
        assert.equal(data[0].text, undefined, JSON.stringify(params));
    }
    const { data: clicked, error } = await loadContent(el("body", {}, [secret()]))("click", { selector: "textarea" });
    assert.equal(error, null);
    assert.equal(clicked, "Clicked <textarea>");
});

test("find and click still report an ordinary textarea's text", async () => {
    const plain = () => field("textarea", { value: "Dear team", attributes: { name: "message" } }, [textNode("Dear team")]);

    const { data } = await loadContent(el("body", {}, [plain()]))("find", { selector: "textarea" });
    const { data: clicked } = await loadContent(el("body", {}, [plain()]))("click", { selector: "textarea" });

    assert.equal(data[0].text, "Dear team");
    assert.equal(clicked, 'Clicked <textarea>: "Dear team"');
});

// The text is already in the call's arguments. A second copy in the result is
// one more place a secret can be kept, and goes back to the model even when
// something between it and the server put the secret into the arguments.
test("type_text reports how much it typed, not what", async () => {
    const pw = field("input", { type: "password", value: "" });
    const call = loadContent(el("body", {}, [pw]));

    const { data, error } = await call("type_text", { selector: "input", text: "hunter2🔑", submitKey: "Enter" });

    assert.equal(error, null);
    assert.equal(pw.value, "hunter2🔑");
    assert.ok(!data.includes("hunter2"), data);
    // What native typing reports, counting the key as one character.
    assert.equal(data, "Typed 8 character(s) into <input> then pressed Enter");
});

test("an ordinary textarea keeps its value", async () => {
    const [value] = await snapshotValues(field("textarea", { value: "Dear team", attributes: { name: "message" } }));
    assert.equal(value, "Dear team");
});

// The name, id, label and input mode are only hints, so the table is as much
// about what must stay readable as about what must not.
const SECRET_HINTS = [
    { attributes: { name: "password_confirm" } },
    { attributes: { name: "userPwd" } },
    { attributes: { name: "newPassword" } },
    { id: "otpCode" },
    { id: "login-pin" },
    { attributes: { "aria-label": "Enter your PIN" } },
    { attributes: { name: "CVV" } },
    { attributes: { name: "card_cvc" } },
    { attributes: { name: "ssn" } },
    { attributes: { name: "api_secret" } },
    { attributes: { name: "authToken" } },
    { attributes: { name: "2fa_code" } },
    { attributes: { name: "one-time-passcode" } },
    { attributes: { name: "OTPCode" } },
    { attributes: { inputmode: "one-time-code" } },
    { attributes: { autocomplete: "off", name: "pass" } },
    // Card, key and national id names, in the spellings forms use for them.
    { attributes: { name: "card_number" } },
    { attributes: { name: "cardNumber" } },
    { attributes: { name: "ccnum" } },
    { id: "credit-card" },
    { attributes: { name: "api_key" } },
    { attributes: { name: "apiKey" } },
    { attributes: { name: "x-api-key" } },
    { attributes: { name: "private_key" } },
    { attributes: { name: "IBAN" } },
    { attributes: { name: "social_security_number" } },
    // The words the page shows, when the markup says nothing useful.
    { attributes: { name: "field7", placeholder: "Card number" } },
    { attributes: { name: "field7", placeholder: "Your API key" } },
    { attributes: { name: "field7", title: "Enter your IBAN" } },
];

for (const hint of SECRET_HINTS) {
    test(`a field hinted ${JSON.stringify(hint)} is redacted`, async () => {
        const [value] = await snapshotValues(field("input", hint));
        assert.equal(value, REDACTED);
    });
}

test("names that merely resemble a secret stay readable", async () => {
    const values = await snapshotValues(
        field("input", { value: "a", attributes: { name: "shipping_address" } }),
        field("input", { value: "b", attributes: { name: "passenger" } }),
        field("input", { value: "c", attributes: { name: "compass" } }),
        field("input", { value: "d", attributes: { name: "username" } }),
        field("input", { value: "e", attributes: { name: "email" } }),
        field("input", { value: "f", attributes: { "aria-label": "Search" } }),
        field("input", { value: "g", attributes: { name: "bypass_cache" } })
    );
    assert.deepEqual([...values], ["a", "b", "c", "d", "e", "f", "g"]);
});

test("a field is redacted by the text of its label", async () => {
    const labelled = field("input", { attributes: { name: "field7" } });
    labelled.labels = [{ textContent: "Social  Security\nnumber" }];
    const second = field("input", { attributes: { name: "field8" } });
    second.labels = [{ textContent: "Billing" }, { textContent: "Card number" }];
    const plain = field("input", { value: "ok", attributes: { name: "field9" } });
    plain.labels = [{ textContent: "Nickname" }];

    const values = await snapshotValues(labelled, second, plain);

    assert.deepEqual([...values], [REDACTED, REDACTED, "ok"]);
});

test("words that only resemble a card or key stay readable", async () => {
    const values = await snapshotValues(
        field("input", { value: "a", attributes: { name: "scorecard_title" } }),
        field("input", { value: "b", attributes: { name: "keyboard" } }),
        field("input", { value: "c", attributes: { placeholder: "Card name" } })
    );
    assert.deepEqual([...values], ["a", "b", "c"]);
});

test("a checkbox or button named like a secret keeps its fixed value", async () => {
    const values = await snapshotValues(
        field("input", { type: "checkbox", value: "on", attributes: { name: "remember_token" } }),
        field("input", { type: "submit", value: "Save", attributes: { name: "token" } })
    );
    assert.deepEqual([...values], ["on", "Save"]);
});

// A show-password toggle flips the field to type=text, after which nothing on
// the element says it was ever a password.
test("a field that was a password stays redacted after a show-password toggle", async () => {
    const toggled = field("input", { type: "password", attributes: { name: "field1" } });
    const call = loadContent(el("body", {}, [toggled]));

    // The page flips it, and the observer set up at load is told about it.
    toggled.type = "text";
    for (const observer of call.observers) {
        observer.callback([{ target: toggled, oldValue: "password" }]);
    }
    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].value, REDACTED);
});

test("the same field is not redacted if it never was a password", async () => {
    const plain = field("input", { type: "text", attributes: { name: "field1" } });
    const call = loadContent(el("body", {}, [plain]));
    for (const observer of call.observers) {
        observer.callback([{ target: plain, oldValue: "search" }]);
    }

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].value, "s3cret");
});

test("password fields already on the page at the first snapshot are remembered", async () => {
    const pw = field("input", { type: "password", attributes: { name: "field1" } });
    const host = attachShadow(el("login-form"), [pw]);
    const call = loadContent(el("body", {}, [host]));

    await call("snapshot", {});
    // The shadow root was first reached by that snapshot, which is when it began
    // being watched and scanned.
    pw.type = "text";
    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].children[0].value, REDACTED);
});
