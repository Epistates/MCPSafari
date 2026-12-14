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

    // Completion order is observed at capture, never when a caller first
    // happens to ask. One document has two independent capped journals.
    const recordDocument = Math.random().toString(36).slice(2);
    const recordIds = new WeakMap();
    const evidence = new WeakMap();

    // Include starts and finishes even if a whole request fits between
    // two samples, or another reader clears the completion journal.
    let pendingRequests = 0;
    let transitions = 0;
    function activity(delta) {
        pendingRequests += delta;
        transitions++;
    }

    // Retain only normalized values. Keeping this separate avoids per-read
    // work and extra bytes for callers that only need the request list.
    function project(list, record, details) {
        return details ? { ...record, cursor: idOf(list, record), details: evidence.get(record) ?? null } : record;
    }
    const journals = new Map([
        [requests, { prefix: recordDocument + ".n.", seq: 0, evicted: 0, removedThrough: 0 }],
        [resources, { prefix: recordDocument + ".r.", seq: 0, evicted: 0, removedThrough: 0 }],
    ]);

    function append(list, record) {
        const journal = journals.get(list);
        if (list.length >= MAX_REQUESTS) {
            journal.removedThrough = Math.max(journal.removedThrough, recordIds.get(list.shift()));
            journal.evicted++;
        }
        recordIds.set(record, ++journal.seq);
        list.push(boundRecord(record));
    }

    function idOf(list, record) {
        return journals.get(list).prefix + recordIds.get(record);
    }

    function removeAt(list, index) {
        const journal = journals.get(list);
        journal.removedThrough = Math.max(journal.removedThrough, recordIds.get(list[index]));
        list.splice(index, 1);
    }

    // The isolated-world cap is 500 items including the page header. The
    // cursor covers exactly the part inspected, even if no URL matches.
    function pageOf(list, after, details) {
        const journal = journals.get(list);
        const start = after === "latest" ? journal.seq : after === "start" ? 0 :
            typeof after === "string" && after.startsWith(journal.prefix) ? Number(after.slice(journal.prefix.length)) : NaN;
        if (!Number.isSafeInteger(start) || start < 0 || start > journal.seq ||
            (after !== "latest" && after !== "start" && journal.prefix + start !== after)) return [{ stale: true }];
        const pending = list.filter((record) => recordIds.get(record) > start);
        const rows = pending.slice(0, 499).map((record) => ({ ...project(list, record, details), cursor: idOf(list, record) }));
        const more = rows.length < pending.length;
        return [{
            cursor: more ? rows.at(-1).cursor : journal.prefix + journal.seq,
            evicted: journal.evicted,
            gap: start < journal.removedThrough,
            count: rows.length, more,
        }, ...rows];
    }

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

    // Only report a fixed category and numeric size for responses from
    // the current origin. Never serialize arbitrary header values.
    function responseEvidence(response, xhr = false) {
        try {
            const url = xhr ? response.responseURL : response.url;
            if (!url || new URL(url).origin !== location.origin) return {};
            const read = name => xhr ? response.getResponseHeader(name) : response.headers.get(name);
            const type = (read("content-type") || "").split(";", 1)[0].trim().toLowerCase();
            const size = read("content-length");
            const category = type === "application/json" || type.endsWith("+json") ? "json"
                : type === "text/html" ? "html" : type.startsWith("text/") ? "text"
                : type.startsWith("image/") ? "image" : null;
            return {
                ...(category ? { responseKind: category } : {}),
                ...(size && /^\d+$/.test(size) && Number.isSafeInteger(+size) ? { contentLength: +size } : {}),
            };
        } catch { return {}; }
    }

    // Optional diagnostics are scoped to this document. Never enumerate
    // headers. Preserve only known tokens and bounded numeric fields.
    let captureUntil = 0;
    const knownHeaders = {
        "accept-ranges": ["bytes", "none"],
        "x-content-type-options": ["nosniff"],
        "x-frame-options": ["deny", "sameorigin"],
        "cross-origin-opener-policy": ["same-origin", "same-origin-allow-popups", "unsafe-none"],
        "cross-origin-embedder-policy": ["unsafe-none", "require-corp", "credentialless"],
        "cross-origin-resource-policy": ["same-site", "same-origin", "cross-origin"],
        "referrer-policy": ["no-referrer", "no-referrer-when-downgrade", "same-origin", "origin", "strict-origin",
            "origin-when-cross-origin", "strict-origin-when-cross-origin", "unsafe-url"],
        "content-type": ["application/json", "application/problem+json", "application/xml", "application/javascript",
            "application/octet-stream", "application/pdf", "text/plain", "text/css", "text/html", "text/javascript",
            "text/event-stream", "image/jpeg", "image/png", "image/svg+xml", "image/webp", "image/avif"],
    };
    function diagnosticHeaders(read, record, details) {
        const result = {};
        for (const [key, allowed] of Object.entries(knownHeaders)) {
            const value = key === "content-type" ? read(key).split(";", 1)[0].trim() : read(key);
            if (allowed.includes(value)) result[key] = value;
        }
        for (const key of ["ratelimit-remaining", "ratelimit-reset", "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
            const value = read(key);
            if (/^\d{1,10}$/.test(value)) result[key] = value;
        }
        for (const [key, value] of [["content-length", record.contentLength], ["age", details.ageSeconds],
            ["retry-after", details.retryAfterSeconds], ["content-encoding", details.encoding]]) {
            if (value != null) result[key] = String(value);
        }
        const directives = [...details.cache];
        if (details.maxAgeSeconds != null) directives.push("max-age=" + details.maxAgeSeconds);
        if (directives.length) result["cache-control"] = directives.join(", ");
        return result;
    }

    function captureResponseDetails(record, response, xhr = false) {
        try {
            const url = xhr ? response.responseURL : response.url;
            if (!url || new URL(url).origin !== location.origin) return;
            const read = (name) => {
                const value = xhr ? response.getResponseHeader(name) : response.headers.get(name);
                return typeof value === "string" && value.length <= 512 ? value.toLowerCase().trim() : "";
            };
            const seconds = (value) => /^\d{1,9}$/.test(value) ? Number(value) : null;
            // Do not copy arbitrary header strings, names, validators or
            // dates. Restrict cache directives to a fixed vocabulary.
            const control = read("cache-control").split(",").map(part => part.trim());
            const flags = ["public", "private", "no-cache", "no-store", "must-revalidate", "immutable"]
                .filter(flag => control.includes(flag));
            const maxAge = control.find(part => /^max-age=\d{1,9}$/.test(part));
            const encoding = read("content-encoding");
            const details = {
                cache: flags, maxAgeSeconds: maxAge ? seconds(maxAge.slice(8)) : null,
                encoding: ["gzip", "br", "deflate", "zstd", "identity"].includes(encoding) ? encoding : null,
                retryAfterSeconds: seconds(read("retry-after")), ageSeconds: seconds(read("age")),
                redirected: !xhr && typeof response.redirected === "boolean" ? response.redirected : null,
            };
            evidence.set(record, details);
            if (captureUntil > Date.now()) details.responseHeaders = diagnosticHeaders(read, record, details);
        } catch { /* Never change the response or the original network result. */ }
    }

    function captureResourceDetails(record, entry) {
        try {
            if (record.timingRestricted) return;
            const phase = (start, end) => Number.isFinite(start) && Number.isFinite(end) &&
                start > 0 && end >= start ? end - start : null;
            evidence.set(record, {
                protocol: ["http/1.0", "http/1.1", "h2", "h3"].includes(entry.nextHopProtocol) ? entry.nextHopProtocol : null,
                dnsMs: phase(entry.domainLookupStart, entry.domainLookupEnd),
                connectMs: phase(entry.connectStart, entry.connectEnd),
                tlsMs: phase(entry.secureConnectionStart, entry.connectEnd),
                firstByteMs: phase(entry.requestStart, entry.responseStart),
                downloadMs: phase(entry.responseStart, entry.responseEnd),
            });
        } catch { /* Optional timing properties may be unavailable. */ }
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
            captureResourceDetails(record, entry);
            append(resources, record);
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
    const xhrRequests = new WeakMap();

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
        activity(-1);
        const done = xhr.readyState === 4;
        const textResponse = xhr.responseType === "" || xhr.responseType === "text" || xhr.responseType == null;
        const request = {
            type: "xhr",
            method: meta.method,
            url: meta.url,
            truncated: meta.truncated,
            ...(done ? responseEvidence(xhr, true) : { error: "Aborted: the page opened the request again before it finished" }),
            status: done ? xhr.status : 0,
            statusText: done ? xhr.statusText : "",
            duration: Date.now() - meta.startTime,
            responseSize: !done ? 0 : textResponse ? (xhr.responseText?.length ?? 0) : null,
            timestamp: meta.startTime,
        };
        if (done) captureResponseDetails(request, xhr, true);
        append(requests, request);
        recordTraceEvent("xhr", request);
    }

    /** The request this XHR sent and nothing has recorded yet, if there is one. */
    function unrecorded(xhr) {
        const meta = xhrRequests.get(xhr);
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
            xhrRequests.set(this, {
                method: String(method).toUpperCase(),
                url: clipText(target, MAX_FIELD_CHARS),
                truncated: target.length > MAX_FIELD_CHARS,
                type: "xhr",
                startTime: null,
                recorded: false,
            });
        } catch (_) {
            xhrRequests.delete(this);
        }
        return XHROpen.call(this, method, url, ...args);
    };

    XMLHttpRequest.prototype.send = function (body) {
        const meta = xhrRequests.get(this);
        // Native send decides whether a second call on a busy XHR is legal.
        if (!meta || meta.startTime !== null) return XHRSend.call(this, body);
        if (!capturing.has(this)) {
            this.addEventListener("loadend", () => {
                const pending = unrecorded(this);
                if (pending && this.readyState === 4) recordXhr(this, pending);
            });
            capturing.add(this);
        }
        meta.startTime = Date.now();
        activity(1);
        try {
            return XHRSend.call(this, body);
        } catch (error) {
            if (!meta.recorded) {
                meta.startTime = null;
                activity(-1);
            }
            throw error;
        }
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
            const own = Object.getOwnPropertyDescriptor(options, "method");
            const method = ["string", "number", "boolean"].includes(typeof own?.value) ? own.value : isRequest ? input.method : own ? "UNKNOWN" : "GET";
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
        activity(1);

        try {
            const response = await originalFetch.call(this, input, init);

            const request = {
                type: "fetch",
                method,
                url,
                ...responseEvidence(response),
                status: response.status,
                statusText: response.statusText,
                duration: Date.now() - startTime,
                timestamp: startTime,
            };
            captureResponseDetails(request, response);
            append(requests, request);
            recordTraceEvent("fetch", request);

            return response;
        } catch (err) {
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
            append(requests, request);
            recordTraceEvent("fetch", request);
            throw err;
        } finally {
            activity(-1);
        }
    };

    const installedFetch = window.fetch;
    const installedXHR = XMLHttpRequest;
    const installedOpen = installedXHR.prototype.open;
    const installedSend = installedXHR.prototype.send;

    // --- API for content script --------------------------------------

    window.__mcpGetNetworkRequests = (params = {}) => {
        // A URL filter is not run here. This script holds every URL as it was
        // requested, secrets included, so a filter run here would tell whoever
        // chose the pattern which entries match the real URL. The extension
        // filters the URLs it will report, and it does not send the pattern.
        // Refusing one outright means nothing can lean on it silently.
        if (params.urlPattern) {
            throw new Error("urlPattern is applied by the extension, not by the page capture.");
        }
        if (params.headerSeconds != null) {
            const seconds = params.headerSeconds;
            if (!Number.isInteger(seconds) || seconds < 0 || seconds > 300 || params.after !== "latest" ||
                params.type === "resource" || params.clear || params.clearIds || params.activity) {
                throw new Error("Invalid response header checkpoint");
            }
            captureUntil = seconds === 0 ? 0 : Date.now() + seconds * 1000;
            const journal = journals.get(requests);
            return [{ cursor: journal.prefix + journal.seq, count: 0, more: false,
                gap: false, evicted: journal.evicted, headerSeconds: seconds }];
        }
        if (params.activity === true) {
            return [{
                documentId: recordDocument, pending: pendingRequests, transitions,
                intact: window.fetch === installedFetch && XMLHttpRequest === installedXHR &&
                    installedXHR.prototype.open === installedOpen && installedXHR.prototype.send === installedSend,
            }];
        }
        if (resourceObserver) recordResources(resourceObserver.takeRecords());

        if (Array.isArray(params.clearIds)) {
            const gone = new Set(params.clearIds);
            for (const list of [requests, resources]) {
                for (let i = list.length - 1; i >= 0; i--) {
                    if (gone.has(idOf(list, list[i]))) removeAt(list, i);
                }
            }
            return [];
        }

        const selected = params.type === "resource" ? resources : requests;
        if (params.after != null) return pageOf(selected, params.after, params.details === true);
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
                    removeAt(selected, i);
                }
            }
        }

        if (params.details === true) filtered = filtered.map(record => ({
            ...project(selected, record, true), ...(params.includeIds ? { id: idOf(selected, record) } : {}),
        }));
        else if (params.includeIds) filtered = filtered.map(record => ({ ...record, id: idOf(selected, record) }));
        return filtered;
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
