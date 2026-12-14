import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { contentScriptSource } from "./helpers/extension-sources.mjs";

const source = contentScriptSource();

// Minimal stand-ins for the DOM file APIs content.js uses. Node has File but
// neither DataTransfer nor DragEvent.
class FakeDataTransfer {
    constructor() {
        this.files = [];
        this.items = { add: (file) => this.files.push(file) };
    }
}

class FakeEvent {
    constructor(type, options = {}) {
        this.type = type;
        Object.assign(this, options);
    }
}

function makeElement(overrides = {}) {
    return {
        tagName: "DIV",
        events: [],
        attributes: {},
        setAttribute(name, value) { this.attributes[name] = value; },
        removeAttribute(name) { delete this.attributes[name]; },
        scrollIntoView() {},
        getBoundingClientRect: () => ({ left: 10, top: 20, width: 100, height: 50 }),
        querySelector: () => null,
        dispatchEvent(event) {
            this.events.push(event);
            return true;
        },
        ...overrides,
    };
}

function makeFileInput(overrides = {}) {
    return makeElement({ tagName: "INPUT", type: "file", files: [], ...overrides });
}

const STAGED_IDLE_MS = 60_000;
const MAIN_WORLD_TIMEOUT_MS = 3000;

// Loads content.js against a fake document whose querySelector returns `target`.
// Bridge requests are collected; `call.reply(request, reply)` answers one the
// way file-drop.js would, `call.timeout()` fires the bridge timeout, and
// `call.idle()` lets the staged files' idle timers run out.
function loadContent(target, { preview = null, gallery = [], nativeBase64 = false, clipboardEvent = FakeEvent } = {}) {
    let targets = [target];
    let runtimeListener;
    let messageListener;
    const timers = new Map();
    let nextTimer = 1;
    const bridgeRequests = [];
    const window = {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        addEventListener: (_type, fn) => { messageListener = fn; },
        removeEventListener() {},
        postMessage(message) {
            if (message.type !== "probe_drop") return bridgeRequests.push(message);
            if (!window.noHelper) messageListener({ source: window, data: { source: "MCPSafariPage", id: message.id, data: { ready: true } } });
        },
    };
    window.top = window;
    // Safari 18.2 decodes natively; Node does not, so the fallback is what runs
    // unless a test asks for the native form.
    class ContentUint8Array extends Uint8Array {}
    if (nativeBase64) {
        ContentUint8Array.fromBase64 = (text) => {
            ContentUint8Array.decodedNatively += 1;
            return new Uint8Array(Buffer.from(text, "base64"));
        };
        ContentUint8Array.decodedNatively = 0;
    }

    Object.assign(window, { origin: "https://forms.example", innerWidth: 900, innerHeight: 650, scrollX: 0, scrollY: 12 });
    const page = {
        URL: window.origin + "/apply", scrollingElement: { scrollWidth: 900 },
        elementFromPoint: () => targets[0],
        visibilityState: "visible",
        hasFocus: () => true,
        addEventListener() {},
        removeEventListener() {},
        querySelector: () => targets[0],
        querySelectorAll(selector) {
            if (selector === "*") return [];
            if (selector === "#preview") return preview ? [preview] : [];
            if (selector.startsWith("img,video,image,")) return gallery;
            return targets;
        },
    };
    vm.runInNewContext(source, {
        browser: {
            runtime: {
                onMessage: { addListener: (fn) => { runtimeListener = fn; } },
            },
        },
        Node: { ELEMENT_NODE: 1 },
        document: page,
        window,
        // The isolated world always has one; request ids come from it.
        crypto: globalThis.crypto,
        setTimeout: (fn, ms) => {
            const id = nextTimer++;
            timers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        atob,
        Uint8Array: ContentUint8Array,
        Blob,
        File,
        DataTransfer: FakeDataTransfer,
        Event: FakeEvent,
        ClipboardEvent: clipboardEvent,
        DragEvent: FakeEvent,
    });

    const fire = (ms) => {
        for (const [id, timer] of timers) {
            if (typeof ms === "function" ? !ms(timer.ms) : timer.ms !== ms) continue;
            timers.delete(id);
            timer.fn();
            return true;
        }
        return false;
    };
    const call = (action, params, frameId = 0) => new Promise((resolve) => {
        runtimeListener({ action, params, frameId }, {}, resolve);
    });
    call.page = page;
    call.setTargets = (...elements) => { targets = elements; };
    call.bridgeRequests = bridgeRequests;
    call.reply = (request, reply) => {
        messageListener({ source: window, data: { source: "MCPSafariPage", id: request.id, ...reply } });
    };
    call.timeout = () => fire(MAIN_WORLD_TIMEOUT_MS) || fire(250);
    call.pollPreview = () => fire(100);
    // The picker arms its timer with `deadline - Date.now()`, so a millisecond
    // that passes in between makes it 44999.
    call.expirePicker = () => fire((ms) => ms > 44000 && ms <= 45000);
    call.idle = () => { while (fire(STAGED_IDLE_MS)); };
    call.decodedNatively = () => ContentUint8Array.decodedNatively;
    call.disableHelper = () => { window.noHelper = true; };
    return call;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

const PNG = { name: "shot.png", type: "image/png", bytes: Buffer.from([137, 80, 78, 71]) };
const TXT = { name: "note.txt", type: "text/plain", bytes: Buffer.from("hi") };

// Sends files the way the server does: `stage_files` against the target, then a
// chunk at a time. Answers with the staging reply and the transfer to name in
// the action.
async function sendFiles(call, intent, target, files, chunkSize = 3) {
    const staged = await call("stage_files", {
        ...target,
        intent,
        files: files.map(({ name, type, bytes }) => ({ name, type, size: bytes.length })),
    }, ["upload_picker", "picker_arm"].includes(intent) ? 0 : 4);
    if (staged.error) return { staged };
    const transfer = { id: staged.data.transferId, frameId: staged.data.frameId };
    for (const [file, { bytes }] of files.entries()) {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const data = bytes.subarray(offset, offset + chunkSize).toString("base64");
            const reply = await call("file_chunk", { transfer, file, offset, data });
            assert.equal(reply.error, null, reply.error);
        }
    }
    return { staged, transfer };
}

const bytesOf = async (file) => Buffer.from(await file.arrayBuffer());
// A reply as the background receives it: Safari carries it across as JSON, which
// also leaves the script's own realm behind.
const asSent = (value) => JSON.parse(JSON.stringify(value));

test("upload_file assigns the sent files and dispatches input then change", async () => {
    const input = makeFileInput();
    const call = loadContent(input);

    const { staged, transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [PNG]);
    // The frame that holds the files says so, and the rest of the call goes there.
    assert.match(staged.data.transferId, /^mcp-transfer-/);
    assert.equal(staged.data.frameId, 4);
    const response = await call("upload_file", { selector: "#file", transfer });

    assert.equal(response.error, null);
    assert.equal(response.data, "Attached shot.png to file input");
    assert.equal(input.files.length, 1);
    assert.equal(input.files[0].name, "shot.png");
    assert.equal(input.files[0].type, "image/png");
    assert.deepEqual(await bytesOf(input.files[0]), PNG.bytes);
    assert.deepEqual(input.events.map((event) => event.type), ["input", "change"]);
    assert.equal(input.events[0].bubbles, true);
});

test("a file sent in many chunks arrives byte for byte", async () => {
    const input = makeFileInput();
    const call = loadContent(input);
    const movie = { name: "preview.mp4", type: "video/mp4", bytes: Buffer.from(Array.from({ length: 1000 }, (_, i) => (i * 37) % 256)) };

    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [movie], 64);
    const response = await call("upload_file", { selector: "#file", transfer });

    assert.equal(response.error, null);
    assert.equal(input.files[0].size, 1000);
    assert.deepEqual(await bytesOf(input.files[0]), movie.bytes);
});

test("chunks are decoded natively where Safari can", async () => {
    const input = makeFileInput();
    const call = loadContent(input, { nativeBase64: true });

    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [TXT], 1);
    await call("upload_file", { selector: "#file", transfer });

    assert.equal(call.decodedNatively(), 2);
    assert.deepEqual(await bytesOf(input.files[0]), TXT.bytes);
});

test("upload_file resolves a file input inside a wrapper target", async () => {
    const input = makeFileInput();
    const wrapper = makeElement({ querySelector: (selector) => (selector === 'input[type="file"]' ? input : null) });
    const call = loadContent(wrapper);

    // Refused when staged, before any of the file is sent.
    const { staged } = await sendFiles(call, "upload_file", { selector: "#dropzone" }, [PNG, TXT]);
    assert.equal(staged.error, "Input accepts one file but 2 were provided");

    input.multiple = true;
    const { transfer } = await sendFiles(call, "upload_file", { selector: "#dropzone" }, [PNG, TXT]);
    const retry = await call("upload_file", { selector: "#dropzone", transfer });
    assert.equal(retry.error, null);
    assert.deepEqual(input.files.map((file) => file.name), ["shot.png", "note.txt"]);
});

test("upload_file is refused when staged against a target with no file input", async () => {
    const call = loadContent(makeElement({ tagName: "BUTTON" }));

    const { staged } = await sendFiles(call, "upload_file", { selector: "button" }, [PNG]);

    assert.equal(staged.data, null);
    assert.match(staged.error, /is not a file input and contains none/);
});

test("a disabled input is refused when staged and again when the files arrive", async () => {
    const input = makeFileInput({ disabled: true });
    const call = loadContent(input);

    assert.equal((await sendFiles(call, "upload_file", { selector: "#file" }, [PNG])).staged.error, "File input is disabled");

    input.disabled = false;
    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [PNG]);
    input.disabled = true;
    const response = await call("upload_file", { selector: "#file", transfer });
    assert.equal(response.error, "File input is disabled");
    assert.equal(input.files.length, 0);
});

test("staging an empty file list is refused", async () => {
    const call = loadContent(makeFileInput());

    const { staged } = await sendFiles(call, "upload_file", { selector: "#file" }, []);

    assert.equal(staged.error, "No files provided");
});

test("a chunk asked for again is taken once, and one out of order is refused", async () => {
    const input = makeFileInput();
    const call = loadContent(input);
    const staged = await call("stage_files", { selector: "#file", intent: "upload_file", files: [{ name: "a.bin", type: "", size: 6 }] });
    const transfer = { id: staged.data.transferId, frameId: 0 };
    const chunk = (offset, text) => call("file_chunk", { transfer, file: 0, offset, data: Buffer.from(text).toString("base64") });

    assert.deepEqual(asSent((await chunk(0, "abc")).data), { received: 3 });
    // The reply to that one was lost, so the server sends it again.
    assert.deepEqual(asSent((await chunk(0, "abc")).data), { received: 3 });
    assert.match((await chunk(4, "ef")).error, /arrived at byte 4, after 3 bytes/);
    assert.match((await chunk(3, "defg")).error, /larger than the 6 bytes it was announced as/);
    assert.deepEqual(asSent((await chunk(3, "def")).data), { received: 6 });

    await call("upload_file", { selector: "#file", transfer });
    assert.equal(await input.files[0].text(), "abcdef");
});

test("a file that has not all arrived is refused, and the transfer is let go", async () => {
    const input = makeFileInput();
    const call = loadContent(input);
    const staged = await call("stage_files", { selector: "#file", intent: "upload_file", files: [{ name: "a.bin", type: "", size: 6 }] });
    const transfer = { id: staged.data.transferId, frameId: 0 };
    await call("file_chunk", { transfer, file: 0, offset: 0, data: Buffer.from("abc").toString("base64") });

    const response = await call("upload_file", { selector: "#file", transfer });
    assert.equal(response.error, "a.bin arrived incomplete: 3 of 6 bytes");
    assert.equal(input.files.length, 0);

    const again = await call("upload_file", { selector: "#file", transfer });
    assert.equal(again.errorCode, "file_transfer_lost");
    assert.equal(again.retryable, true);
});

test("the files are handed over once: the action takes them, success or not", async () => {
    const input = makeFileInput();
    const call = loadContent(input);
    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [PNG]);

    assert.equal((await call("upload_file", { selector: "#file", transfer })).error, null);
    const second = await call("upload_file", { selector: "#file", transfer });
    assert.equal(second.errorCode, "file_transfer_lost");
    assert.equal(second.recoveryAction, "retry");
});

test("discard_files lets the files go, and saying it twice is harmless", async () => {
    const call = loadContent(makeFileInput());
    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [PNG]);

    assert.deepEqual(asSent((await call("discard_files", { transfer })).data), { discarded: true });
    assert.deepEqual(asSent((await call("discard_files", { transfer })).data), { discarded: false });
    assert.equal((await call("upload_file", { selector: "#file", transfer })).errorCode, "file_transfer_lost");
});

test("files nothing has added to for a minute are let go, and each chunk restarts the clock", async () => {
    const call = loadContent(makeFileInput());
    const staged = await call("stage_files", { selector: "#file", intent: "upload_file", files: [{ name: "a.bin", type: "", size: 2 }] });
    const transfer = { id: staged.data.transferId, frameId: 0 };

    // One timer at a time: the chunk replaced the one staging started.
    await call("file_chunk", { transfer, file: 0, offset: 0, data: Buffer.from("a").toString("base64") });
    call.idle();
    const late = await call("file_chunk", { transfer, file: 0, offset: 1, data: Buffer.from("b").toString("base64") });
    assert.equal(late.errorCode, "file_transfer_lost");
    assert.match(late.error, /nothing arrived for a minute/);
});

test("drop_file hands the sent files to the page world and unmarks the target", async () => {
    const zone = makeElement();
    const call = loadContent(zone);

    const { transfer } = await sendFiles(call, "drop_file", { selector: "#zone" }, [PNG, TXT]);
    const pending = call("drop_file", { selector: "#zone", transfer });
    await tick();

    assert.equal(call.bridgeRequests.length, 1);
    const request = call.bridgeRequests[0];
    assert.equal(request.type, "drop_files");
    assert.deepEqual(request.params.files.map((file) => file.name), ["shot.png", "note.txt"]);
    assert.deepEqual(await bytesOf(request.params.files[0]), PNG.bytes);
    assert.match(request.params.marker, /^mcp-drop-/);
    assert.equal(zone.attributes["data-mcp-drop-target"], request.params.marker);

    call.reply(request, { data: { dropped: 2 } });
    const response = await pending;

    assert.equal(response.error, null);
    assert.equal(response.data, "Dropped shot.png, note.txt on <div>");
    assert.equal(zone.events.length, 0);
    assert.deepEqual(zone.attributes, {});
});

test("drop_file runs one drop at a time so markers never overlap", async () => {
    const zone = makeElement();
    const call = loadContent(zone);

    const first = call("drop_file", { selector: "#zone", transfer: (await sendFiles(call, "drop_file", { selector: "#zone" }, [PNG])).transfer });
    const second = call("drop_file", { selector: "#zone", transfer: (await sendFiles(call, "drop_file", { selector: "#zone" }, [TXT])).transfer });
    await tick();

    assert.equal(call.bridgeRequests.length, 1);
    // The waiting drop already holds its files, so the idle clock cannot take them.
    call.idle();
    call.reply(call.bridgeRequests[0], { data: { dropped: 1 } });
    await first;
    await tick();

    assert.equal(call.bridgeRequests.length, 2);
    assert.notEqual(call.bridgeRequests[1].params.marker, call.bridgeRequests[0].params.marker);
    assert.equal(zone.attributes["data-mcp-drop-target"], call.bridgeRequests[1].params.marker);
    call.reply(call.bridgeRequests[1], { data: { dropped: 1 } });
    assert.equal((await second).data, "Dropped note.txt on <div>");
    assert.deepEqual(zone.attributes, {});
});

test("drop_file reports a page-world error instead of dispatching blind", async () => {
    const zone = makeElement();
    const call = loadContent(zone);

    const { transfer } = await sendFiles(call, "drop_file", { selector: "#zone" }, [PNG]);
    const pending = call("drop_file", { selector: "#zone", transfer });
    await tick();
    call.reply(call.bridgeRequests[0], { error: "Drop target not found in page" });
    const response = await pending;

    assert.match(response.error, /Drop target not found in page/);
    assert.equal(zone.events.length, 0);
    assert.deepEqual(zone.attributes, {});
});

test("a lost drop acknowledgement cannot dispatch a second drop", async () => {
    const zone = makeElement();
    const call = loadContent(zone);
    const { transfer } = await sendFiles(call, "drop_file", { selector: "#zone" }, [PNG]);
    const pending = call("drop_file", { selector: "#zone", transfer });
    await tick();
    assert.equal(call.bridgeRequests.length, 1);
    assert.ok(call.timeout());
    assert.equal((await pending).errorCode, "outcome_unknown");
    assert.deepEqual(zone.events, []);
    assert.deepEqual(zone.attributes, {});
});

test("drop_file uses its own world when the pre-dispatch probe times out", async () => {
    const zone = makeElement();
    const call = loadContent(zone);
    call.disableHelper();
    const { transfer } = await sendFiles(call, "drop_file", { selector: "#zone" }, [PNG]);
    const pending = call("drop_file", { selector: "#zone", transfer });
    await tick();
    assert.ok(call.timeout());
    const response = await pending;

    assert.equal(response.error, null);
    assert.match(response.data, /^Dropped shot.png on <div> \(page bridge unavailable/);
    assert.deepEqual(zone.events.map((event) => event.type), ["dragenter", "dragover", "drop"]);
    for (const event of zone.events) {
        assert.equal(event.cancelable, true);
        assert.deepEqual(event.dataTransfer.files.map((file) => file.name), ["shot.png"]);
        assert.equal(event.clientX, 60);
        assert.equal(event.clientY, 45);
    }
    assert.deepEqual(zone.attributes, {});
});

test("drop_file with files that never arrived is refused without touching the page", async () => {
    const zone = makeElement();
    const call = loadContent(zone);

    const response = await call("drop_file", { selector: "#zone", transfer: { id: "mcp-transfer-unknown", frameId: 0 } });

    assert.equal(response.errorCode, "file_transfer_lost");
    assert.equal(call.bridgeRequests.length, 0);
    assert.deepEqual(zone.attributes, {});
});

test("paste dispatches one event with the staged files without page-world access", async () => {
    const target = makeElement({ isConnected: true });
    const call = loadContent(target);
    const selector = "#composer";
    const { transfer } = await sendFiles(call, "paste_file", { selector }, [PNG, TXT]);
    const result = await call("paste_file", { transfer, selector }, 4);
    assert.equal(result.error, null);
    assert.deepEqual(asSent(result.data), { dispatched: true, files: 2, event: "paste" });
    assert.equal((await call("paste_file", { transfer, selector }, 4)).errorCode, "file_transfer_lost");
    assert.equal(target.events.length, 1);
    const [event] = target.events;
    assert.equal(event.type, "paste");
    assert.ok(event.bubbles && event.composed && event.cancelable);
    assert.deepEqual(await Promise.all(event.clipboardData.files.map(bytesOf)), [PNG.bytes, TXT.bytes]);
    assert.equal(call.bridgeRequests.length, 0);
});

test("paste refuses ambiguous and replaced targets and consumes failed transfers", async () => {
    const first = makeElement({ isConnected: true });
    const second = makeElement({ isConnected: true });
    const selector = "#composer";
    const call = loadContent(first);
    call.setTargets(first, second);
    assert.equal((await sendFiles(call, "paste_file", { selector }, [TXT])).staged.errorCode, "target_not_unique");
    call.setTargets(first);
    const { transfer } = await sendFiles(call, "paste_file", { selector }, [TXT]);
    call.setTargets(second);
    assert.equal((await call("paste_file", { transfer, selector }, 4)).errorCode, "target_changed");
    call.setTargets(first);
    assert.equal((await call("paste_file", { transfer, selector }, 4)).errorCode, "file_transfer_lost");
    assert.equal(first.events.length + second.events.length, 0);
});

test("paste fails before dispatch when ClipboardEvent strips files or delivery mode changes", async () => {
    const target = makeElement({ isConnected: true });
    const selector = "#composer";
    const call = loadContent(target, { clipboardEvent: class {} });
    for (const [action, code] of [["paste_file", "unsupported_paste"], ["drop_file", "invalid_input"]]) {
        const { transfer } = await sendFiles(call, "paste_file", { selector }, [TXT]);
        assert.equal((await call(action, { transfer, selector }, 4)).errorCode, code);
    }
    assert.equal(target.events.length, 0);
});

test("checked uploads bind the original input and confirm a newly rendered preview", async () => {
    for (const detached of [false, true]) {
        const preview = makePreview("blob:old");
        const input = makeFileInput({ isConnected: true, dispatchEvent(e) { if (e.type === "change") preview.src = "blob:new"; return true; } });
        const call = loadContent(input, { preview });
        const args = { selector: "#file", previewSelector: "#preview" };
        const { transfer } = await sendFiles(call, "upload_checked", args, [PNG]);
        input.isConnected = !detached;
        const result = await call("upload_checked", { ...args, transfer, actionDeadlineMs: Date.now() + 1000 });
        if (detached) assert.equal(result.errorCode, "target_changed");
        else assert.equal(result.data?.previewVerified, true, result.error);
        assert.equal(input.files.length, detached ? 0 : 1);
    }
});

function makePreview(src, properties = {}) {
    return makeElement({
        tagName: "IMG", getAttribute: () => null, nodeType: 1,
        complete: true, naturalWidth: 20, src, ...properties,
    });
}

test("automatic checks accept distinct new image, SVG, inline background and video previews after the page clears the input", async () => {
    const gallery = [makePreview("blob:old")];
    const input = makeFileInput({
        multiple: true,
        dispatchEvent(event) {
            this.events.push(event);
            if (event.type !== "change") return true;
            this.files = [];
            gallery[0].src = "blob:changed";
            gallery.push(
                makePreview("blob:changed"),
                makePreview("", { tagName: "image", localName: "image", getAttributeNS: () => "blob:svg" }),
                makePreview("", { tagName: "DIV", style: { backgroundImage: 'url("data:image/png;base64,AAAA")' } }),
                makePreview("blob:video", { tagName: "VIDEO", readyState: 2, videoWidth: 120 })
            );
            return true;
        },
    });
    const call = loadContent(input, { gallery });
    const args = { selector: "#file", verifyPreview: true };
    const { transfer } = await sendFiles(call, "upload_checked", args, [PNG, PNG, PNG, PNG]);
    const reply = await call("upload_checked", { ...args, transfer, actionDeadlineMs: Date.now() + 3000 });
    assert.equal(reply.data?.previewVerified, true, reply.error);
    assert.equal(input.files.length, 0);
    assert.deepEqual(input.events.map(e => e.type), ["input", "change"]);
});

test("automatic checks wait for a fresh loaded visible preview and ignore stale or unrelated images", async () => {
    const gallery = [makePreview("blob:old", { hidden: true })];
    const input = makeFileInput();
    const call = loadContent(input, { gallery });
    const args = { selector: "#file", verifyPreview: true };
    const { transfer } = await sendFiles(call, "upload_checked", args, [PNG]);
    const pending = call("upload_checked", { ...args, transfer, actionDeadlineMs: Date.now() + 3000 });
    await tick();
    gallery[0].hidden = false;
    gallery.push(makePreview("https://example.org/unrelated"), makePreview("blob:hidden", { checkVisibility: () => false }),
        makePreview("blob:empty", { getBoundingClientRect: () => ({ width: 0, height: 0 }) }),
        makePreview("blob:new", { complete: false }));
    assert.ok(call.pollPreview());
    await tick();
    gallery.at(-1).complete = true;
    assert.ok(call.pollPreview());
    assert.equal((await pending).data?.previewVerified, true);
    assert.equal(input.events.length, 2);
});

test("an ambiguous gallery never repeats the upload or returns preview data", async () => {
    const gallery = [];
    const input = makeFileInput();
    const call = loadContent(input, { gallery });
    const args = { selector: "#file", verifyPreview: true };
    const { transfer } = await sendFiles(call, "upload_checked", args, [PNG]);
    const pending = call("upload_checked", { ...args, transfer, actionDeadlineMs: Date.now() + 3000 });
    await tick();
    gallery.push(makePreview("blob:one"), makePreview("blob:two"));
    assert.ok(call.pollPreview());
    const reply = await pending;
    assert.equal(reply.errorCode, "outcome_unverified");
    assert.equal(reply.retryable, false);
    assert.doesNotMatch(JSON.stringify(reply), /blob:/);
    assert.equal(input.events.length, 2);
});

test("changed preview mode, expired deadline or oversized gallery consumes the transfer before delivery", async () => {
    for (const mode of ["changed", "expired", "tooMany"]) {
        const input = makeFileInput();
        const gallery = mode === "tooMany" ? Array(513).fill(makePreview("blob:old")) : [];
        const call = loadContent(input, { gallery });
        const args = { selector: "#file", verifyPreview: true };
        const { transfer } = await sendFiles(call, "upload_checked", args, [PNG]);
        const delivery = { ...args, transfer, actionDeadlineMs: mode === "expired" ? 0 : Date.now() + 3000 };
        if (mode === "changed") delivery.previewSelector = "#preview";
        const response = await call("upload_checked", delivery);
        assert.equal(response.errorCode, mode === "expired" ? "target_changed" : "invalid_input");
        assert.equal((await call("upload_checked", delivery)).errorCode, "file_transfer_lost");
        assert.equal(input.files.length, 0);
        assert.equal(input.events.length, 0);
    }
});

test("ordinary uploads and drops refuse replacement nodes, even when the original remains attached", async () => {
    for (const intent of ["upload_file", "drop_file"]) {
        const original = makeFileInput({ isConnected: true });
        const replacement = makeFileInput({ isConnected: true });
        const call = loadContent(original);
        const selector = "#target";
        const { transfer } = await sendFiles(call, intent, { selector }, [TXT]);
        call.setTargets(replacement);
        assert.equal((await call(intent, { selector, transfer })).errorCode, "target_changed");
        assert.equal((await call(intent, { selector, transfer })).errorCode, "file_transfer_lost");
        assert.equal(replacement.files.length, 0);
        assert.equal(call.bridgeRequests.length, 0);
    }
});

test("file actions reject ambiguous selectors and delivery mode changes before disclosure", async () => {
    const input = makeFileInput();
    const call = loadContent(input);
    const selector = "#file";
    const { transfer } = await sendFiles(call, "upload_file", { selector }, [TXT]);
    assert.equal((await call("drop_file", { selector, transfer })).errorCode, "invalid_input");
    call.setTargets(input, makeFileInput());
    assert.equal((await sendFiles(call, "upload_file", { selector }, [TXT])).staged.errorCode, "target_not_unique");
    assert.equal(input.files.length, 0);
});

test("an ignored file assignment never reports success or fires change", async () => {
    const input = makeFileInput();
    Object.defineProperty(input, "files", { get: () => [], set: () => {} });
    const call = loadContent(input);
    const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [TXT]);
    assert.equal((await call("upload_file", { selector: "#file", transfer })).errorCode, "outcome_unverified");
    assert.deepEqual(input.events, []);
});

function pickerInput() {
    const listeners = new Map();
    return makeFileInput({
        multiple: true,
        listeners,
        addEventListener(type, listener) { listeners.set(type, listener); },
        removeEventListener(type, listener) {
            assert.equal(listeners.get(type), listener);
            listeners.delete(type);
        },
        fire(type, isTrusted = true) {
            return listeners.get(type)?.({ type, target: this, isTrusted });
        },
    });
}

const pickerTarget = { selector: "#file", userPicker: true };
const chosen = spec => new File([spec.bytes], spec.name, { type: spec.type });

async function preparePicker(files = [PNG]) {
    const input = pickerInput();
    const call = loadContent(input);
    const { staged, transfer } = await sendFiles(call, "upload_picker", pickerTarget, files, 500_000);
    assert.equal(staged.error, null);
    const request = { ...pickerTarget, transfer, actionDeadlineMs: Date.now() + 60000 };
    const pending = call("upload_picker", request);
    return { input, call, pending, request };
}

test("assisted chooser confirms the user's trusted selection byte for byte in order without delivering staged files", async () => {
    const files = [PNG, { ...TXT, bytes: Buffer.alloc(300000, 1) }];
    const { input, call, pending, request } = await preparePicker(files);
    assert.deepEqual(input.files, []);
    assert.equal(input.listeners.size, 4);
    await input.fire("click", false);
    await input.fire("click");
    input.files = files.map(chosen);
    await input.fire("change", false);
    await input.fire("change");
    const response = await pending;
    assert.equal(response.error, null);
    assert.deepEqual(asSent(response.data), { pickerVerified: true, files: 2 });
    assert.deepEqual(input.events, []);
    assert.equal(input.listeners.size, 0);
    const repeat = await call("upload_picker", request);
    assert.equal(repeat.errorCode, "file_transfer_lost");
    assert.equal(repeat.retryable, false);
});

test("assisted chooser refuses a different selection, synthetic click, double click, drop or replaced target", async () => {
    for (const reason of ["wrong bytes", "wrong order", "synthetic", "second", "drop", "replaced", "read error"]) {
        const files = [PNG, { ...TXT, bytes: Buffer.alloc(300000, 1) }];
        const { input, pending, call } = await preparePicker(files);
        await input.fire("click", reason !== "synthetic");
        input.files = files.map(chosen);
        if (reason === "wrong bytes") {
            files[1].bytes[299999] = 2;
            input.files[1] = chosen(files[1]);
        }
        if (reason === "read error") input.files[0].slice = () => { throw new Error("private"); };
        if (reason === "wrong order") input.files.reverse();
        if (reason === "replaced") call.setTargets(pickerInput());
        await input.fire(reason === "second" ? "click" : reason === "drop" ? "drop" : "change");
        const result = await pending;
        assert.equal(result.errorCode, "outcome_unverified", reason);
        assert.equal(result.retryable, false);
        assert.doesNotMatch(result.error, /private|shot.png|note.txt/);
        assert.equal(input.listeners.size, 0);
        assert.deepEqual(input.events, []);
    }
});

test("assisted chooser cleans up on cancel, deadline, abort and refuses overlapping calls", async () => {
    for (const reason of ["cancel", "expired", "aborted"]) {
        const { input, pending, call, request } = await preparePicker();
        const concurrent = await sendFiles(call, "upload_picker", pickerTarget, [TXT]);
        assert.equal(concurrent.staged.errorCode, "target_changed");
        const { transfer } = await sendFiles(call, "upload_file", { selector: "#file" }, [PNG]);
        assert.equal((await call("upload_file", { selector: "#file", transfer })).errorCode, "target_changed");
        assert.deepEqual(input.files, []);
        await input.fire("click");
        if (reason === "cancel") await input.fire("cancel");
        if (reason === "expired") assert.equal(call.expirePicker(), true);
        if (reason === "aborted") assert.equal((await call("discard_files", request)).data.discarded, true);
        const result = await pending;
        assert.equal(result.errorCode, reason === "cancel" ? "picker_cancelled" : "outcome_unverified");
        assert.equal(result.retryable, false);
        assert.equal(input.listeners.size, 0);
        assert.deepEqual(input.events, []);
    }
});

test("assisted chooser refuses nonempty inputs, hidden delivery, frames, preview flags and delivery substitution", async () => {
    const input = pickerInput();
    const call = loadContent(input);
    const request = { ...pickerTarget, intent: "upload_picker", files: [{ ...PNG, size: PNG.bytes.length }] };
    for (const extra of [{ userPicker: false }, { previewSelector: "#preview" }, { verifyPreview: true },
        { backgroundOnly: true }, { intent: "upload_file" }]) {
        assert.ok((await call("stage_files", { ...request, ...extra })).error);
    }
    assert.ok((await call("stage_files", request, 2)).error);
    input.files = [chosen(PNG)];
    assert.ok((await call("stage_files", request)).error);
    input.files = [];
    const { transfer } = await sendFiles(call, "upload_picker", pickerTarget, [PNG]);
    assert.equal((await call("upload_file", { selector: "#file", transfer })).errorCode, "invalid_input");
    assert.deepEqual(input.files, []);
    assert.equal(input.listeners.size, 0);
});

function nativeInput() {
    const input = pickerInput();
    const call = loadContent(input);
    Object.assign(input, {
        id: "file", isConnected: true, nodeType: 1, getRootNode: () => call.page,
        closest: () => null, getAttribute: () => null,
    });
    return { input, call };
}

const nativePicker = { nativePicker: true, selector: "#file" };
async function armNativeInput() {
    const { input, call } = nativeInput();
    const { staged, transfer } = await sendFiles(call, "picker_arm", nativePicker, [PNG]);
    assert.equal(staged.error, null);
    const request = { ...nativePicker, transfer, actionDeadlineMs: Date.now() + 60000 };
    const armed = await call("picker_arm", request);
    assert.equal(armed.error, null);
    assert.deepEqual(asSent(armed.data), {
        id: "file", kind: "file", href: call.page.URL, x: 10, y: 32, width: 100, height: 50, pageWidth: 900,
    });
    return { input, call, request };
}

test("native picker arms once, observes a trusted click and retains a verified result until consumed", async () => {
    const { input, call, request } = await armNativeInput();
    assert.deepEqual(input.events, []);
    assert.equal((await call("picker_arm", request)).errorCode, "file_transfer_lost");
    await input.fire("click", false);
    assert.equal((await call("picker_status", request)).errorCode, "outcome_unverified");
    await input.fire("click");
    call.page.hasFocus = () => false; // the chooser owns the keyboard
    assert.equal((await call("picker_status", request)).data.opened, true);
    const foreign = { ...request, transfer: { id: "wrong", frameId: 0 } };
    assert.equal((await call("picker_status", foreign)).errorCode, "outcome_unverified");
    assert.equal((await call("picker_result", foreign)).errorCode, "outcome_unverified");
    input.files = [chosen(PNG)];
    await input.fire("change");
    assert.equal((await call("picker_status", request)).errorCode, "outcome_unverified");
    assert.deepEqual(asSent((await call("picker_result", request)).data), { pickerVerified: true, files: 1 });
    assert.equal((await call("picker_result", request)).errorCode, "outcome_unverified");
    assert.equal(input.listeners.size, 0);
    assert.deepEqual(input.events, []);
});

test("native picker fails closed on cancellation, lost target, deadline, discard and byte substitution", async () => {
    for (const reason of ["cancel", "replace", "url", "discard", "expire", "mismatch"]) {
        const { input, call, request } = await armNativeInput();
        await input.fire("click");
        const pending = call("picker_result", request);
        if (reason === "cancel") await input.fire("cancel");
        if (reason === "replace") call.setTargets(pickerInput());
        if (reason === "url") call.page.URL += "#other";
        if (reason === "discard") assert.equal((await call("discard_files", request)).data.discarded, true);
        if (reason === "expire") call.expirePicker();
        if (reason === "mismatch") {
            input.files = [chosen({ ...PNG, bytes: Buffer.alloc(PNG.bytes.length, 0) })];
            await input.fire("change");
        }
        assert.equal((await call("picker_status", request)).errorCode, "outcome_unverified");
        const result = await pending;
        assert.equal(result.errorCode, reason === "cancel" ? "picker_cancelled" : "outcome_unverified");
        assert.equal(result.retryable, false);
        assert.equal(input.listeners.size, 0);
        assert.deepEqual(input.events, []);
    }
});

test("native picker requires a focused HTTPS top document and one visible bound file", async () => {
    for (const reason of ["unfocused","http","no id","hidden","covered","multiple","directory","managed","new id"]) {
        const { input, call } = nativeInput();
        if (reason === "unfocused") call.page.hasFocus = () => false;
        if (reason === "http") call.page.URL = "http://forms.example/";
        if (reason === "no id") input.id = "";
        if (reason === "hidden") input.hidden = true;
        if (reason === "covered") call.page.elementFromPoint = () => null;
        if (reason === "directory") input.webkitdirectory = true;
        const { staged, transfer } = await sendFiles(call, "picker_arm",
            { ...nativePicker, managed: reason === "managed" }, reason === "multiple" ? [PNG, TXT] : [PNG]);
        if (reason === "new id") {
            assert.equal(staged.error, null);
            input.id = "new-id";
            const response = await call("picker_arm", { ...nativePicker, transfer, actionDeadlineMs: Date.now() + 10000 });
            assert.equal(response.errorCode, "target_changed");
        } else assert.ok(staged.error, reason);
        assert.equal(input.listeners.size, 0);
        assert.deepEqual(input.events, []);
    }
});

test("native picker rejects a trusted click cancelled by the site after capture", async () => {
    const { input, request, call } = await armNativeInput();
    const click = { isTrusted: true, target: input, type: "click", defaultPrevented: false };
    await input.listeners.get("click")(click);
    click.defaultPrevented = true;
    assert.equal((await call("picker_status", request)).errorCode, "outcome_unverified");
    assert.equal((await call("picker_result", request)).errorCode, "outcome_unverified");
    assert.equal(input.listeners.size, 0);
});
