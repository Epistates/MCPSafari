/**
 * Dialog automation is opt-in: handle_dialog arms one dialog for 30 seconds.
 *
 * Loaded into two worlds, each with a window and an alert, confirm and prompt
 * of its own. In the page's world it answers the page's dialogs, and the
 * content script asks it by message. In the content scripts' isolated world it
 * answers the dialogs opened by the agent's code, which javascript_tool runs
 * there when the page's Content Security Policy forbids eval; content-io.js
 * arms and reads it directly, and the page cannot reach it. An arm is made in
 * both, and the first dialog in either world uses it up in both.
 */
(() => {
    if (window.__mcpDialogInterceptorLoaded) return;
    window.__mcpDialogInterceptorLoaded = true;

    const MAX_DIALOGS = 100;
    const MAX_TEXT = 4096;
    const capturedDialogs = [];
    let droppedDialogs = 0;
    let policy = null;
    let timer;
    let originals = {};
    const wrappers = {};

    // A dialog answered in one world uses up the arm the other holds, before
    // anything else runs: agent code that asks and then clicks a button whose
    // handler asks too would otherwise have both answered. An event dispatched
    // on the window reaches the listeners in both worlds before the dispatch
    // returns. It carries only the fact that a dialog was answered, so a page
    // that sends it itself gets native dialogs, as with nothing armed, and no
    // more. The listener goes in the capture phase at document_start, ahead of
    // any listener the page could add to stop it.
    const DIALOG_ANSWERED = "MCPSafariDialogAnswered";

    // A cut that ends between the halves of a surrogate pair leaves text that
    // is not valid Unicode. This file also runs in the page's world, which cannot
    // read content-core.js, which carries the same text; Tests/safe-truncation.test.mjs
    // fails if the copies drift, so change them together.
    //
    // BEGIN safe-truncate
    function clipText(text, max) {
        if (text.length <= max) return text;
        const end = (text.charCodeAt(max - 1) & 0xFC00) === 0xD800 ? max - 1 : max;
        return text.slice(0, end);
    }
    // END safe-truncate
    const bounded = (value) => clipText(String(value ?? ""), MAX_TEXT);

    function restore() {
        clearTimeout(timer);
        policy = null;
        for (const type of ["alert", "confirm", "prompt"]) {
            // Do not overwrite a patch installed by the page after ours.
            if (window[type] === wrappers[type]) window[type] = originals[type];
        }
    }

    for (const type of ["alert", "confirm", "prompt"]) {
        wrappers[type] = function (...args) {
            const current = policy;
            if (!current || Date.now() >= current.expiresAt) {
                restore();
                return originals[type].apply(this, args);
            }
            // Consume before calling anything page-controlled or re-entrant.
            restore();
            const result = type === "alert" ? undefined
                : current.action !== "accept" ? (type === "confirm" ? false : null)
                : type === "confirm" ? true : (current.promptText ?? String(args[1] ?? ""));
            const message = String(args[0] ?? "");
            const defaultValue = type === "prompt" ? String(args[1] ?? "") : null;
            if (capturedDialogs.length >= MAX_DIALOGS) {
                capturedDialogs.shift();
                droppedDialogs++;
            }
            capturedDialogs.push({
                // The call that reads this may carry an action of its own,
                // which says nothing about how the page was answered.
                action: current.action,
                type, message: bounded(message),
                defaultValue: defaultValue === null ? null : bounded(defaultValue),
                result: typeof result === "string" ? bounded(result) : result,
                truncated: message.length > MAX_TEXT || (defaultValue?.length ?? 0) > MAX_TEXT
                    || (typeof result === "string" && result.length > MAX_TEXT),
            });
            window.dispatchEvent(new Event(DIALOG_ANSWERED));
            return result;
        };
    }

    function arm(params) {
        restore();
        originals = Object.fromEntries(["alert", "confirm", "prompt"].map((type) => [type, window[type]]));
        policy = {
            action: params.action === "accept" ? "accept" : "dismiss",
            promptText: params.promptText == null ? null : bounded(params.promptText),
            expiresAt: Date.now() + 30_000,
        };
        for (const type of ["alert", "confirm", "prompt"]) window[type] = wrappers[type];
        timer = setTimeout(restore, 30_000);
    }

    const armedNow = () => (policy && Date.now() < policy.expiresAt
        ? { action: policy.action, expiresInMs: policy.expiresAt - Date.now() }
        : null);

    // The oldest dialog answered and not yet read, as a read reports it, or null.
    function takeAnswered() {
        if (!capturedDialogs.length) return null;
        const dialog = capturedDialogs.shift();
        const dropped = droppedDialogs;
        droppedDialogs = 0;
        return { handled: true, ...dialog, alreadyHandled: true, droppedDialogs: dropped };
    }

    window.addEventListener("pagehide", restore);
    window.addEventListener(DIALOG_ANSWERED, restore, true);

    // The content scripts' namespace exists only in their isolated world.
    const content = window.__mcpSafari;
    if (content) {
        content.loaded.add("dialog");
        Object.assign(content, { armIsolatedDialog: arm, takeIsolatedDialog: takeAnswered });
        return;
    }

    // A dialog that has already come is the answer, and the call arms nothing,
    // whatever it says. `action` used to be required, so agents written then
    // pass one on every read, and arming on it would open a window in which
    // the next dialog, one nobody expected, is answered for them.
    //
    // Otherwise a call with an action arms, and one without only reads. Arming
    // on every call let a read turn an armed dismiss into an accept, and keeping
    // the first policy for its 30 seconds meant an agent that armed accept and
    // then decided to dismiss a delete confirmation could not say so. Arming
    // replaces whatever was armed and restarts the 30 seconds.
    window.__mcpHandleDialog = (params = {}) => {
        const answered = takeAnswered();
        if (answered) return answered;
        if (params.action != null) arm(params);
        const next = armedNow();
        if (!next) return { handled: false, armed: false };
        return {
            handled: false, armed: true, action: next.action, expiresInMs: next.expiresInMs, dialogsRemaining: 1,
            // A read, which changed nothing, rather than the call that armed.
            ...(params.action == null ? { alreadyArmed: true } : {}),
        };
    };
    window.__mcpGetPendingDialogs = () => capturedDialogs.map((dialog) => ({ ...dialog }));
    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "MCPSafariContent" || message.type !== "handle_dialog") return;
        window.postMessage({
            source: "MCPSafariPage", id: message.id,
            data: window.__mcpHandleDialog(message.params || {}),
        }, "*");
    });
})();
