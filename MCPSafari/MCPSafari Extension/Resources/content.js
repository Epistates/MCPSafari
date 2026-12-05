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
        handleAction(message.action, message.params || {})
            .then((data) => sendResponse({ data, error: null, pageVisibility: document.visibilityState }))
            .catch((err) => sendResponse({
                data: null,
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

    async function handleAction(action, params) {
        switch (action) {
            case "ping":
                return { ready: true };
            case "read_page":
                return readPage(params);
            case "get_page_text":
                return getPageText(params);
            case "snapshot":
                return takeSnapshot(params);
            case "find":
                return findElements(params);
            case "click":
                return clickElement(params);
            case "type_text":
                return typeText(params);
            case "prepare_native_input":
                return prepareNativeInput(params);
            case "form_input":
                return formInput(params);
            case "select_option":
                return selectOption(params);
            case "scroll":
                return scrollPage(params);
            case "press_key":
                return pressKey(params);
            case "hover":
                return hoverElement(params);
            case "drag":
                return dragElement(params);
            case "native_pointer_points":
                return nativePointerPoints(params);
            case "prepare_native_key":
                return prepareNativeKey(params);
            case "upload_file":
                return uploadFile(params);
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
