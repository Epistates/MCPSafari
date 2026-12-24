// Actual stdio MCP server + authenticated loopback extension fixture; no Safari UI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, stat, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { backgroundScriptSource } from "../../Tests/helpers/extension-sources.mjs";
import { createContext, runInContext } from "node:vm";

const binary = process.env.MCPSAFARI_TEST_BINARY
    ?? fileURLToPath(new URL("../../MCPServer/.build/debug/MCPSafari", import.meta.url));
/// The bridge protocol both sides speak. `Diagnostics.swift` and `background-config.js`
/// declare it too; the handshake below only works if all three agree.
const BRIDGE_PROTOCOL_VERSION = 3;
const png ="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1XkAAAAASUVORK5CYII=";

/// Every action the server asked the extension to perform during this run.
const sentActions = new Set();

/// The actions the real extension router can serve, read from its own dispatch
/// tables.
///
/// `background-router.js` evaluates on its own because each table entry defers
/// its handler behind an arrow, so nothing is dereferenced at load. That is
/// what makes it readable from here without standing up the whole background.
async function extensionRoutableActions() {
    const source = await readFile(
        fileURLToPath(new URL("../../MCPSafari/MCPSafari Extension/Resources/background-router.js", import.meta.url)),
        "utf8"
    );
    const context = createContext({});
    runInContext(source, context);
    return new Set([
        ...runInContext("[...BACKGROUND_HANDLERS.keys()]", context),
        ...runInContext("[...CONTENT_ACTIONS]", context),
        ...runInContext("[...CONTENT_PROXIES.keys()]", context),
    ]);
}

/// The server's environment with its token files redirected to `tokenRoot`.
/// `MCP_SAFARI_TOKEN_ROOT` is honoured by the server for exactly this: the Safari
/// extension finds a server by the token files in the standard location, so a test
/// server must not write there.
function serverEnvironment(tokenRoot) {
    const { HOME, PATH, TMPDIR, USER, LANG } = process.env;
    return { HOME, PATH, TMPDIR, USER, LANG, MCP_SAFARI_TOKEN_ROOT: tokenRoot };
}

function bounded(promise, label, ms = 10000) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms); }),
    ]).finally(() => clearTimeout(timer));
}

test("every advertised tool returns object structuredContent over MCP", { timeout: 45000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "mcpsafari-results-"));
    // Its tokens go under the temporary directory, not the one a running Safari
    // extension reads: that extension would dial this server and could drive the
    // user's real browser from the test. A directory of their own inside it, because
    // the files the tool tests use have to lie outside the protected token root.
    const tokenRoot = join(directory, "token-root");
    const server = spawn(binary, ["--port", "0"], { stdio: ["pipe", "pipe", "pipe"], env: { ...serverEnvironment(tokenRoot), MCP_SAFARI_OUTPUT_SCHEMAS: "1" } });
    const exited = once(server, "exit");
    const lines = createInterface({ input: server.stdout });
    let stderr = "";
    server.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    const pending = new Map();
    let nextId = 1;
    let port, token;
    const sockets = [];
    t.after(async () => {
        for (const socket of sockets) socket.close();
        server.stdin.end();
        try { await bounded(exited, "server shutdown", 2000); }
        catch { server.kill("SIGKILL"); await bounded(exited, "kill server"); }
        lines.close();
        await rm(directory, { recursive: true, force: true });
    });
    lines.on("line", (line) => {
        const message = JSON.parse(line);
        const callbacks = pending.get(message.id);
        if (!callbacks) return;
        pending.delete(message.id);
        if (message.error) callbacks.reject(new Error(JSON.stringify(message.error)));
        else callbacks.resolve(message.result);
    });
    server.on("error", (error) => { for (const request of pending.values()) request.reject(error); });
    server.on("exit", () => {
        for (const request of pending.values()) request.reject(new Error(`Server exited: ${stderr}`));
        pending.clear();
    });
    const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const call = (method, params = {}) => {
        const id = nextId++;
        const response = new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            send({ id, method, params });
        });
        return bounded(response, method).finally(() => pending.delete(id));
    };
    const schemas = new Map();
    const exercised = new Set();
    /// A listing's content without the note a newly started server adds.
    const withoutDiscoveryNote = (result) => result.content.filter((item) => !/a profile may not be listed yet/.test(item.text));
    const tool = async (name, args = {}, success = true) => {
        const result = await call("tools/call", { name, arguments: args });
        assert.equal(result.isError === true, !success, `${name}: ${JSON.stringify(result)}`);
        assert.ok(result.structuredContent && typeof result.structuredContent === "object"
            && !Array.isArray(result.structuredContent), `${name} has no structured object`);
        const schema = schemas.get(name);
        if (schema) {
            assert.ok(schema.anyOf.some((branch) => branch.required.every((key) => key in result.structuredContent)), name);
            for (const [key, property] of Object.entries(schema.properties)) {
                if (!(key in result.structuredContent) || !property.type) continue;
                const value = result.structuredContent[key];
                assert.equal(Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value,
                    property.type, name + "." + key);
            }
        }
        exercised.add(name);
        return result;
    };
    const initialize = await call("initialize", {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "result-contract-test", version: "1.0" },
    });
    assert.equal(initialize.serverInfo.name, "mcp-safari");
    // The server sends no MCP log messages, so it does not offer them: a client
    // that took the capability at its word would send logging/setLevel and be
    // told the method does not exist.
    assert.deepEqual(Object.keys(initialize.capabilities), ["tools"]);
    send({ method: "notifications/initialized" });
    // The server answers `initialize` without waiting for its bridge to bind, so the
    // listener may still be coming up on the first look.
    let statusResult, status;
    for (let attempt = 0; attempt < 50; attempt++) {
        statusResult = await tool("status");
        status = statusResult.structuredContent.status;
        if (status.listener === "listening") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(status, JSON.parse(statusResult.content[0].text));
    assert.equal(status.listener, "listening");
    assert.ok(status.port > 0);
    port = status.port;
    // The server says where its tokens went, and that is the temporary directory.
    assert.equal(status.tokenRootOverride, tokenRoot);
    token = await readFile(join(tokenRoot, "tokens", String(port)), "utf8");

    let pageText = "Example Domain";
    let jsText = "42";
    // `failAction` is refused with `failWith`, by default a site that isn't granted.
    let failAction;
    let legacyResize = false;
    const refusal = { error: "Fixture refusal", errorCode: "permission_required", retryable: true, recoveryAction: "ask_user" };
    let failWith = refusal;
    // `malformedAction` is answered with a reply the server cannot read.
    let malformedAction;
    // The shape the extension sends: tabs_query entries carry the browser's tab
    // fields plus `access`, and url and title only for a granted site. An
    // ungranted tab also carries `accessHint`.
    const tab = {
        id: 7, active: true, pinned: false, audible: false, muted: false, status: "complete",
        windowId: 1, index: 0, access: "granted", url: "https://example.com/", title: "Example",
    };
    const ungrantedTab = (id) => ({
        id, active: false, pinned: false, audible: false, muted: false, status: "complete",
        windowId: 1, index: id, access: "not_granted",
        accessHint: "Grant access from the MCPSafari button in Safari's toolbar.",
    });
    let queryTabs = [tab];
    const snapshot = { uid: "f0e1", tag: "body", children: [] };
    let traceId = "trace-1";
    const trace = { events: [{ type: "click", timestamp: 1 }] };
    // The content script's half of sending a file: staged against the target,
    // added to a chunk at a time, and handed over by the action. Kept so a test
    // can compare what arrived with what was sent.
    const transfers = new Map();
    let nextTransfer = 1;
    let largestChunk = 0;
    const delivered = [];
    const discarded = [];
    const stage = (params) => {
        const transferId = `transfer-${nextTransfer++}`;
        transfers.set(transferId, params.files.map((file) => ({ ...file, parts: [], received: 0 })));
        return { transferId, frameId: 0 };
    };
    const addChunk = ({ transfer, file, offset, data }) => {
        const entry = transfers.get(transfer.id)[file];
        assert.equal(offset, entry.received, "a chunk arrived out of order");
        const bytes = Buffer.from(data, "base64");
        largestChunk = Math.max(largestChunk, bytes.length);
        entry.parts.push(bytes);
        entry.received += bytes.length;
        return { received: entry.received };
    };
    const handOver = (action, transfer) => {
        const files = transfers.get(transfer.id);
        transfers.delete(transfer.id);
        delivered.push(files.map(({ name, type, size, parts }) => ({ name, type, size, bytes: Buffer.concat(parts) })));
        return `Completed ${action}`;
    };
    const responseData = (action, params) => {
        if (params.expectNewTab) {
            assert.ok(params.expectDeadline > Date.now());
            return { action: "Opened", observation: { kind: "new_tab", newTabId: 14, openerVerified: true, verified: true } };
        }
        if (params.expectResponsePattern && params.expectResponsePattern !== "/missing") {
            assert.ok(params.expectDeadline > Date.now());
            assert.equal(params.expectTimeout, 4);
            assert.equal(params.expectResponseStatus, 201);
            return { action: "Saved", observation: { kind: "response", response: { url: "/save", status: 201 },
                cursor: "a.n.1", source: "page", verified: true } };
        }
        if (action === "snapshot" && params.revision) return { base: params.revision, revision: "next", changes: [] };
        switch (action) {
            case "stage_files":
                if (params.userPicker) {
                    assert.equal(params.frameId, 0);
                    assert.equal(params.intent, "upload_picker");
                }
                return stage(params);
            case "file_chunk": return addChunk(params);
            case "discard_files": discarded.push(params.transfer.id); return { discarded: true };
            case "upload_picker":
                assert.equal(params.userPicker, true);
                // Swift timestamps include fractional milliseconds. Date.now() truncates.
                const remaining = Math.floor(params.actionDeadlineMs) - Date.now();
                assert.ok(remaining > 0 && remaining <= 45000, "Unexpected picker budget " + remaining);
                return handOver(action, params.transfer);
            case "upload_file": case "drop_file": case "paste_file": return handOver(action, params.transfer);
            case "replace_editor":
                assert.ok(params.editDeadlineMs > Date.now());
                assert.equal(params.expectEditorText, "");
                assert.equal(params.clearFirst, true);
                return { changed: true, modelVerified: true, editor: params.editor, source: "page" };
            case "tabs_query": return queryTabs;
            case "tabs_create": return { id: tab.id, access: "granted", url: tab.url, title: tab.title };
            case "select_tab": return { id: tab.id, selected: true, access: "granted", url: tab.url, title: tab.title };
            case "read_page":
                if (params.format === "text_page") {
                    return { text: "{}", offset: 8, total: 10, nextCursor: null };
                }
                return params.format === "snapshot" ? snapshot : pageText;
            case "snapshot": return snapshot;
            case "find": return [{ uid: "f0e1", tag: "body" }];
            case "read_console": return [{ level: "log", message: "hello" }];
            case "read_network": return [{ url: "https://example.com/", status: 200 }];
            case "start_trace": return traceId;
            case "stop_trace": return trace;
            case "lookup_receipt": return { operationId: params.operationId, state: "returned", tabId: 7 };
            case "javascript_tool": return jsText;
            case "render_dom": return { image: png, source: "dom", fullPage: params.fullPage === true };
            case "screenshot": return { image: png, viewport: { width: 1, height: 1 }, devicePixelRatio: 1, visible: true, hasFocus: true };
            case "wait": {
                for (const [key, value] of Object.entries({ expectCount: 0, expectChecked: false, expectValue: "" })) {
                    if (params[key] === undefined) continue;
                    assert.equal(params[key], value);
                    assert.equal(params.frameId, 0);
                    if (params.selector === "#legacy") return { matched: true };
                    return { assertion: key.slice(6).toLowerCase(), matched: true };
                }
                return { matched: true };
            }
            case "scroll_into_view": return { matched: false, partial: true, steps: 2, reason: "step_limit" };
            case "scroll_to": return { requested: { x: params.x, y: params.y }, actual: { x: 0, y: 10 }, matched: false, partial: true };
            case "measure_insets": return { mode: "safe-area", insets: { top: 0, right: 0, bottom: 0, left: 0 }, unit: "css-px" };
            case "restore_window": return { mode: "restore", matched: true, partial: false };
            case "resize_window": return legacyResize || params.viewportWidth === undefined
                ? "Resized window to " + params.width + "x" + params.height
                : { mode: "viewport", requested: { width: params.viewportWidth, height: params.viewportHeight },
                    viewport: { width: 500, height: 700 }, matched: false, partial: true, reason: "size_limit" };
            case "clear_cookies":
                if (params.host?.domain === "stale.example.com") return { hostOnly: true, removed: 1 };
                if (params.host?.domain === "qa.example.com") {
                    assert.equal(params.domain, undefined);
                    assert.equal(params.host.confirm, true);
                    return params.host.pageRoot ? { pageRoot: true, removed: 1 } : { hostOnly: true, removed: 2 };
                }
                if (params.target && params.target.name === "Demo") {
                    assert.equal(params.domain, undefined);
                    return { exact: true, removed: 1 };
                }
                return { removed: 3 };
            default: return `Completed ${action}`;
        }
    };
    const connect = async (profileId, respond) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        sockets.push(socket);
        // The extension's half of the challenge-response handshake. The token is the
        // key to both proofs and is never sent; the fixture checks the server's proof
        // before it sends its own, as the extension does.
        const clientNonce = randomBytes(32).toString("base64url");
        let serverNonce;
        const proof = (role, first, second) => createHmac("sha256", token)
            .update(`mcpsafari-v${BRIDGE_PROTOCOL_VERSION}-${role}|${port}|${first}|${second}`)
            .digest("base64url");
        const authenticated = new Promise((resolve, reject) => {
            socket.addEventListener("error", () => reject(new Error("WebSocket failed")));
            socket.addEventListener("open", () => socket.send(JSON.stringify({
                hello: { clientNonce, extensionVersion: "9.9.9", protocolVersion: BRIDGE_PROTOCOL_VERSION, profileId },
            })));
            socket.addEventListener("message", async ({ data }) => {
                const message = JSON.parse(data);
                if (message.challenge) {
                    serverNonce = message.challenge.serverNonce;
                    if (message.challenge.serverProof !== proof("server", clientNonce, serverNonce)) {
                        reject(new Error("The server's proof was wrong"));
                        return;
                    }
                    socket.send(JSON.stringify({ auth: { clientProof: proof("client", serverNonce, clientNonce) } }));
                    return;
                }
                if (message.auth) {
                    if (message.auth === "ok") resolve();
                    else reject(new Error(`Authentication failed: ${message.error}`));
                    return;
                }
                socket.send(JSON.stringify({ id: message.id, ...(await respond(message)) }));
            });
        });
        await bounded(authenticated, "extension authentication");
    };
    // How many requests for each action the extension holds at once, and for how
    // long it takes to answer one. The delay is what lets overlap happen at all.
    const inFlight = new Map();
    const peakInFlight = new Map();
    let answerDelayMs = 0;
    // Every request the extension received, in order, so a test can show that a
    // refused call never reached it.
    const received = [];
    // The tab the user has selected, which a request that names none acts on.
    // `moveSelectionAfter` makes the user switch tabs once that action has been
    // answered, the way they can while a multi-request call is still running.
    let selectedTab = 7;
    let moveSelectionAfter;
    // Whether the fixture's page says it isn't showing, as content.js reports.
    let hiddenPage = false;
    const requests = [];
    const untargeted = new Set(["tabs_query", "tabs_create", "tabs_close", "select_tab", "clear_cookies"]);
    await connect("default", async ({ action, params }) => {
        sentActions.add(action);
        received.push(action);
        requests.push({ action, tabId: params.tabId, selector: params.selector, domain: params.domain,
            ...(action === "scroll_into_view" || params.format === "text_page" ? { params } : {}) });
        inFlight.set(action, (inFlight.get(action) ?? 0) + 1);
        peakInFlight.set(action, Math.max(peakInFlight.get(action) ?? 0, inFlight.get(action)));
        if (answerDelayMs) await new Promise((resolve) => setTimeout(resolve, answerDelayMs));
        inFlight.set(action, inFlight.get(action) - 1);
        // Reported on success and failure alike, null where no tab is involved.
        const resolvedTabId = untargeted.has(action) ? null : (params.tabId ?? selectedTab);
        if (action === moveSelectionAfter) selectedTab = 9;
        if (action === failAction) return { success: false, ...failWith, resolvedTabId };
        if (action === malformedAction) return { success: "not-a-bool" };
        const data = responseData(action, params);
        return {
            success: true,
            data: typeof data === "string" ? data : JSON.stringify(data),
            resolvedTabId,
            ...(hiddenPage ? { pageVisibility: "hidden" } : {}),
        };
    });

    const { tools } = await call("tools/list");
    for (const item of tools) {
        assert.equal(item.outputSchema.type, "object", item.name);
        schemas.set(item.name, item.outputSchema);
    }
    const operationId = "12345678-1234-4234-8234-123456789ABC";
    const statusWithReceipt = await tool("status", { operationId });
    assert.deepEqual(statusWithReceipt.structuredContent.receipt, { operationId, state: "returned", tabId: "p0t7" });
    const eventResult = await tool("click", { tabId: "p0t7", role: "button", name: "Open", expectNewTab: true,
        actionTimeout: 1, includeSnapshot: true, snapshotRevision: "previous" });
    assert.equal(eventResult.structuredContent.observation.tabId, "p0t14");
    assert.equal(eventResult.structuredContent.result, "Opened");
    assert.equal(eventResult.structuredContent.snapshot.base, "previous");
    assert.ok(!JSON.stringify(eventResult).includes("newTabId"));
    for (const [name, args] of [["form_input", { fields: { "#a": "x" } }], ["click", { role: "button", name: "Save" }]]) {
        const saved = await tool(name, { tabId: "p0t7", ...args, expectResponsePattern: "/save", expectResponseStatus: 201, expectTimeout: 4 });
        assert.equal(saved.structuredContent.observation.response.status, 201);
        assert.equal(saved.structuredContent.result, "Saved");
    }
    const missingEvent = await tool("click", { tabId: "p0t7", selector: "button", expectResponsePattern: "/missing" }, false);
    assert.equal(missingEvent.structuredContent.code, "outcome_unverified");
    assert.equal(missingEvent.structuredContent.retryable, false);
    const tabs = await tool("tabs_context");
    assert.equal(tabs.structuredContent.tabs[0].id, "p0t7");
    assert.deepEqual(tabs.structuredContent.profileFailures, []);
    // This server started seconds ago, so another Safari profile may still be
    // finding it (#168): the listing says so last, and when to look again.
    assert.ok(tabs.structuredContent.profileDiscoverySecondsLeft > 0);
    assert.match(tabs.content.at(-1).text, /a profile may not be listed yet/);
    // A granted listing has nothing else to add. An ungranted one says so once for
    // the whole listing, in the server's own words. Each tab's JSON already
    // carries the extension's hint, and an older extension's hint says "not
    // granted" of sites the user may well have allowed.
    assert.equal(withoutDiscoveryNote(tabs).length, 1);
    queryTabs = [tab, ungrantedTab(11), ungrantedTab(12)];
    const mixed = await tool("tabs_context");
    queryTabs = [tab];
    assert.equal(mixed.structuredContent.tabs.length, 3);
    assert.equal(mixed.structuredContent.tabs[1].access, "not_granted");
    assert.equal(withoutDiscoveryNote(mixed).length, 2);
    assert.match(mixed.content[1].text, /^2 tabs are on sites MCPSafari hasn't confirmed access to/);
    assert.match(mixed.content[1].text, /works if the user has allowed its site/);
    assert.doesNotMatch(mixed.content[1].text, /Grant access from the MCPSafari button/);
    for (const name of ["tabs_create", "select_tab"]) {
        const result = await tool(name, name === "select_tab" ? { tabId: "p0t7" } : {});
        assert.equal(result.structuredContent.tab.id, "p0t7");
    }
    // A named tab picks the window as well as the profile, so its id goes along.
    await tool("tabs_create", { tabId: "p0t7" });
    assert.equal(requests.at(-1).action, "tabs_create");
    assert.equal(requests.at(-1).tabId, 7);
    await tool("tabs_create", {});
    assert.equal(requests.at(-1).tabId, undefined);
    assert.deepEqual((await tool("close_tab", { tabId: "p0t7" })).structuredContent.tab, { id: "p0t7", closed: true });

    for (const text of ["42", "true", "null", '"quoted"', "{}", "[]", '{"nested":[1,true]}', "<p>hello</p>"]) {
        pageText = text;
        for (const format of [undefined, "text", "html"]) {
            const result = await tool("read_page", format ? { format } : {});
            assert.equal(result.structuredContent.page, text);
            assert.equal(result.content[0].text, text);
        }
    }
    assert.deepEqual((await tool("read_page", { format: "snapshot" })).structuredContent.page, snapshot);
    const windowArgs = { format: "text_page", selector: "main", startAt: "{}", maxChars: 2 };
    const windowResult = await tool("read_page", windowArgs);
    assert.deepEqual(windowResult.structuredContent.page, { text: "{}", offset: 8, total: 10, nextCursor: null });
    for (const [key, value] of Object.entries(windowArgs)) assert.equal(requests.at(-1).params[key], value);
    // A page Safari isn't showing says so once, after the result's own text and
    // beside its payload, and a visible page's result is as it was.
    hiddenPage = true;
    const hidden = await tool("read_page", {});
    hiddenPage = false;
    assert.equal(hidden.structuredContent.page, pageText);
    assert.equal(hidden.structuredContent.pageVisibility, "hidden");
    assert.equal(hidden.content.length, 2);
    assert.match(hidden.content[1].text, /^Page visibility: hidden\./);
    assert.equal("pageVisibility" in (await tool("read_page", {})).structuredContent, false);
    assert.deepEqual((await tool("snapshot")).structuredContent.snapshot, snapshot);
    assert.ok(Array.isArray((await tool("find", { selector: "body" })).structuredContent.matches));
    assert.ok(Array.isArray((await tool("read_console")).structuredContent.messages));
    assert.ok(Array.isArray((await tool("read_network")).structuredContent.requests));
    for (const value of [42, true, null, "text", [1, 2], { a: true }]) {
        jsText = JSON.stringify(value);
        assert.deepEqual((await tool("javascript_tool", { code: "fixture" })).structuredContent.result, value);
    }
    jsText = JSON.stringify({ world: "ISOLATED", kind: "json", value: 42, warning: "CSP" });
    const isolatedResult = await tool("javascript_tool", { code: "fixture" });
    assert.equal(isolatedResult.structuredContent.result, 42);
    assert.equal(isolatedResult.structuredContent.world, "ISOLATED");
    assert.match(isolatedResult.content[0].text, /CSP/);
    jsText = '42\n\n[Ran in the extension\'s isolated world]';
    assert.equal((await tool("javascript_tool", { code: "fixture" })).structuredContent.result, jsText);

    const input = join(directory, "input.txt");
    await writeFile(input, "attached file");
    const actions = {
        navigate: { url: "https://example.com/" }, click: { selector: "body" },
        type_text: { selector: "input", text: "hello" }, form_input: { fields: { name: "Ada" } },
        select_option: { selector: "select", value: "a" }, scroll: { direction: "down" },
        press_key: { key: "Enter" }, hover: { selector: "body" },
        drag: { fromSelector: "#source", toSelector: "#target" },
        upload_file: { selector: "input", filePath: input }, drop_file: { selector: "body", filePath: input },
        handle_dialog: { action: "dismiss" },
    };
    for (const [name, args] of Object.entries(actions)) {
        const properties = tools.find((tool) => tool.name === name).inputSchema.properties;
        const options = {};
        if (properties.includeSnapshot) options.includeSnapshot = true;
        if (properties.trace) Object.assign(options, { trace: true, traceDuration: 0 });
        if (properties.waitForSelector) options.waitForSelector = "body";
        const result = await tool(name, { ...args, ...options });
        assert.equal(typeof result.structuredContent.result, "string", name);
        if (options.includeSnapshot) assert.deepEqual(result.structuredContent.snapshot, snapshot, name);
        if (options.trace) assert.deepEqual(result.structuredContent.trace, trace, name);
        if (options.waitForSelector) assert.deepEqual(result.structuredContent.wait, { matched: true }, name);
    }
    // Without `action`, handle_dialog reads what was captured or armed, and goes
    // to the extension as its own action: an extension older than reading
    // without arming takes any handle_dialog that finds nothing as an order to arm.
    assert.equal(typeof (await tool("handle_dialog", {})).structuredContent.result, "string");
    assert.equal(requests.at(-1).action, "read_dialog");
    await tool("handle_dialog", { action: "accept" });
    assert.equal(requests.at(-1).action, "handle_dialog");
    // That older extension refuses the read, and the caller hears why.
    failAction = "read_dialog";
    failWith = { error: "Unknown action: read_dialog", errorCode: "extension_error", retryable: false, recoveryAction: "inspect_error" };
    const outdated = await tool("handle_dialog", {}, false);
    failAction = undefined;
    failWith = refusal;
    assert.equal(outdated.structuredContent.code, "extension_outdated");
    assert.equal(outdated.structuredContent.recoveryAction, "ask_user");
    assert.match(outdated.structuredContent.message, /Update the MCPSafari app/);
    await tool("resize_window", { width: 800, height: 600 });
    const absolute = await tool("scroll", { x: 0, y: 180 });
    assert.equal(requests.at(-1).action, "scroll_to");
    assert.deepEqual(absolute.structuredContent.result.requested, { x: 0, y: 180 });
    const list = await tool("scroll", { itemSelector: ".row", findText: "Final row", maxSteps: 2 });
    assert.equal(requests.at(-1).action, "scroll_into_view");
    assert.equal(requests.at(-1).params.maxSteps, 2);
    assert.ok(Number.isFinite(requests.at(-1).params.actionDeadlineMs));
    assert.equal(list.structuredContent.result.reason, "step_limit");
    await tool("scroll", { intoView: true, selector: "#feed", block: "nearest" });
    assert.equal(requests.at(-1).action, "scroll_into_view");
    assert.equal(requests.at(-1).params.block, "nearest");
    const area = await tool("resize_window", { measureInsets: true });
    assert.equal(requests.at(-1).action, "measure_insets");
    assert.equal(area.structuredContent.window.insets.top, 0);
    const restoredSize = await tool("resize_window", { restore: true });
    assert.equal(requests.at(-1).action, "restore_window");
    assert.equal(restoredSize.structuredContent.window.matched, true);
    const phone = await tool("resize_window", { device: "phone" });
    assert.deepEqual(phone.structuredContent.window.requested, { width: 390, height: 844 });
    assert.equal(phone.structuredContent.window.partial, true);
    const custom = await tool("resize_window", { viewportWidth: 750, viewportHeight: 650 });
    assert.deepEqual(custom.structuredContent.window.requested, { width: 750, height: 650 });
    legacyResize = true;
    const unmeasured = await tool("resize_window", { device: "tablet" }, false);
    assert.equal(unmeasured.structuredContent.code, "viewport_unavailable");
    legacyResize = false;
    // Clears a profile, not a tab: a handle only picks the profile and no tab id is sent.
    for (const args of [{ domain: "IdP.Example.com" }, { domain: "idp.example.com", tabId: "p0t7" }]) {
        assert.deepEqual((await tool("clear_cookies", args)).structuredContent.cookies, { removed: 3 });
        assert.deepEqual(requests.at(-1), { action: "clear_cookies", tabId: undefined, selector: undefined, domain: "idp.example.com" });
    }
    const host = { domain: "qa.example.com", confirm: true };
    assert.deepEqual((await tool("clear_cookies", { host })).structuredContent.cookies, { hostOnly: true, removed: 2 });
    assert.deepEqual((await tool("clear_cookies", { host: { ...host, pageRoot: true } })).structuredContent.cookies,
        { pageRoot: true, removed: 1 });
    const wrongScope = await tool("clear_cookies", { host: { domain:"stale.example.com", confirm:true, pageRoot:true } }, false);
    assert.equal(wrongScope.structuredContent.code, "outcome_unverified");
    const staleHost = await tool("clear_cookies", { host: { ...host, domain: "other.example.com" } }, false);
    assert.equal(staleHost.structuredContent.code, "outcome_unverified");
    const target = { domain: "idp.example.com", name: "Demo", path: "/", hostOnly: true, confirm: true };
    assert.deepEqual((await tool("clear_cookies", { target })).structuredContent.cookies, { exact: true, removed: 1 });
    const stale = await tool("clear_cookies", { target: { ...target, name: "Legacy" } }, false);
    assert.equal(stale.structuredContent.code, "outcome_unverified");
    for (const [key, value] of Object.entries({ expectCount: 0, expectChecked: false, expectValue: "" })) {
        const assertion = await tool("wait", { selector: "#field", [key]: value });
        assert.deepEqual(assertion.structuredContent.wait, { assertion: key.slice(6).toLowerCase(), matched: true });
    }
    const unverified = await tool("wait", { selector: "#legacy", expectCount: 0 }, false);
    assert.match(unverified.content[0].text, /did not confirm/);
    const edit = await tool("type_text", { selector: "#code", editor: "ace", text: "a", clearFirst: true, expectEditorText: "" });
    assert.deepEqual(edit.structuredContent.result, { editor: "ace", changed: true, modelVerified: true, source: "page" });
    const choice = await tool("select_option", { selector: "#combo", aria: true, label: "One" });
    assert.equal(choice.structuredContent.result, "Completed select_aria_option");
    for (const args of [{}, { open: true, label: "One" }]) {
        const scan = await tool("select_option", { selector: "#combo", aria: true, traverse: true, ...args });
        assert.equal(scan.structuredContent.result, "Completed traverse_aria_options");
    }
    const context = await tool("click", { selector: "#menu", contextClick: true });
    assert.equal(context.structuredContent.result, "Completed context_click");
    assert.deepEqual((await tool("wait", { seconds: 0 })).structuredContent.wait, { seconds: 0 });
    assert.deepEqual((await tool("wait", { selector: "body" })).structuredContent.wait, { matched: true });

    for (const options of [{}, { selector: "article" }, { fullPage: true }]) {
        const rendered = await tool("screenshot", { renderDOM: true, ...options });
        assert.equal(rendered.structuredContent.screenshot.source, "dom");
    }
    await tool("screenshot", { renderDOM: true, uid: "f0e1" }, false);
    const inline = await tool("screenshot");
    assert.equal(inline.content[0].type, "image");
    assert.equal(inline.content[0].data, png);
    assert.equal(inline.structuredContent.screenshot.image, undefined);
    const filePath = join(directory, "capture.png");
    const saved = await tool("screenshot", { filePath });
    assert.equal(saved.structuredContent.screenshot.filePath, filePath);
    assert.equal(saved.structuredContent.screenshot.byteCount, Buffer.from(png, "base64").length);
    assert.deepEqual(await readFile(filePath), Buffer.from(png, "base64"));

    const pdfPath = join(directory, "capture.pdf");
    const visual = await tool("screenshot", { format: "pdf", filePath: pdfPath });
    assert.equal(visual.structuredContent.screenshot.mimeType, "application/pdf");
    assert.equal(visual.structuredContent.screenshot.pageWidthPoints, 0.75);
    assert.equal((await readFile(pdfPath)).subarray(0, 5).toString(), "%PDF-");
    const callsBeforeOverwrite = requests.length;
    await tool("screenshot", { format: "pdf", filePath: pdfPath }, false);
    assert.equal(requests.length, callsBeforeOverwrite);
    const batch = await tool("run_steps", {
        steps: [{ tool: "click", arguments: { selector: "body" } }, { tool: "wait", arguments: { seconds: 0 } }],
        includeSnapshot: true, trace: true, traceDuration: 0,
    });
    assert.equal(batch.structuredContent.completedSteps, 2);
    for (const entry of batch.structuredContent.results) assert.ok(entry.result.structuredContent);
    assert.deepEqual(batch.structuredContent.snapshot, snapshot);
    assert.deepEqual(batch.structuredContent.trace, trace);
    assert.deepEqual([...exercised].sort(), tools.map(({ name }) => name).sort());

    // A screenshot may activate its tab, and the extension's prepare step and the
    // capture must not be pulled apart by a parallel call that focuses something
    // else. The server serialises such calls end to end; an ordinary read is
    // free to overlap, which is what shows the fixture could have caught it.
    answerDelayMs = 40;
    await Promise.all([0, 1, 2, 3].map(() => tool("screenshot")));
    assert.equal(peakInFlight.get("screenshot"), 1, "screenshots overlapped at the extension");
    await Promise.all([0, 1, 2, 3].map(() => tool("snapshot")));
    assert.ok(peakInFlight.get("snapshot") > 1, "the fixture never overlapped two plain reads");
    // Not only screenshots: every tool that is not read-only can move focus, as
    // tabs_create does by activating the new tab, so each is serialised with the
    // rest. read_console is among them because `clear` empties its buffer.
    const serialised = [
        ["tabs_create", {}], ["click", { selector: "body" }], ["javascript_tool", { code: "1" }],
        ["resize_window", { width: 800, height: 600 }], ["read_console", {}], ["read_network", {}],
        ["clear_cookies", { domain: "example.com" }],
    ];
    for (const [name, args] of serialised) {
        await Promise.all([0, 1, 2, 3].map(() => tool(name, args)));
        assert.equal(peakInFlight.get(name), 1, `${name} calls overlapped at the extension`);
    }
    // A batch holds the lock once for all its steps. Three batches of two clicks
    // each must reach the extension as three adjacent pairs, never interleaved,
    // and none may wait for a lock its own steps hold.
    let batchStart = requests.length;
    await Promise.all(["a", "b", "c"].map((id) => tool("run_steps", {
        steps: [{ tool: "click", arguments: { selector: `#${id}1` } }, { tool: "click", arguments: { selector: `#${id}2` } }],
    })));
    const clicks = requests.slice(batchStart).filter(({ action }) => action === "click").map(({ selector }) => selector);
    assert.equal(clicks.length, 6);
    for (let index = 0; index < clicks.length; index += 2) {
        assert.equal(clicks[index][1], clicks[index + 1][1], `batches interleaved: ${clicks}`);
    }
    // And a plain call queues behind a running batch rather than between its steps.
    batchStart = requests.length;
    await Promise.all([
        tool("run_steps", { steps: [{ tool: "click", arguments: { selector: "#x1" } }, { tool: "click", arguments: { selector: "#x2" } }] }),
        tool("click", { selector: "#y" }),
    ]);
    const mixed2 = requests.slice(batchStart).map(({ selector }) => selector);
    assert.ok(mixed2.join() === "#x1,#x2,#y" || mixed2.join() === "#y,#x1,#x2", `a call ran between a batch's steps: ${mixed2}`);

    // A step that runs out of time at its batch's deadline ends the batch then.
    // The check that tells a slow extension from one that has stopped answering
    // used to run after the deadline, so a one-second batch took more than two.
    answerDelayMs = 1500;
    const overdueStart = Date.now();
    const pendingBatch = tool("run_steps", { timeout: 1, steps: [{ tool: "click", arguments: { selector: "#late" } }] }, false);
    for (let i = 0; i < 100 && requests.at(-1)?.selector !== "#late"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(requests.at(-1)?.selector, "#late");
    const expired = await tool("run_steps", { timeout: 0.1, steps: [{ tool: "click", arguments: { selector: "#queued" } }] }, false);
    assert.equal(expired.structuredContent.code, "batch_timeout");
    assert.equal(expired.structuredContent.retryable, true);
    const overdue = await pendingBatch;
    assert.ok(!requests.some((request) => request.selector === "#queued"));
    assert.match(overdue.structuredContent.operationId, /^[0-9A-F-]{36}$/);
    assert.equal(overdue.structuredContent.retryable, false);
    const overdueTook = Date.now() - overdueStart;
    assert.equal(overdue.structuredContent.code, "bridge_timeout");
    assert.ok(overdueTook < 2000, `a one-second batch took ${overdueTook} ms`);
    // The late reply arrives before anything else runs.
    await new Promise((resolve) => setTimeout(resolve, 1500 - overdueTook + 200));
    answerDelayMs = 0;

    // A call that names no tab acts on the selected one, and its own follow-ups
    // are separate requests. The extension reports the tab it resolved, and the
    // follow-ups go to that tab even if the user switches while the call runs.
    const sentSince = (start) => requests.slice(start).map(({ action, tabId }) => `${action}:${tabId ?? "-"}`);
    selectedTab = 7;
    moveSelectionAfter = "click";
    let start = requests.length;
    await tool("click", { selector: "body", waitForText: "Done", includeSnapshot: true });
    moveSelectionAfter = undefined;
    assert.deepEqual(sentSince(start), ["click:-", "wait:7", "snapshot:7"]);

    selectedTab = 7;
    moveSelectionAfter = "click";
    start = requests.length;
    await tool("click", { selector: "body", trace: true, traceDuration: 0 });
    moveSelectionAfter = undefined;
    // The action goes to the tab the trace started on, not to whichever is selected
    // by the time it is sent.
    assert.deepEqual(sentSince(start), ["start_trace:-", "click:7", "stop_trace:7"]);

    // An explicit tab is left alone.
    selectedTab = 9;
    start = requests.length;
    await tool("click", { selector: "body", tabId: "p0t3", includeSnapshot: true });
    assert.deepEqual(sentSince(start), ["click:3", "snapshot:3"]);

    // A batch with no tab pins the first step's tab for every later step, and
    // for its final snapshot and trace.
    selectedTab = 7;
    moveSelectionAfter = "click";
    start = requests.length;
    const pinnedBatch = await tool("run_steps", {
        steps: [
            { tool: "click", arguments: { selector: "body" } },
            { tool: "hover", arguments: { selector: "body" } },
            { tool: "wait", arguments: { text: "Done" } },
            { tool: "click", arguments: { selector: "body", tabId: "p0t3" } },
        ],
        includeSnapshot: true, trace: true, traceDuration: 0,
    });
    moveSelectionAfter = undefined;
    assert.equal(pinnedBatch.structuredContent.completedSteps, 4);
    assert.deepEqual(sentSince(start), [
        "start_trace:-", "click:7", "hover:7", "wait:7", "click:3", "stop_trace:7", "snapshot:7",
    ]);
    selectedTab = 7;

    // A batch whose first step is on another tab still stops its trace on the tab
    // it started on, and a later step that names none acts there too.
    start = requests.length;
    await tool("run_steps", {
        steps: [
            { tool: "click", arguments: { selector: "body", tabId: "p0t3" } },
            { tool: "click", arguments: { selector: "body" } },
        ],
        trace: true, traceDuration: 0, includeSnapshot: true,
    });
    assert.deepEqual(sentSince(start), [
        "start_trace:-", "click:3", "click:7", "stop_trace:7", "snapshot:7",
    ]);

    // A batch that names a tab uses it throughout.
    start = requests.length;
    await tool("run_steps", {
        tabId: "p0t5",
        steps: [{ tool: "click", arguments: { selector: "body" } }, { tool: "wait", arguments: { seconds: 0 } }],
    });
    assert.deepEqual(sentSince(start), ["click:5"]);

    // A traced call the client cancels still stops its trace. Cancelled while it
    // waited out `traceDuration`, it gave up on the stop as well, because the
    // bridge refuses a send from a cancelled task, and the trace watched the page
    // until it navigated.
    const sentEventually = async (entry, label) => {
        const deadline = Date.now() + 5000;
        while (!sentSince(start).includes(entry)) {
            if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    };
    start = requests.length;
    const cancelledCall = nextId++;
    send({
        id: cancelledCall,
        method: "tools/call",
        params: { name: "click", arguments: { selector: "body", tabId: "p0t7", trace: true, traceDuration: 20 } },
    });
    await sentEventually("click:7", "the traced click");
    send({ method: "notifications/cancelled", params: { requestId: cancelledCall, reason: "The user pressed Esc" } });
    await sentEventually("stop_trace:7", "stop_trace after the cancel");
    assert.deepEqual(sentSince(start), ["start_trace:7", "click:7", "stop_trace:7"]);

    // A wrong-typed argument is refused before the extension hears of the call.
    // Reading it as absent would have run the call with a default the caller
    // never asked for: bringToFront "false" activates the tab, and a status
    // filter given as "500" returns every request.
    const refuse = async (name, args, expected) => {
        const before = received.length;
        const refused = await tool(name, args, false);
        assert.equal(refused.structuredContent.code, "invalid_input", `${name}: ${JSON.stringify(refused)}`);
        assert.equal(refused.structuredContent.recoveryAction, "fix_input", name);
        assert.match(refused.structuredContent.message, expected, name);
        assert.equal(received.length, before, `${name} reached the extension`);
    };
    await refuse("run_steps", { steps: [
        { tool: "type_text", arguments: { text: "must not run" } },
        { tool: "click", arguments: {} },
    ] }, /click requires exactly one/);
    await refuse("select_tab", { tabId: "p0t7", bringToFront: "false" }, /bringToFront must be a boolean/);
    await refuse("read_network", { status: "500" }, /status must be an integer/);
    await refuse("read_console", { pattern: 5, clear: true }, /pattern must be a string/);
    await refuse("resize_window", { width: 800 }, /height is required/);
    await refuse("clear_cookies", { domain: "https://idp.example.com/" }, /Invalid domain/);
    await refuse("clear_cookies", { domain: "com" }, /Invalid domain/);
    await refuse("navigate", { url: "javascript:alert(1)" }, /disallowed scheme/);
    // A read would drop it, and the prompt it was meant for would be answered natively.
    await refuse("handle_dialog", { promptText: "Ada" }, /promptText .* needs action: accept/);
    // The wait and trace options are read before the action is sent. Checking
    // them afterwards meant a caller who corrected the argument and retried
    // submitted the form twice, or left a trace running that nothing stopped.
    await refuse("click", { selector: "#submit", waitForSelector: "" }, /waitForSelector must not be empty/);
    await refuse("click", { selector: "#submit", waitForText: 5 }, /waitForText must be a string/);
    await refuse("click", { selector: "#submit", waitForText: "Done", waitTimeout: "5" }, /waitTimeout must be a number/);
    await refuse("navigate", { url: "https://example.com/", trace: true, traceDuration: "long" }, /traceDuration must be a number/);
    await refuse("type_text", { selector: "input", text: "x", trace: true, eventTypes: [""] }, /eventTypes must be an array/);
    // The bridge token is a file the same account can read, so a file tool that
    // took any caller-named path would hand it to a page. It is refused as a
    // file to attach and as a file: URL to open, before the extension is asked.
    const tokenPath = join(tokenRoot, "tokens", String(port));
    await refuse("upload_file", { selector: "input", filePath: tokenPath }, /bridge token/);
    await refuse("drop_file", { selector: "body", filePaths: [tokenPath] }, /bridge token/);
    await refuse("navigate", { url: `file://${tokenPath}` }, /bridge token/);
    await refuse("tabs_create", { url: `file://${tokenPath}` }, /bridge token/);
    // The same goes for a string where a boolean is declared, which is truthy at
    // the extension, and for an argument the tool does not declare, which used to
    // be dropped: `click {native: true}` ran a synthetic click before click had a
    // native path, and `scroll {native: true}` would do the same now.
    await refuse("click", { selector: "body", force: "false" }, /force must be a boolean/);
    await refuse("click", { selector: "body", doubleClick: "false" }, /doubleClick must be a boolean/);
    await refuse("type_text", { selector: "input", text: "x", clearFirst: "false" }, /clearFirst must be a boolean/);
    await refuse("scroll", { direction: "down", native: true }, /scroll does not take the argument "native"/);
    await refuse("click", { selector: "body", native: "true" }, /native must be a boolean/);
    await refuse("click", { selector: "body", waitForSelctor: "#a" }, /does not take the argument "waitForSelctor"/);
    await refuse("scroll", { direction: "sideways" }, /Invalid direction: sideways\. Use up, down, left, right\./);
    await refuse("form_input", { fields: { "#a": [1] } }, /fields\["#a"\] must be a string, number or boolean/);
    await refuse("form_input", { fields: {} }, /fields must contain at least one/);
    // A file that cannot be attached is found before the call, or before the first
    // step of a batch, rather than after the steps ahead of it have acted.
    const missing = join(directory, "missing.txt");
    await refuse("upload_file", { selector: "input", filePath: missing }, /Cannot open file/);
    await refuse("run_steps", {
        steps: [
            { tool: "click", arguments: { selector: "body" } },
            { tool: "drop_file", arguments: { selector: "body", filePath: missing } },
        ],
    }, /steps\[1\] \(drop_file\): Cannot open file/);
    // A screenshot save may only create a .png or replace a PNG: it used to
    // overwrite any file the account could write.
    const notes = join(directory, "notes.png");
    await writeFile(notes, "not an image");
    await refuse("screenshot", { filePath: join(directory, "profile.sh") }, /must end in \.png/);
    await refuse("screenshot", { filePath: notes }, /not a PNG image/);
    assert.equal(await readFile(notes, "utf8"), "not an image");
    await refuse("screenshot", { filePath: `${tokenPath}.png` }, /bridge token/);
    // A batch is validated as a whole before its first step runs: a bad URL in
    // step 3 must not leave steps 1 and 2 already performed.
    await refuse("run_steps", {
        steps: [
            { tool: "click", arguments: { selector: "body" } },
            { tool: "wait", arguments: { seconds: 0 } },
            { tool: "navigate", arguments: { url: "jav\tascript:alert(1)" } },
        ],
    }, /steps\[2\] \(navigate\): Invalid URL or disallowed scheme/);
    await refuse("run_steps", {
        steps: [
            { tool: "click", arguments: { selector: "body" } },
            { tool: "navigate", arguments: { action: "sideways" } },
        ],
    }, /steps\[1\] \(navigate\): Invalid navigation action/);

    // A file well over the old 10 MB limit, the size of an App Store preview,
    // goes through a chunk per bridge message and arrives intact.
    const preview = join(directory, "preview.mp4");
    const previewBytes = randomBytes(30 * 1024 * 1024 + 123);
    await writeFile(preview, previewBytes);
    start = requests.length;
    const uploaded = await tool("upload_file", { selector: "input", filePath: preview });
    assert.equal(uploaded.structuredContent.result, "Completed upload_file");
    const [arrived] = delivered.at(-1);
    assert.deepEqual([arrived.name, arrived.type, arrived.size], ["preview.mp4", "video/mp4", previewBytes.length]);
    assert.ok(arrived.bytes.equals(previewBytes), "the file arrived changed");
    assert.equal(largestChunk, 4 * 1024 * 1024);
    assert.deepEqual(sentSince(start), ["stage_files:-", ...Array(8).fill("file_chunk:7"), "upload_file:7"]);
    // Several files in one drop each arrive whole, in order.
    const second = join(directory, "second.txt");
    await writeFile(second, "second file");
    await tool("drop_file", { selector: "body", filePaths: [input, second] });
    assert.deepEqual(delivered.at(-1).map(({ bytes }) => bytes.toString()), ["attached file", "second file"]);
    start = requests.length;
    await tool("drop_file", { selector: "#composer", paste: true, filePath: input });
    assert.deepEqual(sentSince(start), ["stage_files:-", "file_chunk:7", "paste_file:7"]);
    assert.equal(delivered.at(-1)[0].bytes.toString(), "attached file");
    start = requests.length;
    await tool("upload_file", { selector: "#document", filePath: input, tabId: "p0t7", userPicker: true });
    assert.deepEqual(sentSince(start), ["stage_files:7", "file_chunk:7", "upload_picker:7"]);
    // Over the limit is refused by its size before the page is asked for anything.
    const huge = join(directory, "huge.mov");
    await writeFile(huge, "");
    await truncate(huge, 512 * 1024 * 1024 + 1);
    await refuse("drop_file", { selector: "body", filePath: huge }, /512 MB total limit/);
    // A chunk the extension refuses ends the call, and the staged part is let go.
    const deliveredBefore = delivered.length;
    failAction = "file_chunk";
    const interrupted = await tool("upload_file", { selector: "input", filePath: preview }, false);
    failAction = undefined;
    assert.equal(interrupted.structuredContent.code, "permission_required");
    assert.equal(discarded.at(-1), [...transfers.keys()].at(-1));
    assert.equal(delivered.length, deliveredBefore, "an interrupted upload reached the page");

    // A step after a successful action can fail on its own. The failure keeps what
    // the action returned, so the caller who is told the wait timed out can still
    // read what the click did. It is never retryable, whatever the wait said: the
    // click happened, and the same call would click again.
    failAction = "wait";
    const waitFailed = await tool("click", { selector: "body", waitForSelector: "#never" }, false);
    assert.equal(waitFailed.structuredContent.code, "permission_required");
    assert.equal(waitFailed.structuredContent.result, "Completed click");
    assert.equal(waitFailed.structuredContent.retryable, false);
    assert.equal(waitFailed.structuredContent.recoveryAction, "ask_user");
    failWith = { error: "Timeout waiting for text \"Thanks\"", errorCode: "wait_timeout", retryable: true, recoveryAction: "retry" };
    const waitTimedOut = await tool("click", { selector: "body", waitForText: "Thanks" }, false);
    failWith = refusal;
    assert.equal(waitTimedOut.structuredContent.code, "wait_timeout");
    assert.equal(waitTimedOut.structuredContent.result, "Completed click");
    assert.equal(waitTimedOut.structuredContent.retryable, false);
    assert.equal(waitTimedOut.structuredContent.recoveryAction, "inspect_error");
    failAction = "snapshot";
    const snapshotFailed = await tool("click", { selector: "body", includeSnapshot: true, waitForSelector: "body" }, false);
    assert.equal(snapshotFailed.structuredContent.result, "Completed click");
    assert.deepEqual(snapshotFailed.structuredContent.wait, { matched: true });
    assert.equal(snapshotFailed.structuredContent.retryable, false);
    failAction = "stop_trace";
    const traceFailed = await tool("click", { selector: "body", trace: true, traceDuration: 0 }, false);
    assert.equal(traceFailed.structuredContent.result, "Completed click");
    assert.equal(traceFailed.structuredContent.retryable, false);
    failAction = "click";
    const failed = await tool("click", { selector: "body" }, false);
    assert.equal(failed.structuredContent.code, "permission_required");
    assert.equal(failed.structuredContent.retryable, true);
    assert.equal(failed.structuredContent.recoveryAction, "ask_user");

    // A batch whose first step fails has done nothing, and fails as that step did.
    const clickStep = { tool: "click", arguments: { selector: "body" } };
    const firstStepFailed = await tool("run_steps", { steps: [clickStep, clickStep] }, false);
    assert.equal(firstStepFailed.structuredContent.completedSteps, 0);
    assert.equal(firstStepFailed.structuredContent.retryable, true);
    assert.equal(firstStepFailed.structuredContent.recoveryAction, "ask_user");
    // Once a step has run, so has its action, and running the batch again would
    // repeat it: the batch says to read its results instead. The step that failed
    // keeps its own code and recovery in its entry, for a new batch from there.
    failAction = "wait";
    const laterStepFailed = await tool("run_steps", { steps: [clickStep, { tool: "wait", arguments: { text: "Thanks" } }] }, false);
    assert.equal(laterStepFailed.structuredContent.code, "permission_required");
    assert.equal(laterStepFailed.structuredContent.retryable, false);
    assert.equal(laterStepFailed.structuredContent.recoveryAction, "inspect_batch_result");
    assert.equal(laterStepFailed.structuredContent.completedSteps, 1);
    assert.equal(laterStepFailed.structuredContent.failedStep, 1);
    const ownFailure = laterStepFailed.structuredContent.results[1].result.structuredContent;
    assert.deepEqual([ownFailure.code, ownFailure.retryable, ownFailure.recoveryAction], ["permission_required", true, "ask_user"]);
    // The same goes for the trace and snapshot taken after every step has run.
    for (const [action, options] of [["stop_trace", { trace: true, traceDuration: 0 }], ["snapshot", { includeSnapshot: true }]]) {
        failAction = action;
        const afterSteps = await tool("run_steps", { steps: [clickStep, clickStep], ...options }, false);
        assert.equal(afterSteps.structuredContent.code, "permission_required", action);
        assert.equal(afterSteps.structuredContent.retryable, false, action);
        assert.equal(afterSteps.structuredContent.recoveryAction, "inspect_batch_result", action);
        assert.equal(afterSteps.structuredContent.completedSteps, 2, action);
        assert.equal(afterSteps.structuredContent.failedStep, null, action);
    }
    // A trace that cannot start fails the call for the reason it gave, before the
    // action, so a site that isn't granted asks for the user here too. It used to
    // say the arguments were wrong.
    failAction = "start_trace";
    for (const [name, args] of [
        ["click", { selector: "body", trace: true, traceDuration: 0 }],
        ["run_steps", { steps: [clickStep], trace: true, traceDuration: 0 }],
    ]) {
        start = requests.length;
        const untraced = await tool(name, args, false);
        assert.equal(untraced.structuredContent.code, "permission_required", name);
        assert.equal(untraced.structuredContent.retryable, true, name);
        assert.equal(untraced.structuredContent.recoveryAction, "ask_user", name);
        assert.deepEqual(sentSince(start), ["start_trace:-"], name);
    }
    failAction = undefined;
    // A trace started without an id is the extension's fault, and cannot be stopped.
    traceId = "";
    start = requests.length;
    const noTraceId = await tool("click", { selector: "body", trace: true, traceDuration: 0 }, false);
    traceId = "trace-1";
    assert.equal(noTraceId.structuredContent.code, "extension_error");
    assert.equal(noTraceId.structuredContent.recoveryAction, "inspect_error");
    assert.deepEqual(sentSince(start), ["start_trace:-"]);
    // A trace is stopped once, however the call ends. A stop whose reply cannot
    // be read is noted beside the call's own failure rather than put in its
    // place, and it is not sent a second time.
    malformedAction = "stop_trace";
    for (const [action, options] of [["click", {}], ["wait", { waitForText: "Done" }]]) {
        failAction = action;
        start = requests.length;
        const stopUnread = await tool("click", { selector: "body", trace: true, traceDuration: 0, ...options }, false);
        assert.equal(stopUnread.structuredContent.code, "permission_required", action);
        assert.match(stopUnread.content.at(-1).text, /^--- Page Trace ---\nFailed to stop trace/, action);
        assert.equal(sentSince(start).filter((sent) => sent.startsWith("stop_trace")).length, 1, action);
    }
    failAction = undefined;
    // After a click that worked, it fails the call, as a stop that answered with
    // a failure does, and is not retryable either.
    start = requests.length;
    const clickedStopUnread = await tool("click", { selector: "body", trace: true, traceDuration: 0 }, false);
    malformedAction = undefined;
    assert.equal(clickedStopUnread.structuredContent.code, "malformed_response");
    assert.equal(clickedStopUnread.structuredContent.result, "Completed click");
    assert.equal(clickedStopUnread.structuredContent.retryable, false);
    assert.deepEqual(sentSince(start), ["start_trace:-", "click:7", "stop_trace:7"]);
    await connect("work", () => ({ success: false, error: "Profile unavailable" }));
    const partial = await tool("tabs_context");
    assert.equal(partial.structuredContent.tabs.length, 1);
    assert.equal(partial.structuredContent.profileFailures.length, 1);
    assert.match(partial.structuredContent.profileFailures[0], /Profile unavailable/);

    // Selecting a tab on a site MCPSafari hasn't confirmed access to succeeds and
    // says so. It still pins the tab's profile, and the result tells the model in
    // prose what the next read will do rather than leaving it to find out.
    await connect("third", ({ action }) => action === "select_tab"
        ? { success: true, data: JSON.stringify({ id: 9, selected: true, access: "not_granted", accessHint: "Grant example.org from the MCPSafari toolbar button." }) }
        : { success: false, error: "Not used" });
    const ungranted = await tool("select_tab", { tabId: "p2t9" });
    assert.equal(ungranted.structuredContent.tab.id, "p2t9");
    assert.equal(ungranted.structuredContent.tab.access, "not_granted");
    assert.match(ungranted.content[0].text, /not_granted/);
    const ungrantedText = ungranted.content.map(({ text }) => text).join("\n");
    assert.match(ungrantedText, /One tab is on a site MCPSafari hasn't confirmed access to/);
    assert.match(ungrantedText, /Grant example\.org from the MCPSafari toolbar button\./);
    const pinned = (await tool("status")).structuredContent.status.profiles.find((profile) => profile.selected);
    assert.equal(pinned.handle, "p2");


    // The one boundary that spans both languages. This fixture answers any
    // action it is sent, including `default: Completed ${action}`, so every
    // tool above passes whether or not the real extension knows the action the
    // server used. A renamed or mistyped action would reach a user as
    // "Unknown action" having passed CI.
    //
    // The action names come from the server actually sending them rather than
    // from reading the Swift source, so there is no pattern here to drift.
    const routable = await extensionRoutableActions();
    const unroutable = [...sentActions].filter((action) => !routable.has(action)).sort();
    assert.deepEqual(unroutable, [], `the extension has no handler for: ${unroutable.join(", ")}`);
    assert.ok(sentActions.size >= 15, `expected the tools above to exercise the bridge, saw ${sentActions.size} actions`);
});

/// Starts the real server on any free port and waits until its bridge is listening.
/// The port it bound is how the token file is found.
///
/// `initialize: false` leaves the MCP client unintroduced, for a test that has
/// it introduce itself later. The server answers tool calls before that.
async function startServer(t, name, { initialize = true, settings = {}, args = [] } = {}) {
    // Its own token root, so no running Safari extension can find this server.
    const tokenRoot = await mkdtemp(join(tmpdir(), "mcpsafari-server-"));
    const server = spawn(binary, ["--port", "0", ...args], { stdio: ["pipe", "pipe", "pipe"], env: { ...serverEnvironment(tokenRoot), ...settings } });
    const exited = new Promise((resolve) => server.once("exit", (code, by) => resolve({ code, by })));
    const lines = createInterface({ input: server.stdout });
    let stderr = "";
    server.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    t.after(async () => {
        lines.close();
        server.kill("SIGKILL");
        await rm(tokenRoot, { recursive: true, force: true });
    });

    const answers = new Map();
    lines.on("line", (line) => { const message = JSON.parse(line); answers.set(message.id, message); });
    let nextId = 1;
    const ask = async (method, params = {}) => {
        const id = nextId++;
        server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        for (let attempt = 0; attempt < 100 && !answers.has(id); attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.ok(answers.has(id), `no answer to ${method}: ${stderr}`);
        return answers.get(id).result;
    };
    if (initialize) {
        await ask("initialize", {
            protocolVersion: "2025-11-25", capabilities: {},
            clientInfo: { name, version: "1.0" },
        });
    }
    // Status is how the port is learned, and asking also proves it came up.
    let status;
    for (let attempt = 0; attempt < 50; attempt++) {
        status = (await ask("tools/call", { name: "status", arguments: {} })).structuredContent.status;
        if (status.listener === "listening") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(status.listener, "listening", `the bridge never came up: ${stderr}`);

    const directory = join(tokenRoot, "tokens");
    const port = status.port;
    return {
        server, exited, ask, port, logs: () => stderr,
        tokenFile: join(directory, String(port)),
        ownerFile: join(directory, `${port}.pid`),
    };
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    test(`${signal} removes the server's token files before it exits`, { timeout: 30000 }, async (t) => {
        const { server, exited, tokenFile, ownerFile } = await startServer(t, "signal-test");

        assert.ok(await readFile(tokenFile, "utf8").catch(() => null), "the token is published while it runs");
        assert.equal(await readFile(ownerFile, "utf8"), String(server.pid), "and records which process owns it");

        server.kill(signal);
        const { code, by } = await bounded(exited, `exit on ${signal}`, 5000);
        // A handled signal is a normal exit with the conventional status. Dying of the
        // signal itself would mean nothing handled it, and no cleanup ran.
        assert.equal(by, null, `killed by ${by} instead of exiting`);
        assert.equal(code, 128 + { SIGTERM: 15, SIGINT: 2, SIGHUP: 1 }[signal]);
        assert.equal(await readFile(tokenFile, "utf8").catch(() => null), null, "the token file is gone");
        assert.equal(await readFile(ownerFile, "utf8").catch(() => null), null, "and so is its owner record");
    });
}

/// The extension's real background code, with its WebCrypto, connected to the
/// server on `port`. Requests are answered without a browser behind them, apart
/// from `identify`, which is about the connection itself and needs none.
async function startExtension(t, port, token) {
    const listeners = [];
    const noop = () => {};
    const context = createContext({
        atob, btoa, crypto: globalThis.crypto, TextEncoder, URL, Error, Date, Promise,
        clearTimeout, setTimeout,
        console: { error: noop, log: noop, warn: noop },
        WebSocket,
        browser: {
            alarms: { create: noop, onAlarm: { addListener: noop } },
            runtime: {
                getManifest: () => ({ version: "9.9.9" }),
                onMessage: { addListener: (listener) => listeners.push(listener) },
                sendNativeMessage: async () => ({ tokens: { [port]: token } }),
            },
            storage: {
                local: { get: async () => ({}), set: noop },
                session: { get: async () => ({}), set: noop, remove: async () => {} },
            },
            tabs: {
                get: async () => { throw new Error("not found"); },
                onUpdated: { addListener: noop, removeListener: noop },
                onRemoved: { addListener: noop },
            },
        },
    });
    runInContext(backgroundScriptSource(), context);
    runInContext(
        `const realHandleRequest = handleRequest;
        handleRequest = async (request, port) => request.action === "identify"
            ? realHandleRequest(request, port)
            : ({ id: request.id, success: true, data: JSON.stringify([{ id: 7, url: "https://example.com/", title: "T" }]) })`,
        context
    );
    // Forget the connections as well as closing them, or the close schedules a
    // reconnect and the timer keeps this process alive after the test is over.
    t.after(() => runInContext("for (const conn of connections.values()) conn.ws?.close(); connections.clear()", context));

    // The server's port is not in the extension's scan range, so add it the way the popup does.
    listeners[0]({ type: "addPort", port: String(port) }, {}, noop);
    for (let attempt = 0; attempt < 100; attempt++) {
        if (runInContext(`connections.get(${port})?.state`, context) === "connected") break;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(runInContext(`connections.get(${port})?.state`, context), "connected");
    return context;
}

/// Who the extension thinks is behind `port`, copied out of its realm.
function connectionIdentity(context, port) {
    return JSON.parse(runInContext(
        `JSON.stringify({ instance: connections.get(${port}).instance, client: connections.get(${port}).client })`,
        context
    ));
}

// The two halves of the handshake are written in different languages, so each side's
// own tests can only show it agrees with its own reading of the protocol. This runs
// the extension's real background code, with its WebCrypto, against the real server.
test("the extension's own handshake code authenticates against the server", { timeout: 30000 }, async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "interop-test");
    const token = await readFile(tokenFile, "utf8");
    const context = await startExtension(t, port, token);

    // After the proofs, the server says who it is: the folder it was started in,
    // and the MCP client that introduced itself before the extension connected.
    assert.deepEqual(connectionIdentity(context, port), {
        instance: { name: null, folder: process.cwd() },
        client: { name: "interop-test", version: "1.0" },
    });

    const reported = (await ask("tools/call", { name: "status", arguments: {} })).structuredContent;
    const status = reported.status;
    assert.deepEqual(reported.instance, {
        name: null, folder: process.cwd(), client: { name: "interop-test", version: "1.0" },
    });
    assert.deepEqual(status.profiles.map(({ id }) => id), ["default"]);
    assert.equal(status.extensionVersion, "9.9.9");
    assert.equal(status.extensionProtocolVersion, BRIDGE_PROTOCOL_VERSION);

    const tabs = (await ask("tools/call", { name: "tabs_context", arguments: {} })).structuredContent;
    assert.equal(tabs.tabs[0].id, "p0t7", "a request made it to the extension and back");
});

// A client that introduces itself once Safari is already connected is named to
// it with `identify`, served by the extension's real router. The fixture in the
// first test connects after `initialize`, so it never sees this action.
test("a client that introduces itself after Safari connected is named to it", { timeout: 30000 }, async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "unused", { initialize: false });
    const token = await readFile(tokenFile, "utf8");
    const context = await startExtension(t, port, token);
    assert.equal(connectionIdentity(context, port).client, null);

    await ask("initialize", {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "late-client", version: "3.0" },
    });
    let client = null;
    for (let attempt = 0; attempt < 100 && !client; attempt++) {
        client = connectionIdentity(context, port).client;
        if (!client) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(client, { name: "late-client", version: "3.0" });

    const reported = (await ask("tools/call", { name: "status", arguments: {} })).structuredContent;
    assert.deepEqual(reported.instance.client, { name: "late-client", version: "3.0" });
});

// A trace's stop waits for Safari only as long as its call has left, which in a
// batch can be a moment. The extension keeps a dropped connection's traces for
// the server to stop when it is back, so the stop has to come then, or the trace
// watches the page until its own 10-minute limit.
test("a trace stop that found no connection is sent when Safari is back", { timeout: 30000 }, async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "trace-stop-test");
    const token = await readFile(tokenFile, "utf8");
    const context = await startExtension(t, port, token);
    runInContext(`
        globalThis.seen = [];
        handleRequest = async (request) => {
            seen.push({ action: request.action, params: request.params });
            if (request.action === "start_trace") {
                return { id: request.id, success: true, data: "trace-a", resolvedTabId: 7 };
            }
            if (request.action === "click") {
                // Cut off mid-call, and kept off until the batch has given up.
                authTokensByPort.delete(${port});
                connections.get(${port}).ws.close();
                return new Promise(() => {});
            }
            return { id: request.id, success: true, data: "{}", resolvedTabId: 7 };
        };
    `, context);
    const stops = () => JSON.parse(runInContext(
        "JSON.stringify(seen.filter(({ action }) => action === 'stop_trace').map(({ params }) => [params.id, params.tabId]))",
        context
    ));

    const batch = await ask("tools/call", {
        name: "run_steps",
        arguments: { timeout: 2, trace: true, traceDuration: 0, steps: [{ tool: "click", arguments: { selector: "body" } }] },
    });
    assert.equal(batch.isError, true);
    assert.deepEqual(stops(), []);

    runInContext(`authTokensByPort.set(${port}, ${JSON.stringify(token)}); connectToPort(${port});`, context);
    for (let attempt = 0; attempt < 100 && stops().length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.deepEqual(stops(), [["trace-a", 7]]);
});

test("launch policy limits discovery, direct calls and batches before connecting", async (t) => {
    const { ask } = await startServer(t, "policy", { settings: { MCP_SAFARI_TOOLS: "status,run_steps,click" } });
    const tools = (await ask("tools/list")).tools.map(({ name }) => name);
    assert.deepEqual(tools.sort(), ["click", "run_steps", "status"]);
    for (const request of [
        { name: "navigate", arguments: { action: "reload" } },
        { name: "run_steps", arguments: { steps: [{ tool: "click", arguments: { selector: "a" } }, { tool: "navigate" }] } },
    ]) {
        const result = await ask("tools/call", request);
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.code, "policy_denied");
    }
});

test("audit records correlate tool calls without copying fixture content", async (t) => {
    const { ask, logs } = await startServer(t, "audit", { settings: { MCP_SAFARI_MODE: "read-only", MCP_SAFARI_AUDIT: "1" } });
    const refused = await ask("tools/call", { name: "type_text", arguments: { text: "SENSITIVE_FIXTURE", selector: "#PRIVATE_LOCATOR" } });
    assert.equal(refused.structuredContent.code, "policy_denied");
    const entries = logs().split("\n").filter((line) => line.includes("audit v=1"));
    assert.ok(entries.some((line) => /tool=status outcome=success/.test(line)));
    assert.ok(entries.some((line) => /run=[0-9A-F-]{36} action=[0-9A-F-]{36} mode=read-only tool=type_text outcome=refused ms=\d+/.test(line)));
    assert.doesNotMatch(entries.join("\n"), /SENSITIVE_FIXTURE|PRIVATE_LOCATOR/);
});

test("QA discovery and authorized storage batches use bounded policy-checked bridge requests", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "site-qa", { settings: {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: "https://qa.example", MCP_SAFARI_QA: "1",
        MCP_SAFARI_STORAGE_KEYS: "theme,other,idb/demo/items/demo,demo:*,cookie/demo-*,idb/demo/public",
    } });
    const { tools } = await ask("tools/list");
    const names = tools.map(({ name }) => name);
    assert.ok(names.includes("page_fixture") && names.includes("site_storage"));
    assert.ok(!names.includes("download") && !names.includes("javascript_tool"));
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const requests = [];
        handleRequest = async (request) => {
            requests.push(request);
            return { id: request.id, resolvedTabId: 7, success: true, data: JSON.stringify({ value: "light" }) };
        }`, context);
    const get = (key) => ({ tool: "site_storage", arguments: { area: "local", operation: "get", key } });
    const call = (...steps) => ask("tools/call", { name: "run_steps", arguments: { tabId: "p0t7", steps } });
    const refused = await call(get("theme"), get("different"));
    assert.equal(refused.structuredContent.code, "policy_denied");
    assert.equal(runInContext("requests.length", context), 0);
    const result = await call(get("theme"));
    assert.equal(result.structuredContent.completedSteps, 1, JSON.stringify(result));
    const request = JSON.parse(runInContext("JSON.stringify(requests[0])", context));
    assert.equal(request.action, "site_storage");
    assert.equal(request.params.tabId, 7);
    assert.equal(request.params.ownedOnly, true);
    assert.deepEqual(request.params.permittedOrigins, ["https://qa.example"]);
    assert.equal(request.params.key, "theme");
    assert.equal(request.params._batchDeadline, undefined);
    assert.ok(request.params.qaDeadlineMs > Date.now());
    const send = async (name, args) => {
        const result = await ask("tools/call", { name, arguments: { tabId: "p0t7", ...args } });
        assert.ok(!result.isError, JSON.stringify(result));
        const { params } = JSON.parse(runInContext("JSON.stringify(requests.at(-1))", context));
        assert.equal(params.qaDeadlineMs, undefined);
        return params;
    };
    const values = { theme: "", other: "🌿" };
    assert.deepEqual((await send("site_storage", { area: "session", operation: "import", values })).values, values);
    assert.deepEqual((await send("site_storage", { area: "local", operation: "export", keys: ["theme", "other"] })).keys, ["theme", "other"]);
    assert.deepEqual((await send("site_storage", { area: "indexedDB", operation: "list" })).databases, ["demo"]);
    const fixture = await send("page_fixture", { operation: "location", latitude: 0, longitude: -122.43, seconds: 1 });
    assert.equal(fixture.latitude, 0);
    assert.equal(fixture.longitude, -122.43);
    const malformed = await call(get("theme"), { tool: "site_storage", arguments: { area: "local", operation: "get", key: "idb/demo/items/demo" } });
    assert.equal(malformed.structuredContent.code, "invalid_input");
    assert.equal(runInContext("requests.length", context), 5);
    const bulk = { area: "local", operation: "export", prefix: "demo:", limit: 10, offset: 20 };
    const refusedPrefix = await ask("tools/call", { name: "site_storage",
        arguments: { tabId: "p0t7", ...bulk, prefix: "other:" } });
    assert.equal(refusedPrefix.structuredContent.code, "policy_denied");
    assert.equal(runInContext("requests.length", context), 5);
    const page = await send("site_storage", bulk);
    assert.equal(page.prefix, "demo:");
    assert.equal(page.offset, 20);
    assert.equal(page.limit, 10);
    assert.equal(page.keys, undefined);
    const clear = await send("site_storage", { area: "session", operation: "clear", confirm: true });
    assert.deepEqual(clear.keys, ["other", "theme"]);
    const state = { origin: "https://qa.example", local: { "demo:cart": "[]" }, session: {}, cookie: { "cookie/demo-view": "compact" } };
    assert.deepEqual((await send("site_storage", { area: "state", operation: "verify", state })).state, state);
    const records = await send("site_storage", { area: "indexedDB", operation: "get", key: "idb/demo/public", offset: 12 });
    assert.equal(records.offset, 12);
});

test("batches bind to the confirmed tab instead of the opener and stop on missing proof", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "tab-batch");
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const actions = [];
        let created = { id: 9 };
        handleRequest = async ({ id, action, params }) => {
            actions.push([action, params.tabId]);
            const data = action === "select_popup" ? { id: 12, selected: true, openerVerified: true } :
                action === "tabs_create" ? created : { id: 8, selected: true };
            return { id, resolvedTabId: params.tabId, success: true, data: JSON.stringify(data) };
        }`, context);
    const batch = (first, last) => ask("tools/call", { name: "run_steps", arguments: {
        tabId: "p0t7", steps: [first, { tool: "javascript_tool", arguments: { code: "1" } }, ...last],
    } });
    const actions = () => JSON.parse(runInContext("JSON.stringify(actions.splice(0))", context));
    const create = { tool: "tabs_create" };
    const result = await batch(create, [{ tool: "close_tab" }]);
    assert.equal(result.structuredContent.completedSteps, 3, JSON.stringify(result));
    assert.deepEqual(actions(), [["tabs_create",7],["javascript_tool",9],["tabs_close",9]]);
    const popup = await batch({ tool: "select_tab", arguments: { newTab: true, bringToFront: false } }, []);
    assert.equal(popup.structuredContent.completedSteps, 2, JSON.stringify(popup));
    assert.deepEqual(actions(), [["select_popup",7],["javascript_tool",12]]);
    for (const reply of [{}, { id: 7 }, { id: "p1t42" }, { id: -1 }, { id: 1.25 }]) {
        runInContext("created = " + JSON.stringify(reply), context);
        const failed = await batch(create, []);
        assert.equal(failed.structuredContent.code, "outcome_unverified");
        assert.deepEqual(actions(), [["tabs_create",7]]);
    }
    const mismatched = await batch({ tool: "select_tab" }, []);
    assert.equal(mismatched.structuredContent.code, "outcome_unverified");
    assert.deepEqual(actions(), [["select_tab",7]]);
});

test("step references preserve profile-qualified targets and require verified popup evidence", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "step-references");
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const actions = [];
        let next = 10;
        let popup = 22;
        handleRequest = async ({ id, action, params }) => {
            actions.push([action, params.tabId]);
            const data = action === "tabs_create" ? { id: next++ } :
                action === "select_tab" ? { id: params.tabId, selected: true } :
                action === "click" ? { action: "Clicked", observation: {
                    verified: true, kind: "new_tab", newTabId: popup, openerVerified: true
                } } : {};
            return { id, resolvedTabId: params.tabId, success: true, data: JSON.stringify(data) };
        }`, context);
    const batch = (...steps) => ask("tools/call", { name: "run_steps", arguments: { tabId: "p0t7", steps } });
    const actions = () => JSON.parse(runInContext("JSON.stringify(actions.splice(0))", context));
    const create = { tool: "tabs_create" };
    const click = { tool: "click", arguments: { selector: "#open", expectNewTab: true } };
    const read = { tool: "read_page", arguments: { format: "text" } };
    const select = tabFrom => ({ tool: "select_tab", tabFrom, arguments: { bringToFront: false } });
    const close = tabFrom => ({ tool: "close_tab", tabFrom });
    const refused = await batch(create, click, select(2));
    assert.equal(refused.structuredContent.code, "invalid_input");
    assert.deepEqual(actions(), []);
    const result = await batch(create, create, { ...click, tabFrom: 0 }, read, select(2), read, select(0), read, close(1), close(0));
    assert.equal(result.structuredContent.completedSteps, 10, JSON.stringify(result));
    assert.deepEqual(actions(), [
        ["tabs_create",7], ["tabs_create",10], ["click",10], ["read_page",11], ["select_tab",22],
        ["read_page",22], ["select_tab",10], ["read_page",10], ["tabs_close",11], ["tabs_close",10]
    ]);
    runInContext("popup = 7", context);
    const invalid = await batch(click, select(0));
    assert.equal(invalid.structuredContent.code, "outcome_unverified");
    assert.deepEqual(actions(), [["click",7]]);
});

test("exact network reads reject a successor when the requested row has been removed", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "request-evidence");
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const actions = [];
        handleRequest = async ({ id, params }) => {
            actions.push(params);
            const row = { cursor:"doc.n.9", type:"fetch", status:200, details:{ encoding:"br" } };
            return { id, resolvedTabId:7, success:true, data:JSON.stringify({ requests:[row], cursor:row.cursor }) };
        }`, context);
    const read = requestId => ask("tools/call", { name:"read_network", arguments:{ tabId:"p0t7", requestId } });
    const success = await read("doc.n.9");
    assert.equal(success.structuredContent.requests[0].details.encoding, "br");
    const sent = JSON.parse(runInContext("JSON.stringify(actions[0])", context));
    assert.equal(sent.after, "doc.n.8");
    assert.equal(sent.details, true);
    assert.equal(sent.maxResults, 1);
    const stale = await read("doc.n.8");
    assert.equal(stale.structuredContent.code, "network_cursor_lost");
    assert.doesNotMatch(JSON.stringify(stale), /doc\.n\.9/);
});

test("wait requires the extension to confirm the requested quiet interval", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "network-idle");
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`handleRequest = async ({ id, params }) => ({
        id, resolvedTabId:7, success:true,
        data:JSON.stringify(params.networkIdleMs === 500 ? { networkIdleMs:500, pending:0, source:"page" } : {matched:true})
    })`, context);
    const wait = networkIdleMs => ask("tools/call", { name:"wait", arguments:{ tabId:"p0t7", networkIdleMs } });
    assert.equal((await wait(500)).structuredContent.wait.networkIdleMs, 500);
    assert.equal((await wait(400)).structuredContent.code, "network_cursor_lost");
});

test("header capture rejects a checkpoint from an extension that ignored the setting", async (t) => {
    const { ask, port, tokenFile } = await startServer(t, "header-capture");
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`handleRequest = async ({ id, params }) => ({
        id, resolvedTabId:7, success:true, data:JSON.stringify({
            cursor:"doc.n.0", requests:[], headerSeconds:params.headerSeconds === 2 ? undefined : params.headerSeconds,
        })
    })`, context);
    const change = headerSeconds => ask("tools/call", { name:"read_network", arguments:{ tabId:"p0t7", after:"latest", headerSeconds } });
    assert.equal((await change(30)).structuredContent.headerSeconds, 30);
    assert.equal((await change(0)).structuredContent.headerSeconds, 0);
    assert.equal((await change(2)).structuredContent.code, "outcome_unverified");
});

test("fixture Web Storage is projected, origin-checked and sent as a distinct bridge area", async t => {
    const site = "http://127.0.0.1:53001";
    const { ask, port, tokenFile } = await startServer(t, "fixture-origin", { settings: {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: site, MCP_SAFARI_QA: "1",
        MCP_SAFARI_FIXTURE_STORAGE: site,
    } });
    const { tools } = await ask("tools/list");
    const schema = tools.find(tool => tool.name === "site_storage").inputSchema;
    assert.equal(schema.properties.fixtureOrigin.const, site);
    assert.ok(schema.required.includes("fixtureOrigin"));
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const fixtureRequests = [];
        handleRequest = async request => {
            fixtureRequests.push(request);
            return { id: request.id, resolvedTabId: 7, success: true, data: JSON.stringify({ count: 1 }) };
        }`, context);
    const clear = fixtureOrigin => ask("tools/call", { name:"site_storage", arguments:{
        tabId:"p0t7", fixtureOrigin, area:"session", operation:"clear", confirm:true,
    } });
    assert.equal((await clear("http://127.0.0.1:53002")).isError, true);
    assert.equal(runInContext("fixtureRequests.length", context), 0);
    const response = await clear(site);
    assert.ok(!response.isError, JSON.stringify(response));
    const { params } = JSON.parse(runInContext("JSON.stringify(fixtureRequests[0])", context));
    assert.equal(params.area, "fixture");
    assert.equal(params.store, "session");
    assert.equal(params.fixtureOrigin, site);
    assert.deepEqual(params.permittedOrigins, [site]);
    assert.equal(params.confirm, true);
    assert.equal(params.ownedOnly, true);
});

test("confirmed Web Storage discovery advertises one HTTPS site and refuses a different origin", async t => {
    const site = "https://qa.example";
    const { ask } = await startServer(t, "confirmed-origin", { settings: {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: site, MCP_SAFARI_QA: "1",
        MCP_SAFARI_CONFIRMED_STORAGE: site,
    } });
    const { tools } = await ask("tools/list");
    const storage = tools.find(tool => tool.name === "site_storage");
    assert.match(storage.description, /local approval/);
    const fields = storage.inputSchema.properties;
    assert.equal(fields.fixtureOrigin.const, site);
    assert.deepEqual(fields.area.enum, ["local", "session"]);
    for (const op of ["set","get","remove","clear"]) assert.ok(fields.operation.enum.includes(op));
    assert.ok(fields.value);
    for (const field of ["cookiePath","expiresAt","confirmedStorage","qaDeadlineMs"]) assert.equal(fields[field], undefined);
    const response = await ask("tools/call", { name: "site_storage", arguments: {
        tabId: "p0t7", fixtureOrigin: "https://other.example", area: "session", operation: "get",
    } });
    assert.equal(response.isError, true);
});

test("all companion exports launch a managed server with the intended catalog", async t => {
    const source = await readFile(new URL("../../MCPSafari/MCPSafari/Resources/Setups.js", import.meta.url), "utf8");
    const build = runInContext(source.slice(0, source.indexOf("async function startSetups")) + "configuration", createContext({ URL }));
    for (const mode of ["passive", "read-only", "owned", "adopted", "development"]) {
        const setup = { name: "review", mode, origins: "https://docs.example" };
        const { env, args } = JSON.parse(build(setup, "mcp-safari", "json").text);
        const { ask } = await startServer(t, mode, { settings: env, args });
        const names = new Set((await ask("tools/list")).tools.map(tool => tool.name));
        assert.ok(names.has("read_page"), mode);
        assert.equal(names.has("clear_cookies"), false, mode);
        assert.equal(names.has("click"), ["owned", "adopted", "development"].includes(mode), mode);
        assert.equal(names.has("dev_probe"), mode === "development");
    }
});

test("combined state grants are supplied only by the launcher and stay out of the public schema", async t => {
    const site = "https://qa.example";
    const { ask, port, tokenFile } = await startServer(t, "combined-grants", { settings: {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: site, MCP_SAFARI_QA: "1",
        MCP_SAFARI_STORAGE_KEYS: "theme,cart:*,cookie/demo-*,idb/catalog",
    } });
    const { tools } = await ask("tools/list");
    const fields = tools.find(tool => tool.name === "site_storage").inputSchema.properties;
    assert.equal(fields.allApproved.type, "boolean");
    assert.equal(fields.prefixes, undefined);
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const combinedRequests = [];
        handleRequest = async request => {
            combinedRequests.push(request.params);
            return { id: request.id, resolvedTabId: 7, success: true, data: JSON.stringify({ area:"state" }) };
        }`, context);
    const call = extra => ask("tools/call", { name:"site_storage", arguments:{
        tabId:"p0t7", area:"state", operation:"export", allApproved:true, ...extra,
    } });
    assert.equal((await call({ prefixes:["other:"] })).isError, true);
    assert.equal(runInContext("combinedRequests.length", context), 0);
    const result = await call({ limit: 5 });
    assert.ok(!result.isError, JSON.stringify(result));
    const params = JSON.parse(runInContext("JSON.stringify(combinedRequests[0])", context));
    assert.deepEqual(params.keys, ["theme"]);
    assert.deepEqual(params.prefixes, ["cart:", "cookie/demo-"]);
    assert.equal(params.area, "approvedPage");
    assert.equal(params.store, "state");
    assert.equal(params.limit, 5);
    assert.equal(params.ownedOnly, true);

    // Exercise both endpoints. Emulate the isolated page and cookie jar.
    runInContext(`
        const pageOrigin = "https://qa.example";
        const location = { origin:pageOrigin, pathname:"/cart/edit" };
        const window = { origin:pageOrigin, localStorage:{length:0,getItem:()=>null}, sessionStorage:{length:0,getItem:()=>null} };
        let scopedCookie = "__Secure-MCPSafari-%2Fcart$demo-ui=wide";
        const document = {
            get cookie() { return "__Host-MCPSafari-demo-ui=root; " + scopedCookie; },
            set cookie(value) { scopedCookie = value.split(";")[0]; }
        };
        handleRequest = async request => {
            const input = request.params;
            const reply = developerInputAllowed("site_storage", input, pageOrigin) && testStorage(pageOrigin, input);
            return { id:request.id, resolvedTabId:7, success:!!reply?.ok, data:JSON.stringify(reply?.result ?? {}) };
        };`, context);
    const exported = await call({ cookiePath:"/cart" });
    assert.ok(!exported.isError, JSON.stringify(exported));
    const { state } = exported.structuredContent.result;
    assert.equal(state.cookiePath, "/cart");
    assert.deepEqual(state.cookie, { "cookie/demo-ui":"wide" });
    runInContext('scopedCookie = ""', context);
    for (const operation of ["import","verify"]) {
        const reply = await ask("tools/call", { name:"site_storage", arguments:{ tabId:"p0t7", area:"state", operation, state } });
        assert.ok(!reply.isError, JSON.stringify(reply));
        if (operation === "verify") assert.equal(reply.structuredContent.result.matched, true);
        else assert.equal(reply.structuredContent.result.changed, 1);
    }
    assert.equal(runInContext("scopedCookie", context), "__Secure-MCPSafari-%2Fcart$demo-ui=wide");
});

test("capabilities use the authorized compact schema and omit disabled tools", async t => {
    const { ask } = await startServer(t, "capabilities", { settings: {
        MCP_SAFARI_CATALOG: "compact", MCP_SAFARI_TOOLS: "status,tabs_context,read_page",
    } });
    const status = args => ask("tools/call", { name: "status", arguments: args });
    assert.equal((await status({})).structuredContent.capabilities, undefined);
    const { capabilities } = (await status({ capabilities: true })).structuredContent;
    assert.deepEqual(Object.keys(capabilities).sort(), ["read_page", "status", "tabs"]);
    assert.deepEqual(capabilities.tabs.action, ["list"]);
    assert.ok(capabilities.read_page.format.includes("tables"));
    assert.ok(capabilities.read_page.format.includes("text_page"));
    assert.equal((await status({ capabilities: "yes" })).isError, true);
});

test("HTTP daemon isolates two owned sessions and retires both bridges", { timeout: 30000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "mcp-http-"));
    const token = randomBytes(32).toString("hex");
    const child = spawn(binary, ["daemon", "0", "https://qa.example"], {
        env: { ...serverEnvironment(root), MCP_SAFARI_HTTP_TOKEN: token },
        stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    const lines = createInterface({ input: child.stderr });
    t.after(async () => {
        if (child.exitCode == null && !child.signalCode) child.kill();
        try { await bounded(exited, "daemon exit", 3000); } catch { child.kill("SIGKILL"); }
        lines.close();
        await rm(root, { recursive: true, force: true });
    });
    const { value: url } = await bounded(lines[Symbol.asyncIterator]().next(), "daemon startup");
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const request = (message, session, headers = {}) => fetch(url, {
        method: message ? "POST" : "DELETE",
        headers: {
            Authorization: "Bearer " + token, Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            ...(session ? { "Mcp-Session-Id": session, "MCP-Protocol-Version": "2025-11-25" } : {}),
            ...headers,
        },
        body: message ? JSON.stringify({ jsonrpc: "2.0", ...message }) : undefined,
        signal: AbortSignal.timeout(8000),
    });
    const rpc = async (message, session) => {
        const response = await request(message, session);
        const text = await response.text();
        assert.equal(response.status, 200, text);
        const frame = text.split(/\r?\n/).find(line => line.startsWith("data:") && line.includes('"jsonrpc"'));
        assert.ok(frame, text);
        const reply = JSON.parse(frame.slice(5));
        assert.equal(reply.error, undefined, text);
        return { result: reply.result, session: response.headers.get("mcp-session-id") };
    };
    const init = { id: 1, method: "initialize", params: {
        protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "loopback", version: "1" },
    } };
    assert.equal((await request(init, null, { Authorization: "" })).status, 401);
    assert.equal((await request(init, null, { Origin: "https://qa.example" })).status, 403);
    const discovery = await request({ id: 7, method: "server/discover", params: {} }, null,
        { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover" });
    const unsupported = await discovery.json();
    assert.equal(unsupported.id, 7);
    assert.equal(unsupported.error.code, -32022);
    assert.equal((await request({ id: 1, method: "initialize", params: { clientInfo: false } })).status, 400);
    const [a, b] = await Promise.all([rpc(init), rpc(init)]);
    assert.ok(a.session && b.session && a.session !== b.session);
    const check = async ({ session }) => {
        assert.equal((await request({ method: "notifications/initialized" }, session)).status, 202);
        const { result } = await rpc({ id: 2, method: "tools/call",
            params: { name: "status", arguments: { capabilities: true } } }, session);
        const { policy, capabilities, status } = result.structuredContent;
        assert.equal(policy, "owned");
        assert.ok(capabilities.tabs_create);
        assert.equal(capabilities.javascript_tool, undefined);
        assert.equal(status.tokenRootOverride, root);
        return status.port;
    };
    const ports = await Promise.all([check(a), check(b)]);
    assert.notEqual(...ports);
    assert.ok((await request(null, a.session)).ok);
    assert.equal((await request({ id: 3, method: "tools/list" }, a.session)).status, 404);
    assert.ok((await rpc({ id: 3, method: "tools/list" }, b.session)).result.tools.length);
    child.kill("SIGTERM");
    assert.equal((await bounded(exited, "daemon shutdown"))[0], 0);
    for (const port of ports) await assert.rejects(readFile(join(root, "tokens", String(port))), { code: "ENOENT" });
});

test("development mode advertises scoped tools, audits calls and uses a distinct evaluation action", async t => {
    const { ask, port, tokenFile, logs } = await startServer(t, "dev", { settings: {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: "https://qa.example,https://staging.example", MCP_SAFARI_DEV: "1",
    } });
    const { tools } = await ask("tools/list");
    const names = tools.map(tool => tool.name);
    for (const name of ["dev_probe", "javascript_tool", "page_fixture"]) assert.ok(names.includes(name));
    for (const name of ["site_storage", "download", "clipboard"]) assert.ok(!names.includes(name));
    assert.equal(tools.find(t => t.name === "javascript_tool").inputSchema.properties.frameId, undefined);
    const call = (name, args) => ask("tools/call", { name, arguments: args });
    const status = (await call("status", {})).structuredContent;
    assert.equal(status.development, true);
    assert.equal(status.developmentOriginCount, 2);
    assert.equal(status.audit, true);
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    runInContext(`const requests = [];
        handleRequest = async request => {
            requests.push(request);
            const reply = request.action === "dev_probe" ? { matches: 1 } : { world: "MAIN", kind: "json", value: 42 };
            return { id: request.id, resolvedTabId: 7, success: true, data: JSON.stringify(reply) };
        };`, context);
    const tabId = "p0t7";
    assert.equal((await call("javascript_tool", { tabId, frameId: 1, code: "42" })).isError, true);
    assert.equal((await call("dev_probe", { tabId, elementId: "cart", code: "42" })).isError, true);
    const probe = await call("dev_probe", { tabId, elementId: "cart" });
    assert.notEqual(probe.isError, true, JSON.stringify(probe));
    const reply = await call("javascript_tool", { tabId, code: "42" });
    assert.equal(reply.structuredContent.result, 42, JSON.stringify(reply));
    const requests = JSON.parse(runInContext("JSON.stringify(requests)", context));
    assert.deepEqual(requests.map(r => r.action), ["dev_probe", "dev_javascript"]);
    assert.equal(requests[0].params.elementId, "cart");
    assert.match(logs(), /mode=owned tool=dev_probe outcome=success/);
    for (const { params } of requests) {
        assert.equal(params.ownedOnly, true);
        assert.deepEqual(params.permittedOrigins, ["https://qa.example", "https://staging.example"]);
        assert.equal(params.tabId, 7);
    }
});

test("private exports require an artifact root and return only receipts", async t => {
    const directory = await mkdtemp(join(tmpdir(), "mcpsafari-export-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    for (const settings of [{}, { MCP_SAFARI_ARTIFACT_ROOT: directory, MCP_SAFARI_MODE: "read-only" }]) {
        const { ask } = await startServer(t, "no-export", { settings });
        const read = (await ask("tools/list")).tools.find(tool => tool.name === "read_page");
        assert.equal(read.inputSchema.properties.toFile, undefined);
        const denied = await ask("tools/call", { name: "read_page", arguments: { toFile: true } });
        assert.equal(denied.structuredContent.code, "policy_denied");
    }
    const { ask, port, tokenFile } = await startServer(t, "export", {
        settings: { MCP_SAFARI_ARTIFACT_ROOT: directory, MCP_SAFARI_CATALOG: "compact" },
    });
    const context = await startExtension(t, port, await readFile(tokenFile, "utf8"));
    const pageText = "private text 🍏";
    const snapshot = { uid: "f0e1", tag: "body" };
    runInContext(`handleRequest = async ({id, action, params}) => ({
        id, resolvedTabId:7, success: !("toFile" in params),
        data: action === "snapshot" ? JSON.stringify(${JSON.stringify(snapshot)}) : ${JSON.stringify(pageText)}
    })`, context);
    for (const [name, key] of [["read_page", "page"], ["snapshot", "snapshot"]]) {
        const result = await ask("tools/call", { name, arguments: { toFile: true, tabId: "p0t7" } });
        const receipt = result.structuredContent[key];
        assert.equal((await stat(receipt.filePath)).mode & 0o777, 0o600);
        const payload = await readFile(receipt.filePath, "utf8");
        assert.equal(receipt.byteCount, Buffer.byteLength(payload));
        if (name === "snapshot") assert.deepEqual(JSON.parse(payload), snapshot);
        else assert.equal(payload, pageText);
        assert.ok(!JSON.stringify(result).includes(payload));
    }
});
