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
    assert.ok(build(input, command, "cli").text.endsWith("'"+command.replaceAll("'", "'\\''")+"' profile save team_docs"));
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

async function setup(store, reject = false, overrides = {}) {
    const fields = Object.fromEntries([...html.matchAll(/ id="([\w-]+)"/g)].map(([, id]) =>
        [id, { value: "", focus() {}, add() {}, replaceChildren() {} }]));
    fields.format.value = "json";
    if (fields["client-format"]) fields["client-format"].value = "json";
    const copies = [];
    const docListeners = new Map();
    const postMessage = async ({ action, name, previous, value, text }) => {
        if (action === "load") return { setups: { ...store }, command: "mcp-safari", version: "0.5.0", appPath: "/Applications/MCPSafari.app", inApplications: true, ...overrides };
        if (action === "diagnostics") return { appPath: "/Applications/MCPSafari.app", inApplications: true, ...overrides };
        if (action === "copy") { copies.push(text); return true; }
        if (reject) throw Error("Unable to save");
        assert.equal(store[name], previous);
        if (action === "save") store[name] = value;
        else if (action === "delete") delete store[name];
        else assert.fail(action);
        return true;
    };
    await vm.runInNewContext(source, { URL, Option: class {}, openPreferences() {},
        document: {
            getElementById: id => fields[id],
            querySelectorAll: () => [],
            addEventListener: (event, fn) => docListeners.set(event, fn),
        },
        webkit: { messageHandlers: { setups: { postMessage } } },
    });
    return { fields, copies, docListeners };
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
    assert.equal(build(bundled, "claude-code"), `claude mcp add --scope user mcp-safari -- '${bundled}'`);
    assert.equal(build(bundled, "codex"), `codex mcp add mcp-safari -- '${bundled}'`);
});

test("setup tab switches client formats, copies command path, and shows the install location warning", async () => {
    const appPath = "/Users/me/Downloads/MCPSafari.app";
    const { fields, copies } = await setup({}, false, {
        command: "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari",
        appPath,
        inApplications: false,
    });
    assert.equal(fields.version.textContent, "v0.5.0");
    assert.equal(fields["location-banner"].hidden, false);
    assert.equal(fields["app-path"].textContent, appPath);

    fields["client-format"].value = "claude-code";
    fields["client-format"].onchange();
    assert.match(fields.entry.value, /^claude mcp add --scope user mcp-safari -- '/);

    await fields["copy-command"].onclick();
    assert.equal(copies[0], "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari");
});

test("origins can be normalized in one click, errors name the line, and Escape cancels confirmation", async () => {
    const store = { team_docs: JSON.stringify(draft) };
    const { fields, docListeners } = await setup(store);
    fields.name.value = "qa";
    fields.origins.value = "https://docs.example\nHTTPS://Staging.Example/path/?a=1\nhttps://docs.example/";
    fields.origins.oninput();
    assert.match(fields.feedback.textContent, /^Line 2:/);
    assert.equal(fields["normalize-row"].hidden, false);
    fields["normalize-origins"].onclick();
    assert.equal(fields.origins.value, "https://docs.example\nhttps://staging.example");
    assert.equal(fields["normalize-row"].hidden, true);
    assert.equal(fields.save.disabled, false);

    fields.saved.value = "team_docs";
    fields.saved.onchange();
    assert.equal(fields.decision.hidden, false);
    docListeners.get("keydown")({ key: "Escape", preventDefault() {} });
    assert.equal(fields.decision.hidden, true);
});

test("macOS AppIcon catalog populates all 10 sizes with matching PNG dimensions", () => {
    const iconDir = new URL("../MCPSafari/MCPSafari/Assets.xcassets/AppIcon.appiconset/", import.meta.url);
    const catalog = JSON.parse(readFileSync(new URL("Contents.json", iconDir), "utf8"));
    assert.equal(catalog.images.length, 10);
    for (const slot of catalog.images) {
        assert.ok(slot.filename, `missing filename for ${slot.size}@${slot.scale}`);
        const png = readFileSync(new URL(slot.filename, iconDir));
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
        const expected = Number(slot.size.split("x")[0]) * Number(slot.scale.replace("x", ""));
        assert.equal(png.readUInt32BE(16), expected, `${slot.filename} width`);
        assert.equal(png.readUInt32BE(20), expected, `${slot.filename} height`);
    }
});

test("development preview formats mixed lists and limits the exported owned session", async () => {
    const { fields } = await setup({});
    fields.name.value = "qa";
    fields.mode.value = "development";
    fields.origins.value = "https://qa.example, http://localhost:3000\nhttps://qa.example";
    fields.origins.oninput();
    assert.equal(fields["origin-count"].textContent, "2 / 100 unique");
    fields["normalize-origins"].onclick();
    assert.equal(fields.origins.value, "https://qa.example\nhttp://localhost:3000");
    assert.deepEqual(JSON.parse(fields.preview.value).env, {
        MCP_SAFARI_MODE: "owned", MCP_SAFARI_ORIGINS: "https://qa.example,http://localhost:3000", MCP_SAFARI_DEV: "1",
    });
    fields.origins.value += "\nhttps://invalid.example/path";
    fields.origins.oninput();
    assert.equal(fields.copy.disabled, true);
    assert.match(fields.feedback.textContent, /Line 3/);
});

test("repair guidance copies only the installed helper or CLI command on request", async () => {
    for (const command of ["mcp-safari", "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari"]) {
        const { fields, copies } = await setup({}, false, { command });
        assert.deepEqual(copies, []);
        assert.equal(fields["repair-command"].textContent, command + " repair-extension");
        await fields["copy-repair"].onclick();
        assert.deepEqual(copies, [command + " repair-extension"]);
    }
});

test("server selection keeps setup, copied commands, repair and profile previews consistent", async () => {
    const command = "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari";
    const { fields, copies } = await setup({}, false, { command });
    const source = fields["server-source"];
    assert.equal(source.value, "bundled");
    assert.equal(source.disabled, false);
    fields.name.value = "demo";
    fields.origins.value = "https://example.com";
    for (const [choice, expected] of [["path", "mcp-safari"], ["bundled", command]]) {
        source.value = choice;
        source.onchange();
        assert.equal(JSON.parse(fields.entry.value).mcpServers["mcp-safari"].command, expected);
        assert.equal(JSON.parse(fields.preview.value).command, expected);
        await fields["copy-command"].onclick();
        await fields["copy-repair"].onclick();
        assert.deepEqual(copies.slice(-2), [expected, expected + " repair-extension"]);
    }
    const standalone = (await setup({})).fields["server-source"];
    assert.equal(standalone.disabled, true);
    assert.equal(standalone.value, "path");
});
