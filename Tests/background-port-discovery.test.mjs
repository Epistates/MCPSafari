import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { handshakeGlobals, serverHandshake } from "./helpers/bridge-handshake.mjs";
import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// How many ports the server tries is a setting (#155), and the extension has no
// matching one. It dials whichever ports have a token file, because a server
// writes a token for the port it actually bound and nothing else could be
// authenticated anyway. These pin that: any port with a token is dialled, with
// no range in the way, and the only bound is on how many connection objects a
// directory full of files can create.

const settle = async () => {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        await new Promise((resolve) => setImmediate(resolve));
    }
};

const EXTENSION_ID = "com.epistates.MCPSafari.Extension (TEAMID)";
const EXTENSION_ORIGIN = "safari-web-extension://4A1F0C2E-8B3D-4E5F-9A6B-7C8D9E0F1A2B/";
// What Safari says about the toolbar popup when it sends a message.
const POPUP = { id: EXTENSION_ID, url: `${EXTENSION_ORIGIN}popup.html` };

function loadBackground(initialTokens = {}, { manualPorts = [] } = {}) {
    const tokenMap = new Map(Object.entries(initialTokens));
    const sockets = [];
    const warnings = [];
    const runtimeListeners = [];
    const timers = [];
    let alarmListener = null;

    class FakeWebSocket {
        static CONNECTING = 0;
        static OPEN = 1;
        constructor(url) {
            this.url = url;
            this.readyState = FakeWebSocket.CONNECTING;
            this.closed = false;
            this.sent = [];
            sockets.push(this);
        }
        send(frame) { this.sent.push(frame); }
        close() { this.closed = true; this.readyState = 3; }
    }

    const browser = {
        alarms: {
            create() {},
            onAlarm: { addListener: (listener) => { alarmListener = listener; } },
        },
        runtime: {
            id: EXTENSION_ID,
            getURL: (path) => `${EXTENSION_ORIGIN}${path}`,
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener: (listener) => runtimeListeners.push(listener) },
            // What the native handler does: the map when there is any token file,
            // and `no_token_files` when there is none.
            sendNativeMessage: async () => tokenMap.size === 0
                ? { error: "no_token_files" }
                : { tokens: Object.fromEntries(tokenMap) },
        },
        scripting: { executeScript: async () => [{ result: true }] },
        storage: {
            local: {
                get: async (key) => (key === "manualPorts" ? { manualPorts } : {}),
                set() {},
            },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async () => { throw new Error("not found"); },
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
    };

    const context = vm.createContext({
        ...handshakeGlobals,
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn: (...args) => warnings.push(args.join(" ")) },
        Date,
        Promise,
        // Queued, and run only by `keepalive`: a backoff reconnect is not what
        // is under test.
        setTimeout: (callback) => timers.push(callback),
        WebSocket: FakeWebSocket,
    });
    vm.runInContext(source, context);

    const harness = {
        evaluate: (expression) => vm.runInContext(expression, context),
        tokenMap,
        sockets,
        warnings,
        /// The ports the popup would list. Copied into this realm's array, which
        /// is the one `deepEqual` compares against.
        visiblePorts: () => Array.from(
            harness.evaluate("visibleConnectionStatuses()"),
            ({ port }) => port
        ),
        dialledPorts: () => sockets.map((socket) => Number(new URL(socket.url).port)),
        /// The alarm, then the pause before its token read, which the listener queues.
        async keepalive() {
            const queued = timers.length;
            alarmListener({ name: "mcp-keepalive" });
            for (const callback of timers.slice(queued)) callback();
            await settle();
        },
        addPort(port) {
            runtimeListeners[0]({ type: "addPort", port: String(port) }, POPUP, () => {});
            return settle();
        },
        /// Sends a runtime message as `sender`, and returns what the listener answered, if it did.
        message(message, sender) {
            let answer;
            const staysOpen = runtimeListeners[0](message, sender, (value) => { answer = value; });
            return { staysOpen, answer: () => answer };
        },
        async authenticate(port, token) {
            const socket = sockets.findLast((candidate) => candidate.url.endsWith(`:${port}`));
            socket.readyState = FakeWebSocket.OPEN;
            socket.onopen();
            await serverHandshake(socket, { token, port });
            await settle();
            return socket;
        },
    };
    return harness;
}

test("a port nowhere near the default is dialled without being configured", async () => {
    // A server started with --port 9000, and one that fell back past the old
    // eighth-port window, both write a token for the port they bound.
    const harness = loadBackground({ 8089: "token-a", 8104: "token-b", 9000: "token-c" });
    await settle();

    assert.deepEqual(harness.dialledPorts().sort(), [8089, 8104, 9000]);
    assert.deepEqual(harness.visiblePorts().sort(), [8089, 8104, 9000]);
});

test("a server that comes up later is found on the next keepalive", async () => {
    const harness = loadBackground();
    await settle();
    assert.equal(harness.sockets.length, 0);

    harness.tokenMap.set("9003", "token");
    await harness.keepalive();

    assert.deepEqual(harness.dialledPorts(), [9003]);
});

test("with no server running there is nothing to dial and nothing listed", async () => {
    // A fixed window used to create a connection for each of ten ports up front.
    const harness = loadBackground();
    await settle();

    assert.equal(harness.evaluate("connections.size"), 0);
    assert.equal(harness.sockets.length, 0);
    assert.deepEqual(harness.visiblePorts(), []);
});

test("a token directory full of files cannot create unbounded connections", async () => {
    const tokens = Object.fromEntries(
        Array.from({ length: 200 }, (_, offset) => [9000 + offset, `token-${offset}`])
    );
    const harness = loadBackground(tokens);
    await settle();

    assert.equal(harness.evaluate("connections.size"), 64);
    assert.equal(harness.sockets.length, 64);
    // The same 64 each time, not whichever the directory listed first.
    const dialled = harness.dialledPorts().sort((a, b) => a - b);
    assert.equal(dialled[0], 9000);
    assert.equal(dialled.at(-1), 9063);
    assert.ok(harness.warnings.some((line) => line.includes("136")), "the ports left out are reported");

    // Reading again changes nothing.
    await harness.keepalive();
    assert.equal(harness.evaluate("connections.size"), 64);
});

test("a port added by hand is not held to the cap", async () => {
    const tokens = Object.fromEntries(
        Array.from({ length: 70 }, (_, offset) => [9000 + offset, `token-${offset}`])
    );
    tokens[9500] = "manual-token";
    const harness = loadBackground(tokens, { manualPorts: [9500] });
    await settle();

    assert.ok(harness.evaluate("connections.has(9500)"));
    assert.ok(harness.dialledPorts().includes(9500));
    assert.equal(harness.evaluate("discoveredPortCount()"), 64);
});

test("a port that loses its token loses its connection", async () => {
    const harness = loadBackground({ 9000: "token-a", 9001: "token-b" });
    await settle();
    assert.deepEqual(harness.visiblePorts().sort(), [9000, 9001]);

    harness.tokenMap.delete("9000");
    await harness.keepalive();

    assert.ok(!harness.evaluate("connections.has(9000)"), "the dead port is dropped");
    assert.ok(harness.sockets.find((socket) => socket.url.endsWith(":9000")).closed, "and its socket closed");
    assert.deepEqual(harness.visiblePorts(), [9001]);
});

test("the last server stopping is noticed, not mistaken for a failed read", async () => {
    // With no token file at all the handler sends no map, only an error, and
    // taking that for a failed read left the final server's port in place forever.
    const harness = loadBackground({ 9000: "token" });
    await settle();

    harness.tokenMap.clear();
    await harness.keepalive();

    assert.equal(harness.evaluate("connections.size"), 0);
    assert.deepEqual(harness.visiblePorts(), []);
});

test("a token that goes away frees its slot for another", async () => {
    const tokens = Object.fromEntries(
        Array.from({ length: 64 }, (_, offset) => [9000 + offset, `token-${offset}`])
    );
    const harness = loadBackground(tokens);
    await settle();

    harness.tokenMap.delete("9000");
    harness.tokenMap.set("9100", "late");
    await harness.keepalive();

    assert.ok(!harness.evaluate("connections.has(9000)"));
    assert.ok(harness.evaluate("connections.has(9100)"));
    assert.equal(harness.evaluate("connections.size"), 64);
});

test("an authenticated socket outlives its token file until it closes", async () => {
    // The token is only needed to dial, and a read that finds none is a server
    // stopping or a directory changing under us; the socket says which, by closing.
    const harness = loadBackground({ 9000: "token" });
    await settle();
    const socket = await harness.authenticate(9000, "token");
    assert.equal(harness.evaluate("connections.get(9000).state"), "connected");

    harness.tokenMap.clear();
    await harness.keepalive();
    assert.ok(harness.evaluate("connections.has(9000)"), "still connected, so still managed");
    assert.ok(!socket.closed);

    socket.onclose();
    await settle();
    await harness.keepalive();
    assert.ok(!harness.evaluate("connections.has(9000)"), "gone once the socket is");
});

// Each run of a server writes a new token. In a second Safari profile a socket
// to a server that had stopped could stay open for minutes with no close, and
// while it did, a new server on the same port was known and never dialled: the
// profile learned of it at 20 s and connected at 80 s, against 20 s for the first.
test("a new token on a port is a new server, dialled even while the old socket hangs on", async () => {
    const harness = loadBackground({ 8093: "old-run" });
    await settle();
    const stale = await harness.authenticate(8093, "old-run");

    harness.tokenMap.set("8093", "new-run");
    await harness.keepalive();

    assert.ok(stale.closed, "the old run's socket is let go");
    assert.deepEqual(harness.dialledPorts(), [8093, 8093]);
    await harness.authenticate(8093, "new-run");
    assert.equal(harness.evaluate("connections.get(8093).state"), "connected");
});

test("a new token on a port replaces a dial to the old run that never opened", async () => {
    const harness = loadBackground({ 8093: "old-run" });
    await settle();
    const stuck = harness.sockets[0];

    harness.tokenMap.set("8093", "new-run");
    await harness.keepalive();

    assert.ok(stuck.closed);
    assert.deepEqual(harness.dialledPorts(), [8093, 8093]);
});

test("the same token again leaves a live connection alone", async () => {
    const harness = loadBackground({ 8093: "run" });
    await settle();
    const live = await harness.authenticate(8093, "run");

    await harness.keepalive();

    assert.ok(!live.closed);
    assert.equal(harness.sockets.length, 1);
});

test("a port added by hand survives having no token", async () => {
    const harness = loadBackground();
    await settle();

    await harness.addPort(9100);
    await harness.keepalive();

    assert.ok(harness.evaluate("connections.has(9100)"));
    assert.ok(harness.evaluate("connections.get(9100).manual"));
    assert.deepEqual(harness.visiblePorts(), [9100]);
});

test("a port restored from storage survives having no token", async () => {
    const harness = loadBackground({}, { manualPorts: [9200] });
    await settle();
    await harness.keepalive();

    assert.ok(harness.evaluate("connections.has(9200)"));
    assert.deepEqual(harness.visiblePorts(), [9200]);
});

test("a port that has a token and was added by hand stays when the token goes", async () => {
    const harness = loadBackground({ 9300: "token" });
    await settle();
    await harness.addPort(9300);

    harness.tokenMap.clear();
    await harness.keepalive();

    assert.ok(harness.evaluate("connections.has(9300)"));
});

// ─── Who may manage connections ──────────────────────────────────────

// Agent code that a page's CSP sends to the isolated world runs with the
// content scripts' messaging, from whatever tab it was run in. Only the
// extension's own pages, which means the popup, manage connections.
const CONTENT_SCRIPT = { id: EXTENSION_ID, tab: { id: 1 }, frameId: 0, url: "https://strict-csp.example/" };

test("a content script cannot drop or read another session's connection", async () => {
    const harness = loadBackground({ 8089: "token-a" });
    await settle();

    const removed = harness.message({ type: "removePort", port: "8089" }, CONTENT_SCRIPT);
    const status = harness.message({ type: "getStatus" }, CONTENT_SCRIPT);
    await settle();

    assert.equal(removed.answer(), undefined);
    assert.equal(status.answer(), undefined);
    assert.equal(harness.sockets[0].closed, false);
    assert.deepEqual(harness.visiblePorts(), [8089]);
});

test("the popup still manages connections", async () => {
    const harness = loadBackground({ 8089: "token-a" });
    await settle();

    assert.equal(harness.message({ type: "getStatus" }, POPUP).answer().ports[0].port, 8089);
    harness.message({ type: "removePort", port: "8089" }, POPUP);
    await settle();

    assert.equal(harness.sockets[0].closed, true);
    assert.deepEqual(harness.visiblePorts(), []);
});

test("a message that is not an object is ignored rather than thrown on", async () => {
    const harness = loadBackground();
    await settle();

    for (const message of [null, undefined, "getStatus", 7]) {
        assert.equal(harness.message(message, POPUP).staysOpen, false);
    }
});
