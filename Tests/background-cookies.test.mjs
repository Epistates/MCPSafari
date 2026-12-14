import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import { backgroundScriptSource } from "./helpers/extension-sources.mjs";

const source = backgroundScriptSource();

// The cookie stores as Safari reported them in a second profile: the default
// one, which `getAll` reads without a `storeId`, holds no tab and no cookie, and
// the profile's own holds its tabs. `getAll({domain})` answers the way the
// WebExtension API documents it, the domain or a subdomain of it, and `remove`
// takes a cookie by the URL it would be sent to and its name.
const PROFILE_STORE = "persistent-3";
const DEFAULT_STORE = { id: "persistent-1", incognito: false, tabIds: [] };

function loadBackground({ cookies = [], granted = [], getAll, remove, set, stores, tabs = [{ id: 5 }], deadlinesExpire = false } = {}) {
    const store = cookies.map((cookie) => ({ path: "/", secure: false, httpOnly: false, storeId: PROFILE_STORE, ...cookie }));
    const removals = [];
    const expirations = [];
    const queries = [];
    const browser = {
        alarms: { create() {}, onAlarm: { addListener() {} } },
        cookies: {
            getAllCookieStores: async () => stores || [DEFAULT_STORE, { id: PROFILE_STORE, incognito: false, tabIds: [5] }],
            getAll: getAll || (async ({ domain, storeId = DEFAULT_STORE.id }) => {
                queries.push({ domain, storeId });
                return store.filter((cookie) => {
                    const host = cookie.domain.replace(/^\./, "");
                    return cookie.storeId === storeId && (host === domain || host.endsWith(`.${domain}`));
                });
            }),
            set: async (details) => {
                expirations.push(details);
                if (set) return set(details);
                const host = new URL(details.url).hostname;
                const index = store.findIndex((cookie) => cookie.storeId === details.storeId
                    && cookie.name === details.name && cookie.path === details.path
                    && cookie.domain === (details.domain ? "." + details.domain : host));
                if (index >= 0) store.splice(index, 1);
                return null;
            },
            remove: async (details) => {
                removals.push(details);
                if (remove) return remove(details);
                const url = new URL(details.url);
                const index = store.findIndex((cookie) => cookie.name === details.name
                    && cookie.storeId === details.storeId
                    && cookie.domain.replace(/^\./, "") === url.hostname
                    && cookie.path === url.pathname
                    && (url.protocol === "https:" || !cookie.secure));
                if (index < 0) return null;
                store.splice(index, 1);
                return { url: details.url, name: details.name, storeId: details.storeId };
            },
        },
        runtime: {
            getManifest: () => ({ version: "9.9.9" }),
            onMessage: { addListener() {} },
            sendNativeMessage: async () => ({ tokens: {} }),
        },
        scripting: { executeScript: async () => [{ result: true }] },
        storage: {
            local: { get: async () => ({}), set() {} },
            session: { get: async () => ({}), set() {}, remove: async () => {} },
        },
        tabs: {
            get: async () => { throw new Error("clear_cookies must not look up a tab"); },
            query: async () => tabs,
            onUpdated: { addListener() {}, removeListener() {} },
            onRemoved: { addListener() {} },
        },
        webNavigation: { getAllFrames: async () => [] },
        windows: {},
    };

    const context = vm.createContext({
        browser,
        clearTimeout() {},
        console: { error() {}, log() {}, warn() {} },
        Date,
        Error,
        Promise,
        URL,
        setTimeout: (callback, ms) => { if (deadlinesExpire || (ms || 0) <= 400) queueMicrotask(callback); return 0; },
        WebSocket: class { send() {} },
    });
    vm.runInContext(source, context);
    for (const origin of granted) vm.runInContext(`grantedOrigins.add(${JSON.stringify(origin)})`, context);

    return {
        store,
        removals,
        expirations,
        queries,
        block: (host) => vm.runInContext(`installBlocks([${JSON.stringify(host)}])`, context),
        request: async (params) => {
            // Only expire the cookie API deadline, after preference restoration.
            await vm.runInContext("siteRulesReady", context);
            return vm.runInContext(
                `handleRequest(${JSON.stringify({ id: "r1", action: "clear_cookies", params })})`,
                context
            );
        },
    };
}

const data = (response) => JSON.parse(response.data);

test("clear_cookies removes the domain's cookies and its subdomains', HttpOnly and Secure included", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [
            { name: "session", domain: "idp.example.com", httpOnly: true, secure: true },
            { name: "remembered", domain: ".idp.example.com", path: "/realms/x" },
            { name: "sub", domain: "login.idp.example.com", secure: true },
            // A parent's cookie and an unrelated site's are not the caller's to remove.
            { name: "parent", domain: ".example.com" },
            { name: "other", domain: "other.example" },
            { name: "lookalike", domain: "notidp.example.com" },
        ],
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, true, response.error);
    assert.deepEqual(data(response), { removed: 3 });
    assert.deepEqual(harness.store.map((cookie) => cookie.name).sort(), ["lookalike", "other", "parent"]);
    assert.equal(response.resolvedTabId, null);
});

// Measured on Safari 26: without a `storeId`, `getAll` read an empty store and
// the profile's cookies were never found.
test("cookies are read from and removed in the store holding the profile's tabs", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [
            { name: "ours", domain: "idp.example.com" },
            { name: "elsewhere", domain: "idp.example.com", storeId: "persistent-9" },
        ],
        stores: [
            DEFAULT_STORE,
            { id: "private", incognito: true, tabIds: [5] },
            { id: "persistent-9", incognito: false, tabIds: [77] },
            { id: PROFILE_STORE, incognito: false, tabIds: [4, 5] },
        ],
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.deepEqual(data(response), { removed: 1 });
    assert.deepEqual(JSON.parse(JSON.stringify(harness.queries)), [{ domain: "idp.example.com", storeId: PROFILE_STORE }]);
    assert.deepEqual(harness.store.map((cookie) => cookie.name), ["elsewhere"]);
});

test("a profile whose tabs no store holds is refused rather than cleared in another store", async () => {
    const harness = loadBackground({ tabs: [{ id: 5 }], stores: [DEFAULT_STORE] });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, false);
    assert.equal(response.errorCode, "no_cookie_store");
    assert.deepEqual(harness.queries, []);
});

// Safari's `getAll` filter is not verified to match the documented one, so the
// match is held here too: a parent's cookie is never removed.
test("cookies outside the domain are left alone even when the store returns them", async () => {
    const all = ["idp.example.com", ".example.com", "other.example"]
        .map((domain, index) => ({ name: `c${index}`, domain, path: "/", secure: false }));
    const harness = loadBackground({ granted: ["https://idp.example.com"], getAll: async () => all });
    harness.store.push(...all);

    const response = await harness.request({ domain: "idp.example.com" });

    assert.deepEqual(data(response), { removed: 1 });
    assert.deepEqual(harness.removals.map((removal) => removal.name), ["c0"]);
});

test("each removal names the cookie by a URL it is sent to, keeping its store and partition", async () => {
    const partitionKey = { topLevelSite: "https://app.example" };
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [
            { name: "s", domain: ".idp.example.com", path: "/auth", secure: true },
            { name: "p", domain: "idp.example.com", partitionKey },
        ],
    });

    await harness.request({ domain: "idp.example.com" });

    assert.deepEqual(JSON.parse(JSON.stringify(harness.removals)), [
        { url: "https://idp.example.com/auth", name: "s", storeId: PROFILE_STORE },
        { url: "http://idp.example.com/", name: "p", storeId: PROFILE_STORE, partitionKey },
    ]);
});

test("a cookie that was already gone is not counted", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        getAll: async () => [{ name: "ghost", domain: "idp.example.com", path: "/", secure: false }],
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.deepEqual(data(response), { removed: 0 });
});

// Safari hands the cookies API nothing for a site it has not granted, which is
// indistinguishable from a site with no cookies. Said rather than hidden.
test("nothing found on a site never reached says access may be missing", async () => {
    const harness = loadBackground();

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, true, response.error);
    const result = data(response);
    assert.equal(result.removed, 0);
    assert.equal(result.access, "not_granted");
    assert.match(result.accessHint, /MCPSafari button/);
});

test("nothing found on a reached site is a plain removed: 0", async () => {
    const harness = loadBackground({ granted: ["https://idp.example.com"] });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.deepEqual(data(response), { removed: 0 });
});

// Safari grants a site with its subdomains, so a reached parent covers the
// domain under it.
test("a site reached at a parent domain covers the domain under it", async () => {
    const harness = loadBackground({ granted: ["https://idp.example.com"] });

    const response = await harness.request({ domain: "login.idp.example.com" });

    assert.deepEqual(data(response), { removed: 0 });
});

// The reverse does not hold: Safari shows a cookie set for `.idp.example.com`
// only with idp.example.com itself granted.
test("a reached subdomain does not vouch for the cookies of the domain above it", async () => {
    const harness = loadBackground({ granted: ["https://login.idp.example.com"] });

    const response = await harness.request({ domain: "idp.example.com" });

    const result = data(response);
    assert.equal(result.removed, 0);
    assert.equal(result.access, "not_granted");
    assert.match(result.accessHint, /MCPSafari button/);
});

// The cookies removed may be a subdomain's, with the domain's own still in place
// and out of sight, which is the account-switch case the tool is for.
test("cookies removed on a domain not reached still say some may be left", async () => {
    const harness = loadBackground({
        granted: ["https://login.idp.example.com"],
        cookies: [{ name: "sub", domain: "login.idp.example.com" }],
    });

    const response = await harness.request({ domain: "idp.example.com" });

    const result = data(response);
    assert.equal(result.removed, 1);
    assert.equal(result.access, "not_granted");
    assert.match(result.accessHint, /left in place/);
});

test("a domain that is not a bare hostname is refused before the store is read", async () => {
    for (const domain of [undefined, "", "com", "https://idp.example.com", "idp.example.com/x", ".example.com", "*.example.com"]) {
        let read = false;
        const harness = loadBackground({ getAll: async () => { read = true; return []; } });

        const response = await harness.request({ domain });

        assert.equal(response.success, false, String(domain));
        assert.equal(response.errorCode, "invalid_input");
        assert.equal(read, false, `${domain} reached the cookie store`);
    }
});

// `co.uk` and `github.io` pass the shape check, so without the list they would
// clear every British site's cookies, or every GitHub Pages site's, that the
// extension can see. `github.io` and `s3.amazonaws.com` are in the list's
// private section.
test("a public suffix is refused before the store is read", async () => {
    for (const domain of ["co.uk", "github.io", "s3.amazonaws.com", "CO.UK"]) {
        let read = false;
        const harness = loadBackground({ getAll: async () => { read = true; return []; } });

        const response = await harness.request({ domain });

        assert.equal(response.success, false, domain);
        assert.equal(response.errorCode, "invalid_input", domain);
        assert.match(response.error, /public suffix/, domain);
        assert.ok(response.error.includes(`such as example.${domain.toLowerCase()}.`), response.error);
        assert.equal(read, false, `${domain} reached the cookie store`);
    }
});

test("a site under a public suffix is cleared, and so is localhost", async () => {
    for (const domain of ["bbc.co.uk", "user.github.io", "localhost"]) {
        const harness = loadBackground({
            cookies: [{ domain, name: "session" }],
            granted: [`https://${domain}/*`],
        });

        const response = await harness.request({ domain });

        assert.equal(response.success, true, `${domain}: ${response.error}`);
        assert.equal(data(response).removed, 1, domain);
    }
});

test("a removal Safari refuses doesn't lose the count of the ones that went", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [{ name: "a", domain: "idp.example.com" }, { name: "b", domain: "idp.example.com" }],
        remove: async (details) => {
            if (details.name === "b") throw new Error("Safari refused");
            return { url: details.url, name: details.name, storeId: details.storeId };
        },
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, true, response.error);
    assert.deepEqual(data(response), { removed: 1, failed: 1 });
});

test("when no removal goes, Safari's reason is the answer", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [{ name: "a", domain: "idp.example.com" }],
        remove: async () => { throw new Error("Safari refused"); },
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, false);
    assert.match(response.error, /Safari refused/);
});

// There's no tab here, so a lookup that runs out of time isn't blamed on a
// permission dialog.
test("a cookie lookup Safari doesn't answer is retryable and removes nothing", async () => {
    const harness = loadBackground({
        granted: ["https://idp.example.com"],
        cookies: [{ name: "a", domain: "idp.example.com" }],
        getAll: () => new Promise(() => {}),
        deadlinesExpire: true,
    });

    const response = await harness.request({ domain: "idp.example.com" });

    assert.equal(response.success, false);
    assert.equal(response.errorCode, "cookies_not_responding");
    assert.equal(response.retryable, true);
    assert.deepEqual(harness.removals, []);
});

const target = { domain: "idp.example.com", name: "session", path: "/login", hostOnly: true, confirm: true };
const granted = ["https://idp.example.com"];
const session = { domain: target.domain, name: target.name, path: target.path, hostOnly: true,
    value: "sensitive-value", secure: true, httpOnly: true };

test("exact expiry preserves related cookies and verifies the selected profile without returning values", async () => {
    for (const hostOnly of [true, false]) {
        const cookie = { ...session, hostOnly, domain: hostOnly ? target.domain : "." + target.domain };
        const harness = loadBackground({ granted, cookies: [
            cookie, { ...cookie, path: "/" }, { ...cookie, name: "Session" },
            { ...cookie, domain: "sub.idp.example.com" }, { ...cookie, domain: ".example.com" },
            { ...cookie, storeId: DEFAULT_STORE.id },
        ] });
        const keep = harness.store.slice(1);
        const response = await harness.request({ target: { ...target, hostOnly } });
        assert.deepEqual(data(response), { exact: true, removed: 1 });
        assert.deepEqual(harness.store, keep);
        assert.deepEqual(JSON.parse(JSON.stringify(harness.expirations)), [{
            url: "https://idp.example.com/login", name: target.name, path: target.path, storeId: PROFILE_STORE,
            ...(hostOnly ? {} : { domain: target.domain }), value: "", expirationDate: 1, secure: true, httpOnly: true,
        }]);
        assert.deepEqual(data(await harness.request({ target })), { exact: true, removed: 0 });
        assert.equal(harness.expirations.length, 1);
        assert.equal(harness.removals.length, 0);
    }
});

test("a malformed or unconfirmed target never becomes a domain clear", async () => {
    const harness = loadBackground({ granted, cookies: [session] });
    for (const params of [
        { domain: target.domain, target }, { domain: target.domain, name: target.name }, { target: null },
        ...[{ name: "" }, { confirm: false }, { confirm: undefined }, { hostOnly: 1 }, { path: "/a/../login" },
            { path: "/login?test" }, { domain: "github.io" }, { extra: 1 }].map((change) => ({ target: { ...target, ...change } })),
    ]) {
        assert.equal((await harness.request(params)).errorCode, "invalid_input");
    }
    assert.equal(harness.queries.length + harness.removals.length + harness.expirations.length, 0);
});

test("exact deletion refuses invisible, mismatched, partitioned or ambiguous scope before writing", async () => {
    for (const options of [
        { granted: [] }, { cookies: [{ ...session, hostOnly: false }] }, { cookies: [session, session] },
        { cookies: [{ ...session, partitionKey: {} }] }, { cookies: [{ ...session, hostOnly: undefined }] },
        { stores: [PROFILE_STORE, "other"].map((id) => ({ id, incognito: false, tabIds: [5] })) },
        { getAll: async () => { throw new Error(session.value); } },
    ]) {
        const harness = loadBackground({ granted, cookies: [session], ...options });
        const response = await harness.request({ target });
        assert.equal(response.errorCode, "cookie_scope_unavailable");
        assert.equal(JSON.stringify(response).includes(session.value), false);
        assert.equal(harness.removals.length + harness.expirations.length, 0);
    }
});

test("rejected or unverified writes never retry or expose Safari's error", async () => {
    for (const set of [async () => null, async () => { throw new Error(session.value); }]) {
        const harness = loadBackground({ granted, cookies: [session], set });
        const response = await harness.request({ target });
        assert.equal(response.errorCode, "outcome_unverified");
        assert.equal(response.retryable, false);
        assert.equal(JSON.stringify(response).includes(session.value), false);
        assert.equal(harness.expirations.length, 1);
        assert.equal(harness.removals.length, 0);
    }
});

const host = { domain: target.domain, confirm: true };

test("confirmed host deletion expires host-only paths and preserves all other scopes", async () => {
    const harness = loadBackground({ granted, cookies: [
        session, { ...session, path: "/" }, { ...session, name: "other", secure: false, httpOnly: false },
        { ...session, domain: ".idp.example.com", hostOnly: false, path: "/child" },
        { ...session, domain: "sub.idp.example.com" },
        { ...session, domain: ".example.com", hostOnly: false },
        { ...session, storeId: DEFAULT_STORE.id },
    ] });
    const keep = harness.store.slice(3);
    const response = await harness.request({ host });
    assert.deepEqual(data(response), { hostOnly: true, removed: 3 });
    assert.deepEqual(harness.store, keep);
    assert.equal(harness.queries.length, 2);
    assert.equal(harness.expirations.length, 3);
    for (const expiration of harness.expirations) {
        assert.equal(expiration.domain, undefined);
        assert.equal(expiration.storeId, PROFILE_STORE);
        assert.equal(expiration.url, "https://idp.example.com" + expiration.path);
        assert.equal(expiration.value, "");
        assert.equal(expiration.expirationDate, 1);
    }
    assert.deepEqual(data(await harness.request({ host })), { hostOnly: true, removed: 0 });
    assert.equal(harness.expirations.length, 3);
    assert.equal(harness.removals.length, 0);
});

test("malformed host scopes cannot reach any cookie API", async () => {
    const harness = loadBackground({ granted, cookies: [session] });
    for (const input of [
        { domain: target.domain, host }, { host, target }, { host: null },
        { host: { domain: target.domain } }, { host: { ...host, confirm: false } },
        { host: { ...host, confirm: "true" } }, { host: { ...host, name: session.name } },
        { host: { ...host, domain: "co.uk" } }, { host: { ...host, domain: "github.io" } },
    ]) {
        assert.equal((await harness.request(input)).errorCode, "invalid_input");
    }
    assert.equal(harness.queries.length + harness.expirations.length + harness.removals.length, 0);
});

test("host scope preflights every cookie before deleting any and limits writes to 32", async () => {
    const cookies = Array.from({ length: 33 }, (_, i) => ({ ...session, path: "/" + i }));
    const valid = loadBackground({ granted, cookies: cookies.slice(0, 32) });
    assert.deepEqual(data(await valid.request({ host })), { hostOnly: true, removed: 32 });
    for (const options of [
        { cookies }, { granted: [] }, { cookies: [session, { ...session, path: "/x/../b" }] },
        { cookies: [session, { ...session, name: "other", partitionKey: {} }] },
        { cookies: [session, { ...session, name: "other", hostOnly: undefined }] },
        { cookies: [session, { ...session, hostOnly: false, domain: "." + host.domain }] },
        { stores: [PROFILE_STORE, "other"].map((id) => ({ id, incognito: false, tabIds: [5] })) },
    ]) {
        const harness = loadBackground({ granted, cookies: [session], ...options });
        const response = await harness.request({ host });
        assert.equal(response.errorCode, "cookie_scope_unavailable");
        assert.equal(JSON.stringify(response).includes(session.value), false);
        assert.equal(harness.expirations.length + harness.removals.length, 0);
    }
});

test("host deletion reports an uncertain outcome on partial failure or failed readback", async () => {
    for (const failAt of [2, 4]) {
        let writes = 0;
        const harness = loadBackground({ granted, cookies: [session, { ...session, path: "/" }, { ...session, name: "third" }],
            set: async () => {
                if (++writes === failAt) throw new Error(session.value);
                return null;
            },
        });
        const response = await harness.request({ host });
        assert.equal(response.errorCode, "outcome_unverified");
        assert.equal(response.retryable, false);
        assert.equal(harness.expirations.length, Math.min(failAt, 3));
        assert.equal(harness.removals.length, 0);
        assert.equal(JSON.stringify(response).includes(session.value), false);
    }
});

test("a site block during host deletion stops all subsequent writes", async () => {
    const harness = loadBackground({
        granted, cookies: [session, { ...session, path: "/" }],
        set: async () => { harness.block(target.domain); return null; },
    });
    const response = await harness.request({ host });
    assert.equal(response.errorCode, "outcome_unverified");
    assert.equal(response.retryable, false);
    assert.equal(harness.expirations.length, 1);
    assert.equal((await harness.request({ host })).errorCode, "policy_denied");
    assert.equal(harness.expirations.length, 1);
});

test("pageRoot limits deletion to script-visible host-only root cookies", async () => {
    const root = { ...session, name: "demo", path: "/", httpOnly: false };
    const harness = loadBackground({ granted, cookies: [
        root, { ...session, path: "/" }, { ...root, path: "/cart" },
        { ...root, name: "shared", hostOnly: false, domain: "." + host.domain },
        { ...root, domain: "sub." + host.domain },
    ] });
    const preserved = harness.store.slice(1);
    for (const pageRoot of [false, "true", null]) {
        assert.equal((await harness.request({ host: { ...host, pageRoot } })).success, false);
    }
    assert.equal(harness.expirations.length, 0);
    const response = await harness.request({ host: { ...host, pageRoot: true } });
    assert.deepEqual(data(response), { pageRoot: true, removed: 1 });
    assert.deepEqual(harness.store, preserved);
    assert.equal(harness.expirations.length, 1);
});
