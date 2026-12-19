"use strict";

// A user preference for direct MCP commands, separate from Safari grants and
// their bounded history. Never evict a block to make space for another.
const BLOCKED_HOSTS_KEY = "blockedHostsV1";
/** @type {Set<string> | null} */
let blockedHosts = null;
let blockRevision = 0;
let blockWritePending = false;
// Only a failed read may be retried. A malformed list or deletion event
// stays closed until a valid replacement arrives. Never repeat a write.
let retryBlockReadAt = Infinity;

function automationHost(url) {
    try {
        const parsed = new URL(url);
        if (!["http:", "https:"].includes(parsed.protocol)) return "";
        return parsed.hostname.replace(/\.+$/, "");
    } catch { return ""; }
}

function installBlocks(hosts) {
    blockRevision++;
    retryBlockReadAt = Infinity;
    blockedHosts = null;
    if (!Array.isArray(hosts) || hosts.length > 512 ||
        hosts.some(host => typeof host !== "string" || !host || host.length > 253 ||
            automationHost("https://" + host) !== host)) return;
    blockedHosts = new Set(hosts);
    tabAccessProbes.clear();
    for (const [id, wait] of tabsAwaitingAccess) {
        if (blockedHosts.has(automationHost(wait.origin))) clearAwaitingAccess(id);
    }
}

async function loadSiteBlocks() {
    const revision = blockRevision;
    retryBlockReadAt = Infinity;
    try {
        const data = await browser.storage.local.get(BLOCKED_HOSTS_KEY);
        if (blockRevision === revision) installBlocks(data[BLOCKED_HOSTS_KEY] === undefined ? [] : data[BLOCKED_HOSTS_KEY]);
    } catch {
        if (revision === blockRevision) retryBlockReadAt = Date.now() + 5000;
    }
}

function siteRuleError() {
    return Object.assign(new Error(blockedHosts === null
        ? "MCPSafari could not verify local site preferences. Check the extension popup."
        : "MCPSafari site preferences prevent this action. Do not retry or request access."), {
        code: "policy_denied", retryable: false, recoveryAction: "inspect_error",
    });
}

async function requireSiteRules() {
    if (blockedHosts === null) {
        if (Date.now() >= retryBlockReadAt) siteRulesReady = loadSiteBlocks();
        const read = siteRulesReady;
        const revision = blockRevision;
        try { await withDeadline(read, PERMISSION_PROBE_TIMEOUT_MS); } catch {
            if (read === siteRulesReady && revision === blockRevision) {
                blockRevision++; // Supersede a hung read, including a late success.
                retryBlockReadAt = Date.now() + 5000;
            }
            throw siteRuleError();
        }
        if (blockedHosts === null) throw siteRuleError();
    }
}

function siteBlocked(url) {
    return blockedHosts === null || (blockedHosts.size > 0 && blockedHosts.has(automationHost(url)));
}

async function regularActiveTab() {
    const id = await userActiveTabId();
    const tab = await withDeadline(browser.tabs.get(id), PERMISSION_PROBE_TIMEOUT_MS);
    if (!tab || tab.incognito !== false || tab.active !== true) throw siteRuleError();
    return tab;
}

async function listSiteBlocks() {
    try {
        await requireSiteRules();
        await regularActiveTab();
        return { hosts: [...blockedHosts].sort() };
    } catch { return {}; }
}

async function setSiteBlock(message) {
    if (blockWritePending) return { ok: false };
    blockWritePending = true;
    try {
        await requireSiteRules();
        const tab = await regularActiveTab();
        if (blockedHosts === null) return { ok: false };
        const remove = message.type === "removeSiteBlock";
        const add = message.type === "addSiteBlock";
        const host = remove || add ? message.host : automationHost(message.origin);
        const blocked = add ? true : remove ? false : message.blocked;
        if (add && (typeof host !== "string" || !/^[a-z0-9.-]+$|^\[[a-f0-9:]+\]$/.test(host) ||
            host.includes("..") || host.startsWith(".") || automationHost("https://" + host) !== host)) {
            return { ok: false, reason: "host" };
        }
        if (typeof blocked !== "boolean" || !host || host.length > 253) return { ok: false };
        if (!add && (remove ? !blockedHosts.has(host) : originOfUrl(tab.url) !== message.origin)) return { ok: false };
        const updated = new Set(blockedHosts);
        if (blocked) updated.add(host);
        else updated.delete(host);
        if (updated.size > 512) return { ok: false, reason: "limit" };
        const revision = blockRevision;
        const hosts = [...updated].sort();
        await browser.storage.local.set({ [BLOCKED_HOSTS_KEY]: hosts });
        // storage.onChanged can arrive before set resolves.
        if (revision === blockRevision) installBlocks(hosts);
        return { ok: blockedHosts !== null && blockedHosts.has(host) === blocked };
    } catch {
        return { ok: false };
    } finally { blockWritePending = false; }
}

async function checkAutomationTab(tabId, includeFrames = false) {
    if (blockedHosts?.size === 0) return;
    try {
        const tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_PROBE_TIMEOUT_MS);
        if (!tab?.url || siteBlocked(tab.url) || siteBlocked(tab.pendingUrl)) throw siteRuleError();
        if (includeFrames && /^https?:/i.test(tab.url)) {
            // A snapshot, screenshot or selector can cross frame boundaries.
            // Refuse the entire command when a protected frame is present.
            const frames = await withDeadline(browser.webNavigation.getAllFrames({ tabId }), PERMISSION_PROBE_TIMEOUT_MS);
            if (!Array.isArray(frames) || !frames.length || frames.some(frame => siteBlocked(frame.url))) throw siteRuleError();
        }
    } catch { throw siteRuleError(); }
}

function cookieDomainBlocked(domain) {
    if (blockedHosts === null) return true;
    for (const host of blockedHosts) {
        if (domain === host || host.endsWith("." + domain) || domain.endsWith("." + host)) return true;
    }
    return false;
}

async function enforceSiteBlocks(action, params) {
    await requireSiteRules();
    if (!blockedHosts.size) return;
    if ((action === "tabs_create" || action === "navigate") && siteBlocked(params.url)) throw siteRuleError();
    if (action === "clear_cookies") {
        const domain = String(params.target?.domain ?? params.host?.domain ?? params.domain).toLowerCase();
        if (cookieDomainBlocked(domain)) throw siteRuleError();
    }
    // Passive reads use an installed listener only, never frame enumeration.
    if (params.tabId != null) {
        const inspectFrames = actsOnATab(action) && !params.backgroundOnly && !params.requireHidden && action !== "navigate";
        await checkAutomationTab(params.tabId, inspectFrames);
    }
}
