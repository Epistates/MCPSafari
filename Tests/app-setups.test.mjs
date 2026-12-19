import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const base = new URL("../MCPSafari/MCPSafari/Resources/", import.meta.url);
const source = readFileSync(new URL("Setups.js", base), "utf8");
const html = readFileSync(new URL("Base.lproj/Main.html", base), "utf8");
const build = vm.runInNewContext(source.slice(0, source.indexOf("async function startSetups")) + "configuration", { URL });
const draft = { name: "team_docs", mode: "passive", origins: "https://docs.example" };

test("companion previews exact origins and quotes CLI values without executing the command", () => {
    const input = { ...draft, origins: " https://docs.example\nhttps://qa.example:8443\nhttps://docs.example " };
    const command = "/Users/O'Brien/My Apps/MCPSafari.app/Contents/Helpers/mcp-safari";
    const result = build(input, command, "json");
    const config = JSON.parse(result.text);
    assert.equal(config.command, command);
    assert.deepEqual(config.args, ["--name", "team_docs"]);
    assert.deepEqual(config.env, {
        MCP_SAFARI_MODE: "read-only", MCP_SAFARI_ORIGINS: "https://docs.example,https://qa.example:8443",
        MCP_SAFARI_BACKGROUND_ONLY: "1",
    });
    assert.ok(build(input, command, "cli").text.endsWith("'"+command.replace("'", "'\\''")+"' profile save team_docs"));
    assert.equal(JSON.parse(build({ ...input, mode: "adopted" }, command, "json").text).env.MCP_SAFARI_CONFIRM_ADOPTION, "1");
    assert.equal(JSON.parse(result.value).origins.split("\n").length, 2);
});

test("profile drafts reject invalid modes, credentials, paths and shell input", () => {
    for (const origins of ["", "file:///tmp", "https://u:p@example.com", "https://*.example", "https://x.test/",
        "https://example.com?q=a", "https://url.example:0", "https://x;id", "https://x'$(id)", "https://x,https://*.example"]) {
        assert.throws(() => build({ ...draft, origins }, "mcp-safari", "json"));
    }
    for (const fields of [{ mode: "personal" }, { name: "-foo" }, { name: "foo;id" }, { name: "x".repeat(49) }]) {
        assert.throws(() => build({ ...draft, ...fields }, "mcp-safari", "cli"));
    }
});

async function setup(store, reject = false, command = "mcp-safari") {
    const fields = Object.fromEntries([...html.matchAll(/ id="([\w-]+)"/g)].map(([, id]) =>
        [id, { value: "", focus() {}, add() {}, replaceChildren() {} }]));
    fields.format.value = "json";
    const copies = [];
    const postMessage = async ({ action, name, previous, value, text }) => {
        if (action === "load") return { setups: { ...store }, command, version: "0.6.0" };
        if (action === "copy") { copies.push(text); return true; }
        if (reject) throw Error("Unable to save");
        assert.equal(store[name], previous);
        if (action === "save") store[name] = value;
        else if (action === "delete") delete store[name];
        else assert.fail(action);
        return true;
    };
    await vm.runInNewContext(source, { URL, Option: class {}, openPreferences() {},
        document: { getElementById: id => fields[id], querySelectorAll: () => [] },
        webkit: { messageHandlers: { setups: { postMessage } } },
    });
    return { fields, copies };
}

test("save, reopen, edit, copy, cancel a discard and confirm deletion", async () => {
    const store = {};
    const first = (await setup(store)).fields;
    assert.equal(first.copy.disabled, true);
    first.name.value = draft.name;
    first.origins.value = draft.origins;
    first.origins.oninput();
    await first.save.onclick();
    assert.deepEqual(JSON.parse(store.team_docs), draft);
    const { fields, copies } = await setup(store);
    fields.saved.value = draft.name;
    fields.saved.onchange();
    assert.equal(fields.origins.value, draft.origins);
    fields.mode.value = "owned";
    fields.mode.oninput();
    fields.saved.value = "";
    fields.saved.onchange();
    assert.equal(fields.decision.hidden, false);
    fields.cancel.onclick();
    await fields.save.onclick();
    await fields.copy.onclick();
    assert.equal(JSON.parse(copies[0]).env.MCP_SAFARI_MODE, "owned");
    assert.equal(JSON.parse(store.team_docs).mode, "owned");
    fields.delete.onclick();
    assert.ok(store.team_docs);
    fields.confirm.onclick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(store, {});
    assert.equal(fields.name.value, "");
});

test("a failed save keeps the user's draft and shows the error", async () => {
    const { fields } = await setup({}, true);
    fields.name.value = draft.name;
    fields.origins.value = draft.origins;
    fields.origins.oninput();
    await fields.save.onclick();
    assert.equal(fields.feedback.textContent, "Unable to save");
    assert.equal(fields.origins.value, draft.origins);
    assert.equal(fields.save.disabled, false);
});

test("the setup tab shows a ready entry for the default mode and copies it", async () => {
    const { fields, copies } = await setup({});
    const entry = JSON.parse(fields.entry.value);
    assert.deepEqual(entry, { mcpServers: { "mcp-safari": { command: "mcp-safari" } } });
    assert.equal(fields.command.textContent, "mcp-safari");
    assert.equal(fields["copy-entry"].disabled, false);
    await fields["copy-entry"].onclick();
    assert.deepEqual(JSON.parse(copies[0]), entry);
    assert.equal(fields["entry-feedback"].textContent, "Copied to clipboard.");
    const bundled = "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari";
    const build = vm.runInNewContext(source.slice(0, source.indexOf("async function startSetups")) + "clientEntry", {});
    assert.equal(JSON.parse(build(bundled)).mcpServers["mcp-safari"].command, bundled);
});

test("development preview formats mixed lists and limits the exported owned session", async () => {
    const { fields } = await setup({});
    fields.name.value = "qa";
    fields.mode.value = "development";
    fields.origins.value = "https://qa.example, http://localhost:3000\nhttps://qa.example";
    fields.origins.oninput();
    assert.equal(fields["origin-count"].textContent, "2 / 100 unique");
    fields.tidy.onclick();
    assert.equal(fields.origins.value, "https://qa.example\nhttp://localhost:3000");
    assert.deepEqual(JSON.parse(fields.preview.value).env, {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: "https://qa.example,http://localhost:3000", MCP_SAFARI_DEV: "1",
    });
    fields.origins.value += "\nhttps://invalid.example/path";
    fields.origins.oninput();
    assert.equal(fields.copy.disabled, true);
    assert.match(fields.feedback.textContent, /Origin 3/);
});

test("repair guidance copies only the installed helper or CLI command on request", async () => {
    for (const command of ["mcp-safari", "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari"]) {
        const { fields, copies } = await setup({}, false, command);
        assert.deepEqual(copies, []);
        assert.equal(fields["repair-command"].textContent, command + " repair-extension");
        await fields["copy-repair"].onclick();
        assert.deepEqual(copies, [command + " repair-extension"]);
    }
});
