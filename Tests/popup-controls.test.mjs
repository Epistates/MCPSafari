import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const resources = new URL("../MCPSafari/MCPSafari Extension/Resources/", import.meta.url);
const source = readFileSync(new URL("popup.js", resources), "utf8");
const html = readFileSync(new URL("popup.html", resources), "utf8");
const origin = "https://docs.example:8443";

async function popup(access = { origin, allowed: true, privateWindow: false }) {
    let ready;
    const messages = [];
    const replies = {
        tabAccess: () => access,
        setSiteBlock: () => ({ ok: true }),
        refreshConnections: () => ({ ports: [] }),
    };
    function element() {
        const attrs = new Map();
        return {
            writes: 0,
            children: [],
            set textContent(value) { this.text = value; this.children = []; },
            get textContent() { return this.text; },
            append(...children) { this.children.push(...children); },
            appendChild(child) { this.append(child); },
            set innerHTML(value) { this.html = value; this.writes++; },
            addEventListener(event, fn) { this[event] = fn; },
            setAttribute(key, value) { attrs.set(key, value); },
            removeAttribute(key) { attrs.delete(key); },
            getAttribute(key) { return attrs.get(key); },
            focus() { document.activeElement = this; },
        };
    }
    const nodes = Object.fromEntries([...html.matchAll(/ id="(.*?)"/g)].map(match => [match[1], element()]));
    nodes["site-blocks"].hidden = true;
    const document = {
        addEventListener(_, listener) { ready = listener; },
        getElementById: id => nodes[id],
        createElement: element,
    };
    const browser = {
        runtime: {
            getManifest: () => ({ version: "1.0" }),
            async sendMessage(message) {
                messages.push({ ...message });
                return replies[message.type]();
            },
        },
    };
    const context = vm.createContext({
        browser, document, URL, setInterval() {}, window: { addEventListener() {} },
    });
    vm.runInContext(source, context);
    await ready();
    return { nodes, document, button: nodes["site-block"], messages, replies, context };
}

test("block and unblock use the exact active origin, preserve focus and recheck Safari after unblocking", async () => {
    const { nodes, button, document, messages, replies, context } = await popup();
    assert.equal(button.getAttribute("aria-label"), "Block automation for docs.example");
    assert.match(html, /Subdomains are separate/);
    assert.match(html, /Websites &rarr; MCPSafari &rarr; Deny/);
    button.focus();
    const previous = Promise.withResolvers();
    replies.tabAccess = () => previous.promise;
    const poll = context.refreshSite();
    await button.click();
    previous.resolve({ origin, allowed: true });
    await poll;
    assert.equal(button.textContent, "Unblock");
    assert.match(nodes.site.html, /Automation blocked/);
    assert.doesNotMatch(nodes.site.html, /Allowed|Allow this site/);
    assert.deepEqual(messages.at(-1), { type: "setSiteBlock", origin, blocked: true });
    replies.tabAccess = () => ({ origin, allowed: false, privateWindow: false });
    await button.click();
    assert.deepEqual(messages.slice(-2), [{ type: "setSiteBlock", origin, blocked: false }, { type: "tabAccess" }]);
    assert.match(nodes.site.html, /No access/);
    assert.equal(document.activeElement, button);
});

test("private, unavailable and non-website tabs cannot edit site preferences", async () => {
    for (const access of [
        { origin, privateWindow: true }, { origin, blocked: true, privateWindow: true },
        { origin, rulesUnavailable: true }, { origin: null }, { origin: "file:///test" },
    ]) {
        const { button, messages, nodes } = await popup(access);
        assert.equal(nodes["site-actions"].hidden, true);
        assert.equal(nodes["site-blocks"].hidden, true);
        await button.click();
        assert.ok(messages.every(m => m.type !== "setSiteBlock"));
        if (access.rulesUnavailable) assert.match(nodes.site.html, /Could not load/);
        if (access.privateWindow) assert.match(nodes.site.html, /regular window/);
    }
});

test("blocked sites load only when expanded and after edits, without having to visit a site", async () => {
    const { nodes, context, replies, messages, document } = await popup();
    const details = nodes["site-blocks"];
    const list = nodes["site-list"];
    assert.equal(details.hidden, false);
    assert.ok(messages.every(m => m.type !== "listSiteBlocks"));
    details.open = true;
    replies.listSiteBlocks = () => ({ hosts: ["other.example"] });
    await details.toggle();
    const [label, remove] = list.children[0].children;
    assert.equal(label.textContent, "other.example");
    assert.equal(remove.getAttribute("aria-label"), "Unblock other.example");
    await context.refreshSite();
    assert.equal(messages.filter(m => m.type === "listSiteBlocks").length, 1);
    replies.removeSiteBlock = () => ({ ok: true });
    replies.listSiteBlocks = () => ({ hosts: [] });
    remove.focus();
    await remove.click();
    assert.deepEqual(messages.find(m => m.type === "removeSiteBlock"), { type: "removeSiteBlock", host: "other.example" });
    assert.equal(list.textContent, "No blocked sites.");
    assert.equal(document.activeElement, nodes["site-summary"]);
    assert.equal(messages.filter(m => m.type === "listSiteBlocks").length, 2);
});

test("a delayed list response cannot expose preferences after switching to a private window", async () => {
    const { nodes, context, replies } = await popup();
    const details = nodes["site-blocks"];
    const list = nodes["site-list"];
    details.open = true;
    const response = Promise.withResolvers();
    replies.listSiteBlocks = () => response.promise;
    const opening = details.toggle();
    replies.tabAccess = () => ({ origin, privateWindow: true });
    await context.refreshSite();
    response.resolve({ hosts: ["private.example"] });
    await opening;
    assert.equal(details.hidden, true);
    assert.equal(details.open, false);
    assert.equal(list.children.length, 0);
    assert.equal(list.textContent, "");
});

test("duplicate clicks and polling never repeat a failed preference write", async () => {
    const { nodes, button, replies, context, messages } = await popup();
    const result = Promise.withResolvers();
    replies.setSiteBlock = () => result.promise;
    const write = button.click();
    assert.equal(button.getAttribute("aria-disabled"), "true");
    await button.click();
    await context.refreshSite();
    result.resolve({ ok: false });
    await write;
    await context.refreshSite();
    assert.match(nodes["site-error"].textContent, /Could not confirm/);
    assert.equal(button.textContent, "Block automation");
    assert.equal(messages.filter(m => m.type === "setSiteBlock").length, 1);
    assert.equal(nodes.site.writes, 1);
    replies.tabAccess = () => ({ origin: "https://elsewhere.example" });
    await context.refreshSite();
    assert.equal(nodes["site-error"].textContent, "");
});

test("port controls keep keyboard focus across status changes and avoid identical redraws", async () => {
    const { nodes, document, context } = await popup();
    const list = nodes.connections;
    const replacement = { focus() { document.activeElement = this; } };
    list.appendChild = row => { list.row = row; };
    list.querySelectorAll = () => [];
    list.querySelector = selector => {
        assert.equal(selector, '.btn-remove[data-port="8089"]');
        return replacement;
    };
    const row = { port: 8089, state: "connecting" };
    context.renderConnections([row]);
    assert.match(list.row.html, /aria-label="Reconnect port 8089"/);
    assert.match(list.row.html, /aria-label="Remove port 8089"/);
    const count = list.writes;
    document.activeElement = { dataset: { port: "8089" }, classList: { contains: key => key === "btn-remove" } };
    context.renderConnections([{ ...row }]);
    assert.equal(list.writes, count);
    context.renderConnections([{ ...row, state: "connected" }]);
    assert.equal(document.activeElement, replacement);
});

test("the user can block an unchecked site before explicitly asking Safari for permission", async () => {
    const { nodes, messages, context, replies } = await popup({ origin, privateWindow: false, unchecked: true });
    await context.refreshSite();
    assert.match(nodes.site.html, /Not checked/);
    assert.equal(nodes["site-check"].hidden, false);
    assert.equal(nodes["site-actions"].hidden, false);
    assert.ok(messages.every(m => !m.checkOrigin));
    replies.tabAccess = () => ({ origin, privateWindow: false, allowed: true });
    await nodes["site-check"].click();
    assert.deepEqual(messages.at(-1), { type: "tabAccess", checkOrigin: origin });
    assert.equal(nodes["site-check"].hidden, true);
    assert.match(nodes.site.html, /Allowed/);
    replies.tabAccess = () => ({ origin, privateWindow: false, reload: true });
    await context.refreshSite();
    assert.match(nodes.site.html, /Reload needed/);
    assert.doesNotMatch(nodes.site.html, /Safari Settings/);
    assert.equal(messages.filter(m => m.checkOrigin).length, 1);
});

test("search filters locally and adding a block never navigates or checks website access", async () => {
    const { nodes, replies, messages } = await popup();
    const details = nodes["site-blocks"];
    const query = nodes["block-query"];
    const add = nodes["block-add"];
    const hosts = ["first.example", "second.example"];
    replies.listSiteBlocks = () => ({ hosts });
    details.open = true;
    await details.toggle();
    query.value = "SECOND";
    query.input();
    assert.equal(nodes["site-list"].children.length, 1);
    query.value = "second.example";
    query.input();
    assert.equal(add.disabled, true);
    query.value = " New.Example ";
    query.input();
    assert.equal(add.disabled, false);
    replies.addSiteBlock = () => ({ ok: true });
    await add.click();
    assert.deepEqual(messages.find(m => m.type === "addSiteBlock"), { type: "addSiteBlock", host: "new.example" });
    assert.ok(messages.every(m => !m.checkOrigin));
    assert.equal(query.value, "");
});

test("manual port input validates strictly, supports Enter, and reports invalid ports", async () => {
    const { nodes, messages, replies, context } = await popup();
    replies.addPort = () => ({ ok: true });
    replies.getStatus = () => ({ ports: [] });

    assert.equal(context.parseManualPort("8089"), 8089);
    assert.equal(context.parseManualPort("1024"), 1024);
    assert.equal(context.parseManualPort("65535"), 65535);
    for (const bad of ["", "80", "1023", "65536", "8089abc", "80.5"]) {
        assert.equal(context.parseManualPort(bad), null, `expected ${bad} to be rejected`);
    }

    nodes["port-input"].value = "80";
    await nodes["add-btn"].click();
    assert.match(nodes["port-error"].textContent, /1024 to 65535/);
    assert.ok(messages.every(m => m.type !== "addPort"));

    nodes["port-input"].input();
    assert.equal(nodes["port-error"].textContent, "");

    nodes["port-input"].value = "9090";
    let prevented = false;
    nodes["port-input"].keydown({ key: "Enter", preventDefault() { prevented = true; } });
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal(prevented, true);
    assert.deepEqual(messages.find(m => m.type === "addPort"), { type: "addPort", port: 9090 });
    assert.equal(nodes["port-input"].value, "");
});
