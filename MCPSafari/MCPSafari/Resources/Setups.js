"use strict";

const policies = new Map([
    ["passive", ["Read from installed listeners without asking Safari for access.", "read-only", "MCP_SAFARI_BACKGROUND_ONLY"]],
    ["read-only", ["Read pages without editing them. Safari may ask for access.", "read-only"]],
    ["owned", ["Work in tabs created by this server. Existing user tabs stay outside its control.", "owned"]],
    ["development", ["Owned tabs with page JavaScript, test fixtures and layout inspection. Use only trusted test sites. Calls are audited.", "owned", "MCP_SAFARI_DEV"]],
    ["adopted", ["Work in agent tabs and request local approval to adopt an existing tab.", "adopted", "MCP_SAFARI_CONFIRM_ADOPTION"]],
]);

function shellQuote(value) {
    return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function normalizeOrigins(raw) {
    if (typeof raw !== "string") return { text: "", changed: false };
    const lines = raw.split(/[,\n]/).map(line => line.trim()).filter(Boolean);
    const seen = new Set();
    const cleaned = [];
    for (const line of lines) {
        let candidate = line;
        let url;
        try { url = new URL(candidate); } catch { /* keep as-is so validator reports it */ }
        if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hostname.includes("*")) {
            candidate = url.origin.toLowerCase();
        }
        if (!seen.has(candidate)) {
            seen.add(candidate);
            cleaned.push(candidate);
        }
    }
    const text = cleaned.join("\n");
    return { text, changed: text !== raw && cleaned.length > 0 };
}

function configuration({ name, mode, origins }, command, format) {
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(name)) {
        throw Error("Use a lowercase name starting with a letter or number. Hyphens and underscores are allowed.");
    }
    if (!policies.has(mode)) throw Error("Select an access mode.");
    if (typeof origins !== "string" || origins.length > 4096) throw Error("Use up to 4,096 characters for origins.");
    const rawLines = origins.split(/[,\n]/);
    const entries = [];
    const seen = new Set();
    for (let index = 0; index < rawLines.length; index++) {
        const entry = rawLines[index].trim();
        if (!entry) continue;
        let url;
        try { url = new URL(entry); } catch { /* Report the same actionable error below. */ }
        if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== entry ||
            url.hostname.includes("*") || url.port === "0" || !/^[a-z0-9.:/\[\]-]+$/.test(entry)) {
            throw Error(`Line ${index + 1}: use lowercase origins like https://docs.example with no path, trailing slash, credentials or default port.`);
        }
        if (!seen.has(entry)) {
            seen.add(entry);
            entries.push(entry);
        }
    }
    if (!entries.length || entries.length > 100) throw Error("Enter 1 to 100 exact HTTP or HTTPS origins.");
    const [, access, flag] = policies.get(mode);
    const env = { MCP_SAFARI_MODE: access, MCP_SAFARI_ORIGINS: entries.join(",") };
    if (flag) env[flag] = "1";
    const value = JSON.stringify({ name, mode, origins: entries.join("\n") });
    if (format === "json") return { value, text: JSON.stringify({ command, args: ["--name", name], env }, null, 2) };
    const vars = Object.entries(env).map(([key, v]) => key + "=" + shellQuote(v));
    return { value, text: [...vars, shellQuote(command), "profile", "save", name].join(" ") };
}

// The entry for the default personal mode, which needs no profile.
function clientEntry(command, format = "json") {
    if (format === "claude-code") {
        return `claude mcp add --scope user mcp-safari -- ${shellQuote(command)}`;
    }
    if (format === "codex") {
        return `codex mcp add mcp-safari -- ${shellQuote(command)}`;
    }
    return JSON.stringify({ mcpServers: { "mcp-safari": { command } } }, null, 2);
}

async function startSetups() {
    const byId = id => document.getElementById(id);
    const send = body => webkit.messageHandlers.setups.postMessage(body);
    const buttons = [...document.querySelectorAll("nav button")];

    function activateTab(index, moveFocus = false) {
        const target = buttons[index];
        if (!target) return;
        for (const item of buttons) {
            const active = item === target;
            item.setAttribute?.("aria-pressed", String(active));
            item.setAttribute?.("aria-selected", String(active));
            item.setAttribute?.("tabindex", active ? "0" : "-1");
            const panel = byId(item.getAttribute?.("aria-controls"));
            if (panel) panel.hidden = !active;
        }
        if (moveFocus) target.focus?.();
    }

    globalThis.selectTab = index => activateTab(index, false);

    buttons.forEach((button, index) => {
        button.addEventListener?.("click", () => activateTab(index));
        button.addEventListener?.("keydown", (event) => {
            if (event.key === "ArrowRight") { event.preventDefault(); activateTab((index + 1) % buttons.length, true); }
            else if (event.key === "ArrowLeft") { event.preventDefault(); activateTab((index - 1 + buttons.length) % buttons.length, true); }
            else if (event.key === "Home") { event.preventDefault(); activateTab(0, true); }
            else if (event.key === "End") { event.preventDefault(); activateTab(buttons.length - 1, true); }
        });
    });

    byId("configure").onclick = () => { activateTab(1); byId("saved")?.focus(); };
    byId("websites").onclick = openPreferences;

    const saved = byId("saved"), name = byId("name"), mode = byId("mode"), origins = byId("origins");
    const save = byId("save"), remove = byId("delete"), copy = byId("copy"), format = byId("format");
    const feedback = byId("feedback"), decision = byId("decision");
    const clientFormat = byId("client-format");
    const copyEntry = byId("copy-entry"), copyCommand = byId("copy-command");
    const fields = [saved, name, mode, origins, format];
    const lock = busy => {
        for (const field of [...fields, save, remove, copy]) field.disabled = busy;
        byId("server-source").disabled = busy || state?.command === "mcp-safari";
    };

    function renderDiagnostics(info) {
        const lBanner = byId("location-banner");
        if (lBanner) {
            const misplaced = info && info.inApplications === false;
            lBanner.hidden = !misplaced;
            if (misplaced && byId("app-path")) byId("app-path").textContent = info.appPath || "";
        }
    }

    globalThis.refreshDiagnostics = async () => {
        try {
            const info = await send({ action: "diagnostics" });
            renderDiagnostics(info);
        } catch { /* keep existing diagnostics state */ }
    };

    function flashFeedback(node, text, button, defaultLabel) {
        if (node) node.textContent = text;
        if (button && defaultLabel && typeof setTimeout === "function") {
            button.textContent = "Copied";
            if (button._resetTimer) clearTimeout(button._resetTimer);
            button._resetTimer = setTimeout(() => { button.textContent = defaultLabel; }, 1600);
        }
    }

    let state;
    lock(true);
    try {
        state = await send({ action: "load" });
    } catch (error) {
        byId("load-error").hidden = false;
        byId("load-error").textContent = "Could not load local setups. " + error.message;
        return;
    }

    renderDiagnostics(state);

    const versionNode = byId("version");
    if (versionNode) {
        versionNode.textContent = state.version ? `v${state.version}` : "";
        versionNode.hidden = !state.version;
    }
    const serverSource = byId("server-source");
    const hasHelper = state.command !== "mcp-safari";
    serverSource.value = hasHelper ? "bundled" : "path";
    const command = () => serverSource.value === "path" ? "mcp-safari" : state.command;
    const repair = () => command() === "mcp-safari" ? "mcp-safari repair-extension"
        : "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari repair-extension";

    function updateClientEntry() {
        byId("helper").textContent = command() === "mcp-safari"
            ? "Your client must be able to find mcp-safari on PATH. Check with mcp-safari doctor."
            : "The bundled server matches this app. Use it if your client cannot find Homebrew.";
        byId("command").textContent = command();
        byId("repair-command").textContent = repair();
        byId("repair-feedback").textContent = "";
        const selectedFormat = clientFormat?.value || "json";
        const entryNode = byId("entry");
        entryNode.value = clientEntry(command(), selectedFormat);
        entryNode.rows = selectedFormat === "json" ? 7 : 2;
        entryNode.classList?.toggle("wrap-code", selectedFormat !== "json");
        if (byId("entry-feedback")) byId("entry-feedback").textContent = "";
    }
    updateClientEntry();
    if (clientFormat) {
        clientFormat.oninput = updateClientEntry;
        clientFormat.onchange = updateClientEntry;
    }

    copyEntry.disabled = false;
    copyEntry.onclick = async () => {
        try {
            await send({ action: "copy", text: byId("entry").value });
            flashFeedback(byId("entry-feedback"), "Copied to clipboard.", copyEntry, "Copy entry");
        } catch (error) { byId("entry-feedback").textContent = error.message; }
    };

    if (copyCommand) {
        copyCommand.disabled = false;
        copyCommand.onclick = async () => {
            try {
                await send({ action: "copy", text: command() });
                flashFeedback(byId("entry-feedback"), "Command path copied.", copyCommand, "Copy path");
            } catch (error) { byId("entry-feedback").textContent = error.message; }
        };
    }

    const copyRepair = byId("copy-repair");
    copyRepair.disabled = false;
    copyRepair.onclick = async () => {
        try {
            await send({ action: "copy", text: repair() });
            byId("repair-feedback").textContent = "Copied. Run the command in Terminal.";
        } catch (error) { byId("repair-feedback").textContent = error.message; }
    };
    const setups = new Map(Object.entries(state.setups));
    let selected = "", original, pending;
    const draft = () => ({ name: name.value, mode: mode.value, origins: origins.value });
    serverSource.onchange = () => {
        updateClientEntry();
        render();
    };
    const preview = () => configuration(draft(), command(), format.value);

    function updateOriginMeta() {
        const lines = [...new Set(origins.value.split(/[,\n]/).map(line => line.trim()).filter(Boolean))];
        const countNode = byId("origin-count");
        if (countNode) {
            countNode.textContent = lines.length + " / 100 unique";
        }
        const normRow = byId("normalize-row");
        if (normRow) {
            const norm = normalizeOrigins(origins.value);
            let fixable = false;
            if (norm.changed) {
                try {
                    configuration({ name: "a", mode: "passive", origins: norm.text }, "mcp-safari", "json");
                    fixable = true;
                } catch { fixable = false; }
            }
            normRow.hidden = !fixable;
            if (fixable && byId("normalize-hint")) {
                byId("normalize-hint").textContent = "Remove paths and duplicates. Access applies to each entire origin.";
            }
        }
    }

    function render(message = "") {
        lock(false);
        feedback.textContent = message;
        remove.hidden = !selected;
        save.textContent = selected && selected === name.value ? "Update setup" : selected ? "Save as new" : "Save setup";
        byId("scope").textContent = policies.get(mode.value)?.[0] ?? "";
        byId("help").textContent = format.value === "json"
            ? "Save locally for reuse. Copy this entry into your MCP client and restart it. Edits here do not update running clients."
            : "Run this command in Terminal to save a separate CLI profile. Existing names are protected.";
        const dirtyNode = byId("dirty-indicator");
        if (dirtyNode) dirtyNode.hidden = !selected || original === JSON.stringify(draft());
        updateOriginMeta();
        const previewNode = byId("preview");
        previewNode.classList?.toggle("wrap-code", format.value !== "json");
        try {
            const result = preview();
            previewNode.value = result.text;
            previewNode.rows = format.value === "json"
                ? Math.min(12, Math.max(7, result.text.split(/[,\n]/).length))
                : 4;
            if (name.value !== selected && setups.has(name.value)) {
                save.disabled = copy.disabled = true;
                feedback.textContent = "That name is already saved. Choose another name.";
            }
        } catch (error) {
            save.disabled = copy.disabled = true;
            previewNode.value = "";
            previewNode.rows = format.value === "json" ? 7 : 4;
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

    function cancelDecision() {
        if (decision.hidden) return;
        decision.hidden = true;
        pending = null;
        render();
        saved.focus();
    }

    function ask(question, label, action) {
        pending = action;
        lock(true);
        byId("question").textContent = question;
        byId("confirm").textContent = label;
        decision.hidden = false;
        byId("cancel").focus();
    }

    byId("cancel").onclick = cancelDecision;
    document.addEventListener?.("keydown", (event) => {
        if (event.key === "Escape" && !decision.hidden) {
            event.preventDefault();
            cancelDecision();
        }
    });

    byId("confirm").onclick = () => {
        decision.hidden = true;
        const run = pending;
        pending = null;
        run();
        saved.focus();
    };

    const normalizeBtn = byId("normalize-origins");
    if (normalizeBtn) {
        normalizeBtn.onclick = () => {
            const norm = normalizeOrigins(origins.value);
            if (norm.changed) {
                origins.value = norm.text;
                render("Normalized origins.");
            }
        };
    }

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
            flashFeedback(feedback, "Copied to clipboard.", copy, "Copy");
            copy.focus();
        } catch (error) { render(error.message); }
    };

    for (const field of [name, mode, origins, format]) {
        field.oninput = () => render();
        field.onchange = () => render();
    }
    refreshNames();
    select("");
}

startSetups();
