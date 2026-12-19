"use strict";

// Pin each call to one allowed origin before checking access. A direct bridge
// request still has to target a leased tab. Never pass the launch policy,
// destination or other extension state into a page.
async function runDeveloperTool(tool, params, port) {
    const development = tool === "dev_probe" || tool === "dev_javascript";
    const limit = development || tool === "page_fixture" ? 100 : 1;
    if (params.managed !== true || params.ownedOnly !== true || !agentTabs.has(params.tabId) ||
        !Array.isArray(params.permittedOrigins) || !params.permittedOrigins.length || params.permittedOrigins.length > limit ||
        params.frameId !== undefined || params.requireHidden || params.backgroundOnly) throw ownershipFailure();
    let origin;
    const deadline = params.qaDeadlineMs ?? null;
    const checkDeadline = () => {
        if (deadline !== null && (!Number.isFinite(deadline) || Date.now() >= deadline)) {
            throw Object.assign(new Error("Batch expired before QA dispatch."), {
                code: "batch_timeout", retryable: false, recoveryAction: "inspect_batch_result",
            });
        }
    };
    checkDeadline();
    // The access probe can prompt. Refuse unrelated, private and redirected
    // tabs before it, and recheck after a potentially slow user decision.
    const checkScope = async () => {
        let tab;
        try { tab = await withDeadline(browser.tabs.get(params.tabId), PERMISSION_DEADLINE_MS); }
        catch { throw ownershipFailure(); }
        checkDeadline();
        const current = originOfUrl(tab?.url);
        if (tab?.incognito !== false || !agentTabs.has(params.tabId) || !/^https?:\/\//.test(tab?.url) ||
            !current || !params.permittedOrigins.includes(current) || (origin && current !== origin)) throw ownershipFailure();
        origin = current;
    };
    await checkScope();
    if (!developerInputAllowed(tool, params, origin)) {
        throw Object.assign(new Error("Invalid QA operation or out-of-bounds argument."), {
            code: "invalid_input", retryable: false, recoveryAction: "fix_input",
        });
    }
    checkDeadline();
    await ensureTabAccess(params.tabId);
    const recheck = async () => {
        await checkScope();
        if (development) {
            await enforceSiteBlocks(tool, params);
            const owner = await ownerForPort(port, params);
            if (tabOwners.get(params.tabId) !== owner) throw ownershipFailure();
        }
        checkDeadline();
    };
    await recheck();
    if (development) {
        if (tool === "dev_javascript") return evaluatePageCode(params, origin, recheck);
        // Only the validated ID and origin enter the fixed DOM reader.
        const results = await withDeadline(browser.scripting.executeScript({
            target: { tabId: params.tabId }, world: "ISOLATED", func: inspectTestElement,
            args: [origin, params.elementId],
        }), PERMISSION_DEADLINE_MS);
        if (results?.length !== 1 || !results[0].result || results[0].result.denied) throw ownershipFailure();
        return results[0].result;
    }
    const { path, area, operation, key, value, body, status, delayMs, latitude, longitude, seconds,
        accuracy, profile, downloadKbps, contentType, pathMatch, method, routes, device, userAgent } = params;
    const dedicated = tool === "page_fixture" && (operation === "device" || operation === "reset")
        ? qaWindows.get(params.tabId) : null;
    if (operation === "device" && !dedicated) throw ownershipFailure();
    const input = tool === "site_storage" ? { area, operation, key, value, databases: params.databases, keys: params.keys,
        values: params.values, state: params.state, confirm: params.confirm, sameSite: params.sameSite, maxAge: params.maxAge, limit: params.limit,
        cookiePath: params.cookiePath, expiresAt: params.expiresAt,
        offset: params.offset, prefix: params.prefix, prefixes: params.prefixes, catalog: params.catalog,
        store: params.store, confirmedStorage: params.confirmedStorage, fixtureOrigin: params.fixtureOrigin, fixturePage: params.fixturePage }
        : tool === "download" ? { path } : { operation, path, body, status, delayMs, latitude, longitude, seconds,
            accuracy, profile, downloadKbps, contentType, pathMatch, method, routes, device, userAgent };
    // Safari requires JSON-serializable arguments, including nested fields.
    const args = [origin, JSON.parse(JSON.stringify(input))];
    if (deadline !== null) args.push(deadline);
    return dedicated && (operation === "device" || dedicated.sized)
        ? runDeviceFixture(params, dedicated, checkScope, inject)
        : inject();

    async function inject(probe = null) {
        checkDeadline();
        const requested = probe?.operation ?? operation;
        let reply;
        try {
            const result = await withDeadline(browser.scripting.executeScript({
                target: { tabId: params.tabId }, args: probe ? [origin, probe] : args,
                world: tool === "page_fixture" ? "MAIN" : "ISOLATED",
                func: tool === "site_storage" ? (area === "fixture" ? fixtureStorage : testStorage) : tool === "download" ? downloadFromPage : configureTestPage,
            }), 22000);
            if (result?.length === 1) reply = result[0].result;
        } catch { /* Never retry a missing acknowledgement or expose arbitrary page errors. */ }
        const unconfirmed = (denied = false) => {
            throw Object.assign(new Error(denied ? "Unexpected document origin." :
                "Could not confirm the operation. Check page support and current state before repeating it."), {
                code: denied ? "policy_denied" : "outcome_unverified", retryable: false, recoveryAction: "inspect_error",
            });
        };
        if (tool === "site_storage" && reply?.scanLimit === true) {
            throw Object.assign(new Error("Storage scan limit reached before any writes. Request individual approved keys instead."), {
                code: "invalid_input", retryable: false, recoveryAction: "fix_input",
            });
        }
        if (reply?.ok !== true) return unconfirmed(reply?.denied === true);
        if (tool === "page_fixture") {
            const active = reply.operation != null;
            if (active && (!["mock", "delay", "offline", "location", "device"].includes(reply.operation) ||
                !Number.isSafeInteger(reply.hits) || reply.hits < 0 || !Number.isSafeInteger(reply.expires) ||
                reply.expires <= Date.now() || reply.expires > Date.now() + 300000)) return unconfirmed();
            if (requested !== "status" && (requested === "reset" ? active : reply.operation !== requested)) return unconfirmed();
            const counts = reply.routeHits;
            const stats = {};
            if (reply.operation === "mock" && counts !== undefined) {
                if (!Array.isArray(counts) || counts.length < 1 || counts.length > 8 ||
                    !counts.every(n => Number.isSafeInteger(n) && n >= 0) ||
                    counts.reduce((sum, n) => sum + n, 0) !== reply.hits ||
                    !Number.isSafeInteger(reply.blocked) || reply.blocked < 0) return unconfirmed();
                stats.routeHits = counts;
                stats.blocked = reply.blocked;
            }
            return { operation: active ? reply.operation : null, hits: active ? reply.hits : 0,
                expires: active ? reply.expires : null, source: "page", ...stats };
        }
        if (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)) return unconfirmed();
        return reply.result;
    }
}

// A page-controlled reply cannot authorize changing the window. Before
// each update, require the sole tab of a dedicated window on its QA site.
async function runDeviceFixture(params, dedicated, checkScope, inject) {
    const { tabId, operation } = params;
    const { owner, windowId } = dedicated;
    const guardWindow = async () => {
        await checkScope();
        const tabs = await withDeadline(browser.tabs.query({ windowId }), 1000);
        if (tabs.length !== 1 || tabs[0].id !== tabId || tabs[0].active !== true ||
            originOfUrl(tabs[0].url) !== params.permittedOrigins[0] || qaWindows.get(tabId) !== dedicated ||
            tabOwners.get(tabId) !== owner || owner.startsWith("port-")) throw ownershipFailure();
    };
    if (sizingWindows.has(windowId)) throw ownershipFailure();
    sizingWindows.add(windowId);
    try {
        if (operation === "device") await guardWindow();
        const report = await inject();
        try {
            await guardWindow();
            if (operation === "reset") {
                const restored = await restoreViewport(tabId, windowId, owner, guardWindow);
                dedicated.sized = false;
                return { ...report, window: restored };
            }
            const measured = await resizeViewport(params, windowId, owner, guardWindow);
            dedicated.sized = measured.restoreAvailable;
            await guardWindow();
            const current = await inject({ operation: "status" });
            if (current.operation !== "device" || current.expires !== report.expires) throw ownershipFailure();
            return { ...current, window: measured };
        } catch {
            dedicated.sized = viewportRestores.get(windowId)?.tabId === tabId;
            throw Object.assign(new Error("Device changes may have applied. Check the window and fixture status."), {
                code: "outcome_unverified", retryable: false, recoveryAction: "inspect_error",
            });
        }
    } finally {
        sizingWindows.delete(windowId);
    }
}

// Serialized into the top frame. Read a fixed set of fields without evaluating
// page strings, walking into frames or calling an application-provided function.
function inspectTestElement(origin, id) {
    if (location.origin !== origin || window.origin !== origin) return { denied: true };
    if (typeof id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return { denied: true };
    const matches = document.querySelectorAll(`[id="${id}"]`);
    if (matches.length !== 1) return { matches: matches.length };
    const element = matches[0];
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const state = element.getAttribute("data-test-state");
    const finite = n => Number.isFinite(n) ? n : null;
    return {
        matches: 1,
        rect: { x: finite(rect.x), y: finite(rect.y), width: finite(rect.width), height: finite(rect.height) },
        overflowX: element.scrollWidth > element.clientWidth,
        overflowY: element.scrollHeight > element.clientHeight,
        display: style.display.slice(0, 64), visibility: style.visibility.slice(0, 64),
        opacity: style.opacity.slice(0, 64), pointerEvents: style.pointerEvents.slice(0, 64),
        state: state === null ? null : state.slice(0, 256), truncated: (state?.length ?? 0) > 256,
    };
}

// Validate at both endpoints. Only the launcher knows the storage allowlist.
// The extension can still enforce the wire shape, area and resource bounds.
function developerInputAllowed(tool, params, origin) {
    if (tool === "dev_probe") return typeof params.elementId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(params.elementId);
    if (tool === "dev_javascript") return typeof params.code === "string" && params.code.length > 0;
    const fits = (s, limit) => typeof s === "string" && s.length <= limit && new TextEncoder().encode(s).length <= limit;
    const { operation, path, area, key, value, latitude, longitude, delayMs, seconds = 60 } = params;
    if (tool === "site_storage") {
        if (params.confirmedStorage !== undefined && area !== "fixture") return false;
        if (area === "scopedState") {
            return testStorage(origin, params, null, true) === true &&
                developerInputAllowed(tool, { ...params, area: "state", cookiePath: undefined }, origin);
        }
        if (area !== "approvedPage" && params.prefixes !== undefined) return false;
        if (area === "cookieOptions" || area === "approvedPage") return testStorage(origin, params, null, true) === true;
        if (params.cookiePath !== undefined || params.expiresAt !== undefined) return false;
        if (area === "fixture") return fixtureStorage(origin, params, params.qaDeadlineMs ?? null, true) === true;
        if (params.store !== undefined || params.fixtureOrigin !== undefined || params.fixturePage !== undefined) return false;
        const page = max => (params.limit === undefined ||
            (Number.isInteger(params.limit) && params.limit >= 1 && params.limit <= max)) &&
            (params.offset === undefined || (Number.isInteger(params.offset) && params.offset >= 0 && params.offset <= 1000000));
        if (params.catalog !== undefined && (area !== "indexedDB" || operation !== "list" || params.catalog !== true)) return false;
        if (params.sameSite !== undefined && (area !== "cookie" || operation !== "set" ||
            !["Strict", "Lax", "None"].includes(params.sameSite))) return false;
        if (area === "state" && params.prefix !== undefined) {
            if (typeof params.prefix !== "string" || operation !== "export" || params.state !== undefined) return false;
            const scope = params.prefix.startsWith("cookie/") ? "cookie" : "local";
            return developerInputAllowed(tool, { ...params, area: scope }, origin);
        }
        if (area === "state") {
            if (["prefix", "offset", "key", "value", "values", "limit", "maxAge", "confirm"].some(k => params[k] !== undefined)) return false;
            const valid = (k, scope) => scope === "cookie"
                ? origin.startsWith("https://") && /^cookie\/[a-zA-Z0-9_.-]{1,100}$/.test(k)
                : /^[a-zA-Z0-9_.:-]{1,100}$/.test(k);
            if (operation === "export") return !params.state && Array.isArray(params.keys) &&
                params.keys.length > 0 && params.keys.length <= 32 && new Set(params.keys).size === params.keys.length &&
                params.keys.every(k => typeof k === "string" && (valid(k, "local") || valid(k, "cookie")));
            const state = params.state;
            if (params.keys !== undefined || !["import", "verify"].includes(operation) || state?.origin !== origin ||
                Object.keys(state).length !== 4) return false;
            const keys = new Set();
            for (const scope of ["local", "session", "cookie"]) {
                const values = state[scope];
                if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length > 32) return false;
                for (const [k, v] of Object.entries(values)) {
                    if (!valid(k, scope) || !fits(v, scope === "cookie" ? 1024 : 8192)) return false;
                    keys.add(k);
                }
            }
            return keys.size > 0 && keys.size <= 32;
        }
        if (params.state !== undefined) return false;
        const cookie = area === "cookie" && origin.startsWith("https://");
        const web = area === "local" || area === "session";
        const validKey = (v) => typeof v === "string" && (cookie ? /^cookie\/[a-zA-Z0-9_.-]{1,100}$/ : /^[a-zA-Z0-9_.:-]{1,100}$/).test(v);
        const validList = (v) => Array.isArray(v) && v.length > 0 && v.length <= 32 &&
            new Set(v).size === v.length && v.every(validKey);
        if (params.maxAge !== undefined && (!cookie || operation !== "set" ||
            !Number.isInteger(params.maxAge) || params.maxAge < 1 || params.maxAge > 86400)) return false;
        if (operation === "clear" ? params.confirm !== true : params.confirm !== undefined) return false;
        if (params.prefix !== undefined) {
            const prefix = params.prefix;
            const pattern = cookie ? /^cookie\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,97}-$/ : /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,97}:$/;
            return (web || cookie) && typeof prefix === "string" && pattern.test(prefix) &&
                ["key", "keys", "value", "values"].every(field => params[field] === undefined) &&
                (operation === "clear" ? params.offset === undefined && params.limit === undefined
                    : ["list", "export", "get"].includes(operation) && page(32));
        }
        if (area === "indexedDB") {
            if (operation === "list") return key === undefined && page(50) &&
                (params.catalog === true ? params.databases === undefined : validList(params.databases));
            if (operation !== "get" || typeof key !== "string") return false;
            if (/^idb(\/[a-zA-Z0-9_.:-]{1,100}){3}$/.test(key)) return params.limit === undefined && params.offset === undefined;
            return /^idb(\/[a-zA-Z0-9_.:-]{1,100}){2}$/.test(key) && page(50);
        }
        if ((!web && !cookie) || params.limit !== undefined || params.offset !== undefined) return false;
        if (key === undefined && ["list", "clear", "get", "export"].includes(operation)) return validList(params.keys);
        if (key === undefined && operation === "import") return params.values && typeof params.values === "object" &&
            !Array.isArray(params.values) && validList(Object.keys(params.values)) &&
            Object.values(params.values).every((v) => fits(v, cookie ? 1024 : 8192));
        return ["set", "get", "remove"].includes(operation) && validKey(key) &&
            (operation !== "set" || fits(value, cookie ? 1024 : 8192));
    }
    const validPath = (path) => fits(path, 2048) && path.startsWith("/") && !path.startsWith("//") && !/[\\#\0-\x1f\x7f-\x9f]/.test(path);
    if (tool === "download") return validPath(path);
    if (tool !== "page_fixture" || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) return false;
    if (operation !== "mock" && (params.method !== undefined || params.routes !== undefined)) return false;
    if (operation === "status" || operation === "reset") return true;
    if (operation === "device") return ["phone", "tablet", "desktop", "iphone-14", "iphone-14-pro-max",
        "iphone-16", "iphone-17", "iphone-17e", "iphone-air", "iphone-18-pro", "iphone-18-pro-max",
        "ipad", "ipad-air-11", "ipad-air-13", "ipad-pro", "ipad-pro-11", "ipad-pro-13",
        "pixel-7", "galaxy-s24"].includes(params.device) &&
        [params.viewportWidth, params.viewportHeight].every(n => Number.isInteger(n) && n >= 1 && n <= 10000) &&
        (params.userAgent === undefined || (typeof params.userAgent === "string" && /^[ -~]{1,512}$/.test(params.userAgent)));
    if (operation === "location") return Number.isFinite(params.accuracy ?? 10) &&
        (params.accuracy ?? 10) >= 0 && (params.accuracy ?? 10) <= 100000 && Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
        Number.isFinite(longitude) && Math.abs(longitude) <= 180;
    const validMatch = ({ path, pathMatch = "exact" }) => {
        if (!validPath(path)) return false;
        if (pathMatch === "exact") return true;
        if (pathMatch === "prefix") return path.endsWith("/") && !/[?%]/.test(path) &&
            !path.split("/").some(part => part === "." || part === "..");
        if (operation !== "mock" || pathMatch !== "template" || path.length > 512) return false;
        const parts = path.slice(1).split("/");
        const names = parts.filter(part => part.startsWith(":"));
        return parts.length <= 32 && !parts[0].startsWith(":") && names.length >= 1 && names.length <= 8 &&
            new Set(names).size === names.length && parts.every(part => part !== "." && part !== ".." &&
                /^(?::[A-Za-z][A-Za-z0-9_]{0,31}|[A-Za-z0-9._~-]+)$/.test(part));
    };
    if (operation === "mock") {
        const fields = ["path", "pathMatch", "method", "body", "contentType", "status"];
        const multiple = params.routes !== undefined;
        if (multiple && fields.some(key => params[key] !== undefined)) return false;
        const routes = multiple ? params.routes : [params];
        let bytes = 0;
        return Array.isArray(routes) && routes.length >= 1 && routes.length <= 8 && routes.every(route => {
            if (!route || typeof route !== "object" || (multiple && !Object.keys(route).every(k => fields.includes(k)))) return false;
            const { method = "GET", status = 200, contentType = "application/json", body } = route;
            if (!validMatch(route) || !Number.isInteger(status) || status < 200 || status > 599 ||
                !["application/json", "text/plain", "text/html"].includes(contentType) ||
                !["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"].includes(method)) return false;
            if (method === "HEAD" || [204, 205, 304].includes(status)) return body === undefined;
            if (!fits(body, 32768)) return false;
            bytes += new TextEncoder().encode(body).length;
            if (bytes > 32768) return false;
            if (contentType !== "application/json") return true;
            try { JSON.parse(body); return true; } catch { return false; }
        });
    }
    if (!validMatch(params)) return false;
    if (operation === "delay") {
        if (params.downloadKbps !== undefined && (!Number.isInteger(params.downloadKbps) ||
            params.downloadKbps < 1 || params.downloadKbps > 1000000)) return false;
        return params.profile !== undefined ? delayMs === undefined && ["slow-3g", "fast-3g", "4g"].includes(params.profile)
            : Number.isInteger(delayMs) && delayMs >= 1 && delayMs <= 5000;
    }
    return operation === "offline";
}

// These functions run in the receiving document after any redirect.
// This function is serialized into the isolated world. Recheck the complete
// fixture grant and page before any storage access, including on navigation.
function fixtureStorage(origin, input, deadline = null, validateOnly = false) {
    const { store, operation, key, fixturePage: page, offset, limit } = input;
    const match = /^https?:\/\/127\.0\.0\.1:([1-9][0-9]{4})$/.exec(origin);
    if (match) {
        if (+match[1] < 49152 || +match[1] > 65535 || input.confirmedStorage !== undefined) return null;
    } else {
        // The host prompts for one HTTPS operation and supplies a short expiry.
        // Check it before probing site permissions and again inside the document.
        if (input.confirmedStorage !== true || !Number.isFinite(deadline) || deadline <= Date.now() ||
            deadline > Date.now() + 20000 || typeof origin !== "string" || origin.length > 253) return null;
        let url;
        try { url = new URL(origin); } catch { return null; }
        const labels = url.hostname.split(".");
        if (url.protocol !== "https:" || url.origin !== origin || url.port === "0" ||
            labels.length < 2 || !/^[a-z]/.test(labels.at(-1)) ||
            !labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    }
    if (origin !== input.fixtureOrigin ||
        input.area !== "fixture" || !["local", "session"].includes(store) ||
        ["prefix","values","keys","state","cookiePath","expiresAt","maxAge","sameSite","catalog","databases"].some(k => input[k] !== undefined)) return null;
    const fits = (v, n) => typeof v === "string" && v.length <= n && new TextEncoder().encode(v).length <= n;
    const writing = operation === "import";
    const clear = operation === "clear";
    const singleWrite = operation === "set" || operation === "remove";
    const exact = singleWrite || (operation === "get" && key !== undefined);
    if (operation === "set" ? !fits(input.value, 8192) : input.value !== undefined) return null;
    const paged = !exact && ["list","get","export"].includes(operation);
    if (clear ? input.confirm !== true : input.confirm !== undefined) return null;
    if (exact ? !fits(key, 1024) : key !== undefined) return null;
    if (paged ? !Number.isInteger(offset) || offset < 0 || offset > 4096 ||
        !Number.isInteger(limit) || limit < 1 || limit > 32 : offset !== undefined || limit !== undefined) return null;
    if (writing || operation === "verify") {
        if (!page || page.origin !== origin || page.area !== store || Object.keys(page).length !== 3 ||
            !Array.isArray(page.entries) || !page.entries.length || page.entries.length > 32 ||
            !page.entries.every(pair => pair && Object.keys(pair).length === 2 &&
                fits(pair.key, 1024) && fits(pair.value, 8192)) ||
            new Set(page.entries.map(pair => pair.key)).size !== page.entries.length) return null;
    } else if (page !== undefined || !(clear || exact || paged)) return null;
    if (validateOnly) return true;
    const expired = () => deadline !== null && (!Number.isFinite(deadline) || Date.now() >= deadline);
    if (expired() || window.origin !== origin || location.origin !== origin) return { denied: true };
    const storage = store === "local" ? window.localStorage : window.sessionStorage;
    const result = { area: store, operation };
    if (singleWrite) {
        const expected = operation === "set" ? input.value : null;
        const changed = storage.getItem(key) !== expected;
        if (changed) {
            if (expired()) return null;
            if (expected === null) storage.removeItem(key);
            else storage.setItem(key, expected);
        }
        return { ok: storage.getItem(key) === expected, result: { ...result, changed } };
    }
    if (exact) {
        const value = storage.getItem(key);
        return value === null || fits(value, 8192) ? { ok: true, result: { ...result, key, value } } : null;
    }
    if (clear) {
        const count = storage.length;
        storage.clear();
        return { ok: storage.length === 0, result: { ...result, count } };
    }
    if (paged) {
        const count = storage.length;
        if (count > 4096) return { scanLimit: true };
        const names = new Set();
        for (let i = 0; i < count; i++) {
            const name = storage.key(i);
            if (!fits(name, 1024)) return { scanLimit: true };
            names.add(name);
        }
        if (expired() || count !== storage.length || names.size !== count) return null;
        const keys = [...names].sort().slice(offset, offset + limit);
        const truncated = offset + keys.length < count;
        const pagination = { offset, truncated, nextOffset: truncated ? offset + keys.length : null };
        if (operation === "list") return { ok: true, result: { ...result, ...pagination, keys } };
        const entries = keys.map(key => ({ key, value: storage.getItem(key) }));
        if (entries.some(e => !fits(e.value, 8192))) return null;
        return { ok: true, result: { ...result, ...pagination, fixturePage: { origin, area: store, entries } } };
    }
    const differs = pair => storage.getItem(pair.key) !== pair.value;
    const pending = page.entries.filter(differs);
    const count = page.entries.length;
    if (!writing) return { ok: true, result: { ...result, count, matched: !pending.length,
        mismatches: pending.map(pair => pair.key) } };
    for (const pair of pending) {
        if (expired()) return null;
        storage.setItem(pair.key, pair.value);
    }
    return { ok: !page.entries.some(differs), result: { ...result, count, changed: pending.length } };
}

function testStorage(origin, input, deadline = null, validateOnly = false) {
    // Shared by the background validator and the serialized isolated-world function.
    // Send an alternate area on the wire so older listeners cannot ignore options.
    const path = input.cookiePath === undefined ? "/" : input.cookiePath;
    if (input.cookiePath !== undefined) {
        if (!origin.startsWith("https://") || typeof path !== "string" || path.length > 256 ||
            !/^\/[A-Za-z0-9._~/-]*$/.test(path) || path.includes("//") ||
            path.split("/").some(s => s === "." || s === "..")) return null;
        // Never write, verify or enumerate outside the requested path.
        if (!validateOnly && path !== "/" && location.pathname !== path &&
            !location.pathname.startsWith(path.endsWith("/") ? path : path + "/")) return null;
    }
    const marker = path === "/" ? "__Host-MCPSafari-" : "__Secure-MCPSafari-" + encodeURIComponent(path) + "$";
    const approved = input.area === "approvedPage";
    if (approved) {
        const { keys, prefixes, limit, offset, store, operation } = input;
        const cookie = store === "cookie";
        const allowed = (key, webPattern, cookiePattern) => typeof key === "string" &&
            ((!cookie && webPattern.test(key)) || (origin.startsWith("https://") && cookiePattern.test(key)));
        if (!(cookie ? operation === "get" : store === "state" && operation === "export") ||
            !Array.isArray(keys) || !Array.isArray(prefixes) || keys.length + prefixes.length < 1 ||
            keys.length + prefixes.length > 32 || !Number.isInteger(limit) || limit < 1 || limit > 32 ||
            !Number.isInteger(offset) || offset < 0 || offset > 1000000 ||
            !keys.every(k => allowed(k, /^[a-zA-Z0-9_.:-]{1,100}$/, /^cookie\/[a-zA-Z0-9_.-]{1,100}$/)) ||
            !prefixes.every(k => allowed(k, /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,97}:$/, /^cookie\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,97}-$/)) ||
            ["key","prefix","value","values","state","confirm","fixtureOrigin","fixturePage","catalog","databases",
                "maxAge","expiresAt","sameSite"].some(k => input[k] !== undefined)) return null;
        if (validateOnly) return true;
        input = { ...input, area: store };
    } else if (input.area === "scopedState") {
        if (input.cookiePath === undefined || !["export","import","verify"].includes(input.operation) ||
            ["maxAge","expiresAt","sameSite","values","value","key","store","prefixes","confirm",
                "fixtureOrigin","fixturePage","catalog","databases"].some(k => input[k] !== undefined)) return null;
        if (validateOnly) return true;
        input = { ...input, area: "state" };
    } else if (input.area === "cookieOptions") {
        const { expiresAt, maxAge, operation, key, value } = input;
        const now = Math.floor(Date.now() / 1000);
        const importing = operation === "import";
        const exporting = operation === "export";
        const batch = importing || exporting;
        const names = importing && input.values && typeof input.values === "object" && !Array.isArray(input.values)
            ? Object.keys(input.values) : exporting ? input.keys : [key];
        if (!origin.startsWith("https://") || (input.cookiePath === undefined && expiresAt === undefined &&
                !(importing && (maxAge !== undefined || input.sameSite !== undefined))) ||
            (!batch && !["get", "set", "remove"].includes(operation)) ||
            !Array.isArray(names) || !names.length || names.length > 32 || new Set(names).size !== names.length ||
            !names.every(k => typeof k === "string" && /^cookie\/[a-zA-Z0-9_.-]{1,100}$/.test(k)) ||
            (batch && (key !== undefined || value !== undefined)) || (!exporting && input.keys !== undefined) ||
            (!importing && input.values !== undefined) ||
            ["prefix", "offset", "limit", "state", "confirm", "store", "fixtureOrigin", "fixturePage",
                "catalog", "databases", "domain", "path", "secure"].some(k => input[k] !== undefined)) return null;
        if (operation === "set" || importing) {
            const items = importing ? Object.values(input.values) : [value];
            if (!items.every(v => typeof v === "string" && v.length <= 1024 &&
                    new TextEncoder().encode(v).length <= 1024 && !/[\ud800-\udfff]/u.test(v)) ||
                (input.sameSite !== undefined && !["Strict", "Lax", "None"].includes(input.sameSite)) ||
                (maxAge !== undefined && (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > 86400)) ||
                (expiresAt !== undefined && (maxAge !== undefined || !Number.isInteger(expiresAt) ||
                    expiresAt <= now || expiresAt > now + 86400))) return null;
        } else if ([value, maxAge, expiresAt, input.sameSite].some(v => v !== undefined)) return null;
        if (validateOnly) return true;
        input = { ...input, area: "cookie" };
    } else if (validateOnly || input.cookiePath !== undefined || input.expiresAt !== undefined) return null;
    if (deadline !== null && Date.now() >= deadline) return null;
    if (window.origin !== origin || location.origin !== origin) return { denied: true };
    const { key, area, operation, value } = input;
    if (input.sameSite !== undefined && (area !== "cookie" || !["set","import"].includes(operation) ||
        !["Strict", "Lax", "None"].includes(input.sameSite))) return null;
    const { offset = 0 } = input;
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000000) return null;
    const pageInfo = (count, truncated) => ({
        offset, truncated, nextOffset: truncated && offset + count <= 1000000 ? offset + count : null,
    });
    if (operation === "list" && area === "indexedDB") {
        const approved = input.databases;
        const { limit = 50 } = input;
        if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
            (input.catalog === true ? approved !== undefined : !Array.isArray(approved) || approved.length > 32)) return null;
        return window.indexedDB.databases().then(entries => {
            if (entries.length > 4096) return { scanLimit: true };
            const selected = entries.filter(db => input.catalog === true || approved.includes(db.name));
            const named = selected.filter(db => typeof db.name === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(db.name))
                .sort((a, b) => a.name === b.name ? 0 : a.name < b.name ? -1 : 1);
            const databases = named.slice(offset, offset + limit).map(({ name, version }) => ({ name, version }));
            return { ok: true, result: { area, databases, unsupportedNames: selected.length - named.length,
                ...pageInfo(databases.length, offset + databases.length < named.length) } };
        });
    }
    const fits = (s, limit = 8192) => typeof s === "string" && s.length <= limit && new TextEncoder().encode(s).length <= limit;
    if (area === "indexedDB") {
        if (typeof key !== "string") return null;
        const parts = key.split("/");
        if (operation !== "get" || ![3, 4].includes(parts.length) || parts[0] !== "idb" ||
            !parts.every((part) => /^[a-zA-Z0-9_.:-]{1,100}$/.test(part))) return null;
        const [, name, store, id] = parts;
        const limit = input.limit ?? 20;
        if (!Number.isInteger(limit) || limit < 1 || limit > 50 ||
            (id !== undefined && (input.limit !== undefined || input.offset !== undefined))) return null;
        // Opening without a version can create a database. Abort the upgrade
        // even if the database disappeared between enumeration and open.
        return (async () => {
            if (!(await window.indexedDB.databases()).some((db) => db.name === name)) return null;
            return new Promise((resolve) => {
                const open = window.indexedDB.open(name);
                let expired = false;
                const timer = setTimeout(() => { expired = true; resolve(null); }, 2000);
                const finish = (result) => { clearTimeout(timer); resolve(result); };
                open.onupgradeneeded = () => open.transaction.abort();
                open.onerror = () => finish(null);
                open.onsuccess = () => {
                    const db = open.result;
                    try {
                        if (expired) return;
                        const source = db.transaction(store, "readonly").objectStore(store);
                        if (id === undefined) {
                            const records = [];
                            let budget = 65536;
                            // Structured clones can contain cycles, binary data and
                            // very large trees. Bound work before serializing.
                            const supported = (item, depth = 0) => {
                                if (depth > 10 || (budget -= 2) < 0) return false;
                                if (item === null || typeof item === "boolean" || Number.isFinite(item)) return true;
                                if (typeof item === "string") return fits(item) && (budget -= item.length) >= 0;
                                if (typeof item !== "object" || (!Array.isArray(item) &&
                                    Object.prototype.toString.call(item) !== "[object Object]")) return false;
                                if (Array.isArray(item) && item.length > 1024) return false;
                                for (const field in item) {
                                    if (!Object.hasOwn(item, field) || !supported(field, depth + 1) || !supported(item[field], depth + 1)) return false;
                                }
                                return true;
                            };
                            const scan = source.openCursor();
                            let skip = offset;
                            scan.onerror = () => finish(null);
                            scan.onsuccess = () => {
                                if (expired || (deadline !== null && Date.now() >= deadline)) return finish(null);
                                try {
                                    const cursor = scan.result;
                                    if (!cursor || records.length === limit) {
                                        return finish({ ok: true, result: { area, key, records, ...pageInfo(records.length, !!cursor) } });
                                    }
                                    if (skip) {
                                        cursor.advance(skip);
                                        skip = 0;
                                        return;
                                    }
                                    const row = { key: cursor.key, value: cursor.value };
                                    if (!supported(row) || !fits(JSON.stringify(row))) return finish(null);
                                    records.push(row);
                                    cursor.continue();
                                } catch { finish(null); }
                            };
                            return;
                        }
                        const read = source.get(id);
                        read.onerror = () => finish(null);
                        read.onsuccess = () => {
                            const found = read.result;
                            finish(found === undefined || fits(found)
                                ? { ok: true, result: { area, key, value: found ?? null } } : null);
                        };
                    } catch { finish(null); }
                    finally { db.close(); }
                };
            });
        })();
    }
    const areas = ["local", "session", "cookie"];
    const validName = (k, cookie) => typeof k === "string" && (cookie
        ? origin.startsWith("https://") && /^cookie\/[a-zA-Z0-9_.-]{1,100}$/.test(k)
        : /^[a-zA-Z0-9_.:-]{1,100}$/.test(k));
    if (approved || input.prefix !== undefined) {
        const { prefix, limit = 32 } = input;
        const combined = area === "state";
        if (combined && (operation !== "export" || input.state !== undefined || input.maxAge !== undefined)) return null;
        const cookie = area === "cookie" || (combined && typeof prefix === "string" && prefix.startsWith("cookie/"));
        const pattern = cookie ? /^cookie\/[a-zA-Z0-9][a-zA-Z0-9._-]{1,97}-$/ : /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,97}:$/;
        if (!approved && ((cookie ? !origin.startsWith("https://") : !combined && !["session", "local"].includes(area)) ||
            typeof prefix !== "string" || !pattern.test(prefix) || !Number.isInteger(limit) || limit < 1 || limit > 32 ||
            ["key", "keys", "value", "values"].some(field => input[field] !== undefined))) return null;
        const clear = operation === "clear";
        if (clear ? input.confirm !== true || input.offset !== undefined || input.limit !== undefined
            : !["list", "get", "export"].includes(operation) || input.confirm !== undefined) return null;
        // Enumerate names only. Read values for at most one page after filtering.
        const names = new Set(approved ? input.keys : []);
        const prefixes = approved ? input.prefixes : [prefix];
        const matchesPrefix = k => prefixes.some(p => k.startsWith(p) && k !== p);
        if (prefixes.some(p => p.startsWith("cookie/"))) {
            const seen = new Set();
            const raw = document.cookie;
            if (raw.length > 1048576) return { scanLimit: true };
            const entries = raw.split(/;\s*/, 4097);
            if (entries.length > 4096) return { scanLimit: true };
            for (const entry of entries) {
                const pos = entry.indexOf("=");
                if (pos <= marker.length || !entry.startsWith(marker)) continue;
                const name = entry.slice(marker.length, pos);
                const k = "cookie/" + name;
                if (/^[a-zA-Z0-9_.-]{1,100}$/.test(name) && matchesPrefix(k)) {
                    if (seen.has(k)) return null;
                    seen.add(k);
                    names.add(k);
                }
            }
        }
        const stores = prefixes.some(p => !p.startsWith("cookie/")) ? (combined ? ["local", "session"] : [area]) : [];
        for (const scope of stores) {
            const storage = scope === "session" ? window.sessionStorage : window.localStorage;
            const count = storage.length;
            if (!Number.isSafeInteger(count) || count < 0 || count > 4096) return { scanLimit: true };
            for (let i = 0; i < count; i++) {
                const k = storage.key(i);
                if (typeof k === "string" && matchesPrefix(k) && /^[a-zA-Z0-9_.:-]{1,100}$/.test(k)) names.add(k);
            }
        }
        if (clear && names.size > 32) return { scanLimit: true };
        if (deadline !== null && Date.now() >= deadline) return null;
        const keys = [...names].sort().slice(offset, offset + limit);
        const page = pageInfo(keys.length, offset + keys.length < names.size);
        if (combined) {
            // Page the union so a key present in both stores never straddles pages.
            return exportState(keys, { prefix, ...page });
        }
        if (operation === "list") return { ok: true, result: { area, prefix, keys, ...page } };
        if (keys.length) {
            const reply = operate({ area, operation, keys, confirm: input.confirm });
            if (!reply?.ok) return null;
            return { ok: true, result: { ...reply.result, prefix, ...page } };
        }
        const empty = clear ? { operation, count: 0 } : { values: {}, missing: [] };
        return { ok: true, result: { area, prefix, ...empty, ...page } };
    }
    if (area !== "state") return operate(input);

    // All areas run in one isolated-world injection, after every input has
    // been checked. Never treat a missing entry as authority to delete.
    if (operation === "export") {
        const keys = input.keys;
        if (!Array.isArray(keys) || keys.length < 1 || keys.length > 32 || new Set(keys).size !== keys.length ||
            !keys.every(k => validName(k, false) || validName(k, true))) return null;
        return exportState(keys);
    }
    function exportState(keys, page = {}) {
        const state = { origin }, missing = {};
        if (input.cookiePath !== undefined) state.cookiePath = path;
        for (const scope of areas) {
            const selected = keys.filter(k => validName(k, scope === "cookie"));
            const result = selected.length ? operate({ area: scope, operation, keys: selected })?.result : { values: {}, missing: [] };
            if (!result) return null;
            state[scope] = result.values;
            missing[scope] = result.missing;
        }
        return { ok: true, result: { area, operation, state, missing, ...page } };
    }
    const state = input.state;
    if (!["import", "verify"].includes(operation) || !state || state.origin !== origin ||
        Object.keys(state).length !== 4) return null;
    const distinct = new Set();
    const checks = [];
    for (const scope of areas) {
        const values = state[scope];
        const cookie = scope === "cookie";
        if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length > 32) return null;
        for (const [name, expected] of Object.entries(values)) {
            if (!validName(name, cookie) || !fits(expected, cookie ? 1024 : 8192)) return null;
            if (cookie) encodeURIComponent(expected);
            distinct.add(name);
            checks.push({ scope, name, expected });
        }
    }
    if (!distinct.size || distinct.size > 32) return null;
    // Read all requested keys in one pass per area. In particular, snapshot
    // document.cookie once per pass, independent of how many cookies match.
    function differences() {
        const result = [];
        for (const scope of areas) {
            const entries = checks.filter(entry => entry.scope === scope);
            if (!entries.length) continue;
            const read = operate({ area: scope, operation: "get", keys: entries.map(e => e.name) });
            if (!read?.ok) return null;
            for (const entry of entries) {
                if (read.result.values[entry.name] !== entry.expected) result.push(entry);
            }
        }
        return result;
    }
    const mismatches = differences();
    if (!mismatches) return null;
    if (operation === "verify") {
        return { ok: true, result: { area, operation, count: checks.length, matched: !mismatches.length,
            mismatches: mismatches.map(({ scope, name }) => ({ area: scope, key: name })) } };
    }
    for (const scope of areas) {
        const pending = mismatches.filter(entry => entry.scope === scope);
        if (!pending.length) continue;
        const values = Object.fromEntries(pending.map(entry => [entry.name, entry.expected]));
        if (!operate({ area: scope, operation: "import", values })?.ok) return null;
    }
    // A later cookie write can evict an earlier one. Check unchanged entries too.
    const verified = !mismatches.length || differences()?.length === 0;
    return { ok: verified, result: { area, operation, count: checks.length, changed: mismatches.length } };

    function operate(input) {
        const { key, area, operation, value } = input;
        const cookie = area === "cookie";
        if (cookie ? !origin.startsWith("https://") : !["session", "local"].includes(area)) return null;
        const single = key !== undefined;
        const max = cookie ? 1024 : 8192;
        const values = input.values;
        const keys = single ? [key] : operation === "import" && values ? Object.keys(values) : input.keys;
        const valid = cookie ? /^cookie\/[a-zA-Z0-9_.-]{1,100}$/ : /^[a-zA-Z0-9_.:-]{1,100}$/;
        if (!Array.isArray(keys) || !keys.length || keys.length > 32 || new Set(keys).size !== keys.length ||
            !keys.every((k) => typeof k === "string" && valid.test(k))) return null;
        if (input.maxAge !== undefined && (!cookie || !["set","import"].includes(operation) ||
            !Number.isInteger(input.maxAge) || input.maxAge < 1 || input.maxAge > 86400)) return null;
        const storage = cookie ? null : area === "session" ? window.sessionStorage : window.localStorage;
        const prefix = (k) => marker + k.slice(7) + "=";
        // A document can expose the same name at several paths. Check every
        // requested name before a mutation and take a fresh snapshot afterward.
        function snapshot() {
            const raw = document.cookie;
            if (raw.length > 1048576) return null;
            const entries = raw.split(/;\s*/, 4097);
            if (entries.length > 4096) return null;
            const wanted = new Set(keys.map(prefix));
            const result = new Map();
            for (const entry of entries) {
                const name = entry.slice(0, entry.indexOf("=") + 1);
                if (!wanted.has(name)) continue;
                if (result.has(name)) return null;
                try { result.set(name, decodeURIComponent(entry.slice(name.length))); }
                catch { return null; }
            }
            return result;
        }
        let cookies = cookie ? snapshot() : null;
        if (cookie && !cookies) return null;
        const read = (k) => cookie ? cookies.get(prefix(k)) ?? null : storage.getItem(k);
        if (operation === "get" || (!single && ["list", "export"].includes(operation))) {
            const found = Object.create(null);
            const missing = [];
            for (const k of keys) {
                const item = read(k);
                if (item === null) missing.push(k);
                else if (operation === "list") found[k] = true;
                else if (fits(item, max)) found[k] = item;
                else return null;
            }
            if (operation === "list") return { ok: true, result: { area, keys: Object.keys(found) } };
            return { ok: true, result: single ? { area, key, value: found[key] ?? null } : { area, values: found, missing } };
        }
        const removing = single ? operation === "remove" : operation === "clear" && input.confirm === true;
        const next = (k) => removing ? null : single ? value : values[k];
        if (!removing && (single ? operation !== "set" : operation !== "import" || !values || Array.isArray(values))) return null;
        if (!removing && !keys.every((k) => fits(next(k), max))) return null;
        // Encode every value before the first write, including checking for malformed Unicode.
        const lifetime = input.expiresAt !== undefined ? "; Expires=" + new Date(input.expiresAt * 1000).toUTCString()
            : input.maxAge ? "; Max-Age=" + input.maxAge : "";
        const writes = cookie ? keys.map((k) => prefix(k) +
            (removing ? "; Max-Age=0" : encodeURIComponent(next(k)) + lifetime) +
            "; Path=" + path + "; Secure; SameSite=" + (input.sameSite ?? "Strict")) : [];
        for (const [i, k] of keys.entries()) {
            if (deadline !== null && Date.now() >= deadline) return null;
            if (cookie) {
                if (input.expiresAt !== undefined && input.expiresAt * 1000 <= Date.now()) return null;
                document.cookie = writes[i];
            }
            else if (removing) storage.removeItem(k);
            else storage.setItem(k, next(k));
        }
        if (cookie && !(cookies = snapshot())) return null;
        return { ok: keys.every((k) => read(k) === next(k)),
            result: single ? { area, key, operation } : { area, operation, count: keys.length } };
    }
}

async function downloadFromPage(origin, { path }) {
    if (window.origin !== origin || location.origin !== origin) return { denied: true };
    const url = new URL(path, origin);
    if (url.origin !== origin || url.username || url.password || url.hash || !path.startsWith("/") || path.startsWith("//")) {
        return { denied: true };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 18000);
    try {
        const response = await fetch(url.href, {
            method: "GET", mode: "same-origin", credentials: "same-origin",
            redirect: "error", cache: "no-store", signal: controller.signal,
        });
        const max = 4194304;
        if (response.status !== 200 || response.redirected || !response.body ||
            (response.url && new URL(response.url).origin !== origin)) return null;
        const declared = response.headers.get("Content-Length");
        if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > max)) return null;
        const reader = response.body.getReader();
        const data = new Uint8Array(max);
        let bytes = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value.byteLength > max - bytes) return null;
            data.set(value, bytes);
            bytes += value.byteLength;
        }
        if (declared !== null && !response.headers.get("Content-Encoding") && bytes !== Number(declared)) return null;
        let binary = "";
        for (let i = 0; i < bytes; i += 8192) binary += String.fromCharCode(...data.subarray(i, Math.min(bytes, i + 8192)));
        return { ok: true, result: { bytes, base64: btoa(binary) } };
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}

// MAIN-world fixtures are intentionally observable by the test site. Only
// one can be active per top document. Leave later site changes untouched.
function configureTestPage(origin, input, deadline = null) {
    if (deadline !== null && Date.now() >= deadline) return null;
    if (location.origin !== origin || window.origin !== origin) return { denied: true };
    const slot = Symbol.for("MCPSafari.testFixture.v1");
    const old = window[slot];
    if (old && Date.now() >= old.expires) old.restore();
    const op = input.operation;
    if (op === "status") return window[slot]?.report() ?? { ok: true };
    if (op === "reset") {
        window[slot]?.restore();
        return { ok: !window[slot] };
    }
    if (window[slot]) return null;
    const lifetime = input.seconds ?? 60;
    if (!Number.isInteger(lifetime) || lifetime < 1 || lifetime > 300) return null;
    const expires = Date.now() + 1000 * lifetime;
    let hits = 0;
    let timer;
    const patches = [];
    const watches = new Map();

    // Compare descriptors, never read through a getter installed by the page.
    function patch(target, key, descriptor) {
        const previous = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, { ...descriptor, configurable: true });
        patches.push({ target, key, previous, descriptor });
    }
    function unchanged({ target, key, descriptor }) {
        const current = Object.getOwnPropertyDescriptor(target, key);
        return current && ("get" in descriptor ? current.get === descriptor.get : current.value === descriptor.value);
    }
    function removePatches() {
        clearTimeout(timer);
        for (const watch of watches.values()) clearTimeout(watch);
        watches.clear();
        for (const item of patches.slice().reverse()) {
            if (!unchanged(item)) continue;
            if (item.previous) Object.defineProperty(item.target, item.key, item.previous);
            else if (!Reflect.deleteProperty(item.target, item.key)) throw new Error("Fixture cleanup failed.");
        }
    }
    function restore() {
        if (window[slot]?.restore !== restore) return;
        removePatches();
        delete window[slot];
    }
    function active() {
        if (Date.now() >= expires) restore();
        return window[slot]?.restore === restore;
    }
    const routeHits = [];
    let blocked = 0;
    const report = () => ({ ok: active() && patches.every(unchanged), operation: op, expires, hits,
        ...(op === "mock" ? { routeHits: routeHits.slice(), blocked } : {}) });

    function installLocation() {
        const { latitude, longitude, accuracy = 10 } = input;
        if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 && accuracy >= 0 && accuracy <= 100000)) {
            throw new Error("Invalid position.");
        }
        const geo = navigator.geolocation;
        const get = geo.getCurrentPosition;
        if (typeof get !== "function") throw new Error("Geolocation unavailable.");
        const position = () => ({ timestamp: Date.now(), coords: { latitude, longitude, accuracy,
            altitude: null, altitudeAccuracy: null, heading: null, speed: null } });
        patch(geo, "getCurrentPosition", { writable: true, value: function (callback, ...rest) {
            if (!active()) return get.call(this, callback, ...rest);
            hits++;
            setTimeout(() => callback(position()), 0);
        } });
        const watch = geo.watchPosition;
        const clear = geo.clearWatch;
        if (typeof watch !== "function" || typeof clear !== "function") return;
        let next = -1;
        patch(geo, "watchPosition", { writable: true, value: function (callback, ...rest) {
            if (!active()) return watch.call(this, callback, ...rest);
            const id = next--;
            hits++;
            const pending = setTimeout(() => {
                if (watches.delete(id) && active()) callback(position());
            }, 0);
            watches.set(id, pending);
            return id;
        } });
        patch(geo, "clearWatch", { writable: true, value: function (id) {
            if (id >= 0 || !active()) return clear.call(this, id);
            clearTimeout(watches.get(id));
            watches.delete(id);
        } });
    }

    function installDevice() {
        // Synthetic JS identity for layout tests only. Requests and browser
        // engine remain the installed Safari. Never change Navigator.prototype.
        const mobile = input.device !== "desktop";
        const phone = input.device === "phone" || input.device.startsWith("iphone-");
        const android = input.device === "pixel-7" || input.device === "galaxy-s24";
        const platform = phone ? "iPhone" : android ? "Linux armv8l" : "MacIntel";
        const model = input.device === "pixel-7" ? "Pixel 7" : "SM-S921B";
        const system = phone ? "iPhone; CPU iPhone OS 18_7 like Mac OS X" : "Macintosh; Intel Mac OS X 10_15_7";
        const ua = input.userAgent ?? (android
            ? "Mozilla/5.0 (Linux; Android 14; " + model + ") AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"
            : "Mozilla/5.0 (" + system + ") AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 " +
                (phone ? "Mobile/15E148 Safari/604.1" : "Safari/605.1.15"));
        for (const [key, value] of Object.entries({ platform, maxTouchPoints: mobile ? 5 : 0, userAgent: ua })) {
            const previous = navigator[key];
            patch(navigator, key, { get: () => active() ? value : previous });
        }
    }

    function installNetwork() {
        if (!["offline", "mock", "delay"].includes(op)) throw new Error("Invalid operation.");
        const rules = (input.routes ?? [input]).map((spec, index) => {
            const url = new URL(spec.path, origin);
            if (url.origin !== origin || url.username || url.password || url.hash) throw new Error("Invalid route.");
            routeHits.push(0);
            return { url, index, kind: spec.pathMatch ?? "exact", method: spec.method ?? "GET",
                status: spec.status ?? 200, type: spec.contentType ?? "application/json", body: spec.body ?? null,
                parts: spec.pathMatch === "template" ? url.pathname.split("/") : null };
        });
        const safe = method => ["GET", "HEAD", "OPTIONS"].includes(method);
        const guardWrites = op === "mock" && rules.some(rule => !safe(rule.method));
        function refuse() {
            blocked++;
            throw new TypeError("Blocked by QA mock. Check method, route and fixture lifetime.");
        }
        function match(method, url) {
            const live = active();
            // Browser requests omit fragments. Compare normalized URL components.
            url.hash = "";
            if (live && url.origin === origin && !url.username && !url.password) {
                const matched = rules.find(rule => {
                    if (rule.method !== method) return false;
                    if (rule.kind === "exact") return url.href === rule.url.href;
                    if (rule.kind === "prefix") return url.pathname.startsWith(rule.url.pathname);
                    if (!rule.parts || url.pathname.length > 2048) return false;
                    const parts = url.pathname.split("/");
                    return rule.parts.length === parts.length && rule.parts.every((part, i) =>
                        part.startsWith(":") ? /^[A-Za-z0-9._~-]+$/.test(parts[i]) : part === parts[i]);
                });
                if (matched) return matched;
            }
            // Refuse misses, even on a retained wrapper after the fixture
            // expires. Never retry a mocked write against a real endpoint.
            if (guardWrites && !safe(method)) refuse();
            return null;
        }
        const [latency, kbps] = ({ "slow-3g": [2000, 50], "fast-3g": [560, 150], "4g": [170, 400] })[input.profile]
            ?? [input.delayMs, 0];
        const speed = input.downloadKbps ?? kbps;
        const pause = (ms, signal) => new Promise((resolve, reject) => {
            signal?.throwIfAborted();
            function abort() { clearTimeout(id); reject(signal.reason); }
            const id = setTimeout(() => {
                signal?.removeEventListener("abort", abort);
                resolve(undefined);
            }, ms);
            signal?.addEventListener("abort", abort, { once: true });
        });
        const original = window.fetch;
        if (typeof original !== "function") throw new Error("Fetch unavailable.");
        patch(window, "fetch", { writable: true, value: async function (resource, options) {
            const req = resource instanceof Request ? resource : null;
            const method = String(options?.method ?? req?.method ?? "GET").toUpperCase();
            const url = new URL(req ? req.url : resource, document.baseURI);
            const rule = match(method, url);
            if (!rule) {
                if (!guardWrites) return original.call(this, resource, options);
                // A mutable RequestInit getter could change a read to a
                // write between classification and native dispatch.
                const request = new Request(req ?? url.href, options);
                if (!safe(request.method.toUpperCase())) refuse();
                return original.call(this, request);
            }
            const signal = options?.signal ?? req?.signal;
            signal?.throwIfAborted();
            hits++;
            routeHits[rule.index]++;
            if (op === "offline") throw new TypeError("Offline test fixture");
            if (op === "mock") {
                await Promise.resolve();
                signal?.throwIfAborted();
                if (!active()) refuse();
                const response = new Response(rule.body, {
                    status: rule.status, headers: { "Content-Type": rule.type },
                });
                Object.defineProperty(response, "url", { value: url.href, configurable: true });
                return response;
            }
            // Resolve now so changing a base tag or mutable options
            // during the pause cannot change the target or method.
            const resolved = new Request(req ?? url.href, options);
            await pause(latency, signal);
            signal?.throwIfAborted();
            const result = await original.call(this, resolved);
            if (speed && result?.url && new URL(result.url).origin === origin) {
                const bytes = Number(result.headers.get("Content-Length"));
                if (Number.isSafeInteger(bytes) && bytes > 0) await pause(Math.min(5000, bytes * 8 / speed), signal);
            }
            return result;
        } });

        // Matching requests never reach native send. Keep state on each
        // instance, and check its identity after every reentrant event.
        const XHR = window.XMLHttpRequest;
        if (op !== "mock") return;
        if (typeof XHR !== "function") {
            if (guardWrites) throw new Error("XHR unavailable.");
            return;
        }
        class FixtureXHR extends XHR {
            #route = null;
            #invalid = false;
            open(method, url, ...args) {
                this.#invalid = true;
                this.#route = null;
                const verb = String(method);
                const absolute = new URL(url, document.baseURI);
                const rule = match(verb.toUpperCase(), absolute);
                const async = args[0] === undefined || Boolean(args[0]);
                if (rule && !async) refuse();
                if (rule) this.#route = { rule, url: absolute.href, sent: false, state: 1, response: null, failed: false };
                this.#invalid = false;
                try { super.open.apply(this, [verb, absolute.href, ...args]); }
                catch (error) { this.#invalid = true; throw error; }
            }
            send(body) {
                const route = this.#route;
                if (this.#invalid || route?.sent) throw new DOMException("Request unavailable", "InvalidStateError");
                if (!route) return super.send(body);
                if (!active()) refuse();
                route.sent = true;
                hits++;
                routeHits[route.rule.index]++;
                if (!this.#emit(route, "loadstart")) return;
                setTimeout(() => {
                    if (!this.#current(route)) return;
                    const { body, type } = route.rule;
                    const text = body ?? "";
                    const bytes = new TextEncoder().encode(text);
                    let response;
                    switch (this.responseType || "text") {
                        case "text": response = text; break;
                        case "json":
                            try { response = JSON.parse(text); } catch { response = null; }
                            break;
                        case "blob": response = new Blob([bytes], { type }); break;
                        case "arraybuffer": response = bytes.buffer; break;
                        default: return this.#fail(route, "error");
                    }
                    if (!this.#transition(route, 2)) return;
                    if (bytes.length) {
                        if (!this.#transition(route, 3) || !this.#emit(route, "progress", bytes.length)) return;
                    }
                    route.response = response;
                    if (this.#transition(route, 4) && this.#emit(route, "load", bytes.length)) {
                        this.#emit(route, "loadend", bytes.length);
                    }
                }, 0);
            }
            #current(route) {
                if (this.#route !== route || route.failed) return false;
                if (active()) return true;
                this.abort();
                return false;
            }
            #transition(route, state) {
                route.state = state;
                this.dispatchEvent(new Event("readystatechange"));
                return this.#route === route && route.state === state && (state === 4 || this.#current(route));
            }
            #emit(route, name, bytes = 0) {
                const progress = { loaded: bytes, total: bytes, lengthComputable: bytes > 0 };
                this.dispatchEvent(typeof ProgressEvent === "function" ? new ProgressEvent(name, progress) : new Event(name));
                return route.state === 4 ? this.#route === route : this.#current(route);
            }
            #fail(route, event) {
                route.failed = true;
                route.response = null;
                if (this.#transition(route, 4) && this.#emit(route, event)) this.#emit(route, "loadend");
            }
            abort() {
                const route = this.#route;
                if (!route) return super.abort();
                if (route.sent && route.state > 0 && route.state < 4) this.#fail(route, "abort");
                route.failed = true;
                route.sent = true;
                route.state = 0;
                route.response = null;
            }
            get readyState() { return this.#route ? this.#route.state : super.readyState; }
            get status() {
                const route = this.#route;
                if (!route) return super.status;
                return route.state >= 2 && !route.failed ? route.rule.status : 0;
            }
            get response() {
                if (!this.#route) return super.response;
                if (!this.responseType || this.responseType === "text") return this.responseText;
                return this.#route.response;
            }
            get responseURL() {
                if (!this.#route) return super.responseURL;
                return this.status ? this.#route.url : "";
            }
            get responseText() {
                if (!this.#route) return super.responseText;
                if (this.responseType && this.responseType !== "text") throw new DOMException("Not text", "InvalidStateError");
                return this.status && this.readyState >= 3 ? this.#route.rule.body ?? "" : "";
            }
            getResponseHeader(name) {
                if (!this.#route) return super.getResponseHeader(name);
                return this.status && String(name).toLowerCase() === "content-type" ? this.#route.rule.type : null;
            }
            getAllResponseHeaders() {
                if (!this.#route) return super.getAllResponseHeaders();
                return this.status ? "content-type: " + this.#route.rule.type + "\r\n" : "";
            }
        }
        patch(window, "XMLHttpRequest", { value: FixtureXHR, writable: true });
    }

    try {
        if (op === "location") installLocation();
        else if (op === "device") installDevice();
        else installNetwork();
        window[slot] = { report, restore, expires };
        timer = setTimeout(restore, 1000 * lifetime);
        return report();
    } catch {
        removePatches();
        if (window[slot]?.restore === restore) delete window[slot];
        return null;
    }
}
