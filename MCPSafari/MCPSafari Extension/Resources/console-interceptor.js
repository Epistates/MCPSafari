/**
 * MCPSafari Console Interceptor
 *
 * Listen at document_start, but leave console methods alone until a read or trace.
 */
(() => {
    if (window.__mcpConsoleInterceptorLoaded) return;
    window.__mcpConsoleInterceptorLoaded = true;

    const MAX_MESSAGES = 1000;
    const messages = [];
    const documentId = Math.random().toString(36).slice(2);
    let sequence = 0;
    let evicted = 0;
    function append(message) {
        if (messages.length >= MAX_MESSAGES) { messages.shift(); evicted++; }
        messages.push({ ...message, cursor: documentId + "." + (++sequence), evicted });
    }
    const MAX_TEXT = 8192;
    const MAX_ERROR_STACK = 2048;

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

    // Never stringify the original object. Inspect data descriptors without
    // invoking getters, toJSON or Symbol.toStringTag. Proxy traps remain possible.
    const stackReader = Object.getOwnPropertyDescriptor(new Error(), "stack")?.get;
    function dataString(value, key, fallback) {
        for (let depth = 0; value && depth < 4; depth++, value = Object.getPrototypeOf(value)) {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (key === "stack" && stackReader && descriptor?.get === stackReader) {
                const stack = stackReader.call(value);
                return typeof stack === "string" ? stack : fallback;
            }
            if (descriptor) return typeof descriptor.value === "string" ? descriptor.value : fallback;
        }
        return fallback;
    }

    // Safari's `stack` is frames only, Chrome's opens with the message, so the
    // header is added when it is missing and not repeated when it is there.
    function describeError(error, markCut) {
        const name = dataString(error, "name", "Error");
        const message = dataString(error, "message", "");
        const header = clipText(message ? `${name}: ${message}` : name, 1024);
        const stack = dataString(error, "stack", "");
        const frames = (stack.startsWith(header) ? stack.slice(header.length) : stack).replace(/^\n/, "");
        if (frames.length > MAX_ERROR_STACK) markCut();
        return frames ? `${header}\n${clipText(frames, MAX_ERROR_STACK)}` : header;
    }

    // What JSON would drop or throw on, written so a reader sees that something
    // was there: a function, a symbol, a BigInt, an Error nested in an object.
    function describeNonJson(item, markCut) {
        if (typeof item === "function") return `[Function ${dataString(item, "name", "anonymous")}]`;
        if (typeof item === "symbol") return String(item);
        if (typeof item === "bigint") return `${item}n`;
        if (item && typeof item === "object" && item instanceof Error) return describeError(item, markCut);
        return item;
    }

    function captureText(args) {
        let truncated = args.length > 16;
        let visits = 0;
        const markCut = () => { truncated = true; };
        const parts = args.slice(0, 16).map((value) => {
            try {
                if (typeof value === "string") {
                    if (value.length > MAX_TEXT) truncated = true;
                    return clipText(value, MAX_TEXT);
                }
                // JSON.stringify(undefined) is undefined, which join() would
                // render as nothing at all.
                if (value === undefined) return "undefined";
                function safe(item, depth) {
                    if (++visits > 128) throw new Error("capture budget");
                    if (typeof item === "string" && item.length > 512) markCut();
                    if (typeof item === "string") return clipText(item, 512);
                    const plain = describeNonJson(item, markCut);
                    if (!plain || typeof plain !== "object") return plain;
                    if (depth >= 2) { markCut(); return "[Object]"; }
                    const summary = Object.create(null);
                    for (const key in plain) {
                        const descriptor = Object.getOwnPropertyDescriptor(plain, key);
                        if (!descriptor) continue;
                        if (++visits > 128) { markCut(); break; }
                        summary[clipText(key, 128)] = "value" in descriptor ? safe(descriptor.value, depth + 1) : "[Accessor]";
                    }
                    return summary;
                }
                const plain = safe(value, 0);
                return typeof plain === "string" ? plain : JSON.stringify(plain) ?? "[unserializable or oversized value]";
            } catch { truncated = true; return "[unserializable or oversized value]"; }
        });
        const text = parts.join(" ");
        return { text: clipText(text, MAX_TEXT), truncated: truncated || text.length > MAX_TEXT };
    }

    const levels = ["log", "warn", "error", "info", "debug"];
    const wrappers = new Map();
    let reading = false;

    function recordTraceEvent(level, text, timestamp) {
        try {
            if (typeof window.__mcpRecordTraceEvent === "function") {
                window.__mcpRecordTraceEvent(`console.${level}`, {
                    level,
                    message: text,
                }, timestamp);
            }
        } catch (_) { /* trace capture must not affect console behavior */ }
    }

    // Ordinary browsing must leave the page's console identity and timing intact.
    // A read opts this document in. A trace borrows the methods only until it ends.
    function updateCapture(active) {
        for (const level of levels) {
            const installed = wrappers.get(level);
            if (!active) {
                if (installed && console[level] === installed.wrapper) {
                    Reflect.set(console, level, installed.original);
                }
                wrappers.delete(level);
                continue;
            }
            if (installed) continue;
            const original = console[level];
            if (typeof original !== "function") continue;
            const wrapper = (...args) => {
                const result = Reflect.apply(original, console, args);
                // A page may keep a reference after the trace ends.
                if (wrappers.get(level)?.wrapper === wrapper) {
                    const message = { level, timestamp: Date.now(), ...captureText(args) };
                    append(message);
                    recordTraceEvent(level, message.text, message.timestamp);
                }
                return result;
            };
            if (Reflect.set(console, level, wrapper)) wrappers.set(level, { original, wrapper });
        }
    }

    window.__mcpTraceConsole = (active) => updateCapture(reading || active);

    // Capture unhandled errors
    window.addEventListener("error", (event) => {
        const message = {
            level: "error",
            timestamp: Date.now(),
            ...captureText(["Uncaught", event.error ?? event.message]),
        };
        append(message);
        recordTraceEvent("error", message.text, message.timestamp);
    });

    // Capture unhandled promise rejections
    window.addEventListener("unhandledrejection", (event) => {
        const message = {
            level: "error",
            timestamp: Date.now(),
            ...captureText(["Unhandled Promise Rejection:", event.reason]),
        };
        append(message);
        recordTraceEvent("error", message.text, message.timestamp);
    });

    // API for content script to read messages
    window.__mcpGetConsoleMessages = (params = {}) => {
        if (!reading) {
            updateCapture(true);
            reading = true;
        }
        let filtered = [...messages];

        if (params.level && params.level !== "all") {
            filtered = filtered.filter((m) => m.level === params.level);
        }

        if (params.pattern) {
            // Bounded regex subset: no repetitions, groups, or backreferences.
            // Without these constructs, matching work is bounded by pattern times input.
            const pattern = String(params.pattern);
            const unescaped = pattern.replace(/\\./g, "");
            if (pattern.length > 200 || /[()*+?{}]/.test(unescaped) || /\\[1-9k]/.test(pattern)) {
                throw new Error("Unsupported filter: use at most 200 characters, with literals, dots, anchors, character classes, or alternation; no repetition, groups, or backreferences.");
            }
            const regex = new RegExp(pattern);
            filtered = filtered.filter((entry) => regex.test(entry.text));
        }

        if (params.after) {
            const [doc, ordinal] = String(params.after).split(".");
            if (doc !== documentId || !Number.isSafeInteger(Number(ordinal))) throw new Error("Stale console cursor. Start a new read.");
            filtered = filtered.filter((entry) => Number(entry.cursor.split(".")[1]) > Number(ordinal));
        }
        // Stay below both isolated-world limits, including per-record keys.
        let remaining = 3 * 1024 * 1024;
        let count = 0;
        for (const entry of filtered) {
            remaining -= entry.text.length + 256;
            if (remaining < 0 || count >= (params.maxResults ?? MAX_MESSAGES)) break;
            count++;
        }
        const more = count < filtered.length;
        filtered = filtered.slice(0, count);
        if (params.clear) {
            // Clear exactly what this call returned, so a level- or pattern-filtered
            // read never discards messages the caller never saw.
            const returned = new Set(filtered);
            for (let i = messages.length - 1; i >= 0; i--) {
                if (returned.has(messages[i])) {
                    messages.splice(i, 1);
                }
            }
        }

        if (filtered.length) filtered[filtered.length - 1] = { ...filtered.at(-1), evicted, more };
        return filtered;
    };

    window.addEventListener("message", (event) => {
        const message = event.data;
        if (event.source !== window || message?.source !== "MCPSafariContent") return;
        if (message.type !== "get_console_messages") return;

        try {
            window.postMessage({
                source: "MCPSafariPage", id: message.id,
                data: window.__mcpGetConsoleMessages(message.params || {}),
            }, "*");
        } catch (error) {
            window.postMessage({ source: "MCPSafariPage", id: message.id, error: String(error.message || error) }, "*");
        }
    });
})();
