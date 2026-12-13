"use strict";

// Talking to content scripts, and routing across a page's frames.

// --- Content Script Communication ------------------------------------

// Native file selection is bound to an installed top-frame listener. No
// fallback, frame search, activation or second send after a missing reply.
async function nativePickerMessage(action, params) {
    const unavailable = () => Object.assign(new Error("Could not confirm the native file selection. Inspect Safari before repeating."), {
        code: "outcome_unverified", retryable: false, recoveryAction: "inspect_error",
    });
    const { tabId, transfer } = params;
    const arm = action === "picker_arm";
    if (params.nativePicker !== true || params.userPicker || params.previewSelector || params.verifyPreview ||
        typeof transfer?.id !== "string" || !transfer.id || transfer.frameId !== 0 ||
        (params.frameId != null && params.frameId !== 0) || (params.uid != null && frameOfUid(params.uid) !== 0) ||
        (arm && ((params.uid != null) === (params.selector != null)))) throw unavailable();
    const tab = await browser.tabs.get(tabId);
    if (!siteIsGranted(tab.url)) throw permissionRequiredError(originOfUrl(tab.url), false);
    if (tab.id !== tabId || !tab.title || tab.active !== true || tab.incognito !== false ||
        !tab.url?.startsWith("https://")) throw unavailable();
    const win = await browser.windows.get(tab.windowId);
    if (win.id !== tab.windowId || win.state === "minimized" || (arm && win.focused !== true)) throw unavailable();
    const message = { action, frameId: 0, params: { ...params, permittedOrigins: [originOfUrl(tab.url)] } };
    let data;
    try {
        data = unpackReply(await withDeadline(browser.tabs.sendMessage(tabId, message, { frameId: 0 }),
            action === "picker_result" ? 46000 : 1000), message);
    } catch (error) {
        if (error?.code === "picker_cancelled") throw error;
        throw unavailable();
    }
    const peers = (await browser.tabs.query({ windowId: tab.windowId })).filter(peer => peer.url === tab.url);
    if (peers.length !== 1 || peers[0].id !== tabId || peers[0].active !== true || peers[0].windowId !== tab.windowId ||
        peers[0].incognito !== false || peers[0].title !== tab.title) throw unavailable();
    if (action === "picker_status" && data?.opened === true) return { opened: true };
    if (action === "picker_result" && data?.pickerVerified === true && data.files === 1) return { pickerVerified: true, files: 1 };
    if (!arm || data?.kind !== "file" || data.href !== tab.url || typeof data.id !== "string" || !data.id) throw unavailable();
    const { x, y, width, height, pageWidth } = data;
    if (![x,y,width,height,pageWidth].every(Number.isFinite) || width <= 0 || height <= 0 || pageWidth <= 0) throw unavailable();
    return {
        x, y, width, height, pageWidth, kind: "file",
        idDigest: await sha256Hex(data.id), addressDigest: await sha256Hex(tab.url),
        nativeTarget: { left: win.left, top: win.top, width: win.width, height: win.height,
            title: tab.title, urlDigest: await sha256Hex(tab.url.split("#")[0]) },
    };
}

// --- Frame Routing ---------------------------------------------------

// content.js runs in every frame, each with its own uid counter, so a uid
// names the frame that minted it. That keeps frames out of the tool contract:
// nothing takes a frameId, the uid carries it.
const UID_PATTERN = /^f(\d+)e\d+$/;

function frameOfUid(value) {
    const match = UID_PATTERN.exec(String(value ?? ""));
    return match ? Number(match[1]) : null;
}

// The top frame is still worth reading when the page's frames cannot be
// listed, so the call degrades to it. `enumerated` is what keeps that from
// being silent: a caller that builds a whole-page answer has to say it only
// saw the top frame, the same way it says so for a frame that will not answer.
async function listFrames(tabId) {
    // Listing frames is a call into the page like any other: on an origin Safari
    // has not decided it parks on the permission dialog, so the caller waited out
    // the bridge timeout instead of hearing `permission_required`. Outside the
    // try below, because a refusal must not read as "frames unavailable".
    await ensureTabAccess(tabId);
    try {
        const frames = await browser.webNavigation.getAllFrames({ tabId });
        if (frames && frames.length > 0) return { frames: parentsFirst(frames), enumerated: true };
    } catch (err) {
        console.warn("[MCPSafari] Frame enumeration failed:", err);
    }
    return { frames: [{ frameId: 0, parentFrameId: -1, url: "" }], enumerated: false };
}

// `getAllFrames` lists a tab's frames in no promised order, and the frames are
// asked in the order they are listed: a snapshot's budget and `find`'s cap go
// to whichever come first, and a selector is tried in turn. A large iframe
// listed ahead of the top frame could spend the whole snapshot, which then came
// back empty, or fill `find` before the top document was searched. So the top
// frame goes first, then each frame after its parent, and otherwise as listed.
function parentsFirst(frames) {
    const listed = new Set(frames.map((frame) => frame.frameId));
    const placed = new Set();
    const ready = (frame) => frame.frameId === 0
        || !listed.has(frame.parentFrameId) || placed.has(frame.parentFrameId);
    const waiting = [...frames.filter((frame) => frame.frameId === 0), ...frames.filter((frame) => frame.frameId !== 0)];
    const ordered = [];
    while (waiting.length > 0) {
        const at = waiting.findIndex(ready);
        // Only a list that names a frame as its own ancestor has none ready, and
        // that must not hang the call: the rest go as listed.
        const [frame] = waiting.splice(Math.max(at, 0), 1);
        placed.add(frame.frameId);
        ordered.push(frame);
    }
    return ordered;
}

// How a whole-page answer says what it could not read: one entry per frame that
// would not answer, and one for a frame list that could not be read at all.
// Not a frame, so the second has no id or origin to give. It takes the same list
// because the caller's question is the same: is this the whole page?
function unreachableFrame(frame) {
    return { frameId: frame.frameId, origin: originOfUrl(frame.url) };
}

/** @typedef {{ frameId: number | null, origin: string | null, reason?: string }} UnreachableFrame */
/** @type {UnreachableFrame} */
const FRAME_ENUMERATION_FAILED = { frameId: null, origin: null, reason: "frame_enumeration_failed" };

// The most matches one `find` returns, the cap content-target.js applies in
// each frame. The cap is documented per call, so a page is held to it as a
// whole; joining every frame's list let a page with four frames return 200.
const MAX_FIND_RESULTS = 50;

// A frame whose document refuses the content script (a sandboxed or already
// unloaded one) must not fail the whole call, so a miss is set aside, but not
// forgotten: the caller is told which frames were not searched. The frames are
// searched top first, and those after the cap is reached are not asked at all.
async function findAcrossFrames(tabId, message) {
    const { frames, enumerated } = await listFrames(tabId);
    const matches = [];
    const limit = message.params?.unique ? MAX_FIND_RESULTS : Math.min(MAX_FIND_RESULTS, message.params?.limit ?? MAX_FIND_RESULTS);
    const unreachable = enumerated ? [] : [{ ...FRAME_ENUMERATION_FAILED }];
    for (const frame of frames) {
        if (matches.length >= limit) break;
        try {
            const found = await sendToContentScript(tabId, message, frame.frameId);
            matches.push(...(found || []).slice(0, limit - matches.length));
        } catch (err) {
            if (frame.frameId === 0) throw err;
            unreachable.push(unreachableFrame(frame));
        }
    }
    return { matches, unreachable };
}

// The only failures that mean "the target is not in this frame". Anything else
// means the frame resolved the target and the action did not go through, which
// is already the caller's answer.
//
// `permission_required` is in here because that frame could not be asked at
// all, so another one is still worth trying. `wait_timeout` is in here for the
// same reason, which is why `wait` does not use the sequential path below.
const FRAME_MISS_CODES = new Set(["target_not_found", "wait_timeout", "permission_required"]);

// Targeting by selector or text has no frame in it, so the frames are tried in
// order and the first that resolves the target wins. The top frame is tried
// first (`parentsFirst`), which keeps single-frame pages behaving exactly as before.
async function sendToFirstMatchingFrame(tabId, message) {
    const { frames } = await listFrames(tabId);
    // Asked of every frame at once rather than in turn. A `wait` whose selector
    // never appears costs its entire timeout in each frame otherwise, so a page
    // with a few iframes runs past the server's bridge timeout and the agent
    // gets a generic failure in place of the `wait_timeout` the content script
    // built for it. Racing is also what the caller meant: wait until this shows
    // up anywhere. Nothing is mutated, so there is no double-action risk here.
    if (message.action === "wait") return waitInAnyFrame(tabId, message, frames);

    let firstMiss;
    for (const frame of frames) {
        try {
            return await sendToContentScript(tabId, message, frame.frameId);
        } catch (err) {
            // Carrying on past a frame that found the target would act in a
            // frame the caller never meant, and for a `click` that already
            // fired before throwing it would fire a second time.
            if (!FRAME_MISS_CODES.has(err.code)) throw err;
            if (!firstMiss) firstMiss = err;
        }
    }
    throw firstMiss || new Error("No frame handled the request");
}

let nextFrameWait = 0;
async function waitInAnyFrame(tabId, message, frames) {
    const waitId = String(++nextFrameWait) + "-" + Math.random().toString(36).slice(2);
    const pending = new Set(frames.map((frame) => frame.frameId));
    const request = { ...message, params: { ...message.params, waitId } };
    try {
        return await Promise.any(
            frames.map(({ frameId }) => sendToContentScript(tabId, request, frameId).finally(() => pending.delete(frameId)))
        );
    } catch (err) {
        // Every frame failed. The AggregateError itself carries no tool error
        // code, so report one of the real ones and keep `wait_timeout` and its
        // recovery action intact. Read off `errors` rather than tested with
        // `instanceof`, which is false for an AggregateError raised in another
        // realm than the one this code is evaluated in.
        const reasons = Array.isArray(err && err.errors) ? err.errors : [];
        throw reasons.find((reason) => reason && reason.code) || reasons[0] || err;
    } finally {
        // Best effort only. Never inject into a frame just to cancel a wait.
        for (const frameId of pending) {
            try {
                void browser.tabs.sendMessage(tabId, { action: "cancel_wait", params: { waitId }, frameId }, { frameId }).catch(() => {});
            } catch (_) {}
        }
    }
}

// Reads the whole tab as one tree by asking each frame for its own and hanging
// each result on the <iframe> that hosts it, so an agent sees the page the way
// a person does instead of a top frame with holes in it.
//
// The node limit and the character budget are the snapshot's, not each
// frame's: asked with the same ones, every frame spent them in full, so
// `maxNodes` held for none but a single-frame page, and a page with enough
// frames ran past the bridge's reply limit and failed outright instead of
// being cut. Each frame reports what it left (`budgetLeft`), the next is asked
// with that, and the frames after it runs out are not asked.
async function snapshotAcrossFrames(tabId, params) {
    const { frames, enumerated } = await listFrames(tabId);
    const trees = new Map();
    const unreachable = enumerated ? [] : [{ ...FRAME_ENUMERATION_FAILED }];
    let left = null;
    let cut = false;
    for (const frame of frames) {
        if (left && (left.nodes <= 0 || left.chars <= 0)) {
            cut = true;
            break;
        }
        const frameParams = left ? { ...params, maxNodes: left.nodes, charsLeft: left.chars } : params;
        try {
            const tree = await sendToContentScript(
                tabId,
                { action: "snapshot", params: frameParams },
                frame.frameId
            );
            if (tree) {
                if (tree.budgetLeft) left = tree.budgetLeft;
                delete tree.budgetLeft;
                // A frame cut short leaves the whole page short.
                if (tree.truncated) cut = true;
                trees.set(frame.frameId, tree);
            }
        } catch (err) {
            if (frame.frameId === 0) throw err;
            // A subframe that will not answer leaves a hole, and a tree with a
            // silent hole in it is the exact thing cross-frame snapshots were
            // built to avoid. Safari grants "Always Allow on This Website" for
            // the top level only, so this is the ordinary case on a page with
            // third-party frames, not an exotic one.
            unreachable.push(unreachableFrame(frame));
        }
    }

    const childFrames = new Map();
    for (const frame of frames) {
        if (frame.frameId === 0) continue;
        const siblings = childFrames.get(frame.parentFrameId) || [];
        siblings.push(frame);
        childFrames.set(frame.parentFrameId, siblings);
    }

    const root = trees.get(0);
    if (root) {
        spliceFrames(root, 0, childFrames, trees);
        // Frames the budget left unread are not unreachable: they would have
        // answered, and are missing only because the snapshot was full. The
        // root says the tree was cut instead.
        if (cut) root.truncated = true;
        if (unreachable.length > 0) root.unreachableFrames = unreachable;
    }
    return root;
}

function stripFrameSources(node) {
    delete node.frameSrc;
    for (const child of node.children ?? []) stripFrameSources(child);
}

function collectFrameHosts(node, hosts = []) {
    if (!node || typeof node !== "object") return hosts;
    if (typeof node.frameSrc === "string") hosts.push(node);
    for (const child of node.children || []) collectFrameHosts(child, hosts);
    return hosts;
}

// getAllFrames reports each frame's URL but not which element hosts it. A host
// that carries its frame's id is matched on that; one without, from a Safari
// that can't say, on the resolved src, identical srcs in document order. A
// frame whose host cannot be identified is attached to the parent tree rather
// than dropped.
function spliceFrames(tree, frameId, childFrames, trees) {
    const children = childFrames.get(frameId) || [];
    const hosts = collectFrameHosts(tree);
    const claimed = new Set();
    const orphans = [];

    for (const frame of children) {
        const subtree = trees.get(frame.frameId);
        if (!subtree) continue;
        spliceFrames(subtree, frame.frameId, childFrames, trees);

        const host = hosts.find((h) => !claimed.has(h) && h.frameId === frame.frameId)
            || hosts.find((h) => !claimed.has(h) && h.frameId === undefined && h.frameSrc === frame.url);
        if (host) {
            claimed.add(host);
            host.children = [subtree];
        } else {
            orphans.push(subtree);
        }
    }

    if (orphans.length > 0) {
        tree.children = (tree.children || []).concat(orphans);
        tree.unmatchedFrames = orphans.length;
    }
    for (const host of hosts) {
        delete host.frameSrc;
        delete host.frameId;
    }
}

// Routes one content action. Frames are an implementation detail here: a uid
// says which frame owns the element, a search spans them all, and everything
// else stays on the top frame where it always ran.
async function dispatchToContent(action, params, message) {
    const payload = message || { action, params };
    // A list search can move content before it misses. Never try another frame.
    if (action === "scroll_into_view" || action === "type_keys" || action === "open_aria_option" || action === "traverse_aria_options") {
        return sendToContentScript(params.tabId, payload, frameOfUid(params.uid) ?? params.frameId ?? 0);
    }
    // Old callers may omit frameId. Assertions, especially zero counts,
    // must never race an unrelated empty frame.
    if (action === "wait" && Object.keys(params).some((key) => key.startsWith("expect"))) {
        return sendToContentScript(params.tabId, payload, params.frameId ?? 0);
    }
    // A strict locator examines just one document. Never advance to a
    // different frame after a readiness failure or an ambiguous match.
    if (["click", "hover", "type_text", "select_option"].includes(action)
        && (params.actionTimeout !== undefined || params.role !== undefined || params.scope !== undefined)) {
        const frame = frameOfUid(params.uid) ?? params.frameId ?? 0;
        const deadline = Math.min(Date.now() + (params.actionTimeout ?? 3) * 1000,
            params.expectDeadline ?? Infinity, params.actionDeadlineMs ?? Infinity);
        return sendToContentScript(params.tabId, {
            ...payload, params: { ...payload.params, actionDeadlineMs: deadline },
        }, frame);
    }
    // Files being sent are held by the content script of the frame `stage_files`
    // found the target in, so everything after it about them goes to that frame.
    if (params.transfer) return sendToContentScript(params.tabId, payload, params.transfer.frameId);
    // A document-origin restriction disables frame searches. A UID already
    // identifies its document, which must receive the same origin check.
    const targetFrame = frameOfTarget(params);
    if (params.backgroundOnly || params.permittedOrigins || params.frameId !== undefined || (action === "snapshot" && params.selector)) {
        const data = await sendToContentScript(params.tabId, payload, params.frameId ?? targetFrame ?? 0);
        if ((action === "snapshot" || params.format === "snapshot") && data) {
            delete data.budgetLeft;
            stripFrameSources(data);
        }
        return data;
    }
    if (targetFrame !== null) {
        return sendToContentScript(params.tabId, payload, targetFrame);
    }

    if (action === "snapshot") return snapshotAcrossFrames(params.tabId, params);
    if (action === "read_page" && params.format === "snapshot") {
        return snapshotAcrossFrames(params.tabId, params);
    }

    if (action === "find") {
        const { matches, unreachable } = await findAcrossFrames(params.tabId, payload);
        // A list that is silently short looks complete, so a search that left
        // frames out says which, as a snapshot does. A complete one stays a
        // plain list.
        return unreachable.length > 0 ? { matches, unreachableFrames: unreachable } : matches;
    }

    if (FRAME_SEARCHING_ACTIONS.has(action) && targetsBySearch(action, params)) {
        return sendToFirstMatchingFrame(params.tabId, payload);
    }

    return sendToContentScript(params.tabId, payload, 0);
}

// Native typing focuses the field it names in the frame that holds it. With
// none named it types into whatever holds the keyboard; when that is inside an
// iframe, the top frame sees only the iframe, or, behind a closed shadow root,
// only the element hosting it. The frames are then asked in turn, and the one
// whose own document holds the keyboard answers for it.
async function prepareNativeTyping(tabId, params) {
    const message = { action: "prepare_native_input", params };
    const frame = frameOfTarget(params);
    if (frame !== null) return sendToContentScript(tabId, message, frame);
    if (params.selector) return sendToFirstMatchingFrame(tabId, message);

    let topRefusal;
    try {
        return await sendToContentScript(tabId, message, 0);
    } catch (err) {
        if (err.code !== "focus_elsewhere" && err.code !== "unsupported_native_target") throw err;
        topRefusal = err;
    }

    const { frames, enumerated } = await listFrames(tabId);
    const unreachable = enumerated ? [] : [{ ...FRAME_ENUMERATION_FAILED }];
    for (const child of frames) {
        if (child.frameId === 0) continue;
        try {
            return await sendToContentScript(tabId, message, child.frameId);
        } catch (err) {
            if (err.code === "focus_elsewhere") continue;
            if (["unsupported_native_target", "native_input_focus_failed", "target_not_found"].includes(err.code)) throw err;
            unreachable.push(unreachableFrame(child));
        }
    }
    if (topRefusal.code !== "focus_elsewhere") throw topRefusal;
    throw focusedFrameUnknownError(unreachable);
}

// The top frame's focus is on a frame, and no frame that answered holds the
// keyboard: it is in one that cannot be asked, or nowhere in the page.
function focusedFrameUnknownError(unreachable) {
    if (unreachable.length > 0) {
        const origins = [...new Set(unreachable.map((frame) => frame.origin).filter(Boolean))];
        const error = new Error(
            "The keyboard is inside an iframe MCPSafari cannot reach"
            + (origins.length > 0 ? ` (${origins.join(", ")})` : "")
            + ", so it cannot tell whether a text field there holds it, and typed nothing. "
            + "MCPSafari reaches such an iframe once the user allows it on that website."
        );
        error.code = "unsupported_native_target";
        error.retryable = false;
        error.recoveryAction = "ask_user";
        return error;
    }
    const error = new Error(
        "The page's focus is on an iframe, but no frame in it holds the keyboard, so typing would go to "
        + "whatever does: Safari's address bar or find bar, or another window. Click the field, then retry."
    );
    error.code = "native_input_focus_failed";
    error.retryable = true;
    error.recoveryAction = "retry";
    return error;
}

// The frame a call's uids name, or null when it names none. A drag names two
// elements, by either end, and one gesture cannot cross from one document into
// another, so ends in two frames are refused here: sent to either frame, the
// other end's uid is one that frame never minted.
function frameOfTarget(params) {
    const from = frameOfUid(params.fromUid);
    const to = frameOfUid(params.toUid);
    if (from !== null && to !== null && from !== to) {
        const error = new Error(
            `The two ends of the drag are in different frames (${params.fromUid} and ${params.toUid}). `
            + "A drag can only move within one page or iframe."
        );
        error.code = "invalid_input";
        error.recoveryAction = "fix_input";
        throw error;
    }
    return frameOfUid(params.uid) ?? from ?? to;
}

// Whether a call names its element by something only a search can place: a
// selector or text, which say nothing about the frame. `drag` and `form_input`
// spell their selectors their own way, and checking only `selector` and `text`
// sent both to the top frame alone. `form_input` fills the first frame holding
// any of its fields, which is right, because a form lives in one document; a
// frame where none matched has been left untouched, so moving on from it is safe.
function targetsBySearch(action, params) {
    if (action === "drag") return Boolean(params.fromSelector || params.toSelector);
    if (action === "form_input") return Object.keys(params.fields || {}).length > 0;
    return Boolean(params.selector || params.text);
}

// Acting on an element the caller named by selector or text: the element can
// live in any frame, so the search has to cross them.
const FRAME_SEARCHING_ACTIONS = new Set([
    "click",
    "type_text",
    "form_input",
    "select_option",
    "hover",
    "drag",
    "upload_file",
    "drop_file",
    "stage_files",
    "scroll",
    "scroll_to",
    "wait",
]);

// Passive reads never call ensureTabAccess, enumerate frames, execute a
// script, or attempt injection after a lost reply. A stored grant alone
// cannot tell whether this document has the current listener.
async function sendPassiveRead(tabId, message, frameId) {
    const { action, params } = message;
    const tool = action === "get_console_messages" ? "read_console"
        : action === "get_network_requests" ? "read_network" : action;
    if (!params.requireHidden) assertBackgroundAction(tool, params);
    let response;
    let dispatched = false;
    try {
        const tab = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS);
        if (params.requireHidden && (tab?.active !== false || tab.incognito)) throw passiveReadUnavailable();
        const origin = originOfUrl(tab?.url);
        if (siteBlocked(origin) || (blockedHosts?.size && frameId !== 0)) throw siteRuleError();
        if (!origin || !grantedOrigins.has(origin)) throw passiveReadUnavailable();
        // Pin a top-frame read to the origin we just checked. A redirect
        // between the ping and the request must not inherit that check.
        if ((frameId === 0 || params.requireHidden) && params.permittedOrigins && !params.permittedOrigins.includes(origin)) {
            throw Object.assign(new Error("This frame is outside the allowed origins."),
                { code: "policy_denied", retryable: false, recoveryAction: "ask_user" });
        }
        if (!(await withDeadline(contentScriptAnswers(tabId, frameId), PERMISSION_DEADLINE_MS))) {
            throw passiveReadUnavailable();
        }
        if (params.requireHidden) {
            // A selection or redirect can complete while the ping is in flight.
            const current = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS);
            if (current?.active !== false || current.incognito || originOfUrl(current.url) !== origin) throw passiveReadUnavailable();
        }
        const request = frameId === 0 ? { ...params, permittedOrigins: [origin] } : params;
        dispatched = true;
        response = await browser.tabs.sendMessage(tabId, { action, params: request, frameId }, { frameId });
    } catch (error) {
        if (dispatched && params.requireHidden && !isRepeatSafe(message)) throw replyLostError(action);
        if (error instanceof DeadlineExceeded || isNoReceiverError(error)) throw passiveReadUnavailable();
        throw error;
    }
    if (!response && params.requireHidden && !isRepeatSafe(message)) throw replyLostError(action);
    if (!response) throw passiveReadUnavailable();
    if (params.requireHidden && !response.error) {
        // In particular a wait can span a tab selection. Safari can still
        // report the document hidden if its now-active window is obscured.
        let current;
        try { current = await withDeadline(browser.tabs.get(tabId), PERMISSION_DEADLINE_MS); } catch { /* unverifiable */ }
        if (response.pageVisibility !== "hidden" || current?.active !== false || current.incognito ||
            !params.permittedOrigins.includes(originOfUrl(current.url))) {
            if (isRepeatSafe(message)) throw passiveReadUnavailable();
            throw Object.assign(new Error("Cannot verify the tab stayed inactive. Inspect the result before repeating."), {
                code: "outcome_unverified", retryable: false, recoveryAction: "inspect_error",
            });
        }
    }
    notePageVisibility(tabId, response);
    return unpackReply(response, message);
}

async function sendToContentScript(tabId, message, frameId = 0) {
    if (message.params?.backgroundOnly || message.params?.requireHidden) return sendPassiveRead(tabId, message, frameId);
    // The router has named the tab by now (`withResolvedTab`). Not defaulted to
    // the active tab here: a path that arrived without one would act on a page
    // nobody chose, and ignore the tab a server pinned.
    const resolvedTabId = tabId;
    // Before anything that can block on Safari's permission dialog. `wait` and
    // other long actions are unaffected: the probe is separate and short, and
    // the action keeps its own timing once access is established.
    await ensureTabAccess(resolvedTabId);
    // The frame learns its own id from the request it is answering.
    // Observation state never crosses into the page. It arms only after
    // listener preparation, immediately before a single mutation attempt.
    const { observation, ...payload } = message;
    message = { ...payload, frameId };
    // A stale listener must also refuse a secondary press, never reinterpret it.
    if (message.action === "click" && message.params?.contextClick) message.action = "context_click";
    const ask = () => browser.tabs.sendMessage(resolvedTabId, message, { frameId });

    // Safari's `tabs.sendMessage` does not throw when no content script is
    // listening: it resolves undefined, exactly as it does when the document
    // goes away before replying. After the fact the two cannot be told apart,
    // and guessing wrong either never injects (a tab opened before the extension
    // was enabled fails every action) or sends a click twice. So an action that
    // must not run twice asks first, with a message that changes nothing.
    const repeatable = isRepeatSafe(message);
    if (!repeatable || message.params?.permittedOrigins) await ensureListener(resolvedTabId, frameId);

    if (observation) {
        await observation.arm();
        observation.begin();
    }
    let response;
    try {
        response = await ask();
        // Cheaper than a ping for an action that can simply be asked again.
        if (!response && repeatable) {
            await injectContentScripts(resolvedTabId);
            response = await ask();
            if (!response && await holdsStaleContentScript(resolvedTabId, frameId)) throw pageNeedsReloadError();
        }
    } catch (err) {
        // The thrown form, which other engines use and the test fake does too.
        // The message never reached a page, so a second send repeats nothing.
        if (observation || ["context_click", "paste_file", "select_aria_option", "scroll_into_view", "form_submit",
            "type_keys", "open_aria_option", "traverse_aria_options", "upload_checked", "upload_picker", "drag_points"].includes(message.action) || !isNoReceiverError(err)) throw err;
        await injectContentScripts(resolvedTabId);
        response = await ask();
    }
    if (observation) observation.actionStartedAt = response?.actionStartedAt;
    notePageVisibility(resolvedTabId, response);
    return unpackReply(response, message);
}

// Actions that change nothing, or that leave the page as one run leaves it, so
// that asking twice is harmless. Everything else is sent once and only once.
//   - read_page, get_page_text, snapshot, find: read the page. A snapshot may
//     mint uids, and asking again mints or reuses them, which no caller can see.
//   - element_rect, native_pointer_points: measure, scrolling the target into
//     view, which a second scroll to the same place does not change.
//   - prepare_native_input, prepare_native_key: focus the target, and focusing
//     what is already focused does nothing.
//   - wait: polls or sleeps. `waitAcrossNavigations` already asks it again.
//   - get_console_messages, get_network_requests: reads, but see below.
//   - ping: answers and nothing else.
//   - file_chunk: says where in the file it goes, and a chunk that is already
//     there is not added again. Asked once per chunk of a file, so sparing each
//     one the ping is most of the cost of the check.
//   - discard_files: letting go of what is already gone does nothing.
// Not here: click, type_text, form_input, select_option, press_key, hover, drag
// and the file actions dispatch events, scroll is relative, start_trace,
// stop_trace, handle_dialog and read_dialog hold state that a second call would
// reset or consume, and a second stage_files would stage the files a second time.
const REPEAT_SAFE_ACTIONS = new Set([
    "read_page",
    "get_page_text",
    "snapshot",
    "find",
    "element_rect",
    "native_pointer_points",
    "prepare_native_input",
    "prepare_native_key",
    "wait",
    "get_console_messages",
    "get_network_requests",
    "ping",
    "file_chunk",
    "discard_files",
]);

function isRepeatSafe(message) {
    if (!REPEAT_SAFE_ACTIONS.has(message.action)) return false;
    // A read that clears what it read empties the buffer, so a second one would
    // answer with nothing the first had not already taken.
    const params = message.params || {};
    return !params.clear && !params.clearIds;
}

// Makes sure a content script is listening in this frame, injecting it if not.
// Safari reports a tab with nothing listening as undefined, not as an error, so
// the question is put as a ping: no answer means nobody is there.
async function ensureListener(tabId, frameId) {
    if (await contentScriptAnswers(tabId, frameId)) return;
    await injectContentScripts(tabId);
    if (!(await contentScriptAnswers(tabId, frameId))) {
        if (await holdsStaleContentScript(tabId, frameId)) throw pageNeedsReloadError();
        throw new Error("Content script did not respond after injection");
    }
}

// Whether the frame already has the content script loaded although nothing in it
// answers, even after injecting: then it's an earlier MCPSafari's, which Safari
// keeps attached until the page loads again (`pageNeedsReloadError`). Asked only
// once injecting has failed, so a frame whose own script answers is never asked.
async function holdsStaleContentScript(tabId, frameId) {
    try {
        const [frame] = await browser.scripting.executeScript({
            target: { tabId, frameIds: [frameId] },
            func: () => Boolean(window.__mcpSafari),
        });
        return frame?.result === true;
    } catch (_) {
        return false;
    }
}

async function contentScriptAnswers(tabId, frameId) {
    try {
        const response = await browser.tabs.sendMessage(tabId, { action: "ping", frameId }, { frameId });
        if (!response || response.error) return false;
        // An older listener might reply without a readiness marker. Treat
        // every unrecognized successful ping as stale before handing off a
        // mutation or any operation subject to the per-document policy.
        if (response.data?.ready !== true || response.data.generation !== BRIDGE_PROTOCOL_VERSION) throw pageNeedsReloadError();
        return true;
    } catch (err) {
        if (isNoReceiverError(err)) return false;
        throw err;
    }
}

function isNoReceiverError(err) {
    return Boolean(err && err.message
        && (err.message.includes("Could not establish connection")
            || err.message.includes("Receiving end does not exist")));
}

// The content script answers every message it takes with an object, so by now
// no answer at all means the document went away before replying, and the
// message was delivered: a click that navigates has clicked. It used to be
// turned into a no-receiver error here, which injected the scripts and sent the
// click a second time.
function unpackReply(response, message) {
    if (!response) throw replyLostError(message.action);
    if (response.error) throw toolErrorFromResponse(response);
    return response.data;
}

// Must stay in step with `content_scripts` in the manifest, in this order:
// each file reads what the ones before it published onto the namespace, and
// the dispatcher goes last because it needs every handler. The dialog
// interceptor is the page world's, loaded here too for the dialogs that
// javascript_tool's code opens in this world.
const CONTENT_SCRIPT_FILES = [
    "content-core.js",
    "content-snapshot.js",
    "content-target.js",
    "content-input.js",
    "content-gesture.js",
    "dialog-interceptor.js",
    "content-io.js",
    "content.js",
];

async function injectContentScripts(tabId) {
    try {
        await browser.scripting.executeScript({
            target: { tabId },
            files: [
                "trace-interceptor.js",
                "dialog-interceptor.js",
                "console-interceptor.js",
                "network-interceptor.js",
                "file-drop.js",
            ],
            world: "MAIN",
        });
        // The content script is declared for all frames, so a re-injection has
        // to cover them too or the frames stay unreachable until the next
        // navigation. The order has to match `content_scripts` in the manifest:
        // each file reads what the ones before it published.
        await browser.scripting.executeScript({
            target: { tabId, allFrames: true },
            files: CONTENT_SCRIPT_FILES,
        });
        await delay(100);
    } catch (err) {
        console.warn("[MCPSafari] Failed to inject content scripts:", err);
        throw new Error(
            `Cannot inject content scripts into this tab: ${err.message}`
        );
    }
}

