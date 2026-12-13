import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// Minimal DOM stand-ins: enough for snapshot, find, and the interaction
// handlers, which need node types, children, text, attributes, and visibility.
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
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 10, height: 10 }),
        scrollIntoView() {},
        focus() {},
        dispatchEvent() { return true; },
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

function loadContent(body, documentOverrides = {}, windowOverrides = {}) {
    let listener;
    const document = {
        body,
        documentElement: body,
        activeElement: null,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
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
        InputEvent: FakeEvent,
        // No native `value` descriptor, so setInputValue takes its direct-assign path.
        HTMLInputElement: class {},
        HTMLTextAreaElement: class {},
        window: {
            addEventListener: () => {},
            removeEventListener: () => {},
            postMessage: () => {},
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

// ─── Snapshot redaction ──────────────────────────────────────────────

test("snapshot redacts password field values but keeps ordinary ones", async () => {
    const password = el("input", { id: "pw", extra: { type: "password", value: "hunter2" } });
    const email = el("input", { id: "email", extra: { type: "email", value: "a@b.com" } });
    const call = loadContent(el("body", {}, [password, email]));

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].value, "[redacted]");
    assert.equal(data.children[1].value, "a@b.com");
});

test("snapshot redacts inputs marked sensitive by autocomplete", async () => {
    const otp = el("input", {
        attributes: { autocomplete: "one-time-code" },
        extra: { type: "text", value: "123456" },
    });
    const card = el("input", {
        attributes: { autocomplete: "section-payment cc-number" },
        extra: { type: "text", value: "4111111111111111" },
    });
    const name = el("input", {
        attributes: { autocomplete: "name" },
        extra: { type: "text", value: "Jane" },
    });
    const call = loadContent(el("body", {}, [otp, card, name]));

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].value, "[redacted]");
    assert.equal(data.children[1].value, "[redacted]");
    assert.equal(data.children[2].value, "Jane");
});

// ─── Accessible name resolution ──────────────────────────────────────

test("accessible name escapes ids that would build a malformed selector", async () => {
    const selectors = [];
    const target = el("div", { id: 'a"b' });
    const call = loadContent(el("body", {}, [target]), {
        querySelector: (selector) => {
            // A real DOM throws on an unescaped quote; fail loudly the same way.
            if (/[^\\]"[^\]]/.test(selector.slice('label[for="'.length))) {
                throw new Error(`invalid selector: ${selector}`);
            }
            selectors.push(selector);
            return null;
        },
    });

    const { data, error } = await call("snapshot", {});

    assert.equal(error, null);
    assert.equal(data.children.length, 1);
    assert.ok(selectors.length > 0, "the escaped selector was still queried");
});

test("aria-labelledby joins every referenced id", async () => {
    const call = loadContent(
        el("body", {}, [el("div", { attributes: { "aria-labelledby": "t1 t2" } })]),
        {
            getElementById: (id) => ({ textContent: id === "t1" ? "Delete" : "forever" }),
        }
    );

    const { data } = await call("snapshot", {});

    assert.equal(data.children[0].name, "Delete forever");
});

// ─── find caps ───────────────────────────────────────────────────────

test("find by selector is capped like the other match strategies", async () => {
    const many = Array.from({ length: 500 }, (_, i) => el("div", { id: `d${i}` }));
    const call = loadContent(el("body", {}, many), { querySelectorAll: () => many });

    const { data } = await call("find", { selector: "div" });

    assert.equal(data.length, 50);
});

// ─── select_option ───────────────────────────────────────────────────

// Options are {value, label, disabled}; a bare string is its own value, labelled
// in capitals. Selecting one by setting `selected` moves the selection, as the
// real element does, and `events` records what the select was sent.
function selectHarness(specs, { multiple = false } = {}) {
    let selectedIndex = 0;
    const chosen = new Set([0]);
    const events = [];
    const options = specs.map((spec, index) => {
        const { value, label = value.toUpperCase(), disabled = false } = typeof spec === "string" ? { value: spec } : spec;
        return {
            value,
            textContent: label,
            disabled,
            get selected() { return chosen.has(index); },
            set selected(on) {
                if (on && !multiple) chosen.clear();
                if (on) { chosen.add(index); selectedIndex = index; } else chosen.delete(index);
            },
        };
    });
    const select = el("select", {
        id: "s",
        extra: { dispatchEvent(event) { events.push(event.type); return true; } },
    });
    select.options = options;
    select.multiple = multiple;
    Object.defineProperty(select, "value", { get: () => options[selectedIndex].value });
    return {
        select,
        events,
        current: () => options[selectedIndex].value,
        selected: () => [...chosen].sort(),
        call: loadContent(el("body", {}, [select]), { querySelector: () => select }),
    };
}

test("select_option fails instead of silently selecting nothing", async () => {
    const { call, current } = selectHarness(["a", "b"]);

    const response = await call("select_option", { selector: "#s", value: "nope" });

    assert.equal(response.errorCode, "target_not_found");
    assert.match(response.error, /No option with value "nope"/);
    assert.equal(current(), "a", "the previous selection is restored");
});

test("select_option still selects a real value and label", async () => {
    const byValue = selectHarness(["a", "b"]);
    const valueResponse = await byValue.call("select_option", { selector: "#s", value: "b" });
    assert.equal(valueResponse.error, null);
    assert.equal(byValue.current(), "b");

    const byLabel = selectHarness(["a", "b"]);
    const labelResponse = await byLabel.call("select_option", { selector: "#s", label: "B" });
    assert.equal(labelResponse.error, null);
    assert.equal(byLabel.current(), "b");
});

test("select_option requires a value or label", async () => {
    const { call } = selectHarness(["a"]);

    const response = await call("select_option", { selector: "#s" });

    assert.equal(response.errorCode, "invalid_input");
    assert.equal(response.recoveryAction, "fix_input");
});

test("select_option by label picks that option when values repeat", async () => {
    const { call, selected, current } = selectHarness([
        { value: "x", label: "Standard" },
        { value: "x", label: "Express" },
    ]);

    const response = await call("select_option", { selector: "#s", label: "Express" });

    assert.equal(response.error, null);
    assert.deepEqual(selected(), [1], "the second option, not the first that shares its value");
    assert.equal(current(), "x");
});

test("select_option fires input and then change", async () => {
    const { call, events } = selectHarness(["a", "b"]);

    await call("select_option", { selector: "#s", value: "b" });

    assert.deepEqual(events, ["input", "change"]);
});

test("select_option will not choose a disabled option, and takes an enabled twin", async () => {
    const disabled = selectHarness(["a", { value: "b", disabled: true }]);
    const refused = await disabled.call("select_option", { selector: "#s", value: "b" });
    assert.equal(refused.errorCode, "invalid_input");
    assert.match(refused.error, /disabled/);
    assert.deepEqual(disabled.selected(), [0]);
    assert.deepEqual(disabled.events, [], "nothing was dispatched for a refused choice");

    const twins = selectHarness(["a", { value: "b", label: "Off", disabled: true }, { value: "b", label: "On" }]);
    assert.equal((await twins.call("select_option", { selector: "#s", value: "b" })).error, null);
    assert.deepEqual(twins.selected(), [2]);
});

test("select_option on a multiple select leaves just the chosen option", async () => {
    const { call, selected } = selectHarness(["a", "b", "c"], { multiple: true });
    await call("select_option", { selector: "#s", value: "c" });
    assert.deepEqual(selected(), [2]);
});

// ─── form_input ──────────────────────────────────────────────────────

test("form_input fills a select by value or label instead of throwing", async () => {
    const byValue = selectHarness([{ value: "us", label: "United States" }, { value: "ca", label: "Canada" }]);
    const valueResult = await byValue.call("form_input", { fields: { "#s": "ca" } });
    assert.equal(valueResult.error, null);
    assert.match(valueResult.data, /#s: filled/);
    assert.equal(byValue.current(), "ca");

    const byLabel = selectHarness([{ value: "us", label: "United States" }, { value: "ca", label: "Canada" }]);
    assert.equal((await byLabel.call("form_input", { fields: { "#s": "Canada" } })).error, null);
    assert.equal(byLabel.current(), "ca");
});

test("form_input reports a field it cannot fill and keeps the ones it did", async () => {
    const text = el("input", { id: "name", extra: { value: "", type: "text" } });
    const { select } = selectHarness(["a", "b"]);
    const heading = el("h1", { id: "title" });
    const byId = { "#name": text, "#s": select, "#title": heading };
    const run = loadContent(el("body", {}, [text, select, heading]), { querySelector: (selector) => byId[selector] || null });

    const mixed = await run("form_input", { fields: { "#name": "Jane", "#s": "nope", "#title": "x" } });

    assert.equal(mixed.error, null);
    assert.match(mixed.data, /#name: filled/);
    assert.match(mixed.data, /#s: No option with value "nope"|#s: Option with label "nope" not found/);
    assert.match(mixed.data, /#title: <h1> is not a fillable field/);
    assert.equal(text.value, "Jane", "the earlier field stays filled");

    const none = await run("form_input", { fields: { "#s": "nope", "#title": "x" } });
    assert.equal(none.errorCode, "invalid_input");
    assert.match(none.error, /No form field could be filled/);
});

test("form_input fails when no field matched, but reports a partial fill", async () => {
    const field = el("input", { id: "a", extra: { value: "" } });
    const allMissing = loadContent(el("body", {}, []), { querySelector: () => null });

    const failed = await allMissing("form_input", { fields: { "#a": "1", "#b": "2" } });
    assert.equal(failed.errorCode, "target_not_found");
    assert.match(failed.error, /#a, #b/);

    const partial = loadContent(el("body", {}, [field]), {
        querySelector: (selector) => (selector === "#a" ? field : null),
    });
    const mixed = await partial("form_input", { fields: { "#a": "1", "#b": "2" } });
    assert.equal(mixed.error, null);
    assert.match(mixed.data, /#a: filled/);
    assert.match(mixed.data, /#b: not found/);
});

test("form_input requires at least one field", async () => {
    const response = await loadContent(el("body", {}, []))("form_input", { fields: {} });

    assert.equal(response.errorCode, "invalid_input");
    assert.equal(response.recoveryAction, "fix_input");
});

// ─── Required arguments ──────────────────────────────────────────────

test("missing required arguments return invalid_input, not a raw TypeError", async () => {
    const call = loadContent(el("body", {}, []));

    for (const [action, params] of [
        ["press_key", {}],
        ["click", {}],
        ["hover", {}],
        ["scroll", {}],
        ["drag", {}],
    ]) {
        const response = await call(action, params);
        assert.equal(response.errorCode, "invalid_input", `${action} should reject cleanly`);
        assert.equal(response.recoveryAction, "fix_input", `${action} should say how to recover`);
        assert.equal(response.data, null);
    }
});

test("press_key reports physical key codes for digits and letters", async () => {
    const events = [];
    const body = el("body", {}, []);
    body.dispatchEvent = (event) => { events.push(event); return true; };
    const call = loadContent(body, { activeElement: null, body });

    await call("press_key", { key: "1" });
    await call("press_key", { key: "a" });
    await call("press_key", { key: "Enter" });

    assert.equal(events[0].code, "Digit1");
    assert.equal(events[3].code, "KeyA");
    assert.equal(events[6].code, "Enter");
});

// ─── type_text ───────────────────────────────────────────────────────

function editableHarness({ execCommand } = {}) {
    const events = [];
    const target = el("div", {
        id: "ce",
        extra: {
            isContentEditable: true,
            textContent: "",
            contains: () => false,
            dispatchEvent(event) {
                events.push(event);
                return true;
            },
        },
    });
    const commands = [];
    const call = loadContent(el("body", {}, [target]), {
        querySelector: () => target,
        execCommand: (command, _ui, value) => {
            commands.push({ command, value });
            return execCommand ? execCommand(target, command, value) : false;
        },
    });
    return { target, events, commands, call };
}

test("type_text drives contenteditable through execCommand insertText", async () => {
    const { target, commands, call } = editableHarness({
        execCommand: (el2, command, value) => {
            if (command === "insertText") el2.textContent += value;
            return true;
        },
    });

    const response = await call("type_text", { selector: "#ce", text: "hello" });

    assert.equal(response.error, null);
    assert.deepEqual(commands, [{ command: "insertText", value: "hello" }]);
    assert.equal(target.textContent, "hello");
});

test("type_text falls back to beforeinput/input carrying inputType and data", async () => {
    const { target, events, call } = editableHarness();

    const response = await call("type_text", { selector: "#ce", text: "abc" });

    assert.equal(response.error, null);
    assert.equal(target.textContent, "abc");
    const [beforeInput, input] = events;
    assert.equal(beforeInput.type, "beforeinput");
    assert.equal(beforeInput.inputType, "insertText");
    assert.equal(beforeInput.data, "abc");
    assert.equal(beforeInput.cancelable, true);
    assert.equal(input.type, "input");
    assert.equal(input.inputType, "insertText");
    assert.equal(input.data, "abc");
});

test("type_text fails when the editor discards the input", async () => {
    // execCommand claims success but the content never changes — the
    // model-backed-editor case that used to report a false success.
    const { call } = editableHarness({ execCommand: () => true });

    const response = await call("type_text", { selector: "#ce", text: "hello" });

    assert.equal(response.errorCode, "input_not_applied");
    assert.equal(response.recoveryAction, "use_native_input");
});

test("type_text accepts clearFirst retyping the identical value", async () => {
    const field = el("input", { id: "a", extra: { type: "text", value: "abc" } });
    const call = loadContent(el("body", {}, [field]), { querySelector: () => field });

    const response = await call("type_text", { selector: "#a", text: "abc", clearFirst: true });

    assert.equal(response.error, null);
    assert.equal(field.value, "abc");
});
// A text field that keeps a selection, and a document whose execCommand edits
// the focused field at it, as the browser's does. `onEvent` is the page: it
// hears every event the content script dispatches, all of them untrusted.
// `stopsBeforeinput` is a page that stops beforeinput on its way down, so the
// edit happens but no listener on the field hears it.
// `maxLength` cuts an edit short as the browser does for typing, which the
// value setter doesn't.
function textFieldHarness({ type = "text", value = "", maxLength = -1, takesFocus = true, refuseCommand = false, undoTyped = false, stopsBeforeinput = false, onEvent } = {}) {
    const listeners = new Set();
    const selectable = type !== "email" && type !== "number";
    const field = el("input", {
        id: "f",
        extra: {
            type,
            value,
            maxLength,
            disabled: false,
            readOnly: false,
            selectionStart: selectable ? value.length : null,
            selectionEnd: selectable ? value.length : null,
            select() {
                if (selectable) this.setSelectionRange(0, this.value.length);
            },
            setSelectionRange(start, end) {
                if (!selectable) throw new Error("InvalidStateError");
                this.selectionStart = start;
                this.selectionEnd = end;
            },
            dispatchEvent(event) {
                onEvent?.(field, event);
                return true;
            },
            addEventListener(type, listener) { if (type === "beforeinput") listeners.add(listener); },
            removeEventListener(type, listener) { listeners.delete(listener); },
        },
    });
    const elsewhere = el("button");
    const commands = [];
    const call = loadContent(el("body", {}, [field, elsewhere]), {
        querySelector: () => field,
        activeElement: takesFocus ? field : elsewhere,
        execCommand: (command, _ui, text) => {
            commands.push(text === undefined ? command : `${command} ${text}`);
            if (refuseCommand || !takesFocus) return false;
            if (!stopsBeforeinput) for (const listener of listeners) listener({ type: "beforeinput", isTrusted: true });
            if (undoTyped) return true;
            let insert = command === "insertText" ? text : "";
            const start = field.selectionStart ?? field.value.length;
            const end = field.selectionEnd ?? start;
            if (maxLength >= 0) insert = insert.slice(0, Math.max(0, maxLength - (field.value.length - (end - start))));
            field.value = field.value.slice(0, start) + insert + field.value.slice(end);
            field.selectionStart = field.selectionEnd = start + insert.length;
            return true;
        },
    });
    return { field, commands, call };
}

test("type_text enters a text field as typing does, which a page that drops untrusted input keeps", async () => {
    const { field, commands, call } = textFieldHarness({
        onEvent: (target, event) => { if (event.type === "input") target.value = ""; },
    });

    const response = await call("type_text", { selector: "#f", text: "hello" });

    assert.equal(response.error, null);
    assert.equal(field.value, "hello");
    assert.deepEqual(commands, ["insertText hello"]);
});

test("type_text reports a typed edit the page undid, rather than forcing the value in", async () => {
    const { field, call } = textFieldHarness({ undoTyped: true });

    const response = await call("type_text", { selector: "#f", text: "hello" });

    assert.equal(response.errorCode, "input_not_applied");
    assert.equal(field.value, "");
});

test("type_text and form_input end with a change event on the typed path too", async () => {
    for (const [tool, params] of [["type_text", { selector: "#f", text: "hi" }], ["form_input", { fields: { "#f": "hi" } }]]) {
        const events = [];
        const { field, call } = textFieldHarness({ onEvent: (_target, event) => events.push(event.type) });

        const response = await call(tool, params);

        assert.equal(response.error, null, tool);
        assert.equal(field.value, "hi", tool);
        assert.deepEqual(events, ["change"], tool);
    }
});

test("type_text fails when the page puts the field back after the event", async () => {
    const { call } = textFieldHarness({
        refuseCommand: true,
        onEvent: (target, event) => {
            if (event.type === "input") setTimeout(() => { target.value = ""; }, 0);
        },
    });

    const response = await call("type_text", { selector: "#f", text: "hello" });

    assert.equal(response.errorCode, "input_not_applied");
});

test("type_text does not edit through execCommand when the field did not take focus", async () => {
    // execCommand edits whatever holds focus, which here is another element.
    const { field, commands, call } = textFieldHarness({ takesFocus: false });

    const response = await call("type_text", { selector: "#f", text: "hi" });

    assert.equal(response.error, null);
    assert.deepEqual(commands, []);
    assert.equal(field.value, "hi");
});

test("type_text replaces the text with clearFirst, and appends without it", async () => {
    const replace = textFieldHarness({ value: "old" });
    await replace.call("type_text", { selector: "#f", text: "new", clearFirst: true });
    assert.equal(replace.field.value, "new");
    assert.deepEqual(replace.commands, ["delete", "insertText new"]);

    const append = textFieldHarness({ value: "old" });
    await append.call("type_text", { selector: "#f", text: "er" });
    assert.equal(append.field.value, "older");
    assert.deepEqual(append.commands, ["insertText er"]);
});

test("type_text types the text once when the page stops beforeinput before the field hears it", async () => {
    // The edit went in, so setting the value as well would append it again.
    const events = [];
    const { field, commands, call } = textFieldHarness({
        value: "old",
        stopsBeforeinput: true,
        onEvent: (_target, event) => events.push(event.type),
    });

    const response = await call("type_text", { selector: "#f", text: "er" });

    assert.equal(response.error, null);
    assert.equal(field.value, "older");
    assert.deepEqual(commands, ["insertText er"]);
    assert.deepEqual(events, ["change"]);
});

test("type_text says how much of the text a field's maxlength let in", async () => {
    // Typing stops at maxlength, and the edit does too; the count says so
    // rather than claiming all ten.
    const { field, call } = textFieldHarness({ maxLength: 5 });

    const response = await call("type_text", { selector: "#f", text: "1234567890" });

    assert.equal(response.error, null);
    assert.equal(field.value, "12345");
    assert.equal(response.data, "Typed 5 of 10 character(s) into <input>, which takes at most 5");
});

test("type_text into a field that is already full says it is full, and a refusal says the page refused", async () => {
    const { field, call } = textFieldHarness({ value: "12345", maxLength: 5 });

    const response = await call("type_text", { selector: "#f", text: "6" });

    assert.equal(response.errorCode, "input_not_applied");
    assert.match(response.error, /at most 5 characters/);
    assert.equal(field.value, "12345");

    // Too long for the field, but refused by the page before maxlength mattered.
    const refused = textFieldHarness({ maxLength: 5, undoTyped: true });
    const refusal = await refused.call("type_text", { selector: "#f", text: "1234567890" });
    assert.equal(refusal.errorCode, "input_not_applied");
    assert.match(refusal.error, /the page discarded or blocked the input/);
});

test("form_input reports a field whose page refused the value", async () => {
    const refused = textFieldHarness({ value: "old", undoTyped: true });
    const response = await refused.call("form_input", { fields: { "#f": "new" } });

    assert.equal(response.errorCode, "input_not_applied");
    assert.match(response.error, /#f: not applied/);
    assert.equal(refused.field.value, "old");
});

test("form_input says how much of a value a field's maxlength let in", async () => {
    const { field, call } = textFieldHarness({ maxLength: 5 });

    const response = await call("form_input", { fields: { "#f": "1234567890" } });

    assert.equal(response.error, null);
    assert.equal(field.value, "12345");
    assert.equal(response.data, "#f: filled with 5 of 10 characters, the field takes at most 5");
});

test("type_text appends to an email field it cannot place a caret in by setting its value", async () => {
    const { field, commands, call } = textFieldHarness({ type: "email", value: "a@b" });

    const response = await call("type_text", { selector: "#f", text: ".c" });

    assert.equal(response.error, null);
    assert.equal(field.value, "a@b.c");
    assert.deepEqual(commands, []);
});

test("form_input fills a text field as typing does", async () => {
    const { field, commands, call } = textFieldHarness({
        value: "old",
        onEvent: (target, event) => { if (event.type === "input") target.value = "old"; },
    });

    const response = await call("form_input", { fields: { "#f": "new" } });

    assert.equal(response.error, null);
    assert.equal(field.value, "new");
    assert.deepEqual(commands, ["insertText new"]);
});


test("scroll treats amount 0 as an explicit no-op distance", async () => {
    const call = loadContent(el("body", {}, []));

    const response = await call("scroll", { direction: "down", amount: 0 });

    assert.equal(response.error, null);
    assert.match(response.data, /Scrolled down by 0px/);
    assert.equal(call.scrolls[0].top, 0);
    assert.equal(call.scrolls[0].left, 0);
});

test("scroll has finished moving by the time it answers", async () => {
    // A smooth scroll is still in flight when the tool replies, so whatever
    // reads the page next sees it part-way.
    const call = loadContent(el("body", {}, []));

    await call("scroll", { direction: "down", amount: 300 });

    assert.equal(call.scrolls[0].behavior, "instant");
    assert.equal(call.scrolls[0].top, 300);
});

test("a shortened edit never presses Enter and stops strict forms", async () => {
    const keys = [];
    const { call } = textFieldHarness({ maxLength: 3, onEvent: (_, event) => keys.push(event.type) });
    const response = await call("type_text", { selector: "#f", text: "longer", submitKey: "Enter" });
    assert.equal(response.errorCode, "input_not_applied");
    assert.ok(!keys.includes("keydown"));
    const partial = await call("form_input", { strict: true, fields: { "#f": "longer" } });
    assert.equal(partial.errorCode, "input_not_applied");
    assert.ok(!partial.error.includes("longer"));
    assert.equal(partial.data.fields[0].state, "changed");
    const ok = await call("form_input", { strict: true, fields: { "#f": "ok" } });
    assert.equal(ok.data.fields[0].state, "verified");
});

test("strict forms refuse a missing field before the first edit", async () => {
    const field = el("input", { id: "a", extra: { value: "" } });
    const call = loadContent(el("body", {}, [field]), { querySelector: (s) => s === "#a" ? field : null });
    assert.equal((await call("form_input", { strict: true, fields: { "#b": "2" } })).errorCode, "target_not_found");
    assert.equal((await call("form_input", { strict: true, fields: { "#a": "1", "#b": "2" } })).errorCode, "input_not_applied");
    assert.equal(field.value, "");
});

// Single-frame actions. The fixture controls each animation frame and can
// swap a node, steal focus, block paint or hide the document between samples.
function locatorFixture(tag = "button") {
    const events = [];
    const listeners = new Map();
    const state = { frames: 0 };
    const create = (tag) => el(tag, {
        attributes: { "aria-label": "Save" },
        extra: {
            getBoundingClientRect() { return { left: this.left || 0, top: 0, width: 10, height: 10 }; },
            matches: () => false,
            closest: () => null,
            getRootNode: () => ({}),
            dispatchEvent(event) {
                events.push([this, event.type]);
                state.receive?.(this, event);
                return true;
            },
        },
    });
    const target = create(tag);
    const other = create(tag);
    const scope = create("section");
    const body = create("body");
    body.childNodes = [scope, other];
    scope.childNodes = [target];
    target.parentElement = scope;
    other.parentElement = scope.parentElement = body;
    state.hit = target;
    state.matches = [target];
    const call = loadContent(body, {
        visibilityState: "visible",
        activeElement: target,
        elementFromPoint: () => state.hit,
        querySelectorAll(selector) {
            if (selector === ".item") return state.matches;
            if (selector === "#form") return [scope];
            if (selector === ".both") return [target, other];
            return [];
        },
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type) => listeners.delete(type),
    }, {
        innerWidth: 800,
        requestAnimationFrame(fn) {
            if (state.frozen) return 0;
            return setTimeout(() => {
                state.frame?.(++state.frames);
                fn();
            }, 0);
        },
        cancelAnimationFrame: clearTimeout,
        addEventListener: (type, fn) => listeners.set(type, fn),
        removeEventListener: (type) => listeners.delete(type),
    });
    return { state, events, create, call, target, other, listeners, scope };
}

test("role actions require a unique exact name in the specified scope", async () => {
    const { call, target, events } = locatorFixture();
    const locator = { role: "button", name: "Save" };
    assert.equal((await call("click", locator)).errorCode, "ambiguous_target");
    assert.equal((await call("click", { ...locator, scope: ".both" })).errorCode, "ambiguous_target");
    assert.equal((await call("click", { ...locator, name: "save", actionTimeout: 0.02 })).errorCode, "action_timeout");
    assert.equal(events.length, 0);
    const started = Date.now();
    const clicked = await call("click", { ...locator, scope: "#form", actionStartedAt: 1 });
    assert.equal(clicked.error, null);
    assert.ok(clicked.actionStartedAt >= started && clicked.actionStartedAt <= Date.now());
    assert.deepEqual(events.filter(([, type]) => type === "click"), [[target, "click"]]);
});

test("a replacement and movement restart stability, and a scoped hover dispatches once", async () => {
    const { call, target, other, events, state, scope } = locatorFixture();
    state.frame = (number) => {
        if (number === 1) {
            state.matches = [other];
            state.hit = other;
            other.parentElement = scope;
            target.isConnected = false;
        }
        if (number === 2) other.left = 70;
    };
    const result = await call("hover", { scope: "#form", selector: ".item" });
    assert.equal(result.error, null);
    assert.equal(state.frames, 3);
    assert.deepEqual(events.filter(([, type]) => type === "mousemove"), [[other, "mousemove"]]);
});

test("readiness rejects stale UIDs and ambiguous CSS before any pointer event", async () => {
    const { call, target, events, state } = locatorFixture();
    assert.equal((await call("click", { selector: ".both", actionTimeout: 1 })).errorCode, "ambiguous_target");
    const { data } = await call("find", { selector: ".item" });
    state.frame = () => { target.isConnected = false; };
    assert.equal((await call("click", { uid: data[0].uid, actionTimeout: 1 })).errorCode, "stale_uid");
    assert.equal(events.length, 0);
});

test("readiness never acts through overlays, disabled ancestors or readonly controls", async () => {
    const { call, target, other, events, scope, state } = locatorFixture("textarea");
    const params = { selector: ".item", actionTimeout: 0.02 };
    state.hit = other;
    assert.match((await call("click", params)).error, /obstructed/);
    state.hit = target;
    scope.inert = true;
    assert.match((await call("hover", params)).error, /inert/);
    scope.inert = false;
    target.readOnly = true;
    assert.match((await call("type_text", { ...params, text: "secret" })).error, /editable/);
    assert.equal(events.length, 0);
});

test("a suspended frame, pagehide or expired delivery deadline cannot dispatch later", async () => {
    const { call, state, events, listeners } = locatorFixture();
    const params = { selector: ".item", actionTimeout: 0.05 };
    state.frozen = true;
    assert.equal((await call("click", params)).errorCode, "action_timeout");
    const pending = call("click", { ...params, actionTimeout: 1 });
    listeners.get("pagehide")();
    assert.equal((await pending).errorCode, "page_hidden");
    state.frozen = false;
    assert.equal((await call("click", { ...params, actionDeadlineMs: Date.now() - 1 })).errorCode, "action_timeout");
    assert.equal(listeners.has("pagehide"), false);
    assert.equal(listeners.has("visibilitychange"), false);
    assert.equal(events.length, 0);
});

test("a double click aborts after the first click changes the target, without replay", async () => {
    const { call, state, events } = locatorFixture();
    state.receive = (node, event) => {
        if (event.type === "click") node.disabled = true;
    };
    const result = await call("click", { selector: ".item", doubleClick: true, actionTimeout: 1 });
    assert.equal(result.errorCode, "target_changed");
    assert.equal(result.retryable, false);
    assert.equal(events.filter(([, type]) => type === "click").length, 1);
});

test("a select waits for an enabled option, then dispatches only one change", async () => {
    const { call, target, events } = locatorFixture("select");
    const option = { value: "one", disabled: true };
    target.options = [option];
    setTimeout(() => { option.disabled = false; }, 1);
    const result = await call("select_option", { selector: ".item", value: "one", actionTimeout: 1 });
    assert.equal(result.error, null);
    assert.ok(option.selected);
    assert.deepEqual(events.map(([, type]) => type), ["input", "change"]);
});

test("a locator edit verifies exact readback even without strict, and never replays a transformed value", async () => {
    const { call, target, events, state } = locatorFixture("input");
    Object.assign(target, { type: "email", value: "prefix", setSelectionRange() { throw Error(); } });
    state.receive = (node, event) => {
        if (event.type === "input") node.value = node.value.toUpperCase();
    };
    const response = await call("type_text", { selector: ".item", text: "secret", actionTimeout: 1 });
    assert.equal(response.errorCode, "input_not_applied");
    assert.ok(!response.error.includes("secret"));
    assert.deepEqual(events.map(([, type]) => type), ["input", "change"]);
});

test("an observed editor command returning false is never replayed", async () => {
    let before;
    const { target, events, call } = editableHarness({
        execCommand() { before(); return false; },
    });
    target.addEventListener = (name, fn) => { if (name === "beforeinput") before = fn; };
    const response = await call("type_text", { selector: "#ce", text: "hello" });
    assert.equal(response.errorCode, "input_not_applied");
    assert.equal(events.length, 0);
});

test("a canceled fallback does not send input or flatten existing editor markup", async () => {
    for (const cancel of [true, false]) {
        const { target, events, call } = editableHarness();
        target.textContent = "previous";
        target.childElementCount = cancel ? 0 : 1;
        target.dispatchEvent = (event) => { events.push(event); return !cancel; };
        const response = await call("type_text", { selector: "#ce", text: "hello" });
        assert.equal(response.errorCode, "input_not_applied");
        assert.deepEqual(events.map((event) => event.type), ["beforeinput"]);
        assert.equal(target.textContent, "previous");
    }
});

test("selection handlers cannot redirect a document-scoped insertion", async () => {
    const { field, commands, call } = textFieldHarness({ value: "old" });
    field.select = () => { field.isConnected = false; };
    const response = await call("type_text", { selector: "#f", text: "private", clearFirst: true, strict: true });
    assert.equal(response.errorCode, "target_changed");
    assert.deepEqual(commands, []);
    assert.equal(field.value, "old");
});
