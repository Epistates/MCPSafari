import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { createHash } from "node:crypto";

import { handshakeGlobals } from "./helpers/bridge-handshake.mjs";
import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// The page refuses native input when Safari's own controls hold the keyboard.
// The server can move the keyboard into the page through Accessibility, but only
// after it has confirmed that the window in front is this tab's, so the refusal
// carries the window's frame and the tab's title for it to check.
function loadBackground({ contentReply, prepare, url = "https://forms.example/apply" }) {
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: { executeScript: async () => [{ result: { visible: true, hasFocus: true } }] },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            query: async () => [{ id: 7, active: true, windowId: 3 }],
            get: async (id) => ({ id, active: true, windowId: 3, url, title: "Nominations" }),
            update: async () => {},
            sendMessage: async (_tabId, message) => contentReply(message.action),
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
            onActivated: { addListener() {} },
        },
        action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, setBadgeTextColor: async () => {}, setTitle: async () => {} },
        webNavigation: { getAllFrames: async () => [{ frameId: 0, parentFrameId: -1, url }] },
        windows: {
            update: async () => {},
            get: async (id) => ({ id, left: 40, top: 60, width: 1200, height: 900, state: "normal", focused: true }),
        },
    };
    const context = vm.createContext({
        // The address goes to the server as a SHA-256 digest, which needs WebCrypto.
        ...handshakeGlobals,
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        Error,
        Promise,
        URL,
        setTimeout: (callback, ms) => { if ((ms || 0) <= 400) queueMicrotask(callback); return 0; },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);
    if (prepare) prepare(browser, context);
    return (action, params) => vm.runInContext(
        `handleRequest(${JSON.stringify({ id: "r1", action, params: { tabId: 7, ...params } })})`,
        context
    );
}

const unfocused = () => ({
    data: null,
    error: "The page does not have focus, so native key events would go to whatever does",
    errorCode: "native_input_focus_failed",
    retryable: true,
    recoveryAction: "retry",
});

for (const [action, params] of [
    ["native_press_key", { key: "a" }],
    ["native_type_text", { selector: "#q", text: "x" }],
    ["native_pointer", { selector: "#q" }],
]) {
    test(`a ${action} refused for page focus names the tab's window for the server to check`, async () => {
        const request = loadBackground({ contentReply: unfocused });

        const response = await request(action, params);

        assert.equal(response.success, false);
        assert.equal(response.errorCode, "native_input_focus_failed");
        assert.deepEqual(JSON.parse(response.data), {
            nativeTarget: { left: 40, top: 60, width: 1200, height: 900, title: "Nominations", urlDigest: digest("https://forms.example/apply") },
        });
    });
}

const digest = (text) => createHash("sha256").update(text).digest("hex");

// The address itself never crosses the bridge, and its fragment is left out:
// the server compares against the page's address, which a jump within the page
// doesn't change.
test("the tab's address goes to the server as a digest without its fragment", async () => {
    const request = loadBackground({ contentReply: unfocused, url: "https://forms.example/apply?token=s3cret#dates" });

    const response = await request("native_press_key", { key: "a" });

    assert.equal(JSON.parse(response.data).nativeTarget.urlDigest, digest("https://forms.example/apply?token=s3cret"));
    assert.equal(response.data.includes("s3cret"), false);
});

test("a native refusal for any other reason carries nothing for the server", async () => {
    const request = loadBackground({
        contentReply: () => ({
            data: null,
            error: "Native typing requires an editable text control; received <div>",
            errorCode: "unsupported_native_target",
            retryable: false,
            recoveryAction: "use_synthetic_input",
        }),
    });

    const response = await request("native_type_text", { selector: "#q", text: "x" });

    assert.equal(response.errorCode, "unsupported_native_target");
    assert.equal(response.data, null);
});

// Safari measures screenY from the top of the window's own display, so the
// points' own screen guess is off on a second display. The server places them
// from where Accessibility shows this window's page, and checks that the window
// under them is this one, so every pointer result names the window as well.
test("native pointer points come with the tab's window for the server to place them in", async () => {
    const request = loadBackground({
        contentReply: () => ({ data: { from: { x: 160, y: 290, pageX: 60, pageY: 65 }, pageWidth: 1185 }, error: null }),
    });

    const response = await request("native_pointer", { selector: "#q" });

    assert.equal(response.success, true);
    assert.deepEqual(JSON.parse(response.data), {
        from: { x: 160, y: 290, pageX: 60, pageY: 65 },
        pageWidth: 1185,
        nativeTarget: { left: 40, top: 60, width: 1200, height: 900, title: "Nominations", urlDigest: digest("https://forms.example/apply") },
    });
});

test("direct press binds one selected tab, measures without taking focus and hashes page identity", async () => {
    const url = "https://forms.example/apply?secret=test#staff";
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url, title: "Nominations" };
    const messages = [];
    let siblings = [], liveUrl = url;
    const request = loadBackground({
        url,
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => [tab, ...siblings];
            browser.windows.update = browser.tabs.update = browser.scripting.executeScript = () => assert.fail("unexpected activation");
        },
        contentReply(action) {
            messages.push(action);
            return { data: { href: liveUrl, id: "save", kind: "button", x: 50, y: 30, width: 100, height: 25, pageWidth: 600 } };
        },
    });
    const params = { uid: "f0e120", native: true, axPress: true };
    const result = await request("native_ax_press", params);
    assert.equal(result.success, true, result.error);
    const data = JSON.parse(result.data);
    assert.equal(data.idDigest, createHash("sha256").update("save").digest("hex"));
    assert.equal(data.addressDigest, createHash("sha256").update(url).digest("hex"));
    assert.doesNotMatch(result.data, /save|secret|staff/);
    assert.deepEqual(messages, ["measure_ax_button"]);
    for (const invalid of [{ uid: "f7e1" }, { native: false }, { force: true }, { axPress: false }]) {
        assert.equal((await request("native_ax_press", { ...params, ...invalid })).success, false);
    }
    tab.active = false;
    assert.equal((await request("native_ax_press", params)).success, false);
    assert.equal(messages.length, 1);
    tab.active = true;
    siblings = [{ ...tab, active: false, id: 8 }];
    assert.equal((await request("native_ax_press", params)).success, false);
    siblings = [];
    liveUrl += "-changed";
    assert.equal((await request("native_ax_press", params)).success, false);
});

test("AX text replacement requires an active HTTPS tab and measures without delivering text", async () => {
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url: "https://forms.example/apply", title: "Nominations" };
    const messages = [];
    const token = crypto.randomUUID();
    let kind = "text";
    const request = loadBackground({
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => [tab];
            browser.windows.update = browser.tabs.update = browser.scripting.executeScript = () => assert.fail("unexpected activation");
            browser.tabs.sendMessage = async (id, message) => {
                assert.equal(id, tab.id);
                messages.push(message);
                return { data: { href: tab.url, id: "description", kind, token, x: 5, y: 3,
                    width: 80, height: 25, pageWidth: 600, value: "should never cross bridge" } };
            };
        },
    });
    const params = { uid: "f0e120", native: true, axSetValue: true, clearFirst: true,
        targetLength: 2, multiline: false, valueDigest: digest("old") };
    const result = await request("native_ax_text", params);
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.data).token, token);
    assert.doesNotMatch(result.data, /description|should never/);
    assert.equal(messages[0].action, "measure_ax_text");
    assert.equal(messages[0].params.valueDigest, params.valueDigest);
    assert.equal(messages[0].frameId, 0);
    const selection = { axSelectionStart: 1, axSelectionEnd: 3 };
    assert.equal((await request("native_ax_text", { ...params, ...selection })).success, true);
    assert.equal(messages[1].params.axSelectionStart, 1);
    assert.equal(messages[1].params.axSelectionEnd, 3);
    kind = "search";
    assert.equal(JSON.parse((await request("native_ax_text", params)).data).kind, "search");
    for (const invalid of [{ axSelectionStart: 1 }, { axSelectionEnd: 1 }, { ...selection, axSelectionStart: -1 },
        { ...selection, axSelectionEnd: 0 }, { ...selection, axSelectionEnd: 1001 }, { ...selection, axSelectionStart: 1.5 }]) {
        assert.equal((await request("native_ax_text", { ...params, ...invalid })).success, false);
    }
    for (const invalid of [{ uid: "f2e4" }, { native: false }, { text: "direct" }, { axExpectedValue: "old" },
        { axSetValue: false }, { submitKey: "Enter" }, { valueDigest: "" }, { targetLength: 1001 }, { clearFirst: false }]) {
        assert.equal((await request("native_ax_text", { ...params, ...invalid })).success, false);
    }
    for (const delta of [{ active: false }, { active: true, incognito: true }, { incognito: undefined },
        { incognito: false, url: "http://forms.example/apply" }]) {
        Object.assign(tab, delta);
        assert.equal((await request("native_ax_text", params)).success, false);
    }
    assert.equal(messages.length, 3);
});

test("AX link verification sends only a same-origin HTTPS destination digest", async () => {
    const tab = { id:7, windowId:3, active:true, incognito:false, url:"https://forms.example/apply", title:"Apply" };
    let destination = "https://forms.example/item?secret=one#part";
    const request = loadBackground({
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => [tab];
        },
        contentReply() {
            return { data:{ href:tab.url, id:"next", kind:"link", destination,
                x:10, y:20, width:40, height:20, pageWidth:800 } };
        },
    });
    const press = () => request("native_ax_press", { uid:"f0e5", native:true, axPress:true });
    const reply = await press();
    assert.equal(reply.success, true, reply.error);
    assert.equal(JSON.parse(reply.data).destinationDigest, createHash("sha256").update(destination).digest("hex"));
    assert.doesNotMatch(reply.data, /secret|part|item/);
    for (destination of [undefined, "https://elsewhere.example/", "https://user@forms.example/", "http://forms.example/"]) {
        assert.equal((await press()).success, false);
    }
});

test("point AX press remeasures after tab checks and refuses stale identity or geometry", async () => {
    const url = "https://forms.example/apply";
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url, title: "Form" };
    const params = { native: true, axPress: true, x: 37, y: 82 };
    const point = { x: 37, y: 82, scrollX: 20, scrollY: 50 };
    const measured = { id: "save", href: url, kind: "button", token: crypto.randomUUID(), point,
        x: 50, y: 120, width: 100, height: 25, pageWidth: 600 };
    let changed = {}, measurements = 0;
    const request = loadBackground({
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => [tab];
            browser.windows.update = browser.tabs.update = () => assert.fail("unexpected activation");
            browser.tabs.sendMessage = async (id, message) => {
                assert.equal(id, 7);
                assert.equal(message.action, "measure_ax_button");
                assert.equal(message.frameId, 0);
                assert.equal(message.params.uid, undefined);
                assert.equal(message.params.x, params.x);
                assert.equal(message.params.y, params.y);
                return { data: measurements++ % 2 ? { ...measured, ...changed } : measured };
            };
        },
    });
    const response = await request("native_ax_press", params);
    assert.equal(response.success, true, response.error);
    const target = JSON.parse(response.data);
    assert.deepEqual(target.point, point);
    assert.equal(target.token, undefined);
    assert.equal(measurements, 2);
    for (const invalid of [{ x: -1 }, { uid: "f0e4" }, { y: undefined }, { y: "23" }]) {
        assert.equal((await request("native_ax_press", { ...params, ...invalid })).success, false);
    }
    assert.equal(measurements, 2);
    for (changed of [{ token: crypto.randomUUID() }, { id: "other" }, { x: 51 }, { kind: "checkbox" },
        { point: { ...point, scrollX: 23 } }, { point: undefined }, { href: url + "#different" }]) {
        assert.equal((await request("native_ax_press", params)).success, false);
    }
});

test("native chooser pins one granted active tab and sends one observer message per phase without activation", async () => {
    const url = "https://forms.example/apply?secret=test#staff";
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url, title: "Upload" };
    const messages = [];
    const win = { id: 3, left: 0, top: 0, width: 1200, height: 800, state: "normal", focused: true };
    let duplicate = false;
    const call = loadBackground({
        url,
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => duplicate ? [tab, { ...tab, id: 8 }] : [tab];
            browser.windows.get = async () => win;
            browser.tabs.sendMessage = async (tabId, message, target) => {
                messages.push([tabId, message.action, message.frameId, target.frameId, message.params.permittedOrigins[0]]);
                if (message.action === "picker_arm") return { data: {
                    href: url, id: "private-input", kind: "file", x: 11, y: 15, width: 25, height: 50, pageWidth: 880,
                } };
                if (message.action === "picker_status") return { data: { opened: true } };
                if (message.action === "picker_result") return { data: { pickerVerified: true, files: 1 } };
                return undefined;
            };
            browser.windows.update = browser.tabs.update = browser.scripting.executeScript = () => assert.fail("unexpected activation");
        },
    });
    const params = { nativePicker: true, transfer: { id: "private-transfer", frameId: 0 } };
    const target = { ...params, selector: "#private-input", actionDeadlineMs: Date.now() + 45000 };
    const reply = await call("picker_arm", target);
    assert.equal(reply.success, true, reply.error);
    const data = JSON.parse(reply.data);
    assert.equal(data.idDigest, digest("private-input"));
    assert.equal(data.addressDigest, digest(url));
    assert.equal(data.nativeTarget.urlDigest, digest(url.split("#")[0]));
    assert.equal(data.kind, "file");
    assert.doesNotMatch(reply.data, /private|secret|staff/);
    win.focused = false;
    assert.deepEqual(JSON.parse((await call("picker_status", params)).data), { opened: true });
    assert.deepEqual(JSON.parse((await call("picker_result", params)).data), { pickerVerified: true, files: 1 });
    for (const delta of [{}, { nativePicker: false }, { transfer: { id: "wrong", frameId: 3 } }, { frameId: 2 },
        { managed: true }, { tabId: null }, { uid: "f1e2" }]) {
        assert.equal((await call("picker_arm", { ...target, ...delta })).success, false);
        win.focused = true;
    }
    tab.active = false;
    assert.equal((await call("picker_status", params)).success, false);
    tab.active = true;
    tab.incognito = true;
    assert.equal((await call("picker_arm", target)).success, false);
    tab.incognito = false;
    assert.deepEqual(messages, ["picker_arm", "picker_status", "picker_result"].map(action => [7, action, 0, 0, "https://forms.example"]));
    duplicate = true;
    assert.equal((await call("picker_arm", target)).success, false);
});

test("AX label binding rechecks a stable control and sends only a digest", async () => {
    const url = "https://forms.example/apply";
    const tab = { id: 7, windowId: 3, active: true, incognito: false, url, title: "Form" };
    const control = { label: "Save draft", href: url, kind: "button", token: crypto.randomUUID(),
        x: 50, y: 120, width: 100, height: 25, pageWidth: 600 };
    let changed = {}, measurements = 0;
    const request = loadBackground({
        prepare(browser, context) {
            vm.runInContext('grantedOrigins.add("https://forms.example")', context);
            browser.tabs.get = async () => tab;
            browser.tabs.query = async () => [tab];
        },
        contentReply() {
            return { data: measurements++ % 2 ? { ...control, ...changed } : control };
        },
    });
    const press = () => request("native_ax_press", { uid: "f0e5", native: true, axPress: true });
    const result = await press();
    assert.equal(result.success, true, result.error);
    assert.equal(JSON.parse(result.data).labelDigest, digest(control.label));
    assert.doesNotMatch(result.data, /Save draft|idDigest/);
    assert.equal(measurements, 2);
    for (changed of [{ token: crypto.randomUUID() }, { label: "Other" }, { id: "save" }, { x: 51 }]) {
        assert.equal((await press()).success, false);
    }
    control.id = "save";
    assert.equal((await press()).success, false);
    delete control.label;
    changed = {};
    const selectorPress = extra => request("native_ax_press", { native:true, axPress:true, selector:"button.save", ...extra });
    assert.equal((await selectorPress()).success, true);
    changed = { token: crypto.randomUUID() };
    assert.equal((await selectorPress()).success, false);
    for (const invalid of [{ uid:"f0e5" }, { x:1, y:2 }, { selector:" " }, { selector:"x".repeat(1025) }]) {
        assert.equal((await selectorPress(invalid)).success, false);
    }
});
