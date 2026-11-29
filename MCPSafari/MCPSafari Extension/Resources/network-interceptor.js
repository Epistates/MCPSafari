/**
 * MCPSafari Network Interceptor
 *
 * Captures XMLHttpRequest, fetch, and resource timings for the
 * read_network tool. Injected at document_start.
 */
(() => {
    if (window.__mcpNetworkInterceptorLoaded) return;
    window.__mcpNetworkInterceptorLoaded = true;

    const MAX_REQUESTS = 500;
    const MAX_FIELD_CHARS = 2048;
    const requests = [];
    const resources = [];

    // A cut that ends between the halves of a surrogate pair leaves text that
    // is not valid Unicode. This file runs in the page's world and cannot read
    // content-core.js, which carries the same text; Tests/safe-truncation.test.mjs
    // fails if the copies drift, so change them together.
    //
    // BEGIN safe-truncate
    function clipText(text, max) {
        if (text.length <= max) return text;
        const end = (text.charCodeAt(max - 1) & 0xFC00) === 0xD800 ? max - 1 : max;
        return text.slice(0, end);
    }
    // END safe-truncate

    function boundRecord(record) {
        for (const key of Object.keys(record)) {
            if (typeof record[key] === "string" && record[key].length > MAX_FIELD_CHARS) {
                record[key] = clipText(record[key], MAX_FIELD_CHARS);
                record.truncated = true;
            }
        }
        return record;
    }

    function recordTraceEvent(type, request) {
        try {
            if (typeof window.__mcpRecordTraceEvent === "function") {
                window.__mcpRecordTraceEvent(`network.${type}`, {
                    type,
                    method: request.method,
                    url: request.url,
                    status: request.status,
                    statusText: request.statusText,
                    duration: request.duration,
                    error: request.error,
                }, request.timestamp);
            }
        } catch (_) { /* trace capture must not affect network behavior */ }
    }

    // Cross-origin entries without Timing-Allow-Origin report zeroed byte counts;
    // mark them so zeros read as "not permitted", not "cache hit". `duration` is
    // deliberately not part of the test: the spec leaves startTime and responseEnd
    // readable for these entries, so a restricted resource still times normally.
    function isTimingRestricted(entry) {
        try {
            if (new URL(entry.name).origin === location.origin) return false;
        } catch {
            return false;
        }
        return entry.transferSize === 0
            && entry.encodedBodySize === 0
            && entry.decodedBodySize === 0;
    }

    function recordResources(entries) {
        for (const entry of entries) {
            if (resources.length >= MAX_REQUESTS) resources.shift();
            const record = {
                type: "resource",
                url: entry.name,
                initiatorType: entry.initiatorType,
                transferSize: entry.transferSize,
                encodedBodySize: entry.encodedBodySize,
                decodedBodySize: entry.decodedBodySize,
                startTime: entry.startTime,
                duration: entry.duration,
                timestamp: performance.timeOrigin + entry.startTime,
            };
            if (isTimingRestricted(entry)) record.timingRestricted = true;
            resources.push(boundRecord(record));
        }
    }

    // Resource timing is an opt-in extra, so it must not be able to take the
    // XHR and fetch patching below down with it if the observer is unavailable.
    let resourceObserver = null;
    try {
        resourceObserver = new PerformanceObserver((list) => recordResources(list.getEntries()));
        resourceObserver.observe({ type: "resource", buffered: true });
    } catch (_) {
        resourceObserver = null;
    }

    // --- XMLHttpRequest Interception ---------------------------------

    const XHROpen = XMLHttpRequest.prototype.open;
    const XHRSend = XMLHttpRequest.prototype.send;
    // The XHRs that already carry the capture's listener. One for the object's
    // whole life, however many requests the page sends on it: a listener per
    // send recorded each request once more than the one before.
    const capturing = new WeakSet();

    // A page that reuses its XHR often sends the next request from the handler
    // that hears the last one end, and `onload` and `onreadystatechange` run
    // before the capture's `loadend`. By then the object describes the new
    // request, so reading it there recorded the first request as the second,
    // still in flight, and never recorded the second. A request is recorded
    // instead at whichever comes first: its own `loadend` while the object is
    // still done with it, or the page's next `open`, the last moment its status
    // can be read. An `open` on a request still in flight drops it without any
    // event, and that request is recorded as aborted.
    function recordXhr(xhr, meta) {
        meta.recorded = true;
        const done = xhr.readyState === 4;
        const textResponse = xhr.responseType === "" || xhr.responseType === "text" || xhr.responseType == null;
        if (requests.length >= MAX_REQUESTS) requests.shift();
        const request = {
            type: "xhr",
            method: meta.method,
            url: meta.url,
            truncated: meta.truncated,
            status: done ? xhr.status : 0,
            statusText: done ? xhr.statusText : "",
            duration: Date.now() - meta.startTime,
            responseSize: !done ? 0 : textResponse ? (xhr.responseText?.length ?? 0) : null,
            timestamp: meta.startTime,
        };
        if (!done) request.error = "Aborted: the page opened the request again before it finished";
        requests.push(boundRecord(request));
        recordTraceEvent("xhr", request);
    }

    /** The request this XHR sent and nothing has recorded yet, if there is one. */
    function unrecorded(xhr) {
        const meta = xhr.__mcpMeta;
        return meta && meta.startTime !== null && !meta.recorded ? meta : null;
    }

    // Observing a request must never be the reason it fails. Whatever the page
    // passes in, the native call is made with it unchanged and decides whether
    // that is an error; the capture is best effort and quietly gives up.
    XMLHttpRequest.prototype.open = function (method, url, ...args) {
        try {
            const previous = unrecorded(this);
            if (previous) recordXhr(this, previous);
        } catch (_) { /* the capture must not affect the request */ }
        try {
            const target = String(url);
            this.__mcpMeta = {
                method: String(method).toUpperCase(),
                url: clipText(target, MAX_FIELD_CHARS),
                truncated: target.length > MAX_FIELD_CHARS,
                type: "xhr",
                startTime: null,
                recorded: false,
            };
        } catch (_) {
            this.__mcpMeta = null;
        }
        return XHROpen.call(this, method, url, ...args);
    };

    XMLHttpRequest.prototype.send = function (body) {
        if (this.__mcpMeta) {
            this.__mcpMeta.startTime = Date.now();
            if (!capturing.has(this)) {
                capturing.add(this);
                // `readyState` is back to 1 after an `open` inside the page's
                // own handler, and that request is not the one ending here.
                this.addEventListener("loadend", () => {
                    const pending = unrecorded(this);
                    if (pending && this.readyState === 4) recordXhr(this, pending);
                });
            }
        }
        return XHRSend.call(this, body);
    };

    // --- Fetch Interception ------------------------------------------

    const originalFetch = window.fetch;

    // The method comes from the init when it names one and otherwise from the
    // Request, which carries its own: `fetch(new Request(url, { method: "POST" }))`
    // has no init at all and is not a GET.
    function describeFetch(input, init) {
        try {
            const options = init ?? {};
            const isRequest = typeof Request === "function" && input instanceof Request;
            const method = options.method || (isRequest ? input.method : null) || "GET";
            return {
                method: String(method).toUpperCase(),
                url: isRequest ? input.url : String(input),
            };
        } catch (_) {
            return { method: "GET", url: "" };
        }
    }

    // `init` is passed on exactly as received: the native call treats `null` and
    // `undefined` alike and reports a bad argument itself, so a default
    // parameter or a dereference here could only add failures it would not have.
    window.fetch = async function (input, init) {
        const { method, url } = describeFetch(input, init);
        const startTime = Date.now();

        try {
            const response = await originalFetch.call(this, input, init);

            if (requests.length >= MAX_REQUESTS) requests.shift();
            const request = {
                type: "fetch",
                method,
                url,
                status: response.status,
                statusText: response.statusText,
                duration: Date.now() - startTime,
                timestamp: startTime,
            };
            requests.push(boundRecord(request));
            recordTraceEvent("fetch", request);

            return response;
        } catch (err) {
            if (requests.length >= MAX_REQUESTS) requests.shift();
            const request = {
                type: "fetch",
                method,
                url,
                status: 0,
                statusText: "Network Error",
                duration: Date.now() - startTime,
                timestamp: startTime,
                error: String(err.message || err),
            };
            requests.push(boundRecord(request));
            recordTraceEvent("fetch", request);
            throw err;
        }
    };

    // --- API for content script --------------------------------------

    // Numbers handed out on request, so the extension can name entries it was
    // shown and later clear exactly those. Assigned when an entry is first
    // asked about and never reused.
    const recordIds = new WeakMap();
    let nextRecordId = 1;
    function idOf(record) {
        if (!recordIds.has(record)) recordIds.set(record, nextRecordId++);
        return recordIds.get(record);
    }

    window.__mcpGetNetworkRequests = (params = {}) => {
        // A URL filter is not run here. This script holds every URL as it was
        // requested, secrets included, so a filter run here would tell whoever
        // chose the pattern which entries match the real URL. The extension
        // filters the URLs it will report, and it does not send the pattern.
        // Refusing one outright means nothing can lean on it silently.
        if (params.urlPattern) {
            throw new Error("urlPattern is applied by the extension, not by the page capture.");
        }
        if (resourceObserver) recordResources(resourceObserver.takeRecords());

        if (Array.isArray(params.clearIds)) {
            const gone = new Set(params.clearIds);
            for (const list of [requests, resources]) {
                for (let i = list.length - 1; i >= 0; i--) {
                    if (recordIds.has(list[i]) && gone.has(recordIds.get(list[i]))) list.splice(i, 1);
                }
            }
            return [];
        }

        const selected = params.type === "resource" ? resources : requests;
        let filtered = [...selected];

        if (params.type && params.type !== "all") {
            filtered = filtered.filter((r) => r.type === params.type);
        }

        if (params.status != null) {
            filtered = filtered.filter((r) => r.status === params.status);
        }

        if (params.maxResults > 0) {
            filtered = filtered.slice(-params.maxResults);
        }

        if (params.clear) {
            // Clear exactly what this call returned, so a filtered read
            // never discards entries the caller never saw.
            const returned = new Set(filtered);
            for (let i = selected.length - 1; i >= 0; i--) {
                if (returned.has(selected[i])) {
                    selected.splice(i, 1);
                }
            }
        }

        return params.includeIds ? filtered.map((record) => ({ ...record, id: idOf(record) })) : filtered;
    };

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "MCPSafariContent") return;
        if (message.type !== "get_network_requests") return;

        try {
            window.postMessage({
                source: "MCPSafariPage", id: message.id,
                data: window.__mcpGetNetworkRequests(message.params || {}),
            }, "*");
        } catch (error) {
            window.postMessage({ source: "MCPSafariPage", id: message.id, error: String(error.message || error) }, "*");
        }
    });
})();
