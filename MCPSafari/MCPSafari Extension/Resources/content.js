/**
 * MCPSafari Content Script
 *
 * Loaded last. Routes one bridge action to the handler that owns it and
 * answers the background script.
 */

(() => {
    const mcp = window.__mcpSafari;
    if (!mcp || mcp.loaded.has("dispatch")) return;
    mcp.loaded.add("dispatch");
    const { addFileChunk, clickElement, discardFiles, dragElement, dropFile, elementRect, findElements, formInput, getConsoleMessages, getNetworkRequests, getPageText, handleDialog, hoverElement, nativePointerPoints, prepareNativeInput, prepareNativeKey, pressKey, readPage, scrollPage, selectOption, setFrameId, stageFiles, startTrace, stopTrace, takeSnapshot, typeText, uploadFile, waitFor } = mcp;

    // --- Message Handler ---------------------------------------------

    browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
        // Only handle messages meant for content scripts
        if (!message || !message.action) return false;

        if (typeof message.frameId === "number") setFrameId(message.frameId);

        // Every reply says whether the page was showing when it answered, read
        // as it answers, so a result can say so without another round trip.
        // Any frame will do: a document is hidden exactly when its top-level
        // page is.
        const timing = {};
        handleAction(message.action, message.params || {}, timing)
            .then((data) => sendResponse({ data, error: null, pageVisibility: document.visibilityState, ...timing }))
            .catch((err) => sendResponse({
                ...timing,
                data: Array.isArray(err.fields) ? { fields: err.fields } : null,
                error: String(err.message || err),
                errorCode: typeof err.code === "string" ? err.code : "extension_error",
                retryable: err.retryable === true,
                recoveryAction: typeof err.recoveryAction === "string"
                    ? err.recoveryAction
                    : "inspect_error",
                pageVisibility: document.visibilityState,
            }));

        return true; // async response
    });

    // Safari only injects content scripts into origins the user has already
    // granted, so a top-frame ready ping lets the background learn access
    // passively without probing (which would trigger a permission dialog on
    // ungranted origins).
    if (window === window.top && typeof browser.runtime.sendMessage === "function") {
        try {
            Promise.resolve(browser.runtime.sendMessage({ type: "contentReady" })).catch(() => {});
        } catch (_) {}
    }

    // Keep bridge policy out of page-visible MAIN-world requests.
    async function handleAction(action, { permittedOrigins, ownedOnly, adoptedOnly, managed, backgroundOnly, requireHidden, ...params }, timing) {
        // Recheck in the document receiving the message, after frame lookup,
        // so a redirect cannot inherit authorization for a previous document.
        if (permittedOrigins && !permittedOrigins.includes(window.origin)) {
            throw mcp.toolError("policy_denied", "This frame is outside the allowed origins.", false, "ask_user");
        }
        if (requireHidden && (document.visibilityState !== "hidden" || document.hasFocus())) {
            throw mcp.toolError("background_unavailable", "The document is no longer hidden.", false, "inspect_error");
        }
        if (requireHidden && ["click", "type_text", "select_option"].includes(action)) {
            if (!params.uid || params.x != null || params.y != null || params.selector != null || params.submitKey ||
                params.doubleClick || params.contextClick || params.force || params.native || params.editor || params.actionTimeout != null ||
                params.scope != null || params.role != null) {
                throw mcp.toolError("policy_denied", "Inactive edits require a single UID.", false, "fix_input");
            }
            params.requireHidden = true;
        }
        if ((requireHidden || backgroundOnly || managed || ownedOnly || adoptedOnly) &&
            (params.intent === "picker_arm" || ["picker_arm", "picker_status", "picker_result"].includes(action))) {
            throw mcp.toolError("policy_denied", "Native file selection requires personal mode.", false, "fix_input");
        }
        if ((requireHidden || backgroundOnly) && (params.intent === "upload_picker" ||
            ["form_submit", "open_aria_option", "traverse_aria_options", "upload_checked", "upload_picker", "type_keys", "drag_points"].includes(action))) {
            throw mcp.toolError("policy_denied", "Interactive action unavailable in this session.", false, "fix_input");
        }
        switch (action) {
            case "ping":
                return { ready: true, generation: 3 };
            case "read_page":
                return readPage(params);
            case "get_page_text":
                return getPageText(params);
            case "snapshot":
                return takeSnapshot(params);
            case "find":
                return findElements(params);
            case "context_click":
                return mcp.withReadyTarget("click", { ...params, contextClick: true }, clickElement, timing);
            case "click":
                return mcp.withReadyTarget(action, params, clickElement, timing);
            case "type_keys":
                return mcp.typeKeys(params);
            case "type_text":
                return mcp.withReadyTarget(action, params, typeText, timing);
            case "prepare_native_input":
                return prepareNativeInput(params);
            case "form_submit":
                return formInput(params, true);
            case "form_input":
                return formInput(params);
            case "traverse_aria_options":
                return params.open ? mcp.openAriaOption(params, true) : mcp.traverseAriaOptions(params);
            case "open_aria_option":
                return mcp.openAriaOption(params);
            case "select_aria_option":
                if (requireHidden || backgroundOnly) throw mcp.toolError("policy_denied", "Requires a visible document.", false, "fix_input");
                return mcp.selectAriaOption(params);
            case "select_option":
                if (params.aria) throw mcp.toolError("invalid_input", "Use the ARIA selection command.", false, "fix_input");
                return mcp.withReadyTarget(action, params, selectOption, timing);
            case "scroll":
                return scrollPage(params);
            case "scroll_into_view":
                return mcp.scrollIntoView(params);
            case "scroll_to":
                return scrollPage(params, true);
            case "press_key":
                return pressKey(params);
            case "hover":
                return mcp.withReadyTarget(action, params, hoverElement, timing);
            case "drag_points":
                return dragElement(params, true);
            case "drag":
                return dragElement(params);
            case "measure_ax_button":
                return mcp.measureAXControl(params);
            case "measure_ax_text":
                return mcp.measureAXControl(params, true);
            case "native_pointer_points":
                return nativePointerPoints(params);
            case "prepare_native_key":
                return prepareNativeKey(params);
            case "upload_checked":
                return mcp.uploadChecked(params);
            case "picker_arm":
                return mcp.pickerArm(params);
            case "picker_status":
                return mcp.pickerStatus(params);
            case "picker_result":
                return mcp.pickerResult(params);
            case "upload_picker":
                return mcp.uploadPicker(params);
            case "upload_file":
                return uploadFile(params);
            case "paste_file":
                return mcp.pasteFile(params);
            case "drop_file":
                return dropFile(params);
            case "stage_files":
                return stageFiles(params);
            case "file_chunk":
                return addFileChunk(params);
            case "discard_files":
                return discardFiles(params);
            case "element_rect":
                return elementRect(params);
            case "cancel_wait":
                return mcp.cancelWait(params.waitId);
            case "wait":
                return waitFor(params);
            case "start_trace":
                return startTrace(params);
            case "stop_trace":
                return stopTrace(params);
            case "handle_dialog":
                return handleDialog(params);
            case "read_dialog":
                return handleDialog({});
            case "get_console_messages":
                return getConsoleMessages(params);
            case "get_network_requests":
                return getNetworkRequests(params);
            default:
                throw new Error(`Unknown content action: ${action}`);
        }
    }

})();
