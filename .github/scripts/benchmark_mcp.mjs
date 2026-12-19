// Loopback performance and failure checks. Node 24+, after building the release CLI.
// All targets are fixtures. No installed extension, user token or live tab is used.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { newNonce, serverProof, expectedClientProof, PROTOCOL_VERSION } from "../../Tests/helpers/bridge-handshake.mjs";

const source = name => readFile(new URL("../../MCPSafari/MCPSafari Extension/Resources/" + name + ".js", import.meta.url), "utf8");

async function extensionChecks() {
    const onUpdated = { addListener() {}, removeListener() {} };
    const context = vm.createContext({
        setTimeout, clearTimeout,
        browser: { tabs: { onUpdated, get: async id => ({ id, url: "https://example.org" }) } },
        ensureTabAccess: async () => {}, dispatchToContent: async () => "done",
        PERMISSION_DEADLINE_MS: 10000, PERMISSION_PROBE_TIMEOUT_MS: 2000, withDeadline: p => p,
    });
    vm.runInContext(await source("background-navigation"), context);
    vm.runInContext(await source("background-router"), context);
    for (const settle of [undefined, "dispatch"]) {
        const start = performance.now();
        for (let i = 0; i < 10; i++) await context.routeAction("click", { tabId: 1, settle }, 1);
        console.log("Ten simulated clicks, no navigation", { settle: settle ?? "default", ms: performance.now() - start });
    }
}

async function bounded(promise) {
    let timer;
    try {
        return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Fixture timed out")), 30000);
        })]);
    } finally { clearTimeout(timer); }
}

async function serverChecks() {
    const router = vm.createContext({});
    vm.runInContext(await source("background-router"), router);
    const root = await mkdtemp(join(tmpdir(), "mcpsafari-audit-"));
    const binary = process.env.MCPSAFARI_TEST_BINARY
        ?? fileURLToPath(new URL("../../MCPServer/.build/release/MCPSafari", import.meta.url));
    // Preserve the two benchmark knobs without inheriting a developer session.
    const { HOME, PATH, TMPDIR, USER, LANG, MCP_SAFARI_CATALOG, MCP_SAFARI_READ_RESULTS } = process.env;
    const child = spawn(binary, ["--port", "0"], {
        stdio: ["pipe", "pipe", "inherit"],
        env: { HOME, PATH, TMPDIR, USER, LANG, MCP_SAFARI_CATALOG, MCP_SAFARI_READ_RESULTS, MCP_SAFARI_TOKEN_ROOT: root },
    });
    const exited = once(child, "exit").catch(() => null);
    const lines = createInterface({ input: child.stdout });
    const sockets = [];
    const requests = [];
    try {
        await bounded(once(child, "spawn"));
        const replies = lines[Symbol.asyncIterator]();
        let id = 0;
        const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
        async function call(method, params = {}) {
            send({ id: ++id, method, params });
            for (;;) {
                const next = await bounded(replies.next());
                assert(!next.done, "Server exited");
                const reply = JSON.parse(next.value);
                if (reply.id !== id) continue;
                assert(!reply.error, JSON.stringify(reply.error));
                return reply.result;
            }
        }
        const tool = async (name, args) => (await call("tools/call", { name, arguments: args })).structuredContent;
        const status = async () => (await tool("status", {})).status;
        await call("initialize", {
            protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "audit", version: "1" },
        });
        send({ method: "notifications/initialized" });
        const { tools } = await call("tools/list");
        const compact = MCP_SAFARI_CATALOG === "compact";
        if (compact) {
            assert.ok(tools.some(({ name }) => name === "pointer"));
            assert.ok(!tools.some(({ name }) => name === "click"));
        }
        console.log("Catalog", { count: tools.length, bytes: Buffer.byteLength(JSON.stringify(tools)) });
        let state = await status();
        for (let i = 0; i < 50 && state.listener !== "listening"; i++) {
            await delay(100);
            state = await status();
        }
        assert.equal(state.tokenRootOverride, root);
        assert.equal(state.listener, "listening");
        const { port } = state;
        const token = await readFile(join(root, "tokens", String(port)), "utf8");
        const tree = JSON.stringify({
            uid: "f0e1", tag: "body", children: Array.from({ length: 1999 }, (_, i) =>
                ({ uid: "f0e" + (i + 2), tag: "button", role: "button", text: "Row " + i })),
        });
        const prose = "x".repeat(Buffer.byteLength(tree));
        function connect(profileId) {
            const socket = new WebSocket("ws://127.0.0.1:" + port);
            sockets.push(socket);
            const clientNonce = newNonce();
            return bounded(new Promise((resolve, reject) => {
                socket.onerror = () => reject(new Error("Loopback connection failed"));
                socket.onopen = () => socket.send(JSON.stringify({ hello: {
                    clientNonce, extensionVersion: "9.9.9", protocolVersion: PROTOCOL_VERSION, profileId,
                } }));
                socket.onmessage = ({ data }) => {
                    const msg = JSON.parse(data);
                    if (msg.challenge) {
                        const nonce = msg.challenge.serverNonce;
                        if (serverProof(token, port, clientNonce, nonce) !== msg.challenge.serverProof) {
                            return reject(new Error("Unexpected server proof"));
                        }
                        const clientProof = expectedClientProof(token, port, clientNonce, nonce);
                        socket.send(JSON.stringify({ auth: { clientProof } }));
                        return;
                    }
                    if (msg.auth) return msg.auth === "ok" ? resolve(socket) : reject(new Error("Authentication failed"));
                    requests.push([profileId, msg.action]);
                    if (msg.action === "click" && msg.params.selector) return socket.close();
                    const dataForAction = {
                        snapshot: tree,
                        read_page: prose,
                        select_tab: '{"id":7,"selected":true}',
                    };
                    if (msg.action === "snapshot" && msg.params.revision) {
                        const document = JSON.parse(tree);
                        if (msg.params.revision !== "new") document.children[1250].text = "Changed";
                        dataForAction.snapshot = JSON.stringify(router.snapshotRevision(document, msg.params, profileId));
                    }
                    const result = msg.action === "click"
                        ? { success: false, errorCode: "invalid_input", error: "click requires a target" }
                        : { success: true, data: dataForAction[msg.action] ?? "done" };
                    socket.send(JSON.stringify({ id: msg.id, resolvedTabId: 7, ...result }));
                };
            }));
        }
        await connect("default");
        for (const name of ["status", "read_page", "snapshot"]) {
            const timings = [];
            let reply;
            for (let i = 0; i < 33; i++) {
                const start = performance.now();
                const args = name === "status" ? {} : { tabId: "p0t7" };
                if (name === "read_page") args.maxChars = prose.length;
                reply = await call("tools/call", { name, arguments: args });
                if (i >= 3) timings.push(performance.now() - start);
                assert(!reply.isError);
            }
            timings.sort((a, b) => a - b);
            console.log(name, { p50ms: timings[14].toFixed(2), p95ms: timings[28].toFixed(2) });
            if (name === "read_page") assert.equal(reply.structuredContent.page.length, prose.length);
            if (name === "snapshot") {
                assert.equal(reply.structuredContent.snapshot.children.length, 1999);
                if (MCP_SAFARI_READ_RESULTS === "structured") {
                    // A duplicate text rendition would add another full tree.
                    assert.ok(Buffer.byteLength(JSON.stringify(reply)) < Buffer.byteLength(tree) * 1.1);
                }
                console.log("Snapshot bytes", {
                    tree: Buffer.byteLength(tree), result: Buffer.byteLength(JSON.stringify(reply)),
                });
            }
        }
        const revision = (id) => call("tools/call", { name: "snapshot", arguments: { tabId: "p0t7", revision: id } });
        const full = await revision("new");
        const delta = await revision(full.structuredContent.snapshot.revision);
        assert.equal(delta.structuredContent.snapshot.changes.length, 1);
        assert.equal(delta.structuredContent.snapshot.changes[0].fields.text, "Changed");
        const fullBytes = Buffer.byteLength(JSON.stringify(full));
        const deltaBytes = Buffer.byteLength(JSON.stringify(delta));
        console.log("One-row change, result bytes", { fullBytes, deltaBytes });
        assert.ok(deltaBytes < fullBytes * 0.3);
        const work = await connect("WORK-UUID");
        const selected = compact
            ? await tool("tabs", { action: "select", tabId: "p1t7" })
            : await tool("select_tab", { tabId: "p1t7" });
        assert(!selected.code);
        assert.equal((await status()).profiles.find(p => p.selected)?.handle, "p1");
        work.close();
        for (let i = 0; i < 50 && (await status()).profiles.length > 1; i++) await delay(20);
        assert.equal((await status()).profiles.length, 1);
        requests.length = 0;
        const result = await tool("type_text", { selector: "input", text: "fixture" });
        assert.equal(result.code, "profile_not_connected");
        assert.deepEqual(requests, []);
        console.log("After pinned profile disconnect", { requests, code: result.code });
        requests.length = 0;
        const batch = await tool("run_steps", { tabId: "p0t7", steps: [
            { tool: "type_text", arguments: { selector: "input", text: "fixture" } },
            { tool: "click", arguments: {} },
        ] });
        assert.equal(batch.code, "invalid_input");
        assert.deepEqual(requests, []);
        console.log("Invalid second step", { requests, completed: batch.completedSteps, code: batch.code });
        requests.length = 0;
        const click = compact
            ? await tool("pointer", { action: "click", tabId: "p0t7", selector: "button" })
            : await tool("click", { tabId: "p0t7", selector: "button" });
        assert.equal(click.code, "outcome_unknown");
        assert.equal(click.retryable, false);
        assert.deepEqual(requests, [["default", "click"]]);
        console.log("Disconnect after receipt", { requests, code: click.code, retryable: click.retryable });
    } finally {
        for (const socket of sockets) socket.close();
        lines.close();
        child.stdin.end();
        try { await bounded(exited); }
        catch { if (child.pid && child.exitCode === null) child.kill("SIGKILL"); }
        await rm(root, { recursive: true, force: true });
    }
}

await extensionChecks();
await serverChecks();
