/**
 * Files, measurement and waiting, plus the thin delegates to the
 * interceptors for dialogs, console and network. Those run in the page's
 * world, and the dialog interceptor runs in this one as well.
 */

(() => {
    const mcp = window.__mcpSafari;
    if (!mcp || mcp.loaded.has("io")) return;
    mcp.loaded.add("io");
    const { armIsolatedDialog, currentFrameId, deepQueryFirst, dragEvent, eventInit, nextRequestId, pageShowsText, requestMainWorld, resolveElement, takeIsolatedDialog, toolError } = mcp;

    // --- File Attachment ---------------------------------------------

    // Files arrive a chunk per message and wait here for the action that hands
    // them to the page. A whole file in one message capped a call at 10 MB, and
    // Safari refuses an extension message over 64 MB. They wait in this isolated
    // world, where the page cannot read or change them. Each chunk becomes a Blob
    // as it arrives, and WebKit keeps Blob bytes outside the page's process, so a
    // large file does not build up in the page's memory, and the finished File
    // only refers to the pieces.
    const stagedTransfers = new Map();
    let activePicker = null;
    // A native chooser can finish before the server asks for its result.
    // Keep just one bounded, single-consumer outcome, never the file bytes.
    let nativeObservation = null;
    // A transfer that nothing has added to for this long is let go. The server
    // discards one it gives up on, but a server that has gone cannot.
    const STAGED_IDLE_MS = 60_000;

    // Native from Safari 18.2. The fallback is for Safari 17.
    const decodeBase64 = typeof Uint8Array.fromBase64 === "function"
        ? (text) => Uint8Array.fromBase64(text)
        : (text) => {
            const binary = atob(text);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
            return bytes;
        };

    // The target is checked here, before any of the file is sent, so a call aimed
    // at the wrong element fails at once instead of after a long upload. The
    // action checks it again, since the page can change in the meantime.
    function stageFiles(params) {
        const specs = Array.isArray(params.files) ? params.files : [];
        if (specs.length === 0) throw new Error("No files provided");
        const { intent } = params;
        if (!["upload_file", "upload_checked", "upload_picker", "picker_arm", "drop_file", "paste_file"].includes(intent) ||
            (params.nativePicker === true) !== (intent === "picker_arm") ||
            (params.userPicker === true) !== (intent === "upload_picker")) {
            throw toolError("invalid_input", "Unknown delivery mode.", false, "fix_input");
        }
        const target = resolveFileTarget(params, intent);
        if (intent === "upload_picker" || intent === "picker_arm") checkPicker(params, target, specs.length);
        const evidence = intent === "picker_arm" ? measurePicker(target) : null;
        if (intent === "upload_file" || intent === "upload_checked") checkFileInput(target, specs.length);
        if (intent === "upload_checked" && params.previewSelector) previewImage(params.previewSelector);
        if (intent === "upload_checked" && !params.previewSelector && params.verifyPreview !== true) {
            throw toolError("invalid_input", "Choose a preview selector or enable preview detection.", false, "fix_input");
        }

        const files = specs.map((spec) => {
            const size = Number(spec.size);
            if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid size for ${spec.name}`);
            return { name: String(spec.name), type: String(spec.type || ""), size, parts: [], received: 0 };
        });
        const transferId = nextRequestId("mcp-transfer");
        stagedTransfers.set(transferId, { files, target, intent, evidence, previewSelector: params.previewSelector, timer: null });
        keepStaged(transferId);
        return { transferId, frameId: currentFrameId() };
    }

    function keepStaged(transferId) {
        const staged = stagedTransfers.get(transferId);
        clearTimeout(staged.timer);
        staged.timer = setTimeout(() => stagedTransfers.delete(transferId), STAGED_IDLE_MS);
    }

    function stagedTransfer(transfer) {
        const staged = transfer && stagedTransfers.get(transfer.id);
        if (staged) return staged;
        throw toolError(
            "file_transfer_lost",
            "The files being sent to this page are gone: the page reloaded or navigated while they were "
            + "being sent, or nothing arrived for a minute. Retry the call.",
            true,
            "retry"
        );
    }

    function addFileChunk(params) {
        const staged = stagedTransfer(params.transfer);
        const file = staged.files[params.file];
        if (!file) throw new Error(`No file ${params.file} in this transfer`);
        const bytes = decodeBase64(String(params.data));
        // A chunk asked for again after its reply was lost is already here.
        if (params.offset + bytes.length <= file.received) {
            keepStaged(params.transfer.id);
            return { received: file.received };
        }
        if (params.offset !== file.received) {
            throw new Error(`A chunk of ${file.name} arrived at byte ${params.offset}, after ${file.received} bytes`);
        }
        if (file.received + bytes.length > file.size) {
            throw new Error(`${file.name} is larger than the ${file.size} bytes it was announced as`);
        }
        file.parts.push(new Blob([bytes]));
        file.received += bytes.length;
        keepStaged(params.transfer.id);
        return { received: file.received };
    }

    function discardFiles(params) {
        const transferId = params.transfer && params.transfer.id;
        if (nativeObservation && nativeObservation.id === transferId) {
            clearTimeout(nativeObservation.timer);
            nativeObservation = null;
            if (activePicker?.id === transferId) activePicker.stop();
            return { discarded: true };
        }
        if (activePicker && activePicker.id === transferId) {
            activePicker.stop();
            return { discarded: true };
        }
        const staged = stagedTransfers.get(transferId);
        if (staged) {
            clearTimeout(staged.timer);
            stagedTransfers.delete(transferId);
        }
        return { discarded: Boolean(staged) };
    }

    // The action takes the files whether it succeeds or not, so a failed one
    // leaves nothing behind.
    function takeStagedFiles(params, intent) {
        const staged = stagedTransfer(params.transfer);
        discardFiles(params);
        if (staged.intent !== intent) {
            throw toolError("invalid_input", "File transfer delivery mode changed.", false, "fix_input");
        }
        for (const file of staged.files) {
            if (file.received !== file.size) {
                throw new Error(`${file.name} arrived incomplete: ${file.received} of ${file.size} bytes`);
            }
        }
        return staged.files.map((file) => new File(file.parts, file.name, { type: file.type }));
    }

    function checkFileInput(input, count) {
        if (count > 1 && !input.multiple) {
            throw new Error(`Input accepts one file but ${count} were provided`);
        }
        if (input.disabled || input.matches?.(":disabled")) throw new Error("File input is disabled");
    }

    function transferFor(files) {
        const dataTransfer = new DataTransfer();
        for (const file of files) dataTransfer.items.add(file);
        return dataTransfer;
    }

    function describeFiles(files) {
        return files.map((file) => file.name).join(", ");
    }

    // Accepts the input itself, a wrapper element around it, or its <label>.
    function resolveFileInput(element) {
        if (element.tagName && element.tagName.toLowerCase() === "input" && element.type === "file") {
            return element;
        }
        if (element.control && element.control.type === "file") {
            return element.control;
        }
        if (element.querySelectorAll?.('input[type="file"]').length > 1) {
            throw toolError("target_not_unique", "Choose one file input inside this wrapper.", false, "take_snapshot");
        }
        const nested = element.querySelector && element.querySelector('input[type="file"]');
        if (nested) return nested;

        throw new Error(
            `<${element.tagName ? element.tagName.toLowerCase() : "element"}> is not a file input and contains none. Target the <input type="file"> directly, or use drop_file for a drop zone.`
        );
    }

    function resolveFileTarget(params, intent) {
        const element = resolveElement({ uid: params.uid, selector: params.selector });
        if (!params.uid && mcp.deepQueryAll(params.selector, 2).length !== 1) {
            throw toolError("target_not_unique", "Choose one file target.", false, "take_snapshot");
        }
        if (intent === "picker_arm" && (element.tagName !== "INPUT" || element.type !== "file")) {
            throw toolError("invalid_input", "Target the file input directly.", false, "fix_input");
        }
        return ["upload_file", "upload_checked", "upload_picker"].includes(intent) ? resolveFileInput(element) : element;
    }

    function confirmFileTarget(params, intent, original) {
        if (original.isConnected === false || resolveFileTarget(params, intent) !== original) {
            throw toolError("target_changed", "File target changed during transfer.", false, "take_snapshot");
        }
    }

    function pasteFile(params) {
        const target = stagedTransfer(params.transfer).target;
        const files = takeStagedFiles(params, "paste_file");
        confirmFileTarget(params, "paste_file", target);
        let event;
        try {
            event = new ClipboardEvent("paste", eventInit("paste", { clipboardData: transferFor(files) }));
            if (event.clipboardData?.files.length !== files.length) throw new Error();
        } catch {
            throw toolError("unsupported_paste", "This browser cannot deliver files in a synthetic paste.", false, "inspect_error");
        }
        target.dispatchEvent(event);
        return { dispatched: true, files: files.length, event: "paste" };
    }

    function previewImage(selector) {
        const matches = selector && mcp.deepQueryAll(selector, 2);
        if (!matches || matches.length > 1 || (matches.length && matches[0].tagName !== "IMG")) {
            throw toolError("invalid_input", "Use a preview selector for one image.", false, "fix_input");
        }
        return matches[0];
    }

    // Automatic discovery stays in the target frame. Track sources, not node
    // counts: a composer can reuse a thumbnail, move it or render it twice.
    const PREVIEW_CANDIDATES = 'img,video,image,[style*="background" i]';
    function previewSources(selector, baseline) {
        const elements = selector ? [previewImage(selector)] : mcp.deepQueryAll(PREVIEW_CANDIDATES, 513);
        if (elements.length > 512) {
            throw toolError("invalid_input", "Too many preview candidates. Choose a previewSelector.", false, "fix_input");
        }
        const sources = new Set();
        for (const element of elements) {
            if (!element) continue;
            let src;
            if (element.tagName === "IMG" || element.tagName === "VIDEO") {
                src = element.currentSrc || element.src;
                if (baseline && element.src) sources.add(element.src);
                if (!baseline && (element.tagName === "IMG"
                    ? !element.complete || !(element.naturalWidth > 0)
                    : !(element.readyState >= 2 && element.videoWidth > 0))) continue;
            } else if (element.localName === "image") {
                src = element.getAttribute("href") || element.getAttributeNS("http://www.w3.org/1999/xlink", "href");
            } else {
                // Only a single inline URL. Never fetch the source or expose it in the reply.
                src = /^url\((?:"([^"]+)"|'([^']+)'|([^"'()\s]+))\)$/i.exec(element.style?.backgroundImage || "")
                    ?.slice(1).find(Boolean);
            }
            if (!src || !/^(?:blob:|data:image\/)/i.test(src)) continue;
            if (!baseline) {
                const rect = element.getBoundingClientRect();
                if (!(rect.width > 0 && rect.height > 0) || mcp.visibilityOf(element) !== "visible") continue;
                if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) continue;
            }
            sources.add(src);
        }
        return sources;
    }

    async function uploadChecked(params) {
        const { actionDeadlineMs: deadline, previewSelector } = params;
        const staged = stagedTransfer(params.transfer);
        let prior;
        try {
            if (previewSelector !== staged.previewSelector || (!previewSelector && params.verifyPreview !== true)) {
                throw toolError("invalid_input", "Preview check changed during transfer.", false, "fix_input");
            }
            prior = previewSources(previewSelector, true);
            if (!Number.isFinite(deadline) || Date.now() >= deadline) {
                throw toolError("target_changed", "Upload target changed or the deadline expired.", false, "take_snapshot");
            }
        } catch (error) {
            discardFiles(params);
            throw error;
        }
        const expected = previewSelector ? 1 : staged.files.length;
        const result = uploadFile(params, true);
        const end = Math.min(deadline, Date.now() + 2000);
        try {
            do {
                const current = previewSources(previewSelector, false);
                for (const source of prior) current.delete(source);
                if (Date.now() < end && current.size === expected) {
                    return { result, previewVerified: true };
                }
                if (current.size > expected) break;
                await new Promise((resolve) => setTimeout(resolve, previewSelector ? 50 : 100));
            } while (Date.now() < end);
        } catch { /* A preview selector can become ambiguous during rendering. */ }
        throw toolError("outcome_unverified", "File delivered without a confirmed new image preview. Inspect before repeating.", false, "inspect_error");
    }

    function measurePicker(input, requireFocus = true) {
        const unavailable = () => toolError("target_changed", "Cannot bind the native file chooser to a visible HTTPS input.", false, "take_snapshot");
        if ((requireFocus && !document.hasFocus()) || !document.URL.startsWith("https://") ||
            document.visibilityState !== "visible" || input.getRootNode() !== document || !input.isConnected ||
            !input.id || input.id.length > 256 || !document.scrollingElement || input.webkitdirectory ||
            input.closest('[inert], [aria-disabled="true" i]')) throw unavailable();
        const matches = mcp.deepQueryAll('[id="' + mcp.escapeCssString(input.id) + '"]', 2);
        if (matches.length !== 1 || matches[0] !== input) throw unavailable();
        for (let node = input; node; node = node.parentElement) {
            if (mcp.visibilityOf(node) !== "visible") throw unavailable();
        }
        const { left, top, width, height } = input.getBoundingClientRect();
        if (!(left >= 0 && top >= 0 && width > 0 && height > 0 && left + width <= window.innerWidth &&
            top + height <= window.innerHeight && document.elementFromPoint(left + width / 2, top + height / 2) === input)) {
            throw unavailable();
        }
        return { id: input.id, kind: "file", href: document.URL, pageWidth: document.scrollingElement.scrollWidth,
            x: left + window.scrollX, y: top + window.scrollY, width, height };
    }

    function checkPicker(params, target, count) {
        if ((params.nativePicker === true ? count !== 1 || params.userPicker : params.userPicker !== true) ||
            params.previewSelector != null || params.verifyPreview ||
            currentFrameId() !== 0 || window !== window.top || target.webkitdirectory) {
            throw toolError("invalid_input", "Use the assisted picker on a top-frame file input without preview checks.", false, "fix_input");
        }
        checkFileInput(target, count);
        if (activePicker || nativeObservation || document.visibilityState !== "visible" || target.files?.length !== 0) {
            throw toolError("target_changed", "Use one visible tab with an empty file input and no pending picker.", false, "take_snapshot");
        }
    }

    function pickerArm(params) {
        const evidence = stagedTransfers.get(params.transfer?.id)?.evidence;
        if (!evidence || params.nativePicker !== true || params.transfer.frameId !== 0) {
            throw toolError("file_transfer_lost", "Cannot arm the native picker.", false, "inspect_error");
        }
        const id = params.transfer.id;
        const pending = uploadPicker(params, evidence);
        const timer = setTimeout(() => discardFiles({ transfer: { id } }), STAGED_IDLE_MS);
        // Catch synchronous user cancellation even when the server is still interacting with Safari.
        nativeObservation = { id, timer, pending: pending.then(data => ({ data }), error => ({ error })) };
        return evidence;
    }

    function pickerStatus(params) {
        if (params.nativePicker !== true || !activePicker || params.transfer?.frameId !== 0 ||
            activePicker.id !== params.transfer.id || !activePicker.opened()) {
            throw toolError("outcome_unverified", "Cannot verify an open chooser for this input.", false, "inspect_error");
        }
        return { opened: true };
    }

    async function pickerResult(params) {
        const observation = nativeObservation;
        if (params.nativePicker !== true || !observation || params.transfer?.frameId !== 0 ||
            observation.id !== params.transfer.id || observation.consumed) {
            throw toolError("outcome_unverified", "No pending native selection. Inspect the page.", false, "inspect_error");
        }
        observation.consumed = true;
        const result = await observation.pending;
        if (observation === nativeObservation) {
            clearTimeout(observation.timer);
            nativeObservation = null;
        }
        if (result.error) throw result.error;
        return result.data;
    }

    // Observe a real chooser. Never click, assign files, dispatch events, or
    // dismiss a dialog here. The page can receive a file even on failure.
    function uploadPicker(params, evidence = null) {
        // A repeated request after a lost acknowledgement must never advise
        // retrying a selection the page could already have processed.
        const input = stagedTransfers.get(params.transfer?.id)?.target;
        if (!input) throw toolError("file_transfer_lost", "Selection state lost. Inspect Safari before repeating.", false, "inspect_error");
        const intent = evidence ? "picker_arm" : "upload_picker";
        if (Boolean(evidence) !== (params.nativePicker === true)) {
            throw toolError("invalid_input", "Picker delivery mode changed.", false, "fix_input");
        }
        const expected = takeStagedFiles(params, intent);
        const verify = (focus = false) => {
            confirmFileTarget(params, intent, input);
            if (evidence) {
                const current = measurePicker(input, focus);
                if (Object.keys(evidence).some(key => current[key] !== evidence[key])) {
                    throw toolError("target_changed", "File input identity or position changed.", false, "take_snapshot");
                }
            }
        };
        verify(true);
        checkPicker(params, input, expected.length);
        const deadline = Math.min(Date.now() + 45000, params.actionDeadlineMs);
        if (!Number.isFinite(params.actionDeadlineMs) || Date.now() >= deadline) {
            throw toolError("invalid_input", "The picker observation deadline expired.", false, "inspect_error");
        }
        return new Promise((resolve, reject) => {
            let phase = "waiting";
            // Capture listeners run before the site's handlers. The site may
            // cancel this activation and present a different chooser, so
            // consult the original event again when the host checks the sheet.
            let openingClick;
            const timer = setTimeout(stop, deadline - Date.now());
            activePicker = { id: params.transfer.id, input, stop, opened() {
                if (!evidence || phase !== "opened" || input.files.length !== 0 || Date.now() >= deadline) return false;
                if (openingClick.defaultPrevented) { stop(); return false; }
                try { verify(); checkFileInput(input, 1); return true; }
                catch { stop(); return false; }
            } };
            const events = ["click", "cancel", "drop", "change"];
            for (const type of events) input.addEventListener(type, observe, true);
            window.addEventListener("pagehide", stop, true);
            document.addEventListener("visibilitychange", visibility, true);

            function visibility() {
                if (document.visibilityState !== "visible") stop();
            }
            function cleanup() {
                phase = "done";
                activePicker = null;
                clearTimeout(timer);
                for (const type of events) input.removeEventListener(type, observe, true);
                window.removeEventListener("pagehide", stop, true);
                document.removeEventListener("visibilitychange", visibility, true);
            }
            function stop() {
                if (phase === "done") return;
                cleanup();
                reject(toolError("outcome_unverified", "Could not verify the user's selection. Check Safari and the page before repeating.", false, "inspect_error"));
            }
            async function observe(event) {
                if (!event.isTrusted || event.target !== input || phase === "done") return;
                try {
                    if (Date.now() >= deadline || document.visibilityState !== "visible") return stop();
                    verify();
                    if (phase === "waiting" && event.type === "click" && document.hasFocus() && input.files.length === 0) {
                        checkFileInput(input, expected.length);
                        openingClick = event;
                        phase = "opened";
                        return;
                    }
                    if (phase !== "opened" || (evidence && openingClick.defaultPrevented)) return stop();
                    if (event.type === "cancel" && input.files.length === 0) {
                        cleanup();
                        reject(toolError("picker_cancelled", "The user cancelled the file chooser.", false, "inspect_error"));
                        return;
                    }
                    if (event.type !== "change" || input.files.length !== expected.length) return stop();
                    phase = "checking";
                    const selected = Array.from(input.files);
                    for (const [index, file] of expected.entries()) {
                        const actual = selected[index];
                        if (file.name !== actual.name || file.size !== actual.size) return stop();
                        // Bound peak memory independently of file size.
                        const chunk = 256 * 1024;
                        for (let offset = 0; offset < file.size; offset += chunk) {
                            if (phase !== "checking" || Date.now() >= deadline) return stop();
                            const [a, b] = await Promise.all([file, actual].map(async item =>
                                new Uint8Array(await item.slice(offset, offset + chunk).arrayBuffer())));
                            if (a.length !== Math.min(chunk, file.size - offset) || b.length !== a.length ||
                                !a.every((byte, i) => byte === b[i])) return stop();
                        }
                    }
                    if (phase !== "checking" || Date.now() >= deadline) return stop();
                    verify();
                    cleanup();
                    resolve({ pickerVerified: true, files: expected.length });
                } catch { stop(); }
            }
        });
    }

    function uploadFile(params, checked = false) {
        const intent = checked ? "upload_checked" : "upload_file";
        const input = stagedTransfer(params.transfer).target;
        const files = takeStagedFiles(params, intent);
        confirmFileTarget(params, intent, input);
        checkFileInput(input, files.length);
        if (activePicker?.input === input || params.userPicker === true) {
            throw toolError("target_changed", "Synthetic upload conflicts with an assisted chooser.", false, "inspect_error");
        }

        input.files = transferFor(files).files;
        const assigned = input.files;
        if (!assigned || assigned.length !== files.length || files.some((file, index) =>
            assigned[index]?.name !== file.name || assigned[index].size !== file.size || assigned[index].type !== file.type)) {
            throw toolError("outcome_unverified", "File assignment was not confirmed. Inspect before repeating.", false, "inspect_error");
        }
        input.dispatchEvent(new Event("input", eventInit("input")));
        input.dispatchEvent(new Event("change", eventInit("change")));

        return `Attached ${describeFiles(files)} to file input`;
    }

    /** @type {Promise<unknown>} */
    let dropQueue = Promise.resolve();

    // Drops share one target marker, so they run one at a time. The files are
    // taken at once rather than when the drop's turn comes, so one waiting
    // behind another drop is not let go as idle.
    function dropFile(params) {
        let files, target;
        try {
            target = stagedTransfer(params.transfer).target;
            files = takeStagedFiles(params, "drop_file");
        } catch (err) {
            return Promise.reject(err);
        }
        const frame = currentFrameId();
        const run = dropQueue.then(() => dropFileNow(params, files, frame, target));
        dropQueue = run.catch(() => {});
        return run;
    }

    async function dropFileNow(params, files, frame, target) {
        const dropped = `Dropped ${describeFiles(files)} on <${target.tagName.toLowerCase()}>`;

        // Page listeners only see item overrides made in their own world, so
        // file-drop.js dispatches; without it the entry API stays broken.
        // Choose the dispatcher before disclosing any files. Only the top
        // frame gets the MAIN helper. Never retry a dispatched drop.
        const ready = frame === 0 &&
            await requestMainWorld("probe_drop", {}, 250).then((reply) => reply?.ready === true, () => false);
        confirmFileTarget(params, "drop_file", target);
        if (!ready) {
            dispatchDrop(target, transferFor(files));
            return `${dropped} (page bridge unavailable; entry API not patched)`;
        }
        const marker = nextRequestId("mcp-drop");
        target.setAttribute("data-mcp-drop-target", marker);
        try {
            const reply = await requestMainWorld("drop_files", { marker, files });
            if (reply?.dropped !== files.length) throw new Error("Missing drop acknowledgement");
            return dropped;
        } catch (err) {
            throw toolError("outcome_unknown", `Drop unconfirmed. Inspect the page before repeating. ${err.message}`, false, "inspect_error");
        } finally {
            target.removeAttribute("data-mcp-drop-target");
        }
    }

    function dispatchDrop(target, dataTransfer) {
        target.scrollIntoView({ behavior: "instant", block: "center" });
        const rect = target.getBoundingClientRect();
        const baseOpts = {
            view: window,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
            dataTransfer,
        };

        for (const type of ["dragenter", "dragover", "drop"]) {
            target.dispatchEvent(dragEvent(type, baseOpts));
        }
    }

    // --- Element rect (screenshot region) ----------------------------

    // captureVisibleTab only sees the viewport, so the target is scrolled
    // into view first. Scroll handlers (collapsing headers, virtualized
    // lists) run at the next rendering opportunity, so the rect is measured
    // after one frame; the timeout covers a hidden page, which never paints.
    async function elementRect(params) {
        const el = resolveElement({ uid: params.uid, selector: params.selector });
        el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
        await /** @type {Promise<void>} */ (new Promise((resolve) => {
            const fallback = setTimeout(resolve, 100);
            requestAnimationFrame(() => { clearTimeout(fallback); resolve(); });
        }));
        const rect = el.getBoundingClientRect();
        if (!(rect.width > 0) || !(rect.height > 0)) {
            throw toolError(
                "target_not_found",
                `<${el.tagName.toLowerCase()}> has no rendered size, so there is nothing to capture`,
                false,
                "take_snapshot"
            );
        }
        return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }

    // --- Wait --------------------------------------------------------

    const assertionKeys = ["expectCount", "expectText", "expectValue", "expectChecked", "expectEnabled", "expectVisible"];

    function selectorAssertion(params) {
        const keys = assertionKeys.filter((key) => params[key] != null);
        if (!keys.length) return null;
        const key = keys[0];
        const expected = params[key];
        const valid = key === "expectCount" ? Number.isInteger(expected) && expected >= 0 && expected <= 10000
            : key === "expectText" || key === "expectValue" ? typeof expected === "string" : typeof expected === "boolean";
        if (!valid || keys.length !== 1 || !params.selector || params.state != null) {
            throw toolError("invalid_input", "Use selector with one assertion and no state.", false, "fix_input");
        }
        return { key, expected, assertion: key.slice(6).toLowerCase() };
    }

    function visibleForAssertion(el) {
        if (mcp.visibilityOf(el) !== "visible" || !el.getClientRects().length) return false;
        for (let parent = el.parentElement || el.getRootNode()?.host; parent;
             parent = parent.parentElement || parent.getRootNode()?.host) {
            if (mcp.visibilityOf(parent) === "pruned") return false;
        }
        return true;
    }

    function matchesAssertion(selector, { key, expected }) {
        let matches;
        try {
            matches = mcp.deepQueryAll(selector, key === "expectCount" ? expected + 1 : 2);
        } catch (error) {
            if (error.name !== "SyntaxError") throw error;
            throw toolError("invalid_input", "Invalid CSS selector for assertion.", false, "fix_input");
        }
        if (key === "expectCount") return matches.length === expected;
        // Treat transient duplicate targets during a render as inconclusive.
        // Never choose whichever matching field happens to occur first.
        if (matches.length !== 1) return false;
        const el = matches[0];
        if (key === "expectVisible") return visibleForAssertion(el) === expected;
        if (key === "expectEnabled") {
            const enabled = !el.matches(":disabled") && !el.closest('[inert], [aria-disabled="true" i]');
            return enabled === expected;
        }
        if (key === "expectChecked") {
            if (el.tagName !== "INPUT" || !["checkbox", "radio"].includes(el.type)) {
                throw toolError("invalid_input", "expectChecked requires a checkbox or radio.", false, "fix_input");
            }
            return !el.indeterminate && el.checked === expected;
        }
        // Matching against a redacted value would still reveal it through
        // success/failure. Refuse the comparison before reading the field.
        if (mcp.isSensitiveInput(el) || (el.tagName === "INPUT" && ["hidden", "file"].includes(el.type))) {
            throw toolError("sensitive_target", "This field cannot be used for a text or value assertion.", false, "fix_input");
        }
        if (key === "expectValue") {
            if (!["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) {
                throw toolError("invalid_input", "expectValue requires an input, textarea or select.", false, "fix_input");
            }
            return el.value === expected;
        }
        if (!visibleForAssertion(el) || typeof el.innerText !== "string") return false;
        const normalize = (text) => text.replace(/\s+/g, " ").trim();
        return normalize(el.innerText) === normalize(expected);
    }

    const activeWaits = new Map();
    function cancelWait(id) { activeWaits.get(id)?.(); }
    async function waitFor(params) {
        const timeout = (params.timeout || 10) * 1000;
        const start = Date.now();
        const assertion = selectorAssertion(params);

        if (params.seconds) {
            await new Promise((r) => setTimeout(r, params.seconds * 1000));
            return `Waited ${params.seconds} seconds`;
        }

        if (params.selector || params.text) {
            const target = assertion ? "a selector assertion (" + assertion.assertion + ")"
                : params.selector ? "selector: " + params.selector
                : 'text: "' + params.text + '"';
            let wake;
            let cancelled = false;
            const observer = typeof MutationObserver === "function" ? new MutationObserver(() => wake?.()) : null;
            const id = params.waitId;
            if (id) activeWaits.set(id, () => { cancelled = true; wake?.(); });
            try {
                observer?.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
                while (!cancelled) {
                    if (assertion) {
                        if (Date.now() - start < timeout && matchesAssertion(params.selector, assertion)
                            && Date.now() - start < timeout) {
                            return { assertion: assertion.assertion, matched: true };
                        }
                    } else if (params.selector) {
                        const el = deepQueryFirst(params.selector);
                        const state = params.state || "attached";
                        const visible = el && (state === "attached" || (el.getClientRects().length && window.getComputedStyle(el).visibility === "visible"));
                        if (visible && (state !== "enabled" || (!el.disabled && el.getAttribute("aria-disabled") !== "true"))) {
                            return "Element found: " + params.selector;
                        }
                    } else if (pageShowsText(params.text)) return 'Text found: "' + params.text + '"';
                    const left = timeout - (Date.now() - start);
                    if (left <= 0) throw waitTimeoutError("Timeout waiting for " + target);
                    // Coalesce mutation bursts. The slow poll also sees style,
                    // history and shadow-root changes a document observer misses.
                    await new Promise((resolve) => {
                        const timer = setTimeout(resolve, Math.min(left, assertion ? 100 : observer ? 500 : 200));
                        wake = () => { wake = null; clearTimeout(timer); setTimeout(resolve, Math.min(16, left)); };
                    });
                    wake = null;
                }
                return "Wait cancelled";
            } finally {
                observer?.disconnect();
                if (id) activeWaits.delete(id);
            }
        }

        return "Nothing to wait for";
    }

    // Safari pauses a page it isn't showing: no animation frames, and timers
    // slowed right down. A web app that draws in those may never show what a
    // wait is looking for until the page is visible, so a wait that ran out on a
    // hidden page isn't one to retry as it stands. The background names which
    // kind of hidden it is (`hiddenWaitError`); `ask_user` is what's left if it
    // can't.
    function waitTimeoutError(message) {
        if (document.visibilityState !== "hidden") return toolError("wait_timeout", message, true, "retry");
        return toolError(
            "page_hidden",
            `${message}. The page was hidden when the time ran out, and Safari pauses pages it `
            + "isn't showing, so a web app may not draw what you're waiting for until it's visible. "
            + "Ask the user to bring its window at least partly into view, or bring the tab to the "
            + "front with select_tab if another tab is showing in its window, then retry.",
            true,
            "ask_user"
        );
    }

    // --- Dialog Handling (delegate to the interceptors) ---------------

    // Arming used to come back as "No pending dialog found", which reads as a
    // failure, so an agent could not tell that the next dialog was taken care of.
    const armedFor = ({ action, expiresInMs }) =>
        `${action === "accept" ? "accept" : "dismiss"} the next dialog for ${Math.ceil(expiresInMs / 1000)} s`;

    // The dialog interceptor runs in the page's world and in this one, where
    // javascript_tool runs the agent's code when the page's CSP forbids eval,
    // and which has an alert, confirm and prompt of its own. A dialog answered
    // here is read first, so it comes back like one of the page's and the call
    // arms nothing. An arm the page's world took is made here too, from this
    // call's own arguments: the page can forge its world's reply, and must not
    // choose what this world answers or for how long.
    async function handleDialog(params) {
        const result = takeIsolatedDialog() ?? await requestMainWorld("handle_dialog", params);
        if (params.action != null && result.armed) armIsolatedDialog(params);
        if (result.handled) {
            // The action that answered the page. The call reading the result
            // may carry an action too, which need not be the same one.
            const action = result.action === "accept" ? "Accepted" : "Dismissed";
            const answer = result.type === "prompt" && typeof result.result === "string"
                ? `, answered "${result.result}"`
                : "";
            const suffix = result.alreadyHandled ? " (dialog was already auto-handled)" : "";
            // A call that came to arm finds a result instead, and arms nothing,
            // so it must not be taken for armed.
            const unarmed = params.action != null
                ? ". Nothing is armed: call handle_dialog with action again to arm the next dialog."
                : "";
            return `${action} ${result.type} dialog: "${result.message}"${answer}${suffix}${unarmed}`;
        }
        if (result.armed) {
            if (result.alreadyArmed) return `No dialog yet. Still armed to ${armedFor(result)}.`;
            return `Armed to ${armedFor(result)}`;
        }
        return "No dialog has been captured, and none is armed. Call handle_dialog with action to arm the next one.";
    }

    // --- Page Trace (delegate to interceptor) ------------------------

    async function startTrace(params) {
        // Fixed trace id across attempts: if the interceptor processes the
        // first request late, the retry overwrites the same trace instead of
        // double-starting one.
        const request = { ...params, id: nextRequestId("trace") };
        try {
            const trace = await requestMainWorld("start_trace", request);
            return trace.id;
        } catch (err) {
            // The MAIN-world interceptor can miss a request sent right after
            // navigation, before its listener is ready. Retry once so a
            // transient startup timeout does not abort the traced action.
            if (!String(err.message || err).endsWith("interceptor did not respond")) throw err;
            await new Promise((resolve) => setTimeout(resolve, 250));
            const trace = await requestMainWorld("start_trace", request);
            return trace.id;
        }
    }

    async function stopTrace(params) {
        return await requestMainWorld("stop_trace", params, 5000);
    }

    // --- Console Messages (delegate to interceptor) ------------------

    async function getConsoleMessages(params) {
        return await requestMainWorld("get_console_messages", params);
    }

    // --- Network Requests (delegate to interceptor) ------------------

    async function getNetworkRequests(params) {
        return await requestMainWorld("get_network_requests", params);
    }

    Object.assign(mcp, { uploadChecked, uploadPicker, pickerArm, pickerStatus, pickerResult, cancelWait, addFileChunk, discardFiles, dropFile, elementRect, getConsoleMessages, getNetworkRequests, handleDialog, pasteFile, stageFiles, startTrace, stopTrace, uploadFile, waitFor });
})();
