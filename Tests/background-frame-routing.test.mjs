import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource, extensionSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

const TOP = { frameId: 0, parentFrameId: -1, url: "https://top.example/" };
const EMBED = { frameId: 3, parentFrameId: 0, url: "https://embed.example/form" };

// Every message the router sends is recorded with the frame it was aimed at,
// so the assertions can check routing and not just the returned value.
function loadBackground({ frames = [TOP, EMBED], respond, refuseAccess = false }) {
    const sent = [];
    const listings = [];
    const pings = [];
    const scripts = [];
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: {
            executeScript: async (options) => {
                // An ungranted origin refuses the access probe.
                if (refuseAccess && options.func && options.func.name === "probeTabAccess") {
                    throw new Error("This extension does not have access to this tab");
                }
                if (options.func && options.func.name !== "probeTabAccess") {
                    scripts.push({ name: options.func.name, target: { ...options.target }, world: options.world });
                }
                return [];
            },
        },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            query: async () => [{ id: 1, active: true, windowId: 1 }],
            // active matters: a handler that reactivates the tab awaits delay(300),
            // which the setTimeout shim below deliberately never resolves, so a
            // regression would hang here instead of failing.
            get: async () => ({ id: 1, active: true, url: TOP.url, title: "Top", windowId: 1 }),
            update: async () => {},
            sendMessage: async (tabId, message, options) => {
                const frameId = options ? options.frameId : 0;
                // Asked before an action that must not run twice, and answered
                // by any page that has the content script.
                if (message.action === "ping") {
                    pings.push(frameId);
                    return ok({ ready: true, generation: 3 });
                }
                sent.push({ tabId, frameId, action: message.action, params: message.params });
                return respond(frameId, message);
            },
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
        webNavigation: {
            getAllFrames: async ({ tabId }) => {
                listings.push(tabId);
                if (frames instanceof Error) throw frames;
                return frames;
            },
        },
        windows: { update: async () => {} },
    };

    const context = vm.createContext({
        browser,
        clearTimeout,
        console: { error() {}, log() {}, warn() {} },
        Date,
        Promise,
        // The delay() after a re-injection has to resolve or the router hangs.
        // The reconnect backoff must not, or the harness loops forever.
        setTimeout: (fn, ms) => {
            if ((ms || 0) <= 200) queueMicrotask(fn);
            return 0;
        },
        // A service worker has this; without it every frame origin reads as null.
        URL,
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);

    return {
        sent,
        listings,
        pings,
        scripts,
        call: (expression) => vm.runInContext(expression, context),
    };
}

const ok = (data) => ({ data, error: null });

function topTree() {
    return {
        uid: "f0e1",
        tag: "body",
        children: [
            { uid: "f0e6", tag: "h1", text: "Checkout" },
            { uid: "f0e7", tag: "iframe", frameSrc: EMBED.url },
        ],
    };
}

const embedTree = () => ({
    uid: "f3e1",
    tag: "body",
    children: [{ uid: "f3e2", tag: "input", role: "textbox" }],
});

for (const [name, expression] of [
    ["snapshot", 'dispatchToContent("snapshot", { tabId: 1 })'],
    ["find", 'dispatchToContent("find", { tabId: 1, text: "Pay" })'],
    ["a selector click", 'dispatchToContent("click", { tabId: 1, selector: "#go" })'],
    ["a selector scroll", 'dispatchToContent("scroll", { tabId: 1, selector: "#panel" })'],
    ["a selector hover", 'dispatchToContent("hover", { tabId: 1, selector: "#menu" })'],
    ["a selector drag", 'dispatchToContent("drag", { tabId: 1, fromSelector: "#a", toSelector: "#b" })'],
    ["form_input", 'dispatchToContent("form_input", { tabId: 1, fields: { "#email": "x" } })'],
    ["wait", 'dispatchToContent("wait", { tabId: 1, selector: ".late" })'],
]) {
    test(`${name} on an ungranted tab is refused before the frames are listed`, async () => {
        // Listing frames is a call into the page like any other: on an origin
        // Safari has not decided it parks on the permission dialog, and the
        // caller rode the bridge timeout instead of hearing permission_required.
        const { call, listings, sent } = loadBackground({ refuseAccess: true, respond: () => ok(null) });

        const err = await call(expression).then(() => null, (caught) => caught);

        assert.equal(err.code, "permission_required");
        assert.deepEqual(listings, [], "the frames were listed before access was checked");
        assert.equal(sent.length, 0);
    });
}

test("a uid routes to the frame that minted it", async () => {
    const { call, sent } = loadBackground({ respond: () => ok("Clicked <input>") });

    await call('dispatchToContent("click", { tabId: 1, uid: "f3e2" })');

    assert.equal(sent.length, 1, "a uid should not need a search");
    assert.equal(sent[0].frameId, 3);
    assert.equal(sent[0].action, "click");
});

test("a top-frame uid still goes to frame 0", async () => {
    const { call, sent } = loadBackground({ respond: () => ok("Clicked <button>") });

    await call('dispatchToContent("click", { tabId: 1, uid: "f0e7" })');

    assert.equal(sent[0].frameId, 0);
});

test("origin-scoped UID clicks and drags preserve policy in the owning frame", async () => {
    const { call, sent, listings } = loadBackground({ respond: () => ok("done") });
    const policy = { tabId: 1, permittedOrigins: ["https://embed.example"], managed: true };
    for (const [action, locator] of [
        ["click", { uid: "f3e2" }],
        ["drag", { fromUid: "f3e2", toUid: "f3e5" }],
        ["drag", { fromSelector: "#start", toUid: "f3e5" }],
        ["drag", { fromUid: "f3e2", toSelector: "#end" }],
    ]) {
        const params = JSON.stringify({ ...policy, ...locator });
        await call(`dispatchToContent("${action}", ${params})`);
        assert.equal(sent.at(-1).frameId, EMBED.frameId);
        assert.deepEqual([...sent.at(-1).params.permittedOrigins], policy.permittedOrigins);
        assert.equal(sent.at(-1).params.managed, true);
    }
    assert.equal(sent.length, 4);
    assert.deepEqual(listings, []);
});

test("an origin refusal on a child UID never falls back to the top frame", async () => {
    const { call, sent, listings } = loadBackground({
        respond: (id) => id === EMBED.frameId
            ? { error: "Outside allowed origins", errorCode: "policy_denied" }
            : ok("wrong frame"),
    });
    await assert.rejects(
        () => call('dispatchToContent("click", { tabId: 1, uid: "f3e2", permittedOrigins: ["https://top.example"] })'),
        { code: "policy_denied" }
    );
    assert.deepEqual(sent.map((message) => message.frameId), [EMBED.frameId]);
    assert.deepEqual(listings, []);
});

test("an origin-scoped drag across two frames is refused before contacting either", async () => {
    const { call, sent, pings } = loadBackground({ respond: () => ok("wrong frame") });
    const params = { tabId: 1, fromUid: "f3e2", toUid: "f0e7", permittedOrigins: ["https://top.example", "https://embed.example"] };
    await assert.rejects(() => call(`dispatchToContent("drag", ${JSON.stringify(params)})`), { code: "invalid_input" });
    assert.deepEqual(sent, []);
    assert.deepEqual(pings, []);
});

test("snapshot hangs each frame's tree on the iframe that hosts it", async () => {
    const { call } = loadBackground({
        respond: (frameId) => ok(frameId === 0 ? topTree() : embedTree()),
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');
    const iframe = tree.children.find((c) => c.tag === "iframe");

    assert.ok(iframe, "the iframe node should survive splicing");
    assert.equal(iframe.children.length, 1);
    assert.equal(iframe.children[0].children[0].uid, "f3e2");
    // The marker exists to match frames, so it does not reach the caller.
    assert.equal("frameSrc" in iframe, false);
    assert.equal(tree.unmatchedFrames, undefined);
});

test("a frame whose host cannot be identified is attached, not dropped", async () => {
    const orphan = { frameId: 4, parentFrameId: 0, url: "https://other.example/widget" };
    const { call } = loadBackground({
        frames: [TOP, orphan],
        respond: (frameId) => ok(frameId === 0 ? topTree() : embedTree()),
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.equal(tree.unmatchedFrames, 1);
    assert.ok(
        tree.children.some((c) => c.children?.[0]?.uid === "f3e2"),
        "the unmatched frame's content should still be reachable"
    );
});

test("frames with no URL of their own are hung on the hosts their ids name", async () => {
    // Safari lists a srcdoc, data: or blob: frame with no URL, and one written
    // into with document.write under its parent's, so no src can match them.
    const written = { frameId: 6, parentFrameId: 0, url: TOP.url };
    const srcdoc = { frameId: 5, parentFrameId: 0, url: "" };
    const blob = { frameId: 4, parentFrameId: 0, url: "" };
    const top = {
        uid: "f0e1",
        tag: "body",
        children: [5, 4, 6].map((frameId, i) => ({ uid: `f0e${i + 2}`, tag: "iframe", frameSrc: "", frameId })),
    };
    const inner = (frameId) => ({ uid: `f${frameId}e1`, tag: "body", children: [] });
    const { call } = loadBackground({
        frames: [TOP, written, blob, srcdoc],
        respond: (frameId) => ok(frameId === 0 ? top : inner(frameId)),
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.deepEqual(Array.from(tree.children, (host) => host.children?.[0]?.uid), ["f5e1", "f4e1", "f6e1"]);
    assert.equal(tree.unmatchedFrames, undefined);
    assert.equal("frameId" in tree.children[0], false);
});

test("a frame that will not answer is named rather than left as a hole", async () => {
    const { call } = loadBackground({
        respond: (frameId) => {
            if (frameId === 0) return ok(topTree());
            throw new Error("Could not establish connection");
        },
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    // Safari's per-site grant covers the top level only, so this is what a page
    // with a third-party frame looks like until the broad grant is given. The
    // tree used to come back looking complete.
    assert.deepEqual(
        [...tree.unreachableFrames].map((f) => ({ ...f })),
        [{ frameId: 3, origin: "https://embed.example" }]
    );
    // The iframe node is still there, it just has nothing hanging off it.
    const iframe = tree.children.find((c) => c.tag === "iframe");
    assert.equal(iframe.children, undefined);
});

test("a snapshot that reaches every frame says nothing about unreachable ones", async () => {
    const { call } = loadBackground({
        respond: (frameId) => ok(frameId === 0 ? topTree() : embedTree()),
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    // An empty list on every snapshot would be noise on the overwhelmingly
    // common case, so the key is absent when there is nothing to report.
    assert.equal("unreachableFrames" in tree, false);
});

test("a frame with an unreadable url is still reported", async () => {
    // about:blank and srcdoc frames have no origin to name, but the hole in the
    // tree is just as real, so the entry appears with a null origin.
    const blank = { frameId: 7, parentFrameId: 0, url: "about:srcdoc" };
    const { call } = loadBackground({
        frames: [TOP, blank],
        respond: (frameId) => {
            if (frameId === 0) return ok(topTree());
            throw new Error("Could not establish connection");
        },
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.equal(tree.unreachableFrames.length, 1);
    assert.equal(tree.unreachableFrames[0].frameId, 7);
    assert.equal(tree.unreachableFrames[0].origin, null);
});

test("a frame list that cannot be read is reported rather than collapsing to the top frame silently", async () => {
    const { call, sent } = loadBackground({
        frames: new Error("webNavigation unavailable"),
        respond: () => ok(topTree()),
    });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    // The top frame is still read, so the caller gets something useful...
    assert.deepEqual(sent.map((s) => s.frameId), [0]);
    assert.equal(tree.children[0].uid, "f0e6");
    // ...but a tree that looks whole while any iframe is missing is the
    // failure the unreachable list exists for.
    assert.deepEqual(
        [...tree.unreachableFrames].map((f) => ({ ...f })),
        [{ frameId: null, origin: null, reason: "frame_enumeration_failed" }]
    );
});

test("an empty frame list is treated as a failed enumeration", async () => {
    const { call } = loadBackground({ frames: [], respond: () => ok(topTree()) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.equal(tree.unreachableFrames[0].reason, "frame_enumeration_failed");
});

test("find fans out and returns matches from every frame", async () => {
    const { call, sent } = loadBackground({
        respond: (frameId) =>
            ok(frameId === 0
                ? [{ uid: "f0e6", tag: "h1" }]
                : [{ uid: "f3e2", tag: "input" }]),
    });

    const results = await call('dispatchToContent("find", { tabId: 1, text: "a" })');

    // Arrays built inside the vm carry that realm's prototype, so copy first.
    assert.deepEqual([...results].map((r) => r.uid), ["f0e6", "f3e2"]);
    assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
});

test("a selector target searches frames until one resolves it", async () => {
    // The top frame does not have the element; the router must keep going.
    const { call, sent } = loadBackground({
        respond: (frameId) => {
            if (frameId === 0) return { data: null, error: "No element found", errorCode: "target_not_found" };
            return ok("Clicked <input>");
        },
    });

    const result = await call('dispatchToContent("click", { tabId: 1, selector: "#card" })');

    assert.equal(result, "Clicked <input>");
    assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
});

// drag and form_input name their elements in arguments of their own, so a check
// for `selector` or `text` never saw them and both only ever asked the top frame.
for (const [name, expression] of [
    ["a drag by selector", 'dispatchToContent("drag", { tabId: 1, fromSelector: "#a", toSelector: "#b" })'],
    ["form_input", 'dispatchToContent("form_input", { tabId: 1, fields: { "#email": "x" } })'],
]) {
    test(`${name} searches frames until one resolves it`, async () => {
        const { call, sent } = loadBackground({
            respond: (frameId) => {
                if (frameId === 0) return { data: null, error: "No element found", errorCode: "target_not_found" };
                return ok("done");
            },
        });

        assert.equal(await call(expression), "done");
        assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
    });
}

test("a drag routes by the uid of either end", async () => {
    const { call, sent } = loadBackground({ respond: () => ok("Dragged") });

    await call('dispatchToContent("drag", { tabId: 1, fromSelector: "#a", toUid: "f3e4" })');

    assert.deepEqual(sent.map((s) => s.frameId), [3]);
});

test("a drag between two frames is refused, since one gesture cannot cross them", async () => {
    const { call, sent } = loadBackground({ respond: () => ok("Dragged") });

    const err = await call('dispatchToContent("drag", { tabId: 1, fromUid: "f3e4", toUid: "f0e2" })')
        .then(() => null, (caught) => caught);

    assert.equal(err.code, "invalid_input");
    assert.match(err.message, /different frames/);
    assert.equal(sent.length, 0);
});

test("files being sent stay with the frame that staged them", async () => {
    // Frame 3 has the input. Frame 0 does not, and is listed first, so a fresh
    // frame search for each chunk would ask it before frame 3 every time.
    const { call, sent } = loadBackground({
        respond: (frameId, message) => {
            if (message.action === "stage_files" && frameId === 0) {
                return { data: null, error: "no element", errorCode: "target_not_found" };
            }
            if (message.action === "stage_files") return ok({ transferId: "mcp-transfer-1", frameId });
            return ok({ received: 4 });
        },
    });

    const staged = await call('routeAction("stage_files", { tabId: 1, selector: "#file", intent: "upload_file", files: [] })');
    assert.equal(staged.frameId, 3);
    const transfer = '{ id: "mcp-transfer-1", frameId: 3 }';
    await call(`routeAction("file_chunk", { tabId: 1, transfer: ${transfer}, file: 0, offset: 0, data: "AAAA" })`);
    await call(`routeAction("upload_file", { tabId: 1, selector: "#file", transfer: ${transfer} })`);
    await call(`routeAction("discard_files", { tabId: 1, transfer: ${transfer} })`);

    assert.deepEqual(
        sent.map((s) => `${s.action}@${s.frameId}`),
        ["stage_files@0", "stage_files@3", "file_chunk@3", "upload_file@3", "discard_files@3"]
    );
});

test("a chunk goes without the ping that an action which must not repeat waits for", async () => {
    // A chunk says where it goes, so a second delivery adds nothing, and a
    // 500 MB file is 125 of them.
    const { call, pings } = loadBackground({ respond: () => ok({ received: 4 }) });
    const transfer = '{ id: "mcp-transfer-1", frameId: 0 }';

    await call(`routeAction("file_chunk", { tabId: 1, transfer: ${transfer}, file: 0, offset: 0, data: "AAAA" })`);
    await call(`routeAction("discard_files", { tabId: 1, transfer: ${transfer} })`);
    assert.deepEqual(pings, []);

    await call(`routeAction("upload_file", { tabId: 1, selector: "#file", transfer: ${transfer} })`);
    assert.deepEqual(pings, [0]);
});

const FRAMES = [TOP, EMBED, { ...EMBED, frameId: 4 }, { ...EMBED, frameId: 5 }];
const matchesFrom = (frameId, count) => Array.from({ length: count }, (_, at) => ({ uid: `f${frameId}e${at}` }));

// The cap is documented per call, and each frame applies it only to itself.
test("find holds a page with many frames to one cap, and stops asking once it is reached", async () => {
    const { call, sent } = loadBackground({ frames: FRAMES, respond: (frameId) => ok(matchesFrom(frameId, 30)) });

    const results = await call('dispatchToContent("find", { tabId: 1, selector: "a" })');

    assert.equal(results.length, 50);
    assert.deepEqual([...results].map((r) => r.uid).slice(28, 32), ["f0e28", "f0e29", "f3e0", "f3e1"]);
    assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
});

// A frame that spends `cost` nodes of what it is asked for, the way the content
// script reports it, and `chars` characters of a 2,000,000 budget.
function spendingFrames({ cost, chars = 1000, asked }) {
    return (frameId, message) => {
        const { maxNodes = 2000, charsLeft = 2_000_000 } = message.params;
        asked.push({ frameId, maxNodes, charsLeft });
        const spent = Math.min(cost, maxNodes);
        return ok({
            uid: `f${frameId}e1`,
            tag: "body",
            ...(spent < cost ? { truncated: true } : {}),
            budgetLeft: { nodes: maxNodes - spent, chars: charsLeft - chars },
        });
    };
}

test("a snapshot spends one node budget across the frames, in order", async () => {
    const asked = [];
    const { call } = loadBackground({ frames: FRAMES, respond: spendingFrames({ cost: 40, asked }) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1, maxNodes: 100 })');

    // 40 and 40 leave 20 for the third frame, which it runs out of.
    assert.deepEqual(asked.map((a) => [a.frameId, a.maxNodes]), [[0, 100], [3, 60], [4, 20]]);
    assert.equal(tree.truncated, true);
    // Not reached because the budget ran out, which is not the same as not answering.
    assert.equal("unreachableFrames" in tree, false);
    assert.equal(JSON.stringify(tree).includes("budgetLeft"), false);
});

test("a snapshot spends one character budget across the frames", async () => {
    const asked = [];
    const { call } = loadBackground({ frames: FRAMES, respond: spendingFrames({ cost: 1, chars: 1_500_000, asked }) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.deepEqual(asked.map((a) => [a.frameId, a.charsLeft]), [[0, 2_000_000], [3, 500_000]]);
    assert.equal(tree.truncated, true);
});

test("a snapshot whose frames fit the budget is not marked", async () => {
    const asked = [];
    const { call } = loadBackground({ frames: FRAMES, respond: spendingFrames({ cost: 5, asked }) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.equal(asked.length, 4);
    assert.equal(tree.truncated, undefined);
});

// `getAllFrames` promises no order, and the budget and the cap go to whichever
// frames are asked first. A frame is listed here before its parent, and the
// top frame last.
const NESTED = { frameId: 5, parentFrameId: 4, url: "https://nested.example/" };
const OUTER = { frameId: 4, parentFrameId: 0, url: "https://outer.example/" };
const SIDE = { frameId: 6, parentFrameId: 0, url: "https://side.example/" };
const OUT_OF_ORDER = [NESTED, OUTER, SIDE, TOP];

test("a snapshot spends its budget on the top frame first, then each frame after its parent", async () => {
    const asked = [];
    const { call } = loadBackground({ frames: OUT_OF_ORDER, respond: spendingFrames({ cost: 40, asked }) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1, maxNodes: 100 })');

    assert.deepEqual(asked.map((a) => [a.frameId, a.maxNodes]), [[0, 100], [4, 60], [5, 20]]);
    assert.equal(tree.uid, "f0e1");
    assert.equal(tree.truncated, true);
});

test("a frame listed first cannot spend the whole snapshot before the top frame is read", async () => {
    const asked = [];
    const { call } = loadBackground({ frames: [EMBED, TOP], respond: spendingFrames({ cost: 100, asked }) });

    const tree = await call('dispatchToContent("snapshot", { tabId: 1, maxNodes: 100 })');

    assert.ok(tree, "the snapshot came back empty");
    assert.equal(tree.uid, "f0e1");
    assert.deepEqual(asked.map((a) => a.frameId), [0]);
});

test("find searches the top document first however the frames are listed", async () => {
    const { call, sent } = loadBackground({
        frames: [EMBED, TOP],
        respond: (frameId) => ok(matchesFrom(frameId, frameId === 0 ? 1 : 60)),
    });

    const results = await call('dispatchToContent("find", { tabId: 1, selector: "a" })');

    assert.equal(results.length, 50);
    assert.equal(results[0].uid, "f0e0");
    assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
});

test("frames that name each other as parents are still all asked, as listed", async () => {
    const asked = [];
    const loop = [TOP, { frameId: 7, parentFrameId: 8, url: "" }, { frameId: 8, parentFrameId: 7, url: "" }];
    const { call } = loadBackground({ frames: loop, respond: spendingFrames({ cost: 1, asked }) });

    await call('dispatchToContent("snapshot", { tabId: 1 })');

    assert.deepEqual(asked.map((a) => a.frameId), [0, 7, 8]);
});

test("a selector target is tried in the top frame first however the frames are listed", async () => {
    const { call, sent } = loadBackground({ frames: OUT_OF_ORDER, respond: () => ok("clicked") });

    await call('dispatchToContent("click", { tabId: 1, selector: "#go" })');

    assert.deepEqual(sent.map((s) => s.frameId), [0]);
});

test("the background's find cap is the content script's", async () => {
    const { call } = loadBackground({ respond: () => ok([]) });
    const content = extensionSource("content-target.js").match(/const MAX_FIND_RESULTS = (\d+);/);

    assert.ok(content, "content-target.js no longer declares MAX_FIND_RESULTS");
    assert.equal(call("MAX_FIND_RESULTS"), Number(content[1]));
});

test("a subframe that refuses the content script does not fail the whole read, and is named", async () => {
    const { call } = loadBackground({
        respond: (frameId) => {
            if (frameId === 0) return ok([{ uid: "f0e6", tag: "h1" }]);
            throw new Error("Could not establish connection");
        },
    });

    const results = await call('dispatchToContent("find", { tabId: 1, text: "a" })');

    // A list that is silently short is the failure the snapshot's
    // unreachableFrames exists for, so find says what it could not search too.
    assert.deepEqual([...results.matches].map((r) => r.uid), ["f0e6"]);
    assert.deepEqual(
        [...results.unreachableFrames].map((f) => ({ ...f })),
        [{ frameId: 3, origin: "https://embed.example" }]
    );
});

test("a find that searched every frame is still a plain list", async () => {
    const { call } = loadBackground({ respond: (frameId) => ok(frameId === 0 ? [{ uid: "f0e6" }] : []) });

    const results = await call('dispatchToContent("find", { tabId: 1, text: "a" })');

    assert.equal(Array.isArray(results), true);
    assert.deepEqual([...results].map((r) => r.uid), ["f0e6"]);
});

test("a find on a page whose frames cannot be listed says it searched the top frame only", async () => {
    const { call } = loadBackground({
        frames: new Error("webNavigation unavailable"),
        respond: () => ok([{ uid: "f0e6", tag: "h1" }]),
    });

    const results = await call('dispatchToContent("find", { tabId: 1, text: "a" })');

    assert.deepEqual([...results.matches].map((r) => r.uid), ["f0e6"]);
    assert.deepEqual(
        [...results.unreachableFrames].map((f) => ({ ...f })),
        [{ frameId: null, origin: null, reason: "frame_enumeration_failed" }]
    );
});

test("the content script is told which frame it is answering for", async () => {
    const { call, sent } = loadBackground({ respond: () => ok(null) });

    await call('dispatchToContent("click", { tabId: 1, uid: "f3e2" })');

    // The uid counter in that frame depends on this arriving with the request.
    assert.equal(sent[0].frameId, 3);
});

// A dialog the agent's code opens is answered only where handle_dialog armed:
// the top frame's two worlds, the page's and the content scripts' isolated one.
// So the code has to run in the top frame, in either world.
test("javascript_tool runs its code in the frame handle_dialog arms", async () => {
    const { call, sent, scripts } = loadBackground({ respond: () => ok("Armed to accept the next dialog for 30 s") });

    await call('routeAction("handle_dialog", { tabId: 1, action: "accept" })');
    await call('handleJavaScript({ tabId: 1, code: "confirm(\'Delete everything?\')" })');

    assert.deepEqual(sent.map((message) => [message.action, message.frameId]), [["handle_dialog", 0]]);
    assert.ok(scripts.some((script) => script.name === "runUserCode"), "the code never ran");
    for (const script of scripts) {
        assert.deepEqual(script.target, { tabId: 1 }, `${script.name} must run in the top frame only`);
    }
});

test("native input refuses a subframe target instead of clicking the wrong point", async () => {
    const { call } = loadBackground({ respond: () => ok(null) });

    await assert.rejects(
        () => call('handleNativePointer({ tabId: 1, uid: "f3e2" })'),
        /top frame only/i
    );

    // A top-frame uid is still allowed through.
    await call('handleNativePointer({ tabId: 1, uid: "f0e7" })');
});

// The frame each prepare_native_input went to, and what native typing returned
// or threw. `answers` maps a frame to its reply; a frame not in it has no
// content script.
async function nativeTyping(params, answers) {
    const { call, sent, listings } = loadBackground({
        respond: (frameId) => answers[frameId] ?? Promise.reject(new Error("Could not establish connection. Receiving end does not exist.")),
    });
    const outcome = await call(`handleNativeTypeText(${JSON.stringify({ tabId: 1, ...params })})`)
        .then((data) => ({ data }), (error) => ({ error }));
    const asked = sent.filter((message) => message.action === "prepare_native_input").map((message) => message.frameId);
    return { ...outcome, asked, listings };
}

const elsewhere = { data: null, error: "The keyboard is not in this frame", errorCode: "focus_elsewhere" };
const focused = ok("Focused <input> for native typing");

test("native typing focuses a field named by a subframe uid in that frame", async () => {
    // Typing needs no position, so the reason the pointer is held to the top frame does not apply.
    const { data, asked } = await nativeTyping({ uid: "f3e2", text: "x" }, { 3: focused });

    assert.equal(data, "Safari is ready for native input");
    assert.deepEqual(asked, [3]);
});

test("native typing finds a field named by selector in whichever frame holds it", async () => {
    const missing = { data: null, error: "No element matches", errorCode: "target_not_found" };
    const { data, asked } = await nativeTyping({ selector: "#card", text: "x" }, { 0: missing, 3: focused });

    assert.equal(data, "Safari is ready for native input");
    assert.deepEqual(asked, [0, 3]);
});

test("native typing with no target goes to the frame that holds the keyboard", async () => {
    const { data, asked } = await nativeTyping({ text: "x" }, { 0: elsewhere, 3: focused });

    assert.equal(data, "Safari is ready for native input");
    assert.deepEqual(asked, [0, 3]);
});

test("native typing with no target lists no frames when the top frame holds the keyboard", async () => {
    const { data, asked, listings } = await nativeTyping({ text: "x" }, { 0: focused });

    assert.equal(data, "Safari is ready for native input");
    assert.deepEqual(asked, [0]);
    assert.deepEqual(listings, []);
});

test("native typing names the iframe it cannot reach when the keyboard may be there", async () => {
    const { error } = await nativeTyping({ text: "x" }, { 0: elsewhere });

    assert.equal(error.code, "unsupported_native_target");
    assert.equal(error.recoveryAction, "ask_user");
    assert.match(error.message, /https:\/\/embed\.example/);
});

test("native typing says the page lacks the keyboard when no frame holds it", async () => {
    // Every frame answered, and none has the keyboard: the address bar or another window does.
    const { error } = await nativeTyping({ text: "x" }, { 0: elsewhere, 3: elsewhere });

    assert.equal(error.code, "native_input_focus_failed");
});

test("native typing keeps the top frame's refusal when no frame holds the keyboard instead", async () => {
    // The top frame's focus is on something it cannot type into, such as the
    // host of a closed shadow root, which may hold an iframe the keyboard is in.
    const refusal = { data: null, error: "Native typing requires an editable text control; received <x-pay>", errorCode: "unsupported_native_target" };

    const inFrame = await nativeTyping({ text: "x" }, { 0: refusal, 3: focused });
    assert.equal(inFrame.data, "Safari is ready for native input");

    const nowhere = await nativeTyping({ text: "x" }, { 0: refusal, 3: elsewhere });
    assert.equal(nowhere.error.code, "unsupported_native_target");
    assert.match(nowhere.error.message, /<x-pay>/);
});

test("native typing does not blame the page for the keyboard when the frames could not be listed", async () => {
    const { call } = loadBackground({ frames: new Error("getAllFrames failed"), respond: (frameId) => (frameId === 0 ? elsewhere : focused) });

    const error = await call(`handleNativeTypeText(${JSON.stringify({ tabId: 1, text: "x" })})`).then(() => null, (err) => err);

    assert.equal(error.code, "unsupported_native_target");
    assert.equal(error.recoveryAction, "ask_user");
});

test("native typing stops at a frame that has the keyboard but nothing focused", async () => {
    const nothing = { data: null, error: "No element to type into", errorCode: "target_not_found" };
    const { error } = await nativeTyping({ text: "x" }, { 0: elsewhere, 3: nothing });

    assert.equal(error.code, "target_not_found");
});

test("native typing stops at a frame that holds the keyboard on something it cannot type into", async () => {
    const refusal = { data: null, error: "Native typing requires an editable text control; received <button>", errorCode: "unsupported_native_target" };
    const { error } = await nativeTyping({ text: "x" }, { 0: elsewhere, 3: refusal });

    assert.match(error.message, /<button>/);
});

test("a native drag into an iframe is refused up front, whichever end names it", async () => {
    const { call, sent } = loadBackground({ respond: () => ok(null) });
    const refusal = (pattern) => (err) => err.code === "invalid_input" && err.recoveryAction === "fix_input" && pattern.test(err.message);

    // Sent on to the top frame, the far end was a uid that frame never minted,
    // and the drag failed there as stale_uid.
    await assert.rejects(
        () => call('handleNativePointer({ tabId: 1, fromSelector: "#card", toUid: "f3e2" })'),
        refusal(/top frame only/i)
    );
    // Ends in two frames get what a synthetic drag between them gets.
    await assert.rejects(
        () => call('handleNativePointer({ tabId: 1, fromUid: "f0e7", toUid: "f3e2" })'),
        refusal(/different frames/)
    );
    assert.deepEqual(sent, [], "nothing may reach the page before the refusal");

    // Both ends in the top frame still go through.
    await call('handleNativePointer({ tabId: 1, fromUid: "f0e7", toUid: "f0e8" })');
});

test("a targeted screenshot refuses a subframe target instead of cropping the wrong region", async () => {
    // captureVisibleTab returns the top-level viewport, and a subframe measures
    // its element against its own. Cropping on that would silently produce a
    // picture of somewhere else, and the element_rect request would go to the
    // top frame, which does not know the uid.
    const { call, sent } = loadBackground({ respond: () => ok(null) });

    await assert.rejects(
        () => call('handleScreenshot({ tabId: 1, uid: "f3e2" })'),
        /top frame only|iframe/i
    );

    assert.equal(sent.length, 0, "it should refuse before scrolling the page");
});

test("a frame that resolved the target but failed does not hand the action on", async () => {
    const { call, sent } = loadBackground({
        respond: (frameId) => {
            // Resolved here and did not go through. A covered target is this
            // shape, and so is a click that fired before something after it
            // threw.
            if (frameId === 0) {
                return { data: null, error: "covered by f0e9 <div>#modal", errorCode: "target_covered" };
            }
            return ok("Clicked <input>");
        },
    });

    await assert.rejects(
        () => call('dispatchToContent("click", { tabId: 1, selector: "#buy" })'),
        /covered/
    );

    // Frame 3 matches `#buy` as well. Clicking it would be a second click, on a
    // page the caller never named, after the first one may already have fired.
    assert.deepEqual(sent.map((s) => s.frameId), [0]);
});

test("a frame that simply does not have the target is still skipped", async () => {
    // The counterpart to the test above: stopping on every failure would undo
    // the frame search entirely.
    const { call, sent } = loadBackground({
        respond: (frameId) => {
            if (frameId === 0) return { data: null, error: "no element", errorCode: "target_not_found" };
            return ok("Clicked <input>");
        },
    });

    assert.equal(await call('dispatchToContent("click", { tabId: 1, selector: "#card" })'), "Clicked <input>");
    assert.deepEqual(sent.map((s) => s.frameId), [0, 3]);
});

test("wait is put to every frame at once rather than one timeout at a time", async () => {
    const asked = [];
    const { call } = loadBackground({
        respond: (frameId, message) => {
            if (message.action === "cancel_wait") { asked.push("cancel-" + frameId); return ok(null); }
            asked.push(frameId);
            if (frameId === 3) return ok("appeared");
            // Never settles, which is how a selector that is not coming behaves
            // until its own timeout runs out. Asked in turn, frame 3 is never
            // reached and the whole call rides the bridge timeout instead.
            return new Promise(() => {});
        },
    });

    assert.equal(await call('dispatchToContent("wait", { tabId: 1, selector: ".late" })'), "appeared");
    assert.deepEqual(asked, [0, 3, "cancel-0"]);
});

test("a wait no frame satisfies still reports wait_timeout", async () => {
    const { call } = loadBackground({
        respond: () => ({ data: null, error: "no match in 10s", errorCode: "wait_timeout" }),
    });

    // Promise.any rejects with an AggregateError, which carries no tool error
    // code, so reporting it directly would lose the recovery action the content
    // script attached.
    const err = await call('dispatchToContent("wait", { tabId: 1, selector: ".never" })')
        .then(() => null, (caught) => caught);
    assert.equal(err.code, "wait_timeout");
});

test("structural revisions detect duplicate-label moves, updates and invalidation", () => {
    const { call } = loadBackground({ respond: () => ok(null) });
    const tree = { uid: "root", children: [{ uid: "a", text: "same" }, { uid: "b", text: "same" }] };
    const read = (revision, run = 1) => call(`snapshotRevision(${JSON.stringify(tree)}, { tabId: 7, revision: "${revision}" }, ${run})`);
    const baseline = read("new");
    tree.children.reverse();
    tree.children[0].disabled = true;
    const delta = read(baseline.revision);
    assert.deepEqual(Array.from(delta.changes, (item) => item.op), ["move", "update", "move"]);
    assert.equal(delta.changes[0].uid, "b");
    assert.equal(read(delta.revision, 2).reset, "invalidated");
    tree.uid = "reloaded";
    assert.equal(read(delta.revision).reset, "invalidated");
    tree.truncated = true;
    assert.equal(read("new").revision, null);
});

test("receipts retain only delivery metadata for one connection and expire", async () => {
    const { call } = loadBackground({ respond: () => ok(null) });
    call('connections.set(8089, {}); connections.set(8090, {})');
    call('for (let i = 0; i < 129; i++) rememberReceipt(connections.get(8089), { action: "click", id: String(i) }, { success: true, resolvedTabId: 7, data: "private" })');
    const receipt = (port, id) => call(`routeAction("lookup_receipt", { operationId: "${id}" }, ${port})`);
    assert.equal(await receipt(8089, 0), null);
    assert.equal(await receipt(8090, 128), null);
    assert.deepEqual({ ...await receipt(8089, 128) }, { operationId: "128", state: "returned", tabId: 7 });
});

test("large changes can reset to a smaller complete tree and the next revision continues", () => {
    const { call } = loadBackground({ respond: () => ok(null) });
    const tree = { uid: "root", children: Array.from({ length: 100 }, (_, i) => ({ uid: "x" + i })) };
    const read = (revision) => call(`snapshotRevision(${JSON.stringify(tree)}, { tabId: 7, revision: "${revision}" }, 1)`);
    const first = read("new");
    tree.children.unshift({ uid: "added" });
    const prepend = read(first.revision);
    assert.equal(prepend.reset, "replacement");
    assert.equal(JSON.stringify(prepend.tree), JSON.stringify(tree));
    tree.children = tree.children.map((_, i) => ({ uid: "y" + i }));
    const remount = read(prepend.revision);
    assert.equal(remount.reset, "replacement");
    assert.equal(JSON.stringify(remount.tree), JSON.stringify(tree));
    tree.children[1].text = "updated";
    const small = read(remount.revision);
    assert.equal(small.base, remount.revision);
    assert.equal(small.changes.length, 1);
    assert.equal(small.changes[0].fields.text, "updated");
});

test("one changed row in 2000 nodes costs under 30 percent of a complete revision", (t) => {
    const { call } = loadBackground({ respond: () => ok(null) });
    const tree = { uid: "root", children: Array.from({ length: 1999 }, (_, i) =>
        ({ uid: "item" + i, role: "row", text: "Pending order " + i })) };
    const read = (revision) => call(`snapshotRevision(${JSON.stringify(tree)}, { tabId: 7, revision: "${revision}" }, 1)`);
    const baseline = read("new");
    tree.children[1250].text = "Shipped order 1250";
    const delta = read(baseline.revision);
    assert.equal(delta.changes.length, 1);
    assert.equal(delta.changes[0].op, "update");
    assert.equal(delta.changes[0].uid, "item1250");
    const fullBytes = Buffer.byteLength(JSON.stringify(read("new")));
    const updateBytes = Buffer.byteLength(JSON.stringify(delta));
    t.diagnostic(`Snapshot JSON for the updated page — full ${fullBytes} bytes, revision ${updateBytes} bytes`);
    assert.ok(updateBytes < 0.3 * fullBytes);
});

test("strict actions use one frame, including UID frames, and the shortest deadline", async () => {
    const { call, sent, listings } = loadBackground({ respond: () => ok("done") });
    await call('dispatchToContent("click", { tabId: 1, role: "button", name: "Apply", expectDeadline: 900 })');
    await call('dispatchToContent("hover", { tabId: 1, actionTimeout: 2, uid: "f3e9", actionDeadlineMs: 700 })');
    await call('dispatchToContent("type_text", { tabId: 1, frameId: 4, selector: "#a", scope: "form", text: "x" })');
    assert.deepEqual(sent.map((row) => row.frameId), [0, 3, 4]);
    assert.deepEqual(listings, []);
    assert.equal(sent[0].params.actionDeadlineMs, 900);
    assert.equal(sent[1].params.actionDeadlineMs, 700);
    assert.ok(sent[2].params.actionDeadlineMs > Date.now());
});

test("targeted scroll misses never search another frame even after the list moved", async () => {
    const { call, sent, listings } = loadBackground({ respond: () => ok({ partial: true, steps: 1 }) });
    await call('dispatchToContent("scroll_into_view", { tabId: 1, selector: "#feed", itemSelector: ".row", findText: "end" })');
    await call('dispatchToContent("scroll_into_view", { tabId: 1, intoView: true, uid: "f3e9" })');
    await call('dispatchToContent("scroll_into_view", { tabId: 1, intoView: true, frameId: 4, selector: "#a" })');
    assert.deepEqual(sent.map((row) => row.frameId), [0, 3, 4]);
    assert.deepEqual(listings, []);
});
