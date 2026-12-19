"use strict";

const policies = new Map([
    ["passive", ["Read from installed listeners without asking Safari for access.", "read-only", "MCP_SAFARI_BACKGROUND_ONLY"]],
    ["read-only", ["Read pages without editing them. Safari may ask for access.", "read-only"]],
    ["owned", ["Work in tabs created by this server. Existing user tabs stay outside its control.", "owned"]],
    ["development", ["Owned tabs with page JavaScript, test fixtures and layout inspection. Use only trusted test sites. Calls are audited.", "owned", "MCP_SAFARI_DEV"]],
    ["adopted", ["Work in agent tabs and request local approval to adopt an existing tab.", "adopted", "MCP_SAFARI_CONFIRM_ADOPTION"]],
]);

function originEntries(text) {
    return [...new Set(text.split(/[,\n]/).map(line => line.trim()).filter(Boolean))];
}

function configuration({ name, mode, origins }, command, format) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) {
        throw Error("Use a lowercase name starting with a letter or number. Hyphens and underscores are allowed.");
    }
    if (!policies.has(mode)) throw Error("Select an access mode.");
    if (typeof origins !== "string" || origins.length > 4096) throw Error("Use up to 4,096 characters for origins.");
    const entries = originEntries(origins);
    if (!entries.length || entries.length > 100) throw Error("Enter 1 to 100 exact HTTP or HTTPS origins.");
    for (const [index, entry] of entries.entries()) {
        let url;
        try { url = new URL(entry); } catch { /* Report the same actionable error below. */ }
        if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== entry ||
            url.hostname.includes("*") || url.port === "0" || !/^[a-z0-9.:/\[\]-]+$/.test(entry)) {
            throw Error("Origin " + (index + 1) + " needs a lowercase scheme and host like https://docs.example. Omit paths, credentials and default ports.");
        }
    }
    const [, access, flag] = policies.get(mode);
    const env = { MCP_SAFARI_MODE: access, MCP_SAFARI_ORIGINS: entries.join(",") };
    if (flag) env[flag] = "1";
    const value = JSON.stringify({ name, mode, origins: entries.join("\n") });
    if (format === "json") return { value, text: JSON.stringify({ command, args: ["--name", name], env }, null, 2) };
    const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
    const vars = Object.entries(env).map(([key, v]) => key + "=" + quote(v));
    return { value, text: [...vars, quote(command), "profile", "save", name].join(" ") };
}

// The entry for the default personal mode, which needs no profile.
function clientEntry(command) {
    return JSON.stringify({ mcpServers: { "mcp-safari": { command } } }, null, 2);
}

async function startSetups() {
    const byId = id => document.getElementById(id);
    const send = body => webkit.messageHandlers.setups.postMessage(body);
    const buttons = document.querySelectorAll("nav button");
    for (const button of buttons) button.addEventListener("click", () => {
        for (const item of buttons) {
            item.setAttribute("aria-pressed", String(item === button));
            byId(item.getAttribute("aria-controls")).hidden = item !== button;
        }
    });
    byId("configure").onclick = () => { buttons[1].click(); byId("saved").focus(); };
    byId("websites").onclick = openPreferences;
    const saved = byId("saved"), name = byId("name"), mode = byId("mode"), origins = byId("origins");
    const save = byId("save"), remove = byId("delete"), copy = byId("copy"), format = byId("format");
    const feedback = byId("feedback"), decision = byId("decision");
    const tidy = byId("tidy");
    const fields = [saved, name, mode, origins, format, tidy];
    const lock = busy => { for (const field of [...fields, save, remove, copy]) field.disabled = busy; };
    lock(true);
    let state;
    try {
        state = await send({ action: "load" });
    } catch (error) {
        byId("load-error").hidden = false;
        byId("load-error").textContent = "Could not load local setups. " + error.message;
        return;
    }
    byId("version").textContent = state.version;
    byId("helper").textContent = state.command === "mcp-safari"
        ? "This build needs mcp-safari on your client’s PATH. Check the toolbar for connected servers."
        : "Bundled server found. Check Safari’s toolbar for connected clients.";
    const repair = state.command === "mcp-safari" ? "mcp-safari repair-extension"
        : "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari repair-extension";
    byId("repair-command").textContent = repair;
    const copyRepair = byId("copy-repair");
    copyRepair.disabled = false;
    copyRepair.onclick = async () => {
        try {
            await send({ action: "copy", text: repair });
            byId("repair-feedback").textContent = "Copied. Run the command in Terminal.";
        } catch (error) { byId("repair-feedback").textContent = error.message; }
    };
    byId("entry").value = clientEntry(state.command);
    byId("command").textContent = state.command;
    const copyEntry = byId("copy-entry");
    copyEntry.disabled = false;
    copyEntry.onclick = async () => {
        try {
            await send({ action: "copy", text: byId("entry").value });
            byId("entry-feedback").textContent = "Copied to clipboard.";
        } catch (error) { byId("entry-feedback").textContent = error.message; }
    };
    const setups = new Map(Object.entries(state.setups));
    let selected = "", original, pending;
    const draft = () => ({ name: name.value, mode: mode.value, origins: origins.value });
    const preview = () => configuration(draft(), state.command, format.value);
    function render(message = "") {
        lock(false);
        feedback.textContent = message;
        remove.hidden = !selected;
        save.textContent = selected && selected === name.value ? "Update setup" : selected ? "Save as new" : "Save setup";
        const entries = originEntries(origins.value);
        byId("origin-count").textContent = entries.length + " / 100 unique";
        tidy.disabled = entries.join("\n") === origins.value;
        byId("scope").textContent = policies.get(mode.value)?.[0] ?? "";
        byId("help").textContent = format.value === "json"
            ? "Save locally for reuse. Copy this entry into your MCP client and restart it. Edits here do not update running clients."
            : "Run this command in Terminal to save a separate CLI profile. Existing names are protected.";
        try {
            const result = preview();
            byId("preview").value = result.text;
            if (name.value !== selected && setups.has(name.value)) {
                save.disabled = copy.disabled = true;
                feedback.textContent = "That name is already saved. Choose another name.";
            }
        } catch (error) {
            save.disabled = copy.disabled = true;
            byId("preview").value = "";
            if (!message && (name.value || origins.value)) feedback.textContent = error.message;
        }
    }
    function select(key, message = "") {
        let item;
        try {
            item = key ? JSON.parse(setups.get(key)) : { name: "", mode: "passive", origins: "" };
            if (key && (item.name !== key || !policies.has(item.mode) || typeof item.origins !== "string")) throw Error();
        } catch {
            saved.value = selected;
            render("Could not read that setup. Your current draft is unchanged.");
            return;
        }
        selected = key;
        saved.value = key;
        name.value = item.name;
        mode.value = item.mode;
        origins.value = item.origins;
        original = JSON.stringify(draft());
        render(message);
    }
    function refreshNames() {
        saved.replaceChildren(new Option("New setup", ""));
        for (const key of [...setups.keys()].sort()) saved.add(new Option(key, key));
    }
    function ask(question, label, action) {
        pending = action;
        lock(true);
        byId("question").textContent = question;
        byId("confirm").textContent = label;
        decision.hidden = false;
        byId("cancel").focus();
    }
    byId("cancel").onclick = () => {
        decision.hidden = true;
        pending = null;
        render();
        saved.focus();
    };
    byId("confirm").onclick = () => {
        decision.hidden = true;
        const run = pending;
        pending = null;
        run();
        saved.focus();
    };
    saved.onchange = () => {
        const next = saved.value;
        saved.value = selected;
        if (original !== JSON.stringify(draft())) ask("Discard unsaved edits?", "Discard", () => select(next));
        else select(next);
    };
    async function change(action) {
        const key = action === "delete" ? selected : name.value;
        try {
            const previous = key === selected ? setups.get(key) : undefined;
            const value = action === "save" ? preview().value : undefined;
            lock(true);
            await send({ action, name: key, ...(previous ? { previous } : {}), ...(value ? { value } : {}) });
            if (value) setups.set(key, value);
            else setups.delete(key);
            refreshNames();
            select(value ? key : "", value ? "Saved on this Mac." : "Deleted from this app.");
        } catch (error) { render(error.message); }
    }
    save.onclick = () => change("save");
    remove.onclick = () => ask("Delete “" + selected + "” and discard edits?", "Delete", () => change("delete"));
    copy.onclick = async () => {
        try {
            const text = preview().text;
            lock(true);
            await send({ action: "copy", text });
            render("Copied to clipboard.");
            copy.focus();
        } catch (error) { render(error.message); }
    };
    tidy.onclick = () => {
        origins.value = originEntries(origins.value).join("\n");
        render();
        origins.focus();
    };
    for (const field of [name, mode, origins, format]) field.oninput = () => render();
    refreshNames();
    select("");
}

startSetups();
