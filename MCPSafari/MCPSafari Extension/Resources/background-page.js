"use strict";

// Screenshots, page JavaScript execution and window resizing.

// --- Screenshot Handler ---------------------------------------------

const windowsBeingCaptured = new Set();

async function handleScreenshot(params) {
    requireTopFrameTarget(params, SCREENSHOT_TOP_FRAME_ONLY);
    const tabId = params.tabId;
    // Before the `tabs.get` below, which blocks on Safari's dialog just like the
    // capture does. Deadlining only the capture left this line to absorb the
    // whole wait, so a blocked screenshot still took the full bridge timeout and
    // still reported the wrong reason.
    await ensureTabAccess(tabId);
    const tab = await browser.tabs.get(tabId);

    // captureVisibleTab captures the active tab in a window, so a tab in the
    // background is brought forward for the capture, and the tab that was
    // showing is put back afterwards rather than left hidden behind it.
    if (windowsBeingCaptured.has(tab.windowId)) throw new Error("This window is already being captured.");
    windowsBeingCaptured.add(tab.windowId);
    let previouslyShowing = null;
    try {
        if (!tab.active) {
            previouslyShowing = await tabShowingIn(tab.windowId);
            if (params.fullPage && previouslyShowing === null) {
                throw new Error("Cannot determine which tab to restore after full-page capture.");
            }
            await browser.tabs.update(tabId, { active: true });
            await delay(300);
        }
        if (params.fullPage) return await captureFullPage(tabId, tab.windowId);
        return await captureShowingTab(params, tabId, tab);
    } finally {
        if (previouslyShowing !== null) await giveFrontTabBack(tab.windowId, tabId, previouslyShowing);
        windowsBeingCaptured.delete(tab.windowId);
    }
}

// Runs in Safari's isolated world. Each call must find the same document,
// including when the active URL has not changed across a reload. Keep the
// original position there too, so a replacement document is never scrolled.
async function positionCapture(operation, id, x, y, expires) {
    const root = document.scrollingElement;
    if (!root) return { error: "No document scroller" };
    const state = window["__mcpSafariCapture"];
    if (operation === "begin") {
        if (state && state.expires > Date.now()) return { error: "Page is already being captured" };
        if (Date.now() > expires) return { error: "Capture expired" };
        window["__mcpSafariCapture"] = {
            id, expires, originalX: window.scrollX, originalY: window.scrollY,
            lastX: window.scrollX, lastY: window.scrollY, root,
        };
    } else {
        if (state?.id !== id || state.root !== root) return { error: "Document changed" };
        const moved = window.scrollX !== state.lastX || window.scrollY !== state.lastY;
        if (operation === "restore") {
            delete window["__mcpSafariCapture"];
            if (moved) return { error: "Scroll position changed independently" };
            if (window.scrollX !== state.originalX || window.scrollY !== state.originalY) {
                window.scrollTo({ left: state.originalX, top: state.originalY, behavior: "instant" });
            }
            if (window.scrollX !== state.originalX || window.scrollY !== state.originalY) {
                return { error: "Original scroll position could not be restored" };
            }
            return { restored: true };
        }
        if (moved) return { error: "Scroll position changed independently" };
        if (operation === "move") {
            if (Date.now() > expires || document.visibilityState !== "visible") return { error: "Page unavailable" };
            window.scrollTo({ left: x, top: y, behavior: "instant" });
            state.lastX = window.scrollX;
            state.lastY = window.scrollY;
            // Wait for a paint opportunity after the scroll. A hidden page
            // may stop running frames, so the background also sets a deadline.
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        }
    }
    return {
        width: root.clientWidth, height: root.clientHeight,
        pageWidth: root.scrollWidth, pageHeight: root.scrollHeight,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        devicePixelRatio: window.devicePixelRatio, x: window.scrollX, y: window.scrollY,
        visible: document.visibilityState === "visible", hasFocus: document.hasFocus(),
    };
}

async function captureFullPage(tabId, windowId) {
    const id = crypto.randomUUID();
    const expires = Date.now() + 20000;
    const incomplete = (reason) => Object.assign(new Error("Incomplete full-page capture. " + reason), {
        code: "capture_incomplete", retryable: false, recoveryAction: "inspect_error",
    });
    async function position(operation, x = 0, y = 0) {
        const ms = operation === "restore" ? 1500 : Math.min(2500, expires - Date.now());
        if (ms <= 0) throw incomplete("Time limit exceeded.");
        const results = await withDeadline(browser.scripting.executeScript({
            target: { tabId }, world: "ISOLATED", func: positionCapture, args: [operation, id, x, y, expires],
        }), ms);
        const result = results?.[0]?.result;
        if (!result || result.error) throw incomplete(result?.error ?? "Missing document measurements.");
        return result;
    }
    await assertTabShowing(tabId, windowId, "the full-page screenshot");
    const start = await position("begin");
    let failed = false;
    try {
        const { width, height, pageWidth, pageHeight, viewport, devicePixelRatio } = start;
        const columns = Math.ceil(pageWidth / width);
        const rows = Math.ceil(pageHeight / height);
        if (![width, height, pageWidth, pageHeight, viewport.width, viewport.height].every(
            (n) => Number.isSafeInteger(n) && n > 0 && n <= 100000
        ) || width > viewport.width || height > viewport.height || !start.visible
            || !(devicePixelRatio > 0) || devicePixelRatio > 16
            || pageWidth < width || pageHeight < height || columns * rows > 12
            || pageWidth * pageHeight * devicePixelRatio ** 2 > 32000000) {
            throw incomplete("Requires a visible document within 12 viewports and 32 million device pixels.");
        }
        const check = (current, x, y) => {
            if (!current.visible || current.x !== x || current.y !== y || current.width !== width || current.height !== height
                || current.pageWidth !== pageWidth || current.pageHeight !== pageHeight
                || current.viewport.width !== viewport.width || current.viewport.height !== viewport.height
                || current.devicePixelRatio !== devicePixelRatio) {
                throw incomplete("Visibility, dimensions or scroll position changed at CSS pixel (" + x + ", " + y + ").");
            }
        };
        const tiles = [];
        let encoded = 0;
        for (let row = 0; row < rows; row++) {
            for (let column = 0; column < columns; column++) {
                const x = Math.min(column * width, pageWidth - width);
                const y = Math.min(row * height, pageHeight - height);
                await assertTabShowing(tabId, windowId, "the full-page screenshot");
                check(await position("move", x, y), x, y);
                await assertTabShowing(tabId, windowId, "the full-page screenshot");
                const dataUrl = await withDeadline(
                    browser.tabs.captureVisibleTab(windowId, { format: "png" }), Math.max(1, expires - Date.now())
                );
                await assertTabShowing(tabId, windowId, "the full-page screenshot");
                check(await position("check"), x, y);
                if (!dataUrl?.startsWith("data:image/png;base64,")) throw incomplete("Missing PNG tile.");
                const image = dataUrl.slice("data:image/png;base64,".length);
                encoded += image.length;
                if (!image || encoded > 24 * 1024 * 1024) throw incomplete("Invalid tile or capture exceeds 24 MiB encoded.");
                tiles.push({ x, y, image });
            }
        }
        return { ...start, fullPage: true, tiles };
    } catch (error) {
        failed = true;
        if (error instanceof DeadlineExceeded) throw incomplete("Time limit exceeded.");
        throw error;
    } finally {
        try {
            await position("restore");
        } catch (error) {
            // Keep the original failure, especially a user switching tabs.
            if (!failed) throw incomplete("Could not confirm scroll restoration.");
        }
    }
}

// The tab a window is showing, or null when Safari doesn't say in time.
async function tabShowingIn(windowId) {
    try {
        const showing = await withDeadline(browser.tabs.query({ active: true, windowId }), TAB_LISTING_TIMEOUT_MS);
        return windowShowingTab(showing)?.id ?? null;
    } catch {
        return null;
    }
}

// Only while the screenshot's tab is still the one showing: if the user or
// another agent switched tabs since, their choice stands. Best effort, since
// the capture is already done.
async function giveFrontTabBack(windowId, tabId, previousTabId) {
    try {
        if (await tabShowingIn(windowId) !== tabId) return;
        await withDeadline(browser.tabs.update(previousTabId, { active: true }), TAB_LISTING_TIMEOUT_MS);
    } catch {
        // The tab that was showing may have closed meanwhile.
    }
}

async function captureShowingTab(params, tabId, tab) {
    // Context before the frame: a page that loses focus between the two reads
    // then produces a warning about a good frame rather than an all-clear on a
    // stale one.
    // The target is scrolled into view before the context read so the
    // reported viewport matches the frame.
    const target = params.uid || params.selector
        ? await sendToContentScript(tabId, {
            action: "element_rect",
            params: { uid: params.uid, selector: params.selector },
        })
        : null;
    const context = await capturePageContext(tabId);
    // Deliberately not `ensureTabAccess`: the context read above is allowed to
    // fail and still produce a picture, and a probe would turn that graceful
    // degradation into a refusal. A capture is sub-second when it is permitted
    // at all, so a deadline here separates "blocked on the dialog" from "slow".
    // captureVisibleTab takes the window, not the tab, and returns whichever
    // tab is showing. The activation in `handleScreenshot` is a request that the user's next
    // click can undo, so it is confirmed on both sides of the capture: before,
    // so a stale tab is not captured, and after, so a switch during the capture
    // does not return another page's pixels under this tab's metadata.
    await assertTabShowing(tabId, tab.windowId, "the screenshot");
    const dataUrl = await withPermissionDeadline(
        browser.tabs.captureVisibleTab(tab.windowId, { format: "png" }),
        tabId
    );
    await assertTabShowing(tabId, tab.windowId, "the screenshot");

    return {
        // Raw base64, data URI prefix stripped
        image: dataUrl.replace(/^data:image\/\w+;base64,/, ""),
        ...context,
        ...(target ? { target } : {}),
    };
}

// Viewport, scale, visibility, and focus at capture time. Safari does not
// repaint an occluded page, so a capture of a hidden page can predate the last
// action, and it does not match :focus while its window is not key.
async function capturePageContext(tabId) {
    try {
        const results = await browser.scripting.executeScript({
            target: { tabId },
            func: () => ({
                visible: document.visibilityState === "visible",
                hasFocus: document.hasFocus(),
                viewport: {
                    width: window.innerWidth,
                    height: window.innerHeight,
                },
                devicePixelRatio: window.devicePixelRatio,
            }),
        });
        return results[0]?.result || {};
    } catch (err) {
        console.warn("[MCPSafari] Screenshot context unavailable:", err);
        return {};
    }
}

// --- JavaScript Execution Handler ------------------------------------

// --- JavaScript execution --------------------------------------------
//
// Client source belongs exclusively in MAIN. The isolated world has extension
// privileges. Never send it client code, even for a compile-only probe.

/**
 * The two forms the agent's code is tried in: a bare expression, then a function body.
 *
 * Each closes on a line of its own, as `Function` closes a body it is given,
 * because code whose last line is a `//` comment otherwise comments out the
 * closing brackets and fails as a syntax error in both forms.
 */
function userCodeSources(code) {
    const text = String(code);
    return {
        expression: `return (async () => (${text.trim().replace(/;+$/, "")}\n))()`,
        statements: `return (async () => { ${text}\n})()`,
    };
}

// Injected into a page's world, so it must not close over anything here. Compiles
// both forms and runs neither, and says which compiled: "expression",
// "statements", "refused" (this world will not compile strings), or "syntax"
// (neither form is valid code). The sources arrive ready-made and the answer is
// a string, so there is nothing of the page's in the result.
function probeUserCode(expressionSource, statementsSource, origin) {
    "use strict";
    if (origin != null && (location.origin !== origin || window.origin !== origin)) return "denied";
    const refused = (e) => typeof EvalError !== "undefined" && e instanceof EvalError;
    try {
        new Function(expressionSource);
        return "expression";
    } catch (e) {
        if (refused(e)) return "refused";
    }
    try {
        new Function(statementsSource);
        return "statements";
    } catch (e) {
        return refused(e) ? "refused" : "syntax";
    }
}

// Injected into a page's world, so it must not close over anything here. Runs
// one form of the agent's code, once, and returns an envelope with the value as
// JSON text or the error: `{ ok: true, json }` or `{ ok: false, error }`. The
// user's value only ever sits inside `json`, so nothing it holds can read as an
// outcome. Safari encodes the envelope with NSJSONSerialization, which aborts
// the whole browser on NaN or Infinity, so the value never crosses as a value.
function runUserCode(source, origin) {
    "use strict";
    if (origin != null && (location.origin !== origin || window.origin !== origin)) return { denied: true };
    const failure = (e) => ({ ok: false, error: e && e.message ? String(e.message) : String(e) });
    const success = (value) => {
        try {
            const json = JSON.stringify(value);
            return { ok: true, json: typeof json === "string" ? json : undefined };
        } catch (e) {
            return failure(e);
        }
    };
    let fn;
    try {
        fn = new Function(source);
    } catch (e) {
        return failure(e);
    }
    try {
        return fn().then(success, failure);
    } catch (e) {
        return failure(e);
    }
}

async function handleJavaScript(params) {
    await ensureTabAccess(params.tabId);
    return evaluatePageCode(params);
}

async function evaluatePageCode(params, origin = null, beforeRun = null) {
    const tabId = params.tabId;
    const sources = userCodeSources(params.code);
    const target = params.frameId === undefined ? { tabId } : { tabId, frameIds: [params.frameId] };
    const inPage = async (func, args) => {
        const results = await browser.scripting.executeScript({ target, func, args, world: "MAIN" });
        return results?.[0]?.result;
    };
    const form = await inPage(probeUserCode, [sources.expression, sources.statements, origin]);
    if (origin !== null && !["expression", "statements", "syntax", "refused"].includes(form)) throw ownershipFailure();
    if (form === "refused") {
        throw new Error(
            "The page's Content Security Policy blocks string evaluation. "
            + "Use snapshot, find or read_page to inspect the page, and click or type_text to drive it."
        );
    }
    // A body preserves the syntax error when neither form compiled.
    if (beforeRun) await beforeRun();
    const outcome = await inPage(runUserCode, [form === "expression" ? sources.expression : sources.statements, origin]);
    if (origin !== null && outcome?.denied === true) throw ownershipFailure();
    const envelope = outcome && typeof outcome.ok === "boolean" ? outcome : null;
    if (params.typedReply) {
        const lost = () => new Error("No execution result. Code may have run. Check the page before repeating.");
        if (!envelope) throw lost();
        if (!envelope.ok) throw new Error(envelope.error);
        let value = null;
        if (envelope.json !== undefined) {
            // The page's own JSON.stringify wrote `json`, so it need not parse.
            try { value = JSON.parse(envelope.json); } catch { throw lost(); }
        }
        const kind = envelope.json === undefined ? "undefined" : "json";
        return { world: "MAIN", kind, value };
    }
    // No envelope at all has always read as a value of `undefined`.
    const result = envelope ?? { ok: true, json: undefined };
    if (!result.ok) throw new Error(result.error);
    return result.json ?? "undefined";
}

// --- Explicit code editor replacement -------------------------------

// Runs once in MAIN. Editor instances and models are page objects and do
// not exist in the isolated world. Never infer a target from focus, editor
// order or an unbound model list. Only fixed status strings cross back.
async function replaceEditorModel(kind, selector, text, expected, deadline, verifyOnly = false) {
    const page = /** @type {any} */ (window);
    const lookup = () => {
        const matches = document.querySelectorAll(selector);
        if (matches.length !== 1) return null;
        const host = /** @type {any} */ (matches[0]);
        if (!host.isConnected || host.closest('[inert], [aria-disabled="true" i], [aria-readonly="true" i]')) return null;
        return host;
    };
    // Editor state belongs to the page. Read only the public serialized
    // document, never the editor's internal node map or component state.
    // Unknown fields can carry formatting, links or application metadata.
    function lexicalText(state) {
        const root = state.toJSON().root;
        const plain = (node, type) => node.type === type && node.version === 1 &&
            Array.isArray(node.children) && !node.format && !node.indent && !node.textFormat && !node.textStyle &&
            Object.keys(node).every((key) => ["type", "version", "children", "direction", "format", "indent",
                "textFormat", "textStyle"].includes(key));
        if (!plain(root, "root") || !root.children.length) return null;
        const lines = [];
        for (const block of root.children) {
            if (!plain(block, "paragraph")) return null;
            const parts = [];
            for (const leaf of block.children) {
                if (leaf.type === "linebreak" && leaf.version === 1 && Object.keys(leaf).length === 2) {
                    parts.push("\n");
                } else if (leaf.type === "text" && leaf.version === 1 && typeof leaf.text === "string" &&
                    leaf.mode === "normal" && !leaf.detail && !leaf.format && !leaf.style &&
                    Object.keys(leaf).every((key) => ["type", "version", "text", "mode", "detail", "format", "style"].includes(key))) {
                    parts.push(leaf.text);
                } else return null;
            }
            lines.push(parts.join(""));
        }
        return lines.join("\n");
    }

    // Let queued framework updates and render callbacks run before reading.
    // Hidden tabs can suspend rAF indefinitely. A live visible page that
    // stops delivering frames fails closed before the operation deadline.
    async function checkpoint() {
        if (Date.now() >= deadline) return false;
        if (document.visibilityState === "visible" && typeof page.requestAnimationFrame === "function") {
            const rendered = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve(false), Math.min(1500, deadline - Date.now()));
                page.requestAnimationFrame(() => {
                    clearTimeout(timer);
                    resolve(true);
                });
            });
            if (!rendered) return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        return Date.now() < deadline;
    }

    function bind(host) {
        if (kind === "lexical") {
            const api = page.Lexical ?? page.lexical;
            const fromDOM = api?.getNearestEditorFromDOMNode?.(host);
            const exposed = host.lexicalEditor ?? host.editor;
            const editor = fromDOM ?? exposed;
            if (!editor || (fromDOM && exposed && fromDOM !== exposed) || editor.getRootElement() !== host ||
                !host.isContentEditable || editor.isEditable() !== true || editor.isComposing?.()) return null;
            const state = editor.getEditorState();
            return { editor, model: editor, read: () => lexicalText(editor.getEditorState()), write: () => {
                const element = (type, children) => ({ type, version: 1, children, direction: null, format: "", indent: 0 });
                const blocks = text.split("\n").map((line) => element("paragraph", line ? [{
                    type: "text", version: 1, text: line, detail: 0, format: 0, mode: "normal", style: "",
                }] : []));
                const next = editor.parseEditorState({ root: element("root", blocks) });
                if (lexicalText(next) !== text || editor.getEditorState() !== state || editor.getRootElement() !== host ||
                    editor.isEditable() !== true || editor.isComposing?.() || Date.now() >= deadline) {
                    throw new Error("Editor changed");
                }
                editor.setEditorState(next);
            } };
        }
        if (kind === "quill") {
            const container = host.closest(".ql-container");
            const found = container && page.Quill?.find?.(container);
            const editor = found ?? host.quill;
            if (!editor || (found && host.quill && found !== host.quill) || editor.root !== host ||
                !host.isContentEditable || editor.isEnabled() !== true) return null;
            const read = () => {
                const parts = [];
                for (const op of editor.getContents().ops) {
                    if (typeof op.insert !== "string" || (op.attributes && Object.keys(op.attributes).length) ||
                        Object.keys(op).some((key) => key !== "insert" && key !== "attributes")) return null;
                    parts.push(op.insert);
                }
                // Quill owns exactly one final newline. All user newlines count.
                const value = parts.join("");
                return value.endsWith("\n") ? value.slice(0, -1) : null;
            };
            return { editor, model: editor, read, write: () => editor.setContents([{ insert: text + "\n" }], "api") };
        }
        if (kind === "monaco") {
            const api = page.monaco?.editor;
            const editors = api?.getEditors?.();
            if (!Array.isArray(editors)) return null;
            const matches = editors.filter((e) => e.getDomNode() === host || e.getContainerDomNode?.() === host);
            if (matches.length !== 1) return null;
            const editor = matches[0];
            const model = editor.getModel();
            if (!model || model.isDisposed() || editor.getOption(api.EditorOption.readOnly) !== false ||
                editors.some((e) => e !== editor && e.getModel() === model)) return null;
            return { editor, model, read: () => model.getValue(), write: () => model.setValue(text) };
        }
        if (kind === "codemirror5") {
            const editor = host.CodeMirror;
            if (editor?.getWrapperElement() !== host || editor.getOption("readOnly") !== false) return null;
            const model = editor.getDoc();
            return { editor, model, read: () => model.getValue(), write: () => model.setValue(text) };
        }
        if (kind === "codemirror6") {
            const View = page.CodeMirror?.EditorView ?? page.EditorView;
            const editor = View?.findFromDOM?.(host) ?? host.editorView;
            if (editor?.dom !== host || editor.state.readOnly !== false || !editor.contentDOM?.isContentEditable) return null;
            // CodeMirror 6 creates a fresh immutable state for every edit.
            return { editor, model: editor, read: () => editor.state.doc.toString(),
                write: () => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } }) };
        }
        if (kind === "prosemirror") {
            // Require an exposed EditorView on the exact root. A plain-text
            // replacement must never silently strip marks, embeds or lists.
            const editor = host.editorView ?? host.editor?.view;
            if (editor?.dom !== host || editor.editable !== true || !host.isContentEditable) return null;
            const { schema, doc } = editor.state;
            const paragraph = schema.nodes.paragraph;
            if (!paragraph || !doc || !doc.childCount) return null;
            const read = () => {
                const body = editor.state.doc;
                const lines = [];
                for (let i = 0; i < body.childCount; i++) {
                    const block = body.child(i);
                    if (block.type !== paragraph || Object.keys(block.attrs).length) return null;
                    for (let j = 0; j < block.childCount; j++) {
                        const child = block.child(j);
                        if (!child.isText || child.marks.length) return null;
                    }
                    lines.push(block.textContent);
                }
                return lines.join("\n");
            };
            return { editor, model: editor, read, write: () => {
                const blocks = text.split("\n").map((line) => paragraph.createChecked(null, line ? schema.text(line) : null));
                const next = schema.topNodeType.createChecked(null, blocks);
                if (editor.state.doc !== doc) throw new Error("Model changed");
                editor.dispatch(editor.state.tr.replaceWith(0, doc.content.size, next.content));
            } };
        }
        if (kind === "ace") {
            // ace.edit(host) can create a new editor on the wrong element.
            const editor = host.env?.editor;
            if (editor?.container !== host || editor.getReadOnly() !== false) return null;
            const model = editor.getSession();
            return { editor, model, read: () => model.getValue(), write: () => model.setValue(text) };
        }
        return null;
    }

    let attempted = false;
    try {
        const host = lookup();
        if (!host) return "target";
        const bound = bind(host);
        if (!bound) return "unsupported";
        const rebind = () => {
            if (lookup() !== host) return null;
            const current = bind(host);
            return current && current.editor === bound.editor && current.model === bound.model ? current : null;
        };
        if (!await checkpoint()) return "target";
        const ready = rebind();
        if (!ready) return "target";
        const before = ready.read();
        if (typeof before !== "string") return "unsupported";
        if (!rebind() || Date.now() >= deadline) return "target";
        if (verifyOnly) return before === text ? "matched" : "mismatch";
        if (expected !== null && before !== expected) return "conflict";
        if (before !== text) {
            attempted = true;
            ready.write();
        }
        if (!await checkpoint()) return "unverified";
        const current = rebind();
        if (!current || current.read() !== text || !rebind() || Date.now() >= deadline) return "unverified";
        return attempted ? "replaced" : "unchanged";
    } catch {
        return attempted ? "unverified" : "unsupported";
    }
}

async function handleEditorReplacement(params, verifyOnly = false, assertMatch = false) {
    const fail = (code, message) => Object.assign(new Error(message), {
        code, retryable: false, recoveryAction: "inspect_error",
    });
    if (params.managed || params.permittedOrigins || params.ownedOnly || params.adoptedOnly ||
        params.backgroundOnly || params.requireHidden) {
        throw fail("policy_denied", "Editor replacement needs an unrestricted page scripting session.");
    }
    const { editor, selector, text, expectEditorText = null, editDeadlineMs } = params;
    if (!["monaco", "codemirror5", "codemirror6", "ace", "prosemirror", "lexical", "quill"].includes(editor) ||
        typeof selector !== "string" || !selector.trim() || typeof text !== "string" ||
        (expectEditorText !== null && typeof expectEditorText !== "string") ||
        !Number.isFinite(editDeadlineMs) || !!params.verifyOnly !== verifyOnly || (assertMatch && params.strict !== true) ||
        (verifyOnly ? params.clearFirst != null || expectEditorText !== null : params.clearFirst !== true) || params.native || params.uid ||
        params.submitKey || params.role || params.scope || params.actionTimeout || params.frameId) {
        throw invalidFilterError("Use a unique top-frame editor selector with clearFirst=true.");
    }
    await ensureTabAccess(params.tabId);
    const remaining = editDeadlineMs - Date.now();
    if (remaining <= 0) throw fail("action_timeout", "Editor deadline expired before dispatch.");
    let outcome;
    try {
        const results = await withDeadline(browser.scripting.executeScript({
            target: { tabId: params.tabId }, world: "MAIN", func: replaceEditorModel,
            args: [editor, selector, text, expectEditorText, editDeadlineMs, verifyOnly],
        }), remaining);
        outcome = results?.length === 1 ? results[0]?.result : null;
    } catch {
        // Safari can lose a reply after a write. Never inject again.
    }
    if (outcome === "target") throw fail("target_changed", "Expected one connected editor root before the deadline.");
    if (outcome === "unsupported") throw fail("editor_unavailable", "Cannot verify a writable model on the selected editor root.");
    if (verifyOnly) {
        if (outcome !== "matched" && outcome !== "mismatch") throw fail("editor_unavailable", "Could not compare this editor model.");
        if (outcome === "mismatch" && (assertMatch || params.strict === true)) {
            throw fail("editor_mismatch", "The model text did not match exactly. Nothing was replaced.");
        }
        return { editor, match: outcome === "matched", source: "page" };
    }
    if (outcome === "conflict") throw fail("editor_conflict", "The model did not match expectEditorText. Nothing was replaced.");
    if (outcome !== "replaced" && outcome !== "unchanged") {
        throw fail("outcome_unverified", "Editor replacement may have run. Inspect the model before repeating the action.");
    }
    return { editor, changed: outcome === "replaced", modelVerified: true, source: "page" };
}

// React Select v5. Prefer an explicit binding. On an unmodified widget,
// resolve only the selected input's owning class. Never serialize props,
// Fiber nodes or arbitrary option objects.
async function reactSelectOptions(selector, value, label, deadline) {
    let attempted = false;
    const discover = (input) => {
        if (!input.isConnected || input.tagName !== "INPUT" || !["text", "search"].includes(input.type) ||
            input.getAttribute("role") !== "combobox") return null;
        // One data property from one renderer. Reject stale overlays and
        // accessors. Follow only return links, never children or siblings.
        const keys = Object.getOwnPropertyNames(input).filter(key => key.startsWith("__reactFiber$"));
        if (keys.length !== 1) return null;
        const anchor = Object.getOwnPropertyDescriptor(input, keys[0])?.value;
        if (anchor?.tag !== 5 || anchor.stateNode !== input) return null;
        const controls = new Set();
        const visited = new Set([anchor]);
        let node = anchor.return;
        for (let i = 0; node && i < 32; i++, node = node.return) {
            if (visited.has(node) || Date.now() >= deadline) return null;
            visited.add(node);
            if (node.tag === 5) controls.add(node.stateNode);
            if (node.tag !== 1) continue;
            const instance = node.stateNode;
            if (!instance || instance.inputRef !== input || typeof instance.selectOption !== "function") continue;
            const control = instance.controlRef;
            // React keeps a work-in-progress alternate. Both class Fibers
            // must refer to the same live instance if the pointer rotated.
            const binding = instance._reactInternals;
            if (!control?.isConnected || !controls.has(control) || !control.contains(input) ||
                binding?.stateNode !== instance || (binding !== node &&
                    (binding !== node.alternate || binding.alternate !== node))) return null;
            return { select: instance, anchor };
        }
        return null;
    };
    const lookup = () => {
        const matches = document.querySelectorAll(selector);
        if (matches.length !== 1) return null;
        const host = /** @type {any} */ (matches[0]);
        // A control selector can name a widget whose public ref is on the
        // input. Require the instance to acknowledge both ends of the link.
        let owner = host;
        let ref = host.reactSelect;
        if (ref == null && host.getAttribute?.("role") !== "combobox") {
            const inputs = host.querySelectorAll('[role="combobox"]');
            if (inputs.length !== 1) return null;
            owner = inputs[0];
            ref = owner.reactSelect;
        }
        const auto = ref == null ? discover(owner) : null;
        const select = auto?.select ?? ref?.current ?? ref;
        const input = select?.inputRef;
        if (!host.isConnected || !input?.isConnected || input.getAttribute("role") !== "combobox" ||
            (owner !== host && input !== owner) ||
            (host !== input && (host !== select.controlRef || !host.contains(input))) ||
            select.props.isMulti || !Array.isArray(select.props.options) ||
            typeof select.selectOption !== "function" || Date.now() >= deadline) return null;
        return { host, select, input, owner, anchor: auto?.anchor, control: select.controlRef };
    };
    try {
        const binding = lookup();
        if (!binding) return "unsupported";
        const { host, select, input, owner } = binding;
        const unchanged = () => {
            const current = lookup();
            return current?.host === host && current.select === select && current.input === input && current.owner === owner &&
                current.anchor === binding.anchor && current.control === binding.control;
        };
        const loading = () => select.props.isLoading || input.getAttribute("aria-busy") === "true";
        const query = input.value;
        const sameSearch = () => unchanged() && input.value === query && !loading();
        const pause = () => new Promise(resolve => setTimeout(resolve, 25));
        // Never use the stale options that AsyncSelect can retain while it
        // loads. Pin the instance and the query while waiting for completion.
        const loadEnd = Math.min(deadline, Date.now() + 1000);
        while (loading()) {
            if (Date.now() >= loadEnd) return "loading";
            await pause();
            if (Date.now() >= loadEnd) return "loading";
            if (!unchanged() || input.value !== query) return "target";
        }
        const describe = (option) => {
            const label = select.getOptionLabel(option);
            const raw = select.getOptionValue(option);
            const value = Number.isFinite(raw) ? String(raw) : raw;
            if (typeof label !== "string" || typeof value !== "string" || label.length > 256 || value.length > 256 ||
                /[\ud800-\udfff]/u.test(label) || /[\ud800-\udfff]/u.test(value)) {
                throw new Error("Unsupported option");
            }
            return { label, value };
        };
        const selected = select.getValue();
        if (!Array.isArray(selected) || selected.length > 1) return "unsupported";
        const current = selected.length ? describe(selected[0]) : null;
        const disabled = () => Boolean(input.disabled || select.props.isDisabled ||
            input.closest('[inert], [aria-disabled="true" i], [aria-readonly="true" i]'));
        const blocked = disabled();
        const source = select.props.options;
        const rows = [];
        let size = 0;
        if (source.length > 500) return "limit";
        for (const entry of source) {
            const group = Array.isArray(entry.options) ? entry.options : [entry];
            if (group.length + rows.length > 500) return "limit";
            for (const option of group) {
                const item = describe(option);
                size += item.label.length + item.value.length;
                if (size > 32768) return "limit";
                rows.push({ option, item: { ...item,
                    disabled: blocked || Boolean(select.isOptionDisabled(option, selected)),
                    selected: current?.value === item.value && current.label === item.label,
                } });
            }
        }
        if (!sameSearch() || source !== select.props.options) return "target";
        if (value === null && label === null) return { options: rows.map(row => row.item) };
        const matches = rows.filter(({ item }) => value !== null ? item.value === value : item.label === label);
        if (!matches.length) return "missing";
        const { item, option } = matches[0];
        if (matches.length !== 1 || rows.some(row => row !== matches[0] && row.item.value === item.value)) return "duplicate";
        if (item.disabled || disabled() || select.isOptionDisabled(option, selected)) return "disabled";
        const check = describe(option);
        if (item.value !== check.value || item.label !== check.label || !sameSearch() ||
            source !== select.props.options || disabled()) return "target";
        if (!item.selected) {
            attempted = true;
            select.selectOption(option);
        }
        if (document.visibilityState === "visible" && typeof window.requestAnimationFrame === "function") {
            // The tab can be hidden between checking visibility and the frame.
            const rendered = await new Promise(resolve => {
                const timer = setTimeout(() => resolve(false), Math.min(1500, deadline - Date.now()));
                window.requestAnimationFrame(() => {
                    clearTimeout(timer);
                    resolve(true);
                });
            });
            if (!rendered) return "unverified";
        }
        await new Promise(resolve => setTimeout(resolve, 0));
        // Controlled components may commit after an async parent update.
        // Poll only while the prior selection remains intact. A competing
        // choice or remount must never cause another selectOption call.
        const end = Math.min(deadline, Date.now() + 500);
        do {
            if (!unchanged()) break;
            const next = select.getValue();
            if (!Array.isArray(next) || next.length > 1) break;
            const retained = next.length ? describe(next[0]) : null;
            if (!unchanged()) break;
            if (retained && retained.value === item.value && retained.label === item.label) {
                if (!loading()) return { selected: retained, changed: attempted };
            } else if (retained?.value !== current?.value || retained?.label !== current?.label) break;
            if (!attempted) break;
            await pause();
        } while (Date.now() < end);
        return "unverified";
    } catch {
        return attempted ? "unverified" : "unsupported";
    }
}

async function handleReactSelect(params) {
    const fail = (code, message) => Object.assign(new Error(message), {
        code, retryable: false, recoveryAction: "inspect_error",
    });
    if (params.managed || params.permittedOrigins || params.ownedOnly || params.adoptedOnly ||
        params.backgroundOnly || params.requireHidden) {
        throw fail("policy_denied", "React Select needs an unrestricted page scripting session.");
    }
    const { selector, value = null, label = null, actionDeadlineMs: deadline } = params;
    const valid = (s) => typeof s === "string" && s.length <= 256 && !/[\ud800-\udfff]/u.test(s);
    if (params.reactSelect !== true || typeof selector !== "string" || !selector.trim() ||
        !Number.isFinite(deadline) || (value !== null && !valid(value)) ||
        (label !== null && (!valid(label) || !label.trim() || value !== null)) ||
        params.uid || params.aria || params.open || params.traverse || params.frameId ||
        params.role || params.scope || params.actionTimeout || params.settle) {
        throw invalidFilterError("Use a unique top-frame React Select selector with an optional value or label.");
    }
    await ensureTabAccess(params.tabId);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw fail("action_timeout", "React Select deadline expired before dispatch.");
    let result;
    try {
        const replies = await withDeadline(browser.scripting.executeScript({
            target: { tabId: params.tabId }, world: "MAIN", func: reactSelectOptions,
            args: [selector, value, label, deadline],
        }), remaining);
        result = replies?.length === 1 ? replies[0]?.result : null;
    } catch {
        // A selection may already have been delivered. Never replay it.
    }
    if (result === "unsupported") throw fail("component_unavailable", "Target one React Select v5 combobox input or control. If discovery fails, publish its reactSelect ref or try aria=true.");
    if (result === "target") throw fail("target_changed", "The React Select binding changed.");
    if (result === "loading") throw fail("component_unavailable", "React Select is still loading. Wait for the options to finish loading.");
    if (result === "limit") throw fail("option_limit", "React Select exceeds 500 options or 32,768 label and value units.");
    if (result === "missing") throw fail("target_not_found", "No matching React Select option.");
    if (result === "duplicate") throw fail("target_not_unique", "Ambiguous React Select label or value.");
    if (result === "disabled") throw fail("target_disabled", "The control or option is disabled.");
    if (value === null && label === null) {
        const rows = result?.options;
        if (!Array.isArray(rows) || rows.length > 500 || !rows.every(row => valid(row?.label) && valid(row.value) &&
            typeof row.disabled === "boolean" && typeof row.selected === "boolean") ||
            rows.reduce((n, row) => n + row.label.length + row.value.length, 0) > 32768) {
            throw fail("component_unavailable", "Could not read the React Select options.");
        }
        return { source: "page", total: rows.length,
            options: rows.map(({ label, value, disabled, selected }) => ({ label, value, disabled, selected })) };
    }
    const item = result?.selected;
    if (!valid(item?.value) || !valid(item.label) || typeof result.changed !== "boolean" ||
        (value !== null ? item.value !== value : item.label !== label)) {
        throw fail("outcome_unverified", "React Select may have changed. Inspect the selection before repeating the action.");
    }
    return { source: "page", selected: { value: item.value, label: item.label }, changed: result.changed, modelVerified: true };
}

// --- Window Resize Handler -------------------------------------------

// Deliberately opt-in. Even a transient measurement node can be observed by
// page scripts. A negative fallback distinguishes an absent variable from zero.
function readSafeAreaInsets() {
    const root = document.documentElement;
    if (!root || document.visibilityState !== "visible") return null;
    const probe = document.createElement("div");
    const edges = ["top", "right", "bottom", "left"];
    const set = (key, value) => probe.style.setProperty(key, value, "important");
    set("all", "initial");
    set("position", "fixed");
    set("visibility", "hidden");
    set("pointer-events", "none");
    set("width", "0px");
    set("height", "0px");
    for (const edge of edges) {
        const key = "margin-" + edge;
        const value = "env(safe-area-inset-" + edge + ", -1px)";
        if (!CSS.supports(key, value)) return null;
        set(key, value);
    }
    try {
        root.appendChild(probe);
        const style = window.getComputedStyle(probe);
        if (style.position !== "fixed" || style.visibility !== "hidden") return null;
        return Object.fromEntries(edges.map((edge) => {
            const value = style.getPropertyValue("margin-" + edge);
            return [edge, value.endsWith("px") ? Number(value.slice(0, -2)) : null];
        }));
    } finally {
        probe.remove();
    }
}

async function handleMeasureInsets({ tabId }) {
    await ensureTabAccess(tabId);
    const { windowId } = await browser.tabs.get(tabId);
    await assertTabShowing(tabId, windowId, "safe-area measurement");
    const [sample] = await withDeadline(browser.scripting.executeScript({
        target: { tabId }, world: "ISOLATED", func: readSafeAreaInsets,
    }), 1500);
    await assertTabShowing(tabId, windowId, "safe-area measurement");
    const insets = sample?.result;
    if (!["top", "right", "bottom", "left"].every(edge => Number.isFinite(insets?.[edge]) && insets[edge] >= 0)) {
        throw Object.assign(new Error("Safe-area measurements unavailable for this document."), {
            code: "viewport_unavailable", retryable: false, recoveryAction: "inspect_error",
        });
    }
    return { mode: "safe-area", insets, unit: "css-px" };
}

// Safari may clamp either dimension. CSS pixels can also differ from window
// points at non-default page zoom. Read the layout after two paint opportunities.
async function readResizeViewport() {
    if (document.visibilityState !== "visible") return null;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (document.visibilityState !== "visible") return null;
    return {
        width: window.innerWidth, height: window.innerHeight, document: performance.timeOrigin,
    };
}

// In-memory and single-use. An extension restart loses the restore point.
const viewportRestores = new Map();
const sizingWindows = new Set();
const sameOuterSize = (a, b) => a.width === b.width && a.height === b.height;

function invalidateChangedViewport(window) {
    const saved = viewportRestores.get(window.id);
    if (saved && !sameOuterSize(window, saved.applied)) viewportRestores.delete(window.id);
}

async function restoreViewport(tabId, windowId, owner, guardWindow = null) {
    const saved = viewportRestores.get(windowId);
    const unavailable = () => Object.assign(new Error("No unchanged window size saved for this tab and run."), {
        code: "restore_unavailable", retryable: false, recoveryAction: "inspect_error",
    });
    if (!saved || !owner || saved.owner !== owner || saved.tabId !== tabId) throw unavailable();
    await assertTabShowing(tabId, windowId, "window restoration");
    const current = await withDeadline(browser.windows.get(windowId), 1000);
    if (viewportRestores.get(windowId) !== saved) throw unavailable();
    if (guardWindow) await guardWindow();
    // Consume before an update that might succeed without an acknowledgement.
    viewportRestores.delete(windowId);
    if (!sameOuterSize(current, saved.applied)) throw unavailable();
    await withDeadline(browser.windows.update(windowId, saved.original), 1500);
    const { width, height } = await withDeadline(browser.windows.get(windowId), 1000);
    await assertTabShowing(tabId, windowId, "window restoration");
    const outer = { width, height };
    const matched = sameOuterSize(outer, saved.original);
    return { mode: "restore", requested: saved.original, outer, matched, partial: !matched };
}

async function resizeViewport(params, windowId, owner, guardWindow = null) {
    const { tabId, viewportWidth: width, viewportHeight: height } = params;
    const invalid = (message) => Object.assign(new Error(message), {
        code: "viewport_unavailable", retryable: false, recoveryAction: "inspect_error",
    });
    const dimension = (n) => Number.isInteger(n) && n > 0;
    if (![width, height].every(n => dimension(n) && n <= 10000)) {
        throw invalid("Invalid viewport dimensions.");
    }
    const deadline = Date.now() + 6000;
    let documentId;
    let attempts = 0;
    async function measure() {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw invalid("The viewport measurement deadline expired.");
        const [sample] = await withDeadline(browser.scripting.executeScript({
            target: { tabId }, world: "ISOLATED", func: readResizeViewport,
        }), Math.min(remaining, 1500));
        const viewport = sample?.result;
        if (!dimension(viewport?.width) || !dimension(viewport.height) || !Number.isFinite(viewport.document)) {
            throw invalid("A visible top-level page is required for viewport sizing.");
        }
        documentId ??= viewport.document;
        if (viewport.document !== documentId) throw invalid("The document changed during viewport sizing.");
        const outer = await withDeadline(browser.windows.get(windowId), 1000);
        if (!dimension(outer?.width) || !dimension(outer.height)) throw invalid("Window size unavailable.");
        await assertTabShowing(tabId, windowId, "viewport sizing");
        return { viewport: { width: viewport.width, height: viewport.height },
            outer: { width: outer.width, height: outer.height } };
    }

    await assertTabShowing(tabId, windowId, "viewport sizing");
    let current = await measure();
    const saved = viewportRestores.get(windowId);
    const original = saved && saved.tabId === tabId && saved.owner === owner && sameOuterSize(current.outer, saved.applied)
        ? saved.original : current.outer;
    viewportRestores.delete(windowId);
    let previous;
    const matches = () => current.viewport.width === width && current.viewport.height === height;
    const adjust = (axis, target) => {
        const outer = current.outer[axis];
        const delta = target - current.viewport[axis];
        const scale = previous && (outer - previous.outer[axis]) /
            (current.viewport[axis] - previous.viewport[axis]);
        const points = Math.round(delta * (Number.isFinite(scale) && scale > 0 ? scale : 1));
        return Math.min(10000, Math.max(1, outer + (points || Math.sign(delta))));
    };
    while (!matches() && attempts < 3 && Date.now() < deadline) {
        const size = { width: adjust("width", width), height: adjust("height", height) };
        if (size.width === current.outer.width && size.height === current.outer.height) break;
        if (guardWindow) await guardWindow();
        attempts++;
        await withDeadline(browser.windows.update(windowId, size), 1500);
        previous = current;
        current = await measure();
        if (previous.outer.width === current.outer.width && previous.outer.height === current.outer.height) break;
    }
    const matched = matches();
    if (owner && !sameOuterSize(original, current.outer)) {
        if (viewportRestores.size >= 32) viewportRestores.delete(viewportRestores.keys().next().value);
        viewportRestores.set(windowId, { owner, tabId, original, applied: current.outer });
    }
    return {
        mode: "viewport", ...(params.device ? { device: params.device } : {}),
        requested: { width, height }, ...current, matched, partial: !matched, attempts,
        restoreAvailable: viewportRestores.has(windowId),
        ...(!matched ? { reason: "size_limit" } : {}),
    };
}

async function handleResizeWindow(params, serverPort) {
    // Routed like every other handler. Reading `currentWindow` directly ignored
    // both `tabId` and the pin `select_tab` sets, so with the agent's tab in one
    // window and the user clicked into another, the resize landed on the user's
    // and a screenshot afterwards did not match the viewport that was asked for.
    const tabId = params.tabId;
    // The `tabs.get` below parks on Safari's dialog like every other call that
    // reads the tab, so an ungranted tab rode the bridge timeout here.
    await ensureTabAccess(tabId);
    const { windowId } = await browser.tabs.get(tabId);
    if (sizingWindows.has(windowId)) throw new Error("This window is already being resized.");
    sizingWindows.add(windowId);
    try {
        if (params.restore || params.viewportWidth !== undefined || params.viewportHeight !== undefined) {
            const run = serverPort === undefined ? null : await ownerForPort(serverPort);
            // A reused port is not proof of a server run.
            const owner = run === "port-" + serverPort ? null : run;
            if (params.restore) return await restoreViewport(tabId, windowId, owner);
            return await resizeViewport(params, windowId, owner);
        }
        viewportRestores.delete(windowId);
        await browser.windows.update(windowId, {
            width: params.width,
            height: params.height,
        });
        return `Resized window to ${params.width}x${params.height}`;
    } finally {
        sizingWindows.delete(windowId);
    }
}


// A distinct bridge action keeps older extensions from activating a tab when
// the caller explicitly requested a DOM rendering. No screen capture fallback.
async function handleDOMCapture(params) {
    requireTopFrameTarget(params, SCREENSHOT_TOP_FRAME_ONLY);
    if (params.permittedOrigins || params.backgroundOnly || params.ownedOnly) throw ownershipFailure();
    const tabId = params.tabId;
    await ensureTabAccess(tabId);
    const target = { tabId };
    await withDeadline(browser.scripting.executeScript({
        target, world: "ISOLATED", files: ["vendor/html2canvas-pro.min.js"],
    }), 5000);
    const results = await withDeadline(browser.scripting.executeScript({
        target, world: "ISOLATED", func: renderDocumentPNG,
        args: [params.selector ?? null, !!params.fullPage],
    }), 20000);
    const result = results?.[0]?.result;
    if (!result?.image) throw new Error(result?.error || "DOM capture failed. The tab must be running.");
    return result;
}

// Serialized for the isolated world. Keep every dependency local.
async function renderDocumentPNG(selector, fullPage) {
    try {
        const root = document.documentElement;
        let element = root;
        let width = window.innerWidth;
        let height = window.innerHeight;
        let x = window.scrollX;
        let y = window.scrollY;
        if (selector !== null) {
            const matches = document.querySelectorAll(selector);
            if (matches.length !== 1) return { error: "Match exactly one element for DOM capture." };
            element = matches[0];
            const rect = element.getBoundingClientRect();
            width = Math.ceil(rect.width);
            height = Math.ceil(rect.height);
            x = y = 0;
        } else if (fullPage) {
            width = Math.max(width, root.scrollWidth, document.body?.scrollWidth ?? 0);
            height = Math.max(height, root.scrollHeight, document.body?.scrollHeight ?? 0);
            x = y = 0;
        }
        if (!width || !height || width > 16384 || height > 16384 || width * height > 12000000) {
            return { error: "DOM capture requires a nonempty region up to 12 million CSS pixels and 16384 per side." };
        }
        const url = document.URL;
        const canvas = await globalThis.html2canvas(element, {
            x, y, width, height, scale: 1, logging: false, imageTimeout: 4000,
            allowTaint: false, useCORS: false, removeContainer: true,
            ignoreElements: node => ["IFRAME", "FRAME", "OBJECT", "EMBED", "VIDEO", "SCRIPT"].includes(node.tagName),
        });
        if (document.URL !== url || !element.isConnected) return { error: "Document changed during DOM capture." };
        const uri = canvas.toDataURL("image/png");
        if (!uri.startsWith("data:image/png;base64,") || uri.length > 24000000) {
            return { error: "DOM image unavailable or too large. Choose a smaller element." };
        }
        return { image: uri.slice(22), source: "dom", fullPage, devicePixelRatio: 1,
            renderedSize: { width, height } };
    } catch {
        return { error: "Cannot render this document. Check the selector and page access." };
    }
}
