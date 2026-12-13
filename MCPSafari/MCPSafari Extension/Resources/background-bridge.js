"use strict";

// The WebSocket client: connecting, reconnecting and reporting each port.

// --- Handshake primitives --------------------------------------------
//
// The token proves itself without being sent. Each side returns an HMAC of both
// sides' fresh nonces under it, and the extension checks the server's proof before
// it sends its own, so a listener that merely accepted the connection gets nothing
// it could replay, and this socket acts on none of its frames. The two proofs carry
// different labels and take the nonces in different orders, so neither can be
// turned around and offered as the other. `BridgeHandshake.swift` is the other half.

// Built where it is used, not at load: this file runs before anything dials, and
// nothing about loading it should depend on what the page offers.
const utf8 = (text) => new TextEncoder().encode(text);

function base64UrlEncode(bytes) {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of unpadded base64url text, or null for anything else. */
function base64UrlDecode(text) {
    if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
    const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** 32 random bytes, which is always 43 characters of base64url. */
function randomNonce() {
    return base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

function isWellFormedNonce(nonce) {
    const bytes = base64UrlDecode(nonce);
    return bytes !== null && nonce.length === 43 && bytes.length === 32;
}

function importHandshakeKey(token) {
    return crypto.subtle.importKey(
        "raw",
        utf8(token),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign", "verify"]
    );
}

/** What each side authenticates; `role` is "server" or "client". */
function handshakeMessage(role, port, first, second) {
    return utf8(`mcpsafari-v${BRIDGE_PROTOCOL_VERSION}-${role}|${port}|${first}|${second}`);
}

// --- Limits shared with the server -----------------------------------
//
// Each of these has a twin in the Swift sources, and `Tests/bridge-constants.test.mjs`
// reads them from there and fails when the two drift apart.

// The lowest port the server will bind and the extension will dial. A lower one
// needs privileges the server does not have, so a token file naming one is not ours.
const MIN_BRIDGE_PORT = 1024;
// The most a reply may weigh once serialised. The server drops the whole connection
// at 32 MiB (`WebSocketBridge.maxMessageBytes`), failing every other request in
// flight on it, so a reply that would cross that is answered with an error instead.
// The margin is for the framing and for the error reply that takes its place.
const MAX_REPLY_BYTES = 31 * 1024 * 1024;
// How long a socket may take to finish the handshake. The server's own deadline is
// shorter, and answers a bad token; this is for a listener that accepts and then
// says nothing, which would otherwise leave the connection looking busy for good.
const HANDSHAKE_TIMEOUT_MS = 5000;

// --- Replies ---------------------------------------------------------

/**
 * `response` as JSON the server's decoder accepts.
 *
 * `JSON.stringify` writes a lone surrogate, such as the half of an emoji a string
 * was cut through, as a `\ud83d` escape. That is valid JSON text, and Swift's
 * `JSONDecoder` refuses it, which dropped the whole reply and left the request
 * waiting out its timeout for an action that had already run. Replacing each one
 * with U+FFFD here means every string the server reads is well formed. Keys count:
 * they are strings too, and the replacer only sees values.
 */
function stringifyWellFormed(response) {
    return JSON.stringify(response, function (key, value) {
        if (typeof value === "string") return value.toWellFormed();
        if (value && typeof value === "object" && !Array.isArray(value)
            && Object.keys(value).some((name) => !name.isWellFormed())) {
            return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name.toWellFormed(), entry]));
        }
        return value;
    });
}

/** UTF-8 bytes of `text`, without copying it unless it could be large. */
function utf8ByteLength(text) {
    // A UTF-16 unit is at most three bytes, so most replies are settled by length alone.
    return text.length * 3 <= MAX_REPLY_BYTES ? text.length * 3 : utf8(text).length;
}

/** The text of the frame that answers with `response`, or an error for the same id when it is too large to send. */
function replyFrame(response) {
    const text = stringifyWellFormed(response);
    if (utf8ByteLength(text) <= MAX_REPLY_BYTES) return text;

    const error = new Error(
        `The result is larger than the ${MAX_REPLY_BYTES / (1024 * 1024)} MiB the bridge can carry. `
        + "Ask for less: a smaller region, a lower limit, or a narrower selector."
    );
    error.code = "response_too_large";
    error.retryable = false;
    error.recoveryAction = "fix_input";
    return stringifyWellFormed(failureResponse(response.id, error, response.resolvedTabId ?? null));
}

/**
 * The one place a reply leaves this extension. A socket that closed while the
 * request ran has nothing to receive it, and a `send` on it throws, so neither is
 * left to surface as an unhandled rejection from the message handler.
 */
function sendReply(socket, port, response) {
    if (socket.readyState !== WebSocket.OPEN) {
        // The id comes off the wire, so it is an argument and never part of the
        // format string, where a `%o` in it would be read as a directive.
        console.warn(`[MCPSafari:${port}] Dropping the reply to %s: the connection closed first`, String(response.id));
        return false;
    }
    try {
        socket.send(replyFrame(response));
        return true;
    } catch (err) {
        console.error(`[MCPSafari:${port}] Could not send the reply to %s:`, String(response.id), err);
        return false;
    }
}

// Maintenance commands are accepted only on a socket that completed both
// proofs. Keep the random worker ID in memory across socket reconnects.
let extensionWorkerId = null;
let activeBridgeRequests = 0;
let reloadPending = false;

async function requestWorkerReload(socket, port, request) {
    const params = request.params ?? {};
    const idle = () => {
        const conn = connections.get(port);
        return conn?.ws === socket && conn.state === "connected" && socket.readyState === WebSocket.OPEN
            && authTokensByPort.size === 1 && authTokensByPort.get(port) === conn.token
            && [...connections.values()].every((other) => (other === conn || other.state === "disconnected") && !other.traces.size)
            && !activeBridgeRequests && !agentTabs.size && !tabOwners.size
            && typeof browser.runtime.reload === "function" && Date.now() < params.deadlineMs;
    };
    const deny = () => sendReply(socket, port, {
        id: request.id, success: false, errorCode: "maintenance_unavailable",
        error: "Extension unavailable for exclusive maintenance.", retryable: false, recoveryAction: "call_status",
    });
    if (reloadPending || !extensionWorkerId || params.workerId !== extensionWorkerId || params.confirm !== true
        || !Number.isFinite(params.deadlineMs) || params.deadlineMs > Date.now() + 5500 || !idle()) return deny();
    reloadPending = true;
    let ready = false;
    try {
        // Recheck known hosts against the native token directory. A new host
        // might have started since the last periodic refresh.
        const current = await askNativeHandler({ type: "getTokens" });
        const saved = await browser.storage.session.get(["agentTabs", "tabOwners"]);
        ready = current?.tokens?.[port] === connections.get(port)?.token
            && Object.keys(current.tokens).length === 1 && (!current.profile || current.profile === profileId)
            && !(saved.agentTabs ?? []).length && !Object.keys(saved.tabOwners ?? {}).length && idle();
    } catch (_) { /* Missing session state or host inventory is not idle. */ }
    if (!ready) { reloadPending = false; return deny(); }
    if (!sendReply(socket, port, { id: request.id, success: true, data: extensionWorkerId })) {
        reloadPending = false;
        return;
    }
    // The ACK authorizes one attempt. No timer retries and no late execution
    // after expiry. The host still needs a distinct authenticated worker.
    setTimeout(async () => {
        if (!idle() || socket.bufferedAmount > 0) return;
        try { await browser.runtime.reload(); } catch (_) { /* Host reports an unverified result. */ }
    }, 100);
}

// --- Traces a server leaves behind -----------------------------------
//
// A trace runs in the page until the server that started it sends stop_trace.
// A server that goes away mid-call, cut off or killed, never will, and the trace
// would watch the page until it navigates. So each connection keeps the traces
// started over it, and stops the ones left once its server has gone. The
// interceptor's own time limit covers what this cannot see: a reply lost on its
// way here, or a background page that was unloaded.
//
// A socket closing is not yet the server gone. A socket can drop while the
// server carries on, and then the extension redials it within seconds, the
// server holds its calls meanwhile, and the stop for a trace started before the
// drop comes over the new socket. Stopping the traces at the close lost that
// trace: the call came back with an empty one, "not found". The traces belong
// to the connection, which is one run of the server, since a new token is a new
// run and drops it (`ensurePortsForKnownTokens`). They are stopped when the
// connection is dropped, or when no socket has authenticated on it for
// LEFT_TRACE_GRACE_MS after one closed.

// The server waits 12 seconds for Safari to come back before a call fails
// (`defaultConnectGraceTimeout`), and after a drop the redials come 1, 3, 7 and
// 12 seconds later. A little past both.
const LEFT_TRACE_GRACE_MS = 15_000;

/** Keeps `conn.traces` in step with a request one of its sockets has answered. */
function noteTrace(conn, socket, request, response) {
    if (!response || response.success !== true) return;
    if (request.action === "start_trace" && typeof response.data === "string") {
        // A start answered after the socket closed has no server left to stop
        // it: the server failed the request when the socket went, so it never
        // learned the trace's id.
        if (socket.readyState === WebSocket.OPEN) conn.traces.set(response.data, response.resolvedTabId);
        else stopLeftTrace(response.resolvedTabId, response.data);
    } else if (request.action === "stop_trace") {
        conn.traces.delete(request.params?.id);
    }
}

// Started when a socket closes and cleared when one authenticates. A redial that
// fails does not start it again, or a server that died and left its token file
// behind would hold its traces until their own time limit.
function waitForTraceOwner(conn) {
    if (conn.traces.size === 0 || conn.leftTracesTimer !== null) return;
    conn.leftTracesTimer = setTimeout(() => stopLeftTraces(conn), LEFT_TRACE_GRACE_MS);
}

function traceOwnerReturned(conn) {
    clearTimeout(conn.leftTracesTimer);
    conn.leftTracesTimer = null;
}

function stopLeftTraces(conn) {
    traceOwnerReturned(conn);
    for (const [id, tabId] of conn.traces) stopLeftTrace(tabId, id);
    conn.traces.clear();
}

// Straight to the top frame, which is where `start_trace` goes, and with nothing
// injected first: a page that has no content script holds no trace to stop.
async function stopLeftTrace(tabId, id) {
    if (!Number.isInteger(tabId)) return;
    try {
        await browser.tabs.sendMessage(tabId, { action: "stop_trace", params: { id }, frameId: 0 }, { frameId: 0 });
    } catch (_) { /* the tab or its page is gone, and the trace with it */ }
}

// --- WebSocket Connection --------------------------------------------

function connectToPort(port) {
    const conn = connections.get(port);
    if (!conn) return;
    // A socket on its way out still holds the slot. Dialling over it orphaned the
    // live one when the old close arrived: see the identity check in `onclose`.
    if (conn.ws && (conn.ws.readyState === WebSocket.OPEN
        || conn.ws.readyState === WebSocket.CONNECTING
        || conn.ws.readyState === WebSocket.CLOSING)) return;

    // Security: every server instance requires its per-port auth token.
    const authToken = authTokensByPort.get(port);
    if (authToken !== conn.token) delete conn.mismatch;
    if (!authToken) {
        conn.state = "disconnected";
        return; // Skip: can't verify server identity without auth
    }

    conn.state = "connecting";
    // Which run of the server this dial is for: each run writes a new token, and
    // `ensurePortsForKnownTokens` lets go of a connection whose run has ended.
    conn.token = authToken;
    // The literal address the server binds, not the name `localhost`. The name can
    // resolve to ::1 first, where another local user could be listening and would
    // receive the handshake.
    const wsUrl = `ws://127.0.0.1:${port}`;
    const socket = new WebSocket(wsUrl);
    conn.ws = socket;

    // Where this socket is in the handshake. Nothing a peer sends is dispatched as a
    // request until `ready`, and `ready` is reached only through the server's proof.
    //   awaitingChallenge -> verifying -> awaitingOk -> ready
    let stage = "awaitingChallenge";
    let clientNonce = null;
    // Whether the server ever accepted this socket. A close before that means the
    // token this dial used may be out of date, which `scheduleReconnect` acts on.
    let authenticated = false;

    // Closing here, not just ignoring the frame: a peer that sent something out of
    // turn is not one to keep talking to.
    const refuse = (reason) => {
        console.error(`[MCPSafari:${port}] ${reason}`);
        stage = "refused";
        socket.close();
    };

    // A listener that accepts the connection and then never speaks leaves this
    // socket waiting, and every redial returns early while one is in progress, so
    // without a limit the port stays stuck until Safari suspends the page.
    const handshakeTimer = setTimeout(() => {
        if (stage !== "ready" && stage !== "refused") refuse("The server did not finish the handshake in time");
    }, HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
        clientNonce = randomNonce();
        // No token in this frame, or in any other this socket sends. It is the key
        // to the two proofs, and a listener that is not the real server must not
        // be handed it just for being dialled.
        socket.send(JSON.stringify({
            hello: {
                clientNonce,
                extensionVersion: EXTENSION_VERSION,
                protocolVersion: BRIDGE_PROTOCOL_VERSION,
                profileId,
            },
        }));
        console.log(`[MCPSafari:${port}] Sent hello`);
    };

    const protocolMismatch = version => {
        // An unauthenticated peer can report a number, never supply UI text.
        const server = Number.isSafeInteger(version) && version >= 0 && version <= 65535 ? version : null;
        if (conn.ws === socket) conn.mismatch = { extension: BRIDGE_PROTOCOL_VERSION, server };
        return refuse(`Protocol mismatch: extension=${BRIDGE_PROTOCOL_VERSION}, server=${server ?? "unknown"}. `
            + "Install matching MCPSafari app and mcp-safari server versions.");
    };
    const continueHandshake = async (data) => {
        let msg;
        try {
            msg = JSON.parse(data);
        } catch (_) {
            return refuse("Invalid handshake frame");
        }
        if (!msg || typeof msg !== "object") return refuse("Invalid handshake frame");

        if (msg.auth === "error") {
            if (msg.error === "protocol_version_mismatch") {
                return protocolMismatch(msg.serverProtocolVersion);
            }
            return refuse(`Auth rejected: ${msg.error || "unknown error"}`);
        }

        if (stage === "awaitingChallenge") {
            const challenge = msg.challenge;
            if (!challenge || typeof challenge.serverNonce !== "string"
                || typeof challenge.serverProof !== "string"
                || !isWellFormedNonce(challenge.serverNonce)) {
                return refuse("Expected a challenge from the server");
            }
            // Before any await, so a second frame arriving while this one is
            // being checked finds a stage that accepts nothing.
            stage = "verifying";
            try {
                const key = await importHandshakeKey(authToken);
                const serverProof = base64UrlDecode(challenge.serverProof);
                const genuine = serverProof !== null && await crypto.subtle.verify(
                    "HMAC",
                    key,
                    serverProof,
                    handshakeMessage("server", port, clientNonce, challenge.serverNonce)
                );
                if (!genuine) return refuse("The server did not prove it knows the token; not authenticating");

                const clientProof = await crypto.subtle.sign(
                    "HMAC",
                    key,
                    handshakeMessage("client", port, challenge.serverNonce, clientNonce)
                );
                if (socket.readyState !== WebSocket.OPEN) return;
                stage = "awaitingOk";
                socket.send(JSON.stringify({ auth: { clientProof: base64UrlEncode(new Uint8Array(clientProof)) } }));
            } catch (err) {
                refuse(`Handshake failed: ${err}`);
            }
            return;
        }

        if (stage === "awaitingOk" && msg.auth === "ok") {
            if (msg.protocolVersion !== undefined && msg.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
                return protocolMismatch(msg.protocolVersion);
            }
            stage = "ready";
            clearTimeout(handshakeTimer);
            authenticated = true;
            // Who this server says it is, for the popup. Read only now, after it
            // proved it holds the token, so a listener that is not the server
            // cannot claim a name. A new run is a new connection, so nothing
            // about the previous one carries over. An older server sends
            // neither, and its row shows its state as before.
            conn.instance = readInstanceIdentity(msg.instance);
            conn.client = readClientInfo(msg.client);
            conn.lastConnected = Date.now();
            delete conn.mismatch;
            conn.state = "connected";
            conn.attempts = 0;
            conn.disconnectedAt = 0;
            // The run that started the connection's traces, so they are its again.
            traceOwnerReturned(conn);
            console.log(`[MCPSafari:${port}] Authenticated`);
            return;
        }

        refuse("Unexpected frame during the handshake");
    };

    socket.onmessage = async (event) => {
        if (stage !== "ready") {
            await continueHandshake(event.data);
            return;
        }

        let request;
        try {
            request = JSON.parse(event.data);
        } catch (_) { return; }

        // `JSON.parse` is happy with `null`, `5`, or a bare string, and none of
        // those has an id to answer. Destructuring one threw out of
        // `handleRequest`, and the catch below then threw a second time reading
        // `request.id`, so nothing was ever sent back. Dropping it here is
        // loud and cannot cascade.
        if (!request || typeof request !== "object" || typeof request.id !== "string") {
            console.error(`[MCPSafari:${port}] Ignoring a frame that carries no request id`);
            return;
        }

        try {
            if (conn.ws !== socket || connections.get(port) !== conn) return;
            if (request.action === "worker_identity") {
                extensionWorkerId ??= randomNonce();
                sendReply(socket, port, { id: request.id, success: true, data: extensionWorkerId });
                return;
            }
            if (request.action === "reload_extension") {
                await requestWorkerReload(socket, port, request);
                return;
            }
            activeBridgeRequests++;
            try {
                const response = await handleRequest(request, port);
                rememberReceipt(conn, request, response);
                noteTrace(conn, socket, request, response);
                sendReply(socket, port, response);
            } finally { activeBridgeRequests--; }
        } catch (err) {
            console.error(`[MCPSafari:${port}] Error:`, err);
            sendReply(socket, port, failureResponse(request.id, err));
        }
    };

    socket.onclose = () => {
        clearTimeout(handshakeTimer);
        // Only the socket the connection currently holds may change its state. An
        // older one closing late, after a redial replaced it, reached this and set
        // `ws` to null under the live socket: nothing then owned it, the next dial
        // made a third, and the server closed the live one as a duplicate profile.
        // A connection that was dropped or replaced since has nothing to update,
        // and one that was dropped stopped its traces then.
        if (connections.get(port) !== conn || conn.ws !== socket) return;
        conn.state = "disconnected";
        conn.ws = null;
        if (conn.disconnectedAt === 0) conn.disconnectedAt = Date.now();
        waitForTraceOwner(conn);
        scheduleReconnect(port, { reloadTokens: !authenticated });
    };

    socket.onerror = () => { /* logged by onclose */ };
}

// `reloadTokens` is for a dial that never got authenticated. A server that
// restarted writes a new token, and the one cached here is for the old run, so
// redialling with it only locks the extension out until the next keepalive
// (#156). It is one native read per attempt, and attempts are already spaced by
// the backoff below, so a server that keeps refusing cannot make this a tight loop.
function scheduleReconnect(port, { reloadTokens = false } = {}) {
    const conn = connections.get(port);
    if (!conn) return;
    if (!conn.manual && conn.lastConnected === 0 && conn.attempts >= AUTO_GIVE_UP_ATTEMPTS) {
        suppressStaleTokenPort(port);
        return;
    }
    const delayMs = Math.min(
        RECONNECT_BASE_MS * Math.pow(2, conn.attempts),
        RECONNECT_MAX_MS
    );
    conn.attempts++;
    setTimeout(async () => {
        if (reloadTokens) await loadAuthTokens();
        connectToPort(port);
    }, delayMs);
}

function connectAll() {
    for (const port of connections.keys()) {
        connectToPort(port);
    }
}

function reconnectKnownPorts() {
    for (const [port, conn] of connections) {
        if (conn.ws && conn.ws.readyState === WebSocket.OPEN) continue;

        if (conn.lastConnected > 0 || conn.manual) {
            conn.attempts = 0;
        }
        connectToPort(port);
    }
}

// Every port with a token gets a connection, whichever port it is. A server
// writes a token for the port it actually bound, so this finds one that fell back
// past the default, one started on another `--port`, and one given a wider
// `--port-range`, with nothing here to set. Lowest port first so that, past the
// cap, which ports are left out does not change from one read to the next.
function ensurePortsForKnownTokens() {
    let skipped = 0;
    for (const port of [...authTokensByPort.keys()].sort((a, b) => a - b)) {
        const token = authTokensByPort.get(port);
        if (staleTokensByPort.get(port) === token) continue;
        staleTokensByPort.delete(port);
        // A new token is a new run of the server, and whatever this page still
        // holds for the port belongs to the old one: a socket Safari never reported
        // closed, a dial that never opened, a backoff. Waiting for those to clear
        // left a second profile a minute or more behind a server it already knew of.
        const existing = connections.get(port);
        if (existing && existing.token !== undefined && existing.token !== token) disconnectPort(port);
        if (connections.has(port)) continue;
        const manual = manualPorts.has(port);
        if (!manual && discoveredPortCount() >= MAX_DISCOVERED_PORTS) {
            skipped++;
            continue;
        }
        ensurePort(port, manual);
        connectToPort(port);
    }
    if (skipped > 0) {
        console.warn(`[MCPSafari] ${skipped} token file(s) left unused: the limit is ${MAX_DISCOVERED_PORTS} discovered ports`);
    }
}

// A server removes its token file when it stops, so a port without one has nothing
// left to dial. Ports added by hand stay. So does a socket that is still
// authenticated: it needs no token to keep working, and it goes by itself, and is
// pruned on the next read, when its server closes it.
function pruneRemovedTokenPorts() {
    for (const [port, conn] of [...connections]) {
        if (conn.manual || conn.state === "connected" || authTokensByPort.has(port)) continue;
        disconnectPort(port);
    }
}

// Stops dialling a port until the next keepalive, which forgets every suppression
// and tries again while the token file is still there.
function suppressStaleTokenPort(port) {
    const token = authTokensByPort.get(port);
    if (token) staleTokensByPort.set(port, token);
    // Close it as `disconnectPort` does. Dropping the record while a socket was
    // still opening left one nothing managed: it would finish its handshake,
    // answer requests, and have no entry in `connections`, so the popup showed
    // nothing and its eventual close found no connection to reconnect.
    const conn = connections.get(port);
    if (conn && conn.ws) conn.ws.close();
    connections.delete(port);
    // Nothing left can stop the traces this connection's server started.
    if (conn) stopLeftTraces(conn);
}

function disconnectPort(port) {
    const conn = connections.get(port);
    if (conn) {
        if (conn.ws) conn.ws.close();
        connections.delete(port);
        // A run of the server this page is done with, so nothing left can stop
        // the traces it started.
        stopLeftTraces(conn);
    }
    staleTokensByPort.delete(port);
}

function visibleConnectionStatuses() {
    const ports = [];
    for (const [port, conn] of connections) {
        // Only surface connections worth showing:
        // - Currently connected or attempting an authenticated connection
        // - Manually added by the user
        // - Discovered through a token that is still there. One whose token is
        //   gone is a server that stopped, and showing it would only be a row
        //   that cannot be reconnected.
        const isVisible = conn.state === "connected"
            || conn.state === "connecting"
            || conn.manual
            || authTokensByPort.has(port);
        if (!isVisible) continue;
        // Who is behind the port, once it has said. Only while it is connected:
        // a port that dropped can come back as a different server.
        const connected = conn.state === "connected";
        ports.push({
            port,
            state: conn.state,
            manual: conn.manual,
            ...(!connected && conn.mismatch ? { mismatch: conn.mismatch } : {}),
            label: connected ? instanceLabel(conn.instance, port) : null,
            folder: connected ? cleanInstanceFolder(conn.instance && conn.instance.folder) : null,
            client: connected ? conn.client ?? null : null,
        });
    }
    return ports;
}


// Connection objects survive a routine redial, never a run change. Record
// only the extension outcome, before attempting the reply. No page payloads.
function rememberReceipt(conn, request, response) {
    if (["identify", "lookup_receipt", "ping"].includes(request.action)) return;
    const receipts = conn.receipts ??= new Map();
    if (receipts.size >= 128) receipts.delete(receipts.keys().next().value);
    receipts.set(request.id, {
        operationId: request.id, state: response.success ? "returned" : "failed",
        tabId: response.resolvedTabId ?? null,
    });
}
