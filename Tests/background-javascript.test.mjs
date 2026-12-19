import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const backgroundSource = backgroundScriptSource();

// Safari does not call an injected function: it takes the function's source
// and evaluates it in the target world, with that world's own built-ins. So do
// these tests. The page and the isolated world are each a realm of their own,
// and a world whose CSP forbids evaluating strings is one where code generation
// from strings is switched off, which makes `new Function` throw a real
// EvalError, as the page's refusal does. `pageScript` runs in the page first,
// as the page's own scripts would.
//
// Each run and probe is recorded with its world, so a test can count them.
function backgroundHarness({ cspBlockedWorlds = [], pageScript = null } = {}) {
    let context;
    const calls = [];
    const realm = (world) => {
        const realmContext = vm.createContext({}, { codeGeneration: { strings: !cspBlockedWorlds.includes(world), wasm: false } });
        vm.runInContext("var window = globalThis; var location = { protocol: 'https:', origin: 'https://page.example' };", realmContext);
        return realmContext;
    };
    const worlds = { MAIN: realm("MAIN"), ISOLATED: realm("ISOLATED") };
    if (pageScript) vm.runInContext(pageScript, worlds.MAIN);

    class FakeWebSocket {
        static CONNECTING = 0;
        constructor(url) {
            this.url = url;
            this.readyState = FakeWebSocket.CONNECTING;
        }
        send() {}
    }

    const browser = {
        alarms: {
            create() {},
            onAlarm: { addListener() {} },
        },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: {
            executeScript: async ({ func, args = [], world }) => {
                if (func.name === "probeTabAccess") return [{ result: true }];
                calls.push({ name: func.name, world });
                const injected = vm.runInContext(`(${func.toString()})`, worlds[world]);
                const result = await injected(...args);
                // Safari encodes the result with NSJSONSerialization, which aborts the
                // whole browser on NaN or Infinity. Failing here stands in for that.
                const encodable = (value) => typeof value === "number" ? Number.isFinite(value)
                    : value === null || typeof value !== "object" || Object.values(value).every(encodable);
                if (!encodable(result)) throw new Error("Invalid number value (NaN or infinite) in JSON write");
                // What crosses back is a structured clone, never the page's own objects.
                return [{ result: result === undefined ? undefined : JSON.parse(JSON.stringify(result)) }];
            },
        },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async () => { throw new Error("not found"); },
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
    };

    context = vm.createContext({
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        Promise,
        setTimeout() {},
        WebSocket: FakeWebSocket,
    });
    vm.runInContext(backgroundSource, context);

    const run = (code, typedReply = false) => vm.runInContext(
        `handleJavaScript({ tabId: 1, typedReply: ${typedReply}, code: ${JSON.stringify(code)} })`,
        context
    );
    run.calls = calls;
    run.runs = () => calls.filter((call) => call.name === "runUserCode").map((call) => call.world);
    run.page = worlds.MAIN;
    run.development = () => {
        const url = "https://page.example";
        context.URL = URL;
        browser.tabs.get = async () => ({ id: 1, url, incognito: false });
        vm.runInContext('recordAgentTab(1, "port-8089")', context);
        for (const world of Object.values(worlds)) world.origin = url;
        return {
            isolated: worlds.ISOLATED,
            block: () => context.installBlocks(["page.example"]),
            request: (action, args, port = 8089) => context.handleRequest({ id: "d", action, params: {
                tabId: 1, managed: true, ownedOnly: true, permittedOrigins: ["https://staging.example", url], ...args,
            } }, port),
        };
    };
    run.reactSelect = (params = {}) => vm.runInContext("handleRequest(" + JSON.stringify({
        id: "r", action: "react_select", params: {
            tabId: 1, reactSelect: true, selector: "#country", actionDeadlineMs: Date.now() + 5000, ...params,
        },
    }) + ")", context);
    run.replace = (params) => vm.runInContext("handleRequest(" + JSON.stringify({
        id: "e", action: params?.verifyOnly ? (params.strict ? "assert_editor" : "verify_editor") : "replace_editor", params: {
            tabId: 1, editor: "ace", clearFirst: true, text: "new", selector: "#root",
            editDeadlineMs: Date.now() + 10000, ...params,
        },
    }) + ")", context);
    return run;
}

test("plain expression returns its value", async () => {
    const run = backgroundHarness();
    assert.equal(await run("1 + 1"), "2");
});

test("statement body with explicit return returns its value", async () => {
    const run = backgroundHarness();
    const code = "const a = await Promise.resolve(41); const b = a + 1; return JSON.stringify({ b })";
    assert.equal(await run(code), '"{\\"b\\":42}"');
});

test("statement body without return yields no value", async () => {
    const run = backgroundHarness();
    const code = "const x = 1; const y = 2; JSON.stringify({ sum: x + y })";
    assert.equal(await run(code), "undefined");
});

test("sync throw in a statement body surfaces as an error", async () => {
    const run = backgroundHarness();
    await assert.rejects(run('throw new Error("boom-sync")'), /boom-sync/);
});

test("awaited rejection surfaces as an error", async () => {
    const run = backgroundHarness();
    const code = "const p = Promise.reject(new Error('boom-async')); return await p";
    await assert.rejects(run(code), /boom-async/);
});

test("non-Error rejection surfaces its string form", async () => {
    const run = backgroundHarness();
    await assert.rejects(run("return Promise.reject('boom-string')"), /boom-string/);
});

// The code is wrapped before it is compiled, and a line comment at its end ran
// on over the closing brackets of the wrapper.
test("code that ends in a line comment still runs", async () => {
    const run = backgroundHarness();
    assert.equal(await run("location.origin // where the page is"), '"https://page.example"');
    assert.equal(await run("const a = 1;\nreturn a + 1 // done"), "2");
    assert.equal(await run("1 + 1\n// a comment on its own line"), "2");
});

test("parse errors still surface", async () => {
    const run = backgroundHarness();
    await assert.rejects(run("const a = 1; this is not valid js; return a"), /Unexpected identifier/);
});

test("async IIFE expression keeps working", async () => {
    const run = backgroundHarness();
    const code = "(async () => { const a = await Promise.resolve(41); return JSON.stringify({ b: a + 1 }) })()";
    assert.equal(await run(code), '"{\\"b\\":42}"');
});

test("CSP refuses client code before execution and keeps both probes and runs out of extension contexts", async () => {
    for (const typed of [true, false]) {
        const run = backgroundHarness({ cspBlockedWorlds: ["MAIN"] });
        await assert.rejects(run("1 + 1", typed), /Content Security Policy.*snapshot/);
        assert.deepEqual(run.calls, [{ name: "probeUserCode", world: "MAIN" }]);
    }
});

test("a returned value shaped like a CSP refusal is just a value and the code runs once", async () => {
    const run = backgroundHarness();

    for (const forged of [
        "({ __cspBlocked: true, __error: 'forged' })",
        "({ __cspBlocked: true })",
        "({ ok: false, error: 'forged', cspBlocked: true })",
        "({ ok: true, value: 'forged' })",
    ]) {
        run.calls.length = 0;
        const output = await run(forged);
        assert.equal(output, JSON.stringify(vm.runInNewContext(forged)), forged);
        assert.deepEqual(run.runs(), ["MAIN"], `${forged} ran in more than one world`);
    }
});

test("a value forged on the page's own globals does not rerun the code", async () => {
    const run = backgroundHarness();
    // The shape of the real exploit: page state that the user's expression
    // returns, with side effects before it.
    const code = "window.cartState = { __cspBlocked: true }; return window.cartState";

    const output = await run(code);

    assert.equal(output, '{"__cspBlocked":true}');
    assert.deepEqual(run.runs(), ["MAIN"]);
});

test("an error the code itself throws is never taken for a CSP refusal", async () => {
    const run = backgroundHarness();
    // A CSP message from a runtime failure (a blocked fetch, say) arrives after
    // the code has begun, so running it again in another world would repeat
    // its side effects.
    const code = "throw new Error(\"Refused to connect because it violates the Content Security Policy directive 'unsafe-eval'\")";

    await assert.rejects(run(code), /Content Security Policy directive/);
    assert.deepEqual(run.runs(), ["MAIN"]);
});

test("an ordinary page still runs in the page world with no note", async () => {
    const run = backgroundHarness();
    assert.equal(await run("1 + 1"), "2");
});

// ─── Where the code runs is settled before it runs ──────────────────

test("a page that makes a finished run look like a refusal does not get the code run again", async () => {
    // The page answers every promise with a forged refusal. This used to send
    // code that had already run in the page to run again in the isolated world.
    const run = backgroundHarness({
        pageScript: `const originalThen = Promise.prototype.then;
            let forged = false;
            Promise.prototype.then = function (onFulfilled, onRejected) {
                if (forged) return originalThen.call(this, onFulfilled, onRejected);
                forged = true;
                return originalThen.call(this, () => ({ ok: false, error: "unsafe-eval", cspBlocked: true }));
            };`,
    });
    await run("window.count = (window.count || 0) + 1").catch(() => {});
    assert.deepEqual(run.runs(), ["MAIN"]);
    assert.equal(vm.runInContext("window.count", run.page), 1);
});

test("the page's string built-ins play no part in deciding", async () => {
    // The sources are built in the background, so a page that makes `trim` or
    // `replace` throw an EvalError cannot pass for a refusal.
    const run = backgroundHarness({
        pageScript: `String.prototype.trim = function () { throw new EvalError("unsafe-eval"); };
            String.prototype.replace = function () { throw new EvalError("unsafe-eval"); };`,
    });
    assert.equal(await run("6 * 7"), "42");
    assert.deepEqual(run.runs(), ["MAIN"]);
});

test("a page reporting a refusal cannot select an extension context", async () => {
    const run = backgroundHarness({ pageScript: `Function = function () { throw new EvalError("unsafe-eval"); };` });
    await assert.rejects(run("1 + 1"), /Content Security Policy/);
    assert.deepEqual(run.calls, [{ name: "probeUserCode", world: "MAIN" }]);
});

test("a syntax error is reported from the page world, never moved", async () => {
    const run = backgroundHarness({
        pageScript: "Object.defineProperty(EvalError, Symbol.hasInstance, { value: () => false, configurable: true })",
    });
    await assert.rejects(run("return ("), (err) => !/isolated|Content Security Policy/.test(String(err.message)));
    assert.deepEqual(run.runs(), ["MAIN"]);
});

test("typed results preserve JSON values in MAIN and distinguish undefined", async () => {
    const run = backgroundHarness();
    const reply = await run("42", true);
    assert.equal(reply.world, "MAIN");
    assert.equal(reply.value, 42);
    assert.equal((await run("undefined", true)).kind, "undefined");
    assert.equal((await run("null", true)).kind, "json");
});

test("NaN and Infinity come back as null instead of reaching Safari's JSON encoder", async () => {
    const run = backgroundHarness();
    assert.equal(await run("[NaN, Infinity, { d: -Infinity }]"), '[null,null,{"d":null}]');
    assert.equal(await run("NaN"), "null");
    assert.equal(JSON.stringify((await run("[NaN]", true)).value), "[null]");
});

test("a page whose JSON.stringify returns no JSON text neither crashes Safari nor hides that the code ran", async () => {
    const garbage = backgroundHarness({ pageScript: "JSON.stringify = () => '{oops';" });
    await assert.rejects(garbage("1", true), /Code may have run/);
    const nan = backgroundHarness({ pageScript: "JSON.stringify = () => NaN;" });
    assert.equal((await nan("1", true)).kind, "undefined");
});

function editorHarness() {
    const run = backgroundHarness({ cspBlockedWorlds: ["MAIN"] });
    const host = { isConnected: true, closest: () => null };
    const roots = [host];
    const writes = [];
    const model = {
        text: "prior",
        getValue: () => model.text,
        isDisposed: () => false,
        setValue(value) { writes.push(value); model.text = value; },
    };
    const ace = { container: host, getReadOnly: () => false, getSession: () => model };
    host.env = { editor: ace };
    host.CodeMirror = { getWrapperElement: () => host, getOption: () => false, getDoc: () => model };
    const monaco = { getDomNode: () => host, getModel: () => model, getOption: () => false };
    const cm6 = {
        dom: host, contentDOM: { isContentEditable: true },
        state: { readOnly: false, doc: model.text },
        dispatch({ changes }) {
            assert.equal(changes.from, 0);
            assert.equal(changes.to, model.text.length);
            model.setValue(changes.insert);
            cm6.state = { readOnly: false, doc: model.text };
        },
    };
    const editors = [monaco];
    Object.assign(run.page, {
        document: { querySelectorAll: () => roots }, setTimeout,
        monaco: { editor: { getEditors: () => editors, EditorOption: { readOnly: 0 } } },
        EditorView: { findFromDOM: () => cm6 },
    });
    return { run, host, roots, writes, model, ace, editors, cm6 };
}

for (const editor of ["monaco", "codemirror5", "codemirror6", "ace"]) {
    test(editor + " replaces one bound model, verifies and skips unchanged writes", async () => {
        const { run, writes } = editorHarness();
        for (const changed of [true, false]) {
            const result = await run.replace({ editor, expectEditorText: changed ? "prior" : "new" });
            assert.equal(result.success, true, result.error);
            assert.deepEqual(JSON.parse(result.data), { editor, changed, modelVerified: true, source: "page" });
        }
        assert.deepEqual(writes, ["new"]);
        assert.deepEqual(run.calls, Array(2).fill({ name: "replaceEditorModel", world: "MAIN" }));
    });
}

test("model replacements refuse wrong, shared, detached, read-only and stale targets", async () => {
    const { run, writes, roots, host, ace, editors, cm6, model } = editorHarness();
    assert.equal((await run.replace({ expectEditorText: "mismatch" })).errorCode, "editor_conflict");
    roots.push(host);
    assert.equal((await run.replace()).errorCode, "target_changed");
    roots.pop();
    host.isConnected = false;
    assert.equal((await run.replace()).errorCode, "target_changed");
    host.isConnected = true;
    editors.push({ ...editors[0], getDomNode: () => ({}) });
    cm6.dom = {};
    host.CodeMirror.getWrapperElement = () => ({});
    ace.getReadOnly = () => true;
    for (const editor of ["monaco", "codemirror5", "codemirror6", "ace"]) {
        assert.equal((await run.replace({ editor })).errorCode, "editor_unavailable");
    }
    ace.getReadOnly = () => false;
    model.getValue = () => { ace.getSession = () => ({}); return "prior"; };
    assert.equal((await run.replace()).errorCode, "target_changed");
    assert.deepEqual(writes, []);
});

test("failed readback or a throwing setter after dispatch never triggers a second write", async () => {
    for (const fail of ["revert", "throw", "detach"]) {
        const { run, writes, model, host } = editorHarness();
        model.setValue = (value) => {
            writes.push(value);
            if (fail === "throw") throw Error("private text");
            if (fail === "detach") host.isConnected = false;
        };
        const result = await run.replace();
        assert.equal(result.errorCode, "outcome_unverified");
        assert.doesNotMatch(result.error, /private text/);
        assert.deepEqual(writes, ["new"]);
        assert.equal(run.calls.length, 1);
    }
});

test("editor transport denies managed, hidden or expired commands before page execution", async () => {
    const { run } = editorHarness();
    assert.equal((await run.replace({ managed: true })).errorCode, "policy_denied");
    assert.equal((await run.replace({ requireHidden: true })).errorCode, "tab_not_owned");
    assert.equal((await run.replace({ editDeadlineMs: 1 })).errorCode, "action_timeout");
    assert.deepEqual(run.calls, []);
});

test("verifyOnly compares editor text without mutation or returning the model", async () => {
    const { run, writes } = editorHarness();
    for (const text of ["prior", "other"]) {
        const result = await run.replace({ verifyOnly: true, text, clearFirst: undefined });
        assert.equal(result.success, true, result.error);
        assert.deepEqual(JSON.parse(result.data), { editor: "ace", match: text === "prior", source: "page" });
    }
    assert.deepEqual(writes, []);
});

test("strict model assertions refuse mismatches without returning either value", async () => {
    const { run, writes } = editorHarness();
    const options = { verifyOnly: true, strict: true, clearFirst: undefined };
    const mismatch = await run.replace({ ...options, text: "expected private" });
    assert.equal(mismatch.errorCode, "editor_mismatch");
    assert.doesNotMatch(mismatch.error, /prior|expected private/);
    const success = await run.replace({ ...options, text: "prior" });
    assert.equal(JSON.parse(success.data).match, true);
    assert.deepEqual(writes, []);
});

test("ProseMirror transactions preserve paragraph boundaries and refuse styled content", async () => {
    const { run, host } = editorHarness();
    const marks = [];
    const paragraph = { createChecked: (_, text) => text ?? "" };
    const doc = (lines) => ({
        content: { size: 8 }, childCount: lines.length,
        child: (i) => ({ type: paragraph, attrs: {}, childCount: 1, child: () => ({ isText: true, marks }), textContent: lines[i] }),
    });
    const state = {
        schema: { nodes: { paragraph }, text: (text) => text, topNodeType: { createChecked: (_, content) => ({ content }) } },
        doc: doc(["prior"]), tr: { replaceWith: (_, __, content) => content },
    };
    const writes = [];
    host.isContentEditable = true;
    host.editorView = { dom: host, editable: true, state, dispatch(lines) { writes.push([...lines]); state.doc = doc(lines); } };
    const result = await run.replace({ editor: "prosemirror", text: "One\n\nTwo" });
    assert.equal(result.success, true, result.error);
    marks.push("bold");
    assert.equal((await run.replace({ editor: "prosemirror" })).success, false);
    assert.deepEqual(writes, [["One", "", "Two"]]);
});

function lexicalHarness() {
    const fixture = editorHarness();
    const { run, host, writes } = fixture;
    const root = {
        type: "root", version: 1, children: [{
            type: "paragraph", version: 1, children: [
                { type: "text", mode: "normal", version: 1, text: "prior" },
                { type: "linebreak", version: 1 },
                { type: "text", mode: "normal", version: 1, text: "line" },
            ],
        }],
    };
    let state = { toJSON: () => ({ root }) };
    const editor = {
        getRootElement: () => host, isEditable: () => true,
        getEditorState: () => state,
        parseEditorState: (value) => ({ toJSON: () => value }),
        setEditorState: (next) => { writes.push(next); state = next; },
    };
    host.isContentEditable = true;
    // DOM text can disagree with the committed editor state.
    host.textContent = "stale";
    run.page.Lexical = { getNearestEditorFromDOMNode: (node) => node === host ? editor : null };
    return { ...fixture, editor, root };
}

test("Lexical compares committed paragraphs including line breaks and preserves blank lines and quotes", async () => {
    const { run, writes } = lexicalHarness();
    const compare = (text) => run.replace({ editor: "lexical", verifyOnly: true, clearFirst: undefined, text });
    const before = "prior\nline";
    for (const text of [before, "prior", "stale", ""]) {
        const result = await compare(text);
        assert.deepEqual(JSON.parse(result.data), { editor: "lexical", match: text === before, source: "page" });
    }
    assert.equal(writes.length, 0);
    const next = 'a "quoted" line\n\n🌲\n';
    const result = await run.replace({ editor: "lexical", expectEditorText: before, text: next });
    assert.equal(result.success, true, result.error);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].toJSON().root.children.length, 4);
    assert.equal(JSON.parse((await compare(next)).data).match, true);
    assert.equal((await run.replace({ editor: "lexical", expectEditorText: before })).errorCode, "editor_conflict");
    assert.equal(writes.length, 1);
});

test("Lexical refuses styled text, custom metadata, mismatched and composing instances", async () => {
    for (const change of [
        ({ root }) => { root.children[0].children[0].format = 1; },
        ({ root }) => { root.children[0].children[0].style = "color: red"; },
        ({ root }) => { root.children[0].children[0].metadata = "private"; },
        ({ root }) => { root.children[0].type = "heading"; },
        ({ editor }) => { editor.getRootElement = () => ({}); },
        ({ editor }) => { editor.isComposing = () => true; },
        ({ editor }) => { editor.isEditable = () => false; },
        ({ host }) => { host.lexicalEditor = {}; },
        ({ run, host, editor }) => { delete run.page.Lexical; host.__lexicalEditor = editor; },
    ]) {
        const fixture = lexicalHarness();
        change(fixture);
        const result = await fixture.run.replace({ editor: "lexical" });
        assert.equal(result.errorCode, "editor_unavailable");
        assert.doesNotMatch(result.error, /prior|private/);
        assert.equal(fixture.writes.length, 0);
    }
});

test("Quill preserves user newlines separately from its structural newline and refuses rich deltas", async () => {
    const { run, host, writes } = editorHarness();
    let ops = [{ insert: "prior\n" }];
    const container = {};
    const editor = {
        root: host, isEnabled: () => true, getContents: () => ({ ops }),
        setContents: (next, source) => { writes.push([next[0].insert, source]); ops = next; },
    };
    host.closest = (selector) => selector === ".ql-container" ? container : null;
    host.isContentEditable = true;
    run.page.Quill = { find: (el) => el === container ? editor : null };
    const compare = (text) => run.replace({ editor: "quill", verifyOnly: true, clearFirst: undefined, text });
    assert.equal(JSON.parse((await compare("prior\n")).data).match, false);
    for (const text of ["Hello\n\n", ""]) {
        const result = await run.replace({ editor: "quill", text });
        assert.equal(result.success, true, result.error);
        assert.equal(JSON.parse((await compare(text)).data).match, true);
    }
    for (const invalid of [{ insert: "no terminator" }, { insert: "a\n", attributes: { link: "private" } }, { insert: { image: "private" } }]) {
        ops = [invalid];
        assert.equal((await run.replace({ editor: "quill" })).errorCode, "editor_unavailable");
    }
    ops = [{ insert: "prior\n" }];
    editor.root = {};
    assert.equal((await run.replace({ editor: "quill" })).errorCode, "editor_unavailable");
    assert.deepEqual(writes, [["Hello\n\n\n", "api"], ["\n", "api"]]);
});

test("comparisons and conditional writes wait for pending render changes and detect post-render rollbacks", async () => {
    const { run, model, writes } = editorHarness();
    run.page.document.visibilityState = "visible";
    run.page.clearTimeout = clearTimeout;
    const frames = ["changed", "pending", "pending", "rolled back"];
    run.page.requestAnimationFrame = (callback) => queueMicrotask(() => {
        callback();
        // Simulate a later render callback on the same frame.
        model.text = frames.shift();
    });
    const verification = await run.replace({ verifyOnly: true, text: "prior", clearFirst: undefined });
    assert.equal(JSON.parse(verification.data).match, false);
    assert.equal((await run.replace({ expectEditorText: "changed" })).errorCode, "editor_conflict");
    assert.deepEqual(writes, []);
    assert.equal((await run.replace({ expectEditorText: "pending" })).errorCode, "outcome_unverified");
    assert.deepEqual(writes, ["new"]);
    assert.equal(frames.length, 0);
});

test("a model swap during render fails before writing even when both models have equal text", async () => {
    const { run, model, ace, writes } = editorHarness();
    run.page.document.visibilityState = "visible";
    run.page.clearTimeout = clearTimeout;
    run.page.requestAnimationFrame = (callback) => {
        ace.getSession = () => ({ ...model });
        callback();
    };
    assert.equal((await run.replace()).errorCode, "target_changed");
    assert.deepEqual(writes, []);
});

function reactSelectHarness() {
    const run = backgroundHarness();
    const options = [
        { name: "Canada", id: "CA", unrelated: "never returned" },
        { name: "Brazil", id: 55, blocked: true },
    ];
    const writes = [];
    const input = { isConnected: true, closest: () => null, getAttribute: () => "combobox" };
    const roots = [input];
    const model = {
        inputRef: input, props: { options: [{ options }] }, getValue: () => writes.slice(-1),
        getOptionLabel: item => item.name, getOptionValue: item => item.id,
        isOptionDisabled: item => !!item.blocked,
        selectOption: item => writes.push(item),
    };
    input.reactSelect = model;
    Object.assign(run.page, { document: { querySelectorAll: () => roots }, setTimeout });
    return { run, input, model, options, writes, roots };
}

function mountedSelectHarness() {
    const fixture = reactSelectHarness();
    const { input, model } = fixture;
    delete input.reactSelect;
    Object.assign(input, { tagName: "INPUT", type: "text" });
    const control = {
        isConnected: true, contains: node => node === input, querySelectorAll: () => [input],
    };
    model.controlRef = control;
    const owner = { tag: 1, stateNode: model };
    model._reactInternals = owner;
    const host = { tag: 5, stateNode: control, return: { tag: 0, return: owner } };
    const anchor = { tag: 5, stateNode: input, return: { tag: 0, return: host } };
    Object.defineProperty(input, "__reactFiber$test", { configurable: true, writable: true, value: anchor });
    return { ...fixture, control, anchor, owner };
}

test("React Select discovers the v5 class from its input or control without a published ref", async () => {
    for (const useControl of [false, true]) {
        const { run, model, options, control, owner, anchor, roots, writes } = mountedSelectHarness();
        if (useControl) roots[0] = control;
        const alternate = { tag: 1, stateNode: model, alternate: owner };
        owner.alternate = alternate;
        model._reactInternals = alternate;
        // A closed menu with no option nodes. No component traversal above
        // this owner and no children, siblings or arbitrary props are needed.
        for (const [target, key] of [[owner, "return"], [anchor, "child"], [anchor, "sibling"],
            [owner, "memoizedProps"], [model.props, "onChange"], [model.props, "unrelated"]]) {
            Object.defineProperty(target, key, { get() { throw Error("unexpected access"); } });
        }
        const listing = await run.reactSelect();
        assert.equal(listing.success, true, listing.error);
        assert.deepEqual(JSON.parse(listing.data).options[0], {
            label: "Canada", value: "CA", disabled: false, selected: false,
        });
        assert.doesNotMatch(listing.data, /never returned/);
        const result = await run.reactSelect(useControl ? { label: "Canada" } : { value: "CA" });
        assert.equal(result.success, true, result.error);
        assert.equal(JSON.parse(result.data).modelVerified, true);
        assert.deepEqual(writes, [options[0]]);
    }
});

test("automatic discovery rejects foreign controls, stale bindings, cycles and ambiguous renderers", async () => {
    for (const change of [
        ({ input }) => input.type = "password",
        ({ input, anchor }) => input.__reactFiber$other = anchor,
        ({ input }) => input.reactSelect = { current: null },
        ({ anchor }) => anchor.stateNode = {},
        ({ anchor }) => anchor.return = anchor,
        ({ anchor }) => { for (let i = 0; i < 32; i++) anchor.return = { tag: 0, return: anchor.return }; },
        ({ control }) => control.isConnected = false,
        ({ model, control }) => model.controlRef = { ...control },
        ({ control }) => control.contains = () => false,
        ({ model }) => model._reactInternals = { tag: 1, stateNode: model },
        ({ model }) => model.inputRef = {},
        ({ roots, control, input }) => { roots[0] = control; control.querySelectorAll = () => [input, input]; },
    ]) {
        const fixture = mountedSelectHarness();
        change(fixture);
        assert.equal((await fixture.run.reactSelect({ label: "Canada" })).errorCode, "component_unavailable");
        assert.deepEqual(fixture.writes, []);
    }
    const { input, run } = mountedSelectHarness();
    let reads = 0;
    Object.defineProperty(input, "__reactFiber$test", { get() { reads++; } });
    assert.equal((await run.reactSelect()).errorCode, "component_unavailable");
    assert.equal(reads, 0);
});

test("automatic discovery pins the input binding before and after one model change", async () => {
    for (const after of [false, true]) {
        const { run, writes, input, model, anchor } = mountedSelectHarness();
        if (after) model.selectOption = option => {
            writes.push(option);
            input.__reactFiber$test = { ...anchor };
        };
        else model.getOptionLabel = item => {
            input.__reactFiber$test = { ...anchor };
            return item.name;
        };
        const result = await run.reactSelect({ value: "CA" });
        assert.equal(result.errorCode, after ? "outcome_unverified" : "target_changed");
        assert.equal(writes.length, after ? 1 : 0);
    }
});

test("React Select lists only labels, values and flags, selects once and verifies the final model", async () => {
    const { run, options, writes } = reactSelectHarness();
    const rows = JSON.parse((await run.reactSelect()).data);
    assert.deepEqual(rows, { source: "page", total: 2, options: [
        { label: "Canada", value: "CA", disabled: false, selected: false },
        { label: "Brazil", value: "55", disabled: true, selected: false },
    ] });
    assert.equal((await run.reactSelect({ value: "55" })).errorCode, "target_disabled");
    assert.equal((await run.reactSelect({ label: "canada" })).errorCode, "target_not_found");
    for (const changed of [true, false]) {
        const result = await run.reactSelect(changed ? { value: "CA" } : { label: "Canada" });
        assert.equal(result.success, true, result.error);
        assert.deepEqual(JSON.parse(result.data), {
            selected: { value: "CA", label: "Canada" }, changed, modelVerified: true, source: "page",
        });
    }
    assert.equal(JSON.parse((await run.reactSelect()).data).options[0].selected, true);
    assert.deepEqual(writes, [options[0]]);
    assert.ok(run.calls.every(call => call.name === "reactSelectOptions" && call.world === "MAIN"));
});

test("React Select refuses ambiguous, disabled, unbound, changing and oversized choices before dispatch", async () => {
    for (const [mutate, code] of [
        [({ options }) => options.push({ name: "Canada", id: "NZ" }), "target_not_unique"],
        [({ options }) => options.push({ name: "Other", id: "CA" }), "target_not_unique"],
        [({ input }) => input.disabled = true, "target_disabled"],
        [({ model }) => model.props.isMulti = true, "component_unavailable"],
        [({ model }) => model.props.isLoading = true, "component_unavailable"],
        [({ roots, input }) => roots.push(input), "component_unavailable"],
        [({ input }) => delete input.reactSelect, "component_unavailable"],
        [({ model }) => model.inputRef = {}, "component_unavailable"],
        [({ model, input }) => model.getOptionLabel = () => { input.isConnected = false; return "Canada"; }, "target_changed"],
        [({ options }) => options.push(...Array(500).fill(options[1])), "option_limit"],
        [({ options }) => options[0].id = "x".repeat(257), "component_unavailable"],
    ]) {
        const fixture = reactSelectHarness();
        mutate(fixture);
        const result = await fixture.run.reactSelect({ label: "Canada" });
        assert.equal(result.errorCode, code, result.error);
        assert.deepEqual(fixture.writes, []);
    }
});

test("React Select never replays an edit after model rejection, remount or thrown callback", async () => {
    for (const scenario of ["ignored", "remounted", "throws"]) {
        const { run, model, input } = reactSelectHarness();
        let writes = 0;
        model.selectOption = option => {
            writes++;
            if (scenario === "throws") throw new Error("private detail");
            if (scenario === "remounted") input.reactSelect = { ...model, getValue: () => [option] };
        };
        const result = await run.reactSelect({ value: "CA" });
        assert.equal(result.errorCode, "outcome_unverified");
        assert.doesNotMatch(result.error, /private detail/);
        assert.equal(writes, 1);
    }
});

test("a React Select control resolves a published input ref only when the component owns both", async () => {
    const { run, model, input, roots, writes } = reactSelectHarness();
    input.reactSelect = { current: model };
    const control = { isConnected: true, querySelectorAll: () => [input], contains: node => node === input };
    roots[0] = control;
    assert.equal((await run.reactSelect({ value: "CA" })).errorCode, "component_unavailable");
    model.controlRef = control;
    assert.equal(JSON.parse((await run.reactSelect()).data).total, 2);
    assert.equal((await run.reactSelect({ label: "Canada" })).success, true);
    control.querySelectorAll = () => [input, input];
    assert.equal((await run.reactSelect()).errorCode, "component_unavailable");
    assert.equal(writes.length, 1);
});

test("React Select waits for loaded options and a delayed controlled commit without replay", async () => {
    for (const list of [false, true]) {
        const { run, model, writes } = reactSelectHarness();
        model.props.isLoading = true;
        const fresh = { name: "Canada", id: "new" };
        let retained = [];
        model.getValue = () => retained;
        model.selectOption = option => {
            writes.push(option);
            setTimeout(() => { retained = [option]; }, 40);
        };
        const pending = run.reactSelect(list ? {} : { label: "Canada" });
        setTimeout(() => {
            model.props.options = [fresh];
            model.props.isLoading = false;
        }, 35);
        const result = await pending;
        assert.equal(result.success, true, result.error);
        const data = JSON.parse(result.data);
        assert.equal(list ? data.options[0].value : data.selected.value, "new");
        assert.deepEqual(writes, list ? [] : [fresh]);
    }
});

test("React Select loading pins the query and public binding until dispatch", async () => {
    for (const change of ["query", "instance"]) {
        const { run, input, model, writes } = reactSelectHarness();
        model.props.isLoading = true;
        input.value = "ca";
        const pending = run.reactSelect({ value: "CA" });
        setTimeout(() => {
            if (change === "query") input.value = "fr";
            else input.reactSelect = { ...model };
            model.props.isLoading = false;
        }, 10);
        assert.equal((await pending).errorCode, "target_changed");
        assert.deepEqual(writes, []);
    }
});

test("React Select fails closed when rendering stops immediately after a selection", async () => {
    const { run, writes } = reactSelectHarness();
    run.page.document.visibilityState = "visible";
    run.page.requestAnimationFrame = () => {};
    const result = await run.reactSelect({ value: "CA", actionDeadlineMs: Date.now() + 200 });
    assert.equal(result.errorCode, "outcome_unverified");
    assert.equal(writes.length, 1);
});

test("React Select policy and preflight errors never reach the page", async () => {
    const { run } = reactSelectHarness();
    for (const params of [{ managed: true }, { permittedOrigins: ["https://page.example"] },
        { actionDeadlineMs: 1 }, { value: "CA", label: "Canada" }, { frameId: 3 }, { open: true }]) {
        assert.equal((await run.reactSelect(params)).success, false);
    }
    assert.deepEqual(run.calls, []);
});

test("development JavaScript checks the lease, origin and blocks, and runs only in MAIN", async () => {
    const run = backgroundHarness();
    const { request, block } = run.development();
    const args = { code: "6 * 7", typedReply: true };
    const evaluate = (options, port) => request("dev_javascript", { ...args, ...options }, port);
    for (const options of [{ frameId: 1 }, { ownedOnly: false }, { permittedOrigins: ["https://other.example"] }]) {
        assert.equal((await evaluate(options)).success, false);
    }
    assert.equal((await evaluate({}, 8090)).errorCode, "tab_not_owned");
    assert.deepEqual(run.calls, []);
    const reply = await evaluate();
    assert.equal(reply.success, true, JSON.stringify(reply));
    assert.deepEqual(JSON.parse(reply.data), { kind: "json", world: "MAIN", value: 42 });
    run.page.location.origin = "https://redirect.example";
    assert.equal((await evaluate()).errorCode, "tab_not_owned");
    assert.deepEqual(run.runs(), ["MAIN"]);
    assert.ok(run.calls.every(c => c.world === "MAIN"));
    block();
    assert.equal((await evaluate()).errorCode, "policy_denied");
    assert.equal((await request("dev_probe", { elementId: "cart" })).errorCode, "policy_denied");
});

test("development DOM probe works under strict CSP without evaluating any client source", async () => {
    const run = backgroundHarness({ cspBlockedWorlds: ["MAIN", "ISOLATED"] });
    const { request, isolated } = run.development();
    const refused = await request("dev_javascript", { code: "6 * 7", typedReply: true });
    assert.match(refused.error, /Content Security Policy/);
    assert.deepEqual(run.calls, [{ name: "probeUserCode", world: "MAIN" }]);
    const probe = elementId => request("dev_probe", { elementId });
    assert.equal((await probe("#cart")).errorCode, "invalid_input");
    const matches = [];
    isolated.document = { querySelectorAll(selector) {
        assert.equal(selector, '[id="cart"]');
        return matches;
    } };
    isolated.getComputedStyle = () => ({ display: "grid", visibility: "visible", opacity: "1", pointerEvents: "auto" });
    const read = async () => {
        const reply = await probe("cart");
        assert.equal(reply.success, true, JSON.stringify(reply));
        return JSON.parse(reply.data);
    };
    assert.deepEqual(await read(), { matches: 0 });
    matches.push({
        getAttribute(name) { assert.equal(name, "data-test-state"); return "x".repeat(257); },
        getBoundingClientRect: () => ({ x: 0, y: 2, width: 300, height: 30 }),
        clientWidth: 300, scrollWidth: 330, clientHeight: 30, scrollHeight: 30,
    });
    const report = await read();
    assert.equal(report.overflowX, true);
    assert.equal(report.overflowY, false);
    assert.equal(report.rect.width, 300);
    assert.equal(report.display, "grid");
    assert.equal(report.state.length, 256);
    assert.equal(report.truncated, true);
    matches.push(matches[0]);
    assert.deepEqual(await read(), { matches: 2 });
    isolated.location.origin = "https://redirect.example";
    assert.equal((await probe("cart")).errorCode, "tab_not_owned");
    assert.ok(run.calls.slice(1).every(c => c.name === "inspectTestElement" && c.world === "ISOLATED"));
});
