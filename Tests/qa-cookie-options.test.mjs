import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { extensionSource } from "./helpers/extension-sources.mjs";

const origin = "https://qa.example";
const key = "cookie/theme";
const scoped = { area: "cookieOptions", key, cookiePath: "/cart" };
const set = { ...scoped, operation: "set", value: "light; 🌞" };
const root = "__Host-MCPSafari-theme";
const named = "__Secure-MCPSafari-%2Fcart$theme";

function setup(extra = "") {
    const jar = new Map([["unrelated", "hidden"], [root, "dark"]]);
    const writes = [];
    const document = {
        get cookie() { return Array.from(jar, ([k, v]) => k + "=" + v).join("; ") + extra; },
        set cookie(line) {
            writes.push(line);
            const [name, value] = line.split(";")[0].split("=");
            if (line.includes("; Max-Age=0;")) jar.delete(name);
            else jar.set(name, value);
        },
    };
    const location = { origin, pathname: "/cart/edit" };
    const ctx = vm.createContext({ window: { origin }, location, document, TextEncoder, URL });
    vm.runInContext(extensionSource("background-developer.js"), ctx);
    const run = vm.runInNewContext("(" + ctx.testStorage.toString() + ")", {
        window: { origin }, location, document, TextEncoder,
    });
    return { jar, writes, location, run: args => run(origin, args),
        valid: (args, base = origin) => ctx.developerInputAllowed("site_storage", args, base) };
}

test("scoped writes, reads and removal are independent of root and unrelated cookies", () => {
    const { writes, run, valid, jar } = setup();
    const args = { ...set, maxAge: 180, sameSite: "Lax" };
    assert.equal(valid(args), true);
    assert.deepEqual({ ...run(args).result }, { area: "cookie", operation: "set", key });
    assert.equal(writes[0], named + "=" + encodeURIComponent(set.value) + "; Max-Age=180; Path=/cart; Secure; SameSite=Lax");
    assert.equal(run({ ...scoped, operation: "get" }).result.value, set.value);
    assert.equal(run({ ...scoped, cookiePath: "/cart/", operation: "get" }).result.value, null);
    assert.deepEqual({ ...run({ area: "cookie", keys: [key], operation: "export" }).result.values }, { [key]: "dark" });
    assert.equal(run({ ...scoped, operation: "remove" }).ok, true);
    assert.equal(writes[1], named + "=; Max-Age=0; Path=/cart; Secure; SameSite=Strict");
    assert.deepEqual([...jar], [["unrelated", "hidden"], [root, "dark"]]);
});

test("explicit expiry alone uses root namespace and absolute UTC time", () => {
    const { run, valid, writes } = setup();
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    const request = { area: "cookieOptions", operation: "set", key, value: "ok", expiresAt };
    assert.equal(valid(request), true);
    assert.equal(run(request).ok, true);
    assert.equal(writes[0], root + "=ok; Expires=" + new Date(expiresAt * 1000).toUTCString() + "; Path=/; Secure; SameSite=Strict");
});

test("reject malformed, mixed, legacy and out-of-path requests before writing", () => {
    const { run, valid, writes, location } = setup();
    assert.equal(valid(set, "http://qa.example"), false);
    const now = Math.floor(Date.now() / 1000);
    for (const patch of [
        ...["", "cart", "//", "/../x", "/cart/.", "/%2f", "/cart?x", "/cart; Domain=example",
            "/cart\n", "/" + "a".repeat(256), null, 1].map(cookiePath => ({ cookiePath })),
        { area: "cookie" }, { key: "other" }, { value: "\ud800" }, { operation: "list" }, { keys: [key] },
        { fixtureOrigin: origin }, { domain: "example" }, { expiresAt: now }, { expiresAt: now + 90000 },
        { expiresAt: now + 3.5 }, { expiresAt: now + 120, maxAge: 60 }, { operation: "get", expiresAt: now + 120 },
    ]) {
        assert.equal(valid({ ...set, ...patch }), false);
        assert.equal(run({ ...set, ...patch }), null);
    }
    location.pathname = "/cartoon";
    assert.equal(run(set), null);
    location.pathname = "/cart";
    assert.equal(run({ ...set, cookiePath: "/cart/" }), null);
    assert.equal(writes.length, 0);
});

test("ambiguous or malformed visible target values fail before reads and writes", () => {
    const prefix = setup("; __Host-MCPSafari-demo-a=1; __Host-MCPSafari-demo-a=2");
    assert.equal(prefix.run({ area: "cookie", operation: "list", prefix: "cookie/demo-" }), null);
    for (const extra of ["; " + named + "=a; " + named + "=b", "; " + named + "=%ZZ"]) {
        const { run, writes } = setup(extra + "; " + root + "=ambiguous");
        assert.equal(run({ ...scoped, operation: "get" }), null);
        assert.equal(run(set), null);
        assert.equal(run({ ...scoped, operation: "remove" }), null);
        assert.equal(run({ area: "cookie", keys: [key], operation: "clear", confirm: true }), null);
        assert.equal(writes.length, 0);
    }
});

test("path-scoped batch import and export preserve root cookies and check all values before writing", () => {
    const { run, valid, writes, jar } = setup();
    const values = { [key]: "light", "cookie/cart": "wide / 1" };
    const request = { area: "cookieOptions", cookiePath: "/cart", operation: "import", values, maxAge: 60, sameSite: "Lax" };
    for (const bad of [{ ...request, values: { ...values, bad: "test" } },
        { ...request, values: { ...values, "cookie/long": "é".repeat(513) } }, { ...request, key },
        { ...request, expiresAt: Math.floor(Date.now() / 1000) + 5 }]) {
        assert.equal(valid(bad), false);
        assert.equal(run(bad), null);
    }
    assert.equal(writes.length, 0);
    assert.equal(valid(request), true);
    assert.equal(run(request).result.count, 2);
    assert.equal(writes.length, 2);
    assert.ok(writes.every(w => w.endsWith("; Max-Age=60; Path=/cart; Secure; SameSite=Lax")));
    assert.equal(jar.get(root), "dark");
    assert.equal(jar.get("unrelated"), "hidden");
    const read = { area: "cookieOptions", cookiePath: "/cart", operation: "export", keys: Object.keys(values) };
    assert.equal(valid(read), true);
    assert.deepEqual({ ...run(read).result.values }, values);
});

test("approved cookie pages union exact and namespace grants without touching Web Storage", () => {
    const { run, valid, jar } = setup();
    jar.set("__Host-MCPSafari-demo-one", "visible");
    jar.set("__Host-MCPSafari-more", "excluded");
    const request = { area: "approvedPage", store: "cookie", operation: "get", keys: [key, "cookie/demo-one"],
        prefixes: ["cookie/demo-"], limit: 2, offset: 0 };
    assert.equal(valid(request), true);
    const result = run(request).result;
    assert.deepEqual({ ...result.values }, { [key]: "dark", "cookie/demo-one": "visible" });
    assert.equal(result.nextOffset, null);
    for (const bad of [{ keys: ["unrelated"] }, { prefixes: ["cookie/"] }, { operation: "clear" }, { limit: 33 },
        { offset: -1 }, { values: {} }, { store: "local" }, { keys: [], prefixes: [] }]) {
        assert.equal(valid({ ...request, ...bad }), false);
        assert.equal(run({ ...request, ...bad }), null);
    }
});

test("path-bound grant pages and mixed state never substitute root cookies", () => {
    const { run, valid, jar, location, writes } = setup();
    jar.set(named, "compact");
    jar.set("__Secure-MCPSafari-%2Fcart$demo-one", "one");
    jar.set("__Host-MCPSafari-demo-two", "root");
    const page = { area:"approvedPage", store:"cookie", operation:"get", keys:[key],
        prefixes:["cookie/demo-"], limit:32, offset:0, cookiePath:"/cart" };
    assert.equal(valid(page), true);
    assert.deepEqual({ ...run(page).result.values }, { [key]:"compact", "cookie/demo-one":"one" });
    const snapshot = { ...page, operation:"export", store:"state" };
    const { cookiePath, ...state } = run(snapshot).result.state;
    assert.equal(cookiePath, "/cart");
    assert.deepEqual({ ...state.cookie }, { [key]:"compact", "cookie/demo-one":"one" });
    const restore = { area:"scopedState", cookiePath, state, operation:"import" };
    jar.delete(named);
    assert.equal(valid(restore), true);
    for (const patch of [{ cookiePath:undefined }, { cookiePath:"/../x" }, { area:"state" }, { maxAge:1 }]) {
        assert.equal(valid({ ...restore, ...patch }), false);
        assert.equal(run({ ...restore, ...patch }), null);
    }
    location.pathname = "/cartoon";
    assert.equal(run(restore), null);
    assert.equal(run(page), null);
    assert.equal(writes.length, 0);
    location.pathname = "/cart";
    assert.equal(run(restore).result.changed, 1);
    assert.equal(run({ ...restore, operation:"verify" }).result.matched, true);
    assert.equal(writes.length, 1);
    assert.equal(jar.get(root), "dark");
    assert.equal(jar.get(named), "compact");
    assert.ok(writes[0].includes("; Path=/cart;"));
});
