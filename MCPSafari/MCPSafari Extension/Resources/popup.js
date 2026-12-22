let previousConnections;
function renderConnections(ports) {
    const container = document.getElementById("connections");
    ports = [...(ports ?? [])].sort((a, b) => a.port - b.port);
    const signature = JSON.stringify(ports);
    if (previousConnections === signature) return;
    previousConnections = signature;
    const active = /** @type {HTMLElement} */ (document.activeElement);
    const focusedPort = active?.dataset?.port;
    container.innerHTML = "";

    if (!ports.length) {
        container.innerHTML = '<div class="empty">Scanning for servers\u2026</div>';
        if (focusedPort) document.getElementById("port-input").focus();
        return;
    }

    for (const status of ports) {
        const row = document.createElement("div");
        row.className = `conn-row ${status.state}`;
        // A property, not markup, so a server's strings are text here as is.
        row.title = connectionTooltip(status);
        row.innerHTML = connectionRowMarkup(status);
        container.appendChild(row);
    }

    container.querySelectorAll(".btn-reconnect").forEach((/** @type {HTMLElement} */ btn) => {
        btn.addEventListener("click", async () => {
            if (btn.getAttribute("aria-disabled") === "true") return;
            const port = parseInt(btn.dataset.port, 10);
            btn.setAttribute("aria-disabled", "true");
            try {
                await browser.runtime.sendMessage({ type: "reconnect", port });
                await new Promise((r) => setTimeout(r, 1000));
                await refresh();
            } catch (_) {
                setPortError(`Could not reconnect port ${port}.`);
            } finally {
                btn.removeAttribute("aria-disabled");
            }
        });
    });

    container.querySelectorAll(".btn-remove").forEach((/** @type {HTMLElement} */ btn) => {
        btn.addEventListener("click", async () => {
            if (btn.getAttribute("aria-disabled") === "true") return;
            const port = parseInt(btn.dataset.port, 10);
            btn.setAttribute("aria-disabled", "true");
            try {
                await browser.runtime.sendMessage({ type: "removePort", port });
                await refresh();
            } catch (_) {
                setPortError(`Could not remove port ${port}.`);
            } finally {
                btn.removeAttribute("aria-disabled");
            }
        });
    });
    if (focusedPort) {
        const selector = active.classList.contains("btn-remove") ? ".btn-remove" : ".btn-reconnect";
        const replacement = /** @type {HTMLElement} */ (container.querySelector(`${selector}[data-port="${focusedPort}"]`));
        (replacement ?? document.getElementById("port-input")).focus();
    }
}

// Several sessions can each run a server, and a port number says nothing about
// which is which. A server that has said who it is shows its name where the
// state was, and under it the folder it was started in; the state moves to the
// tooltip, with the MCP client behind it. An older server, or a port that is not
// connected, shows its state as before. The name and folder come from the
// server, so they are escaped like any other text that did not start in this
// file.
function connectionRowMarkup({ port, state, manual, label, folder, mismatch }) {
    const notice = mismatch
        ? `<span class="protocol-note">Protocol mismatch (extension ${escapeHtml(mismatch.extension)}, server ${escapeHtml(mismatch.server ?? "unknown")}). Update both components and restart the MCP client using port ${port}.</span>`
        : "";
    const auto = manual ? "" : '<span class="auto-badge">auto</span>';
    const named = isNamed(port, label);
    const described = named
        ? `<span class="conn-name">${escapeHtml(label)}</span>`
        : `<span class="conn-state">${state}</span>`;
    // Last, so that it wraps onto a line of its own (see popup.css).
    const where = named && folder ? `<span class="conn-folder">${escapeHtml(shortFolder(folder))}</span>` : "";

    return `
        <span class="dot"></span>
        <span class="conn-port">${port}</span>
        ${auto}
        ${described}
        <button class="btn-icon btn-reconnect" data-port="${port}" aria-label="Reconnect port ${port}" title="Reconnect">&#x21bb;</button>
        <button class="btn-icon btn-remove" data-port="${port}" aria-label="Remove port ${port}" title="Remove">&times;</button>
        ${where}${notice}
    `;
}

/**
 * The row's tooltip, as plain text: everything the row may have cut short, then
 * the state and the MCP client behind the server, such as "claude-code 2.1.0".
 */
function connectionTooltip({ port, state, label, folder, client }) {
    const named = isNamed(port, label);
    const who = client && client.name ? [client.name, client.version].filter(Boolean).join(" ") : null;
    return [
        named ? label : null,
        named && folder ? shortFolder(folder) : null,
        [state, who].filter(Boolean).join(" \u00b7 "),
    ].filter(Boolean).join("\n");
}

// The background names a connection that has said nothing by its port, which
// the row already shows.
function isNamed(port, label) {
    return Boolean(label) && label !== `port ${port}`;
}

// A home folder as "~". /Users/Shared is everyone's, so it is left as it is.
function shortFolder(folder) {
    return String(folder).replace(/^\/Users\/(?!Shared(?:\/|$))[^/]+(?=\/|$)/, "~");
}

function parseManualPort(raw) {
    const trimmed = String(raw ?? "").trim();
    if (!/^\d{4,5}$/.test(trimmed)) return null;
    const port = Number(trimmed);
    return port >= 1024 && port <= 65535 ? port : null;
}

function setPortError(message) {
    const node = document.getElementById("port-error");
    if (node) node.textContent = message;
}

// Safari grants website access per site, and says so nowhere the user is
// looking. Saying it here means someone can tell "the agent cannot reach this
// page" from "the server is not connected", which are the two failures that
// otherwise look identical from the outside.
function siteAccessMarkup(access) {
    if (access?.rulesUnavailable) {
        return '<p class="site-hint">Could not load automation blocks. Restart Safari and check again.</p>';
    }
    if (!access?.origin) return "";

    const host = access.origin;
    const privacy = access.privateWindow
        ? '<p class="site-hint">Manage automation blocks in a regular window.</p>' : "";
    const hostMarkup = `<span class="site-host">${escapeHtml(host)}</span>`;
    if (access.blocked) {
        return `<div class="site-row">${hostMarkup}<span class="site-state blocked">Automation blocked</span></div>${privacy}`;
    }
    if (access.reload) {
        return `<div class="site-row">${hostMarkup}<span class="site-state">Reload needed</span></div>`
            + '<p class="site-hint">Save any edits, then reload this tab to use the current extension.</p>' + privacy;
    }
    if (access.unchecked) {
        return `<div class="site-row">${hostMarkup}<span class="site-state">Not checked</span></div>`
            + (privacy || '<p class="site-hint">Checking access may open a Safari permission dialog. Allowed pages can be shared with your MCP client.</p>');
    }
    const state = access.allowed
        ? '<span class="site-state allowed">Allowed by Safari</span>'
        : access.pending
            ? '<span class="site-state">Asking\u2026</span>'
            : access.unresponsive
                ? '<span class="site-state">Not answering</span>'
                : '<span class="site-state blocked">No access</span>';

    const hint = access.allowed
        ? ""
        : access.pending
            ? '<p class="site-hint">Safari is asking whether to allow this site. Its dialog can '
              + "open behind another window.</p>"
            : access.unresponsive
                ? '<p class="site-hint">This page isn\'t answering MCPSafari right now. It may be '
                  + "busy, so try again in a moment.</p>"
                : '<p class="site-hint">Allow this site from Safari Settings &gt; Extensions to let '
                  + "MCPSafari read it. Results are shared with your MCP client.</p>";

    return `<div class="site-row">${hostMarkup}${state}</div>${hint}${privacy}`;
}

function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[c]);
}

let previousSite;
let currentSite;
let siteUpdatePending = false;
let siteRevision = 0;
let siteRefreshPending = false;
let listRevision = 0;

function renderSite(access, error = "") {
    const markup = error ? escapeHtml(error) : siteAccessMarkup(access);
    if (markup !== previousSite) {
        document.getElementById("site").innerHTML = markup;
        previousSite = markup;
    }
    const controls = document.getElementById("site-actions");
    if (!controls) return;
    const details = /** @type {HTMLDetailsElement} */ (document.getElementById("site-blocks"));
    const available = access?.privateWindow === false && !access.rulesUnavailable;
    if (!available && !details.hidden) {
        details.open = false;
        listRevision++;
        clearBlockList();
    }
    details.hidden = !available;
    const origin = access?.origin;
    const canEdit = available && origin && /^https?:\/\//.test(origin);
    if (!available || currentSite?.origin !== (canEdit ? origin : undefined)) {
        document.getElementById("site-error").textContent = "";
    }
    currentSite = canEdit ? access : null;
    controls.hidden = !canEdit;
    if (!canEdit) return;
    const button = document.getElementById("site-block");
    document.getElementById("site-check").hidden = !access.unchecked;
    const action = access.blocked ? "Unblock" : "Block automation";
    if (button.textContent !== action) button.textContent = action;
    const label = `${action} for ${new URL(origin).hostname}`;
    if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
}

let listedHosts = null;
const blockQuery = () => /** @type {HTMLInputElement} */ (document.getElementById("block-query"));
const blockAdd = () => /** @type {HTMLButtonElement} */ (document.getElementById("block-add"));

function clearBlockList() {
    listedHosts = null;
    blockQuery().value = "";
    blockAdd().disabled = true;
    document.getElementById("site-list").textContent = "";
    document.getElementById("block-count").textContent = "";
}

async function refreshSiteList() {
    const revision = ++listRevision;
    const details = /** @type {HTMLDetailsElement} */ (document.getElementById("site-blocks"));
    const list = document.getElementById("site-list");
    if (details.hidden || !details.open) {
        clearBlockList();
        return;
    }
    listedHosts = null;
    blockAdd().disabled = true;
    list.textContent = "Loading\u2026";
    try {
        const result = await browser.runtime.sendMessage({ type: "listSiteBlocks" });
        if (revision !== listRevision || details.hidden || !details.open) return;
        if (!Array.isArray(result?.hosts)) throw new Error();
        listedHosts = result.hosts;
        renderBlockList();
    } catch (_) {
        if (revision === listRevision) list.textContent = "Blocked sites unavailable.";
    }
}

function renderBlockList() {
    if (!listedHosts) return;
    const query = (blockQuery().value || "").trim().toLowerCase();
    const list = document.getElementById("site-list");
    const matches = listedHosts.filter(host => host.includes(query));
    const existing = listedHosts.includes(query);
    blockAdd().disabled = !query || existing;
    document.getElementById("block-count").textContent = existing ? "Already blocked" :
        query ? matches.length + " of " + listedHosts.length + " blocked sites" : listedHosts.length + " blocked";
    list.textContent = matches.length ? "" : query ? "No matching blocks." : "No blocked sites.";
    for (const host of matches) {
        const row = document.createElement("div");
        row.className = "site-row";
        const name = document.createElement("span");
        name.className = "site-host";
        name.textContent = host;
        const remove = document.createElement("button");
        remove.className = "btn-sm";
        remove.textContent = "Unblock";
        remove.setAttribute("aria-label", `Unblock ${host}`);
        remove.addEventListener("click", () => updateBlock(remove, { type: "removeSiteBlock", host }));
        row.append(name, remove);
        list.appendChild(row);
    }
}

async function addBlock() {
    if (!listedHosts || blockAdd().disabled || siteUpdatePending) return;
    const host = blockQuery().value.trim().toLowerCase();
    await updateBlock(blockAdd(), { type: "addSiteBlock", host });
}

async function toggleSiteBlock() {
    if (!currentSite) return;
    const { origin, blocked } = currentSite;
    const button = document.getElementById("site-block");
    await updateBlock(button, { type: "setSiteBlock", origin, blocked: !blocked });
}

async function updateBlock(button, message) {
    if (siteUpdatePending) return;
    const error = document.getElementById("site-error");
    siteUpdatePending = true;
    siteRevision++;
    button.setAttribute("aria-disabled", "true");
    error.textContent = "";
    try {
        const result = await browser.runtime.sendMessage(message);
        if (result?.reason === "host") {
            error.textContent = "Enter an exact hostname such as shop.example.com. Omit ports and wildcards.";
            blockQuery().focus();
            return;
        }
        if (result?.reason === "limit") {
            error.textContent = "You have 512 blocked sites. Remove one before adding another.";
            return;
        }
        if (result?.ok !== true) throw new Error();
        if (message.type === "addSiteBlock") {
            blockQuery().value = "";
            blockQuery().focus();
        }
        if (message.type === "removeSiteBlock" && document.activeElement === button) {
            document.getElementById("site-summary").focus();
        }
        refreshSiteList();
        // Unblocking restores Safari's decision. Never assume access was granted.
        if (message.blocked) renderSite({ origin: message.origin, blocked: true, privateWindow: false });
        else await readSite();
    } catch (_) {
        error.textContent = "Could not confirm the change. Check the active site and its status before trying again.";
    } finally {
        siteUpdatePending = false;
        button.removeAttribute("aria-disabled");
    }
}

async function checkSiteAccess() {
    if (!currentSite?.unchecked || siteUpdatePending) return;
    siteUpdatePending = true;
    siteRevision++;
    const button = document.getElementById("site-check");
    button.setAttribute("aria-disabled", "true");
    try {
        await readSite(currentSite.origin);
        if (button.hidden && currentSite) document.getElementById("site-block").focus();
    } finally {
        button.removeAttribute("aria-disabled");
        siteUpdatePending = false;
    }
}

async function readSite(checkOrigin = null) {
    // Ignore a status reply already in flight when the user clicked.
    const revision = siteRevision;
    try {
        const access = await browser.runtime.sendMessage({ type: "tabAccess", ...(checkOrigin ? { checkOrigin } : {}) });
        if (revision === siteRevision) renderSite(access);
    } catch (_) {
        if (revision === siteRevision) renderSite(null, "Could not check website access. Reopen the popup to try again.");
    }
}

async function refreshSite() {
    if (siteRefreshPending || siteUpdatePending) return;
    siteRefreshPending = true;
    try {
        await readSite();
    } finally {
        siteRefreshPending = false;
    }
}

let connectionRefreshPending = false;
async function refresh() {
    if (connectionRefreshPending) return;
    connectionRefreshPending = true;
    try {
        const response = await browser.runtime.sendMessage({ type: "getStatus" });
        if (response) {
            renderConnections(response.ports);
        }
    } catch (_) {
        previousConnections = undefined;
        document.getElementById("connections").textContent = "Could not reach the extension. Reopen the popup to try again.";
    } finally {
        connectionRefreshPending = false;
    }
}

async function refreshConnections() {
    try {
        const response = await browser.runtime.sendMessage({ type: "refreshConnections" });
        if (response) renderConnections(response.ports);
    } catch (_) { /* extension may not be ready */ }
}

async function submitManualPort() {
    const input = /** @type {HTMLInputElement} */ (document.getElementById("port-input"));
    const button = document.getElementById("add-btn");
    if (!input || !button || button.getAttribute("aria-disabled") === "true") return;
    const port = parseManualPort(input.value);
    if (port === null) {
        setPortError("Enter a port from 1024 to 65535.");
        input.focus();
        return;
    }
    setPortError("");
    button.setAttribute("aria-disabled", "true");
    try {
        await browser.runtime.sendMessage({ type: "addPort", port });
        input.value = "";
        await new Promise((r) => setTimeout(r, 500));
        await refresh();
    } catch (_) {
        setPortError(`Could not add port ${port}.`);
    } finally {
        button.removeAttribute("aria-disabled");
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    document.getElementById("version").textContent = `v${browser.runtime.getManifest().version}`;
    document.getElementById("site-check")?.addEventListener("click", checkSiteAccess);
    document.getElementById("site-block")?.addEventListener("click", toggleSiteBlock);
    blockQuery()?.addEventListener("input", renderBlockList);
    blockAdd()?.addEventListener("click", addBlock);
    document.getElementById("site-blocks")?.addEventListener("toggle", refreshSiteList);
    // Not awaited alongside the connection refresh: this one can sit for a
    // couple of seconds behind Safari's dialog, and the ports should paint
    // straight away rather than waiting on it.
    refreshSite();
    await refreshConnections();

    const refreshTimer = setInterval(() => { refresh(); refreshSite(); }, 1000);
    const stopTimer = () => clearInterval(refreshTimer);
    window.addEventListener("pagehide", stopTimer);
    window.addEventListener("unload", stopTimer);

    const portInput = document.getElementById("port-input");
    portInput?.addEventListener("input", () => setPortError(""));
    portInput?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            submitManualPort();
        }
    });
    document.getElementById("add-btn")?.addEventListener("click", submitManualPort);
});
