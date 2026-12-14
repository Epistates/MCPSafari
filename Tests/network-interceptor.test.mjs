import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
    new URL("../MCPSafari/MCPSafari Extension/Resources/network-interceptor.js", import.meta.url),
    "utf8"
);

function loadInterceptor({ observerThrows = false, clock = Date, fetch } = {}) {
    let observer;
    const nativeFetchCalls = [];

    // Stands in for the browser's own: it records what the wrapper hands down.
    class XMLHttpRequest {
        constructor() {
            this.listeners = [];
            this.readyState = 0;
            this.status = 0;
            this.statusText = "";
            this.responseType = "";
            this.responseText = "";
        }

        // As the native one does: a request in flight is dropped without an
        // event, and the object reads as freshly opened.
        open(...args) {
            this.opened = args;
            this.readyState = 1;
            this.status = 0;
            this.statusText = "";
            this.responseText = "";
        }

        send() {}
        addEventListener(type, listener, options) {
            this.listeners.push({ type, listener, once: Boolean(options && options.once) });
        }

        /**
         * Fires an event the way the browser does: the page's own `on…` handler,
         * set before the request was sent, runs ahead of listeners added since,
         * and once-listeners are spent by it.
         */
        emit(type) {
            if (typeof this[`on${type}`] === "function") this[`on${type}`]();
            for (const entry of [...this.listeners]) {
                if (entry.type !== type) continue;
                if (entry.once) this.listeners.splice(this.listeners.indexOf(entry), 1);
                entry.listener();
            }
        }

        /** Completes the request in the order the browser reports it. */
        finish(status = 200, body = "") {
            this.readyState = 4;
            this.status = status;
            this.statusText = status === 200 ? "OK" : "";
            this.responseText = body;
            for (const type of ["readystatechange", "load", "loadend"]) this.emit(type);
        }
    }

    // A Request carries its own method and url, which is all the wrapper reads.
    class Request {
        constructor(url, init) {
            this.url = url;
            this.method = String(init?.method ?? "GET").toUpperCase();
        }
    }

    class PerformanceObserver {
        constructor() {
            observer = { options: null, records: [] };
            if (observerThrows) throw new TypeError("PerformanceObserver unavailable");
        }

        observe(options) {
            observer.options = options;
        }

        takeRecords() {
            return observer.records.splice(0);
        }
    }

    const window = {
        addEventListener() {},
        fetch: fetch ?? (async (input, ...rest) => {
            nativeFetchCalls.push([input, ...rest]);
            return {
                status: String(input).includes("feed") ? 200 : 404,
                statusText: "OK",
            };
        }),
        postMessage() {},
    };
    window.window = window;

    vm.runInNewContext(source, {
        PerformanceObserver,
        Date: clock,
        Request,
        URL,
        XMLHttpRequest,
        location: { origin: "https://example.test" },
        performance: { timeOrigin: 1_700_000_000_000 },
        window,
    });

    return { observer, window, nativeFetchCalls, Request, XMLHttpRequest };
}

test("resource reads expose buffered subresource timings without changing the default feed", () => {
    const { observer, window } = loadInterceptor();

    assert.deepEqual(JSON.parse(JSON.stringify(observer.options)), { type: "resource", buffered: true });
    observer.records.push({
        name: "https://example.test/image.png",
        initiatorType: "img",
        transferSize: 1234,
        encodedBodySize: 934,
        decodedBodySize: 2048,
        startTime: 25,
        duration: 7,
    });

    assert.deepEqual(JSON.parse(JSON.stringify(window.__mcpGetNetworkRequests({ type: "resource" }))), [{
        type: "resource",
        url: "https://example.test/image.png",
        initiatorType: "img",
        transferSize: 1234,
        encodedBodySize: 934,
        decodedBodySize: 2048,
        startTime: 25,
        duration: 7,
        timestamp: 1_700_000_000_025,
    }]);
    assert.deepEqual(Array.from(window.__mcpGetNetworkRequests({ type: "all" })), []);
    window.__mcpGetNetworkRequests({ type: "resource", clear: true });
    assert.deepEqual(Array.from(window.__mcpGetNetworkRequests({ type: "resource" })), []);
});

function pushResources(observer, urls) {
    for (const [i, url] of urls.entries()) {
        observer.records.push({
            name: url,
            initiatorType: "img",
            transferSize: 0,
            encodedBodySize: 0,
            decodedBodySize: 0,
            startTime: i,
            duration: 1,
        });
    }
}

// Cross-realm results fail deepStrictEqual prototype checks; round-trip through JSON.
function readNetwork(window, params) {
    return JSON.parse(JSON.stringify(window.__mcpGetNetworkRequests(params)));
}

test("the page capture does not filter by URL, because it holds the URLs unredacted", async () => {
    // A filter run here answers "does the real URL match" with which entries
    // come back, which lets whoever picks the pattern read a redacted token out
    // one character at a time. The extension filters what it will report.
    const { observer, window } = loadInterceptor();
    pushResources(observer, ["https://example.test/cb?token=SECRET"]);
    await window.fetch("https://example.test/api/feed?token=SECRET");

    for (const urlPattern of ["SECRET", "^https://example.test/cb\\?token=S", "token=Z"]) {
        assert.throws(
            () => readNetwork(window, { type: "all", urlPattern }),
            /urlPattern is applied by the extension/,
            urlPattern
        );
    }
});

test("entries can be numbered on request, and cleared by number", async () => {
    const { observer, window } = loadInterceptor();
    pushResources(observer, ["https://example.test/a.png", "https://example.test/b.png"]);
    await window.fetch("https://example.test/api/feed");

    const shown = readNetwork(window, { type: "resource", includeIds: true });
    assert.deepEqual(shown.map((r) => r.url), ["https://example.test/a.png", "https://example.test/b.png"]);
    assert.equal(new Set(shown.map((r) => r.id)).size, 2);
    // Numbering is for the extension: an ordinary read stays as it was.
    assert.equal("id" in readNetwork(window, { type: "resource" })[0], false);
    // The same entry keeps its number.
    assert.deepEqual(readNetwork(window, { type: "resource", includeIds: true }).map((r) => r.id), shown.map((r) => r.id));

    // Only the entry named is removed, from whichever feed holds it.
    window.__mcpGetNetworkRequests({ clearIds: [shown[0].id] });
    assert.deepEqual(readNetwork(window, { type: "resource" }).map((r) => r.url), ["https://example.test/b.png"]);
    assert.equal(readNetwork(window, { type: "fetch" }).length, 1);

    // An entry never handed out has no number to name it by.
    window.__mcpGetNetworkRequests({ clearIds: [999] });
    assert.equal(readNetwork(window, { type: "fetch" }).length, 1);
});

test("maxResults returns the most recent entries", () => {
    const { observer, window } = loadInterceptor();
    pushResources(observer, [
        "https://example.test/1.png",
        "https://example.test/2.png",
        "https://example.test/3.png",
    ]);

    const limited = readNetwork(window, { type: "resource", maxResults: 2 });
    assert.deepEqual(limited.map((r) => r.url), [
        "https://example.test/2.png",
        "https://example.test/3.png",
    ]);
});

test("clear with a filter removes only the returned entries", () => {
    const { observer, window } = loadInterceptor();
    pushResources(observer, [
        "https://example.test/a.png",
        "https://example.test/b.png",
        "https://example.test/c.png",
    ]);

    const cleared = readNetwork(window, { type: "resource", maxResults: 1, clear: true });
    assert.deepEqual(cleared.map((r) => r.url), ["https://example.test/c.png"]);

    const remaining = readNetwork(window, { type: "resource" });
    assert.deepEqual(remaining.map((r) => r.url), ["https://example.test/a.png", "https://example.test/b.png"]);
});

test("maxResults also limits the fetch feed", async () => {
    const { window } = loadInterceptor();
    await window.fetch("https://example.test/api/feed");
    await window.fetch("https://example.test/api/health");

    const limited = readNetwork(window, { maxResults: 1 });
    assert.deepEqual(limited.map((r) => r.url), ["https://example.test/api/health"]);
});

test("status filters the fetch feed by HTTP status", async () => {
    const { window } = loadInterceptor();
    await window.fetch("https://example.test/api/feed");
    await window.fetch("https://example.test/api/missing");

    assert.deepEqual(readNetwork(window, { status: 200 }).map((r) => r.url), [
        "https://example.test/api/feed",
    ]);
    assert.deepEqual(readNetwork(window, { status: 404 }).map((r) => r.url), [
        "https://example.test/api/missing",
    ]);
});

test("cross-origin entries with zeroed fields are marked timingRestricted", () => {
    const { observer, window } = loadInterceptor();
    observer.records.push(
        // Cross-origin, all fields zeroed: Timing-Allow-Origin withheld.
        { name: "https://cdn.other.test/a.png", initiatorType: "img", transferSize: 0, encodedBodySize: 0, decodedBodySize: 0, startTime: 1, duration: 0 },
        // Cross-origin with real timing: TAO granted, no marker.
        { name: "https://cdn.other.test/b.png", initiatorType: "img", transferSize: 0, encodedBodySize: 0, decodedBodySize: 500, startTime: 2, duration: 3 },
        // Same-origin cache hit: legitimately zero, no marker.
        { name: "https://example.test/cached.png", initiatorType: "img", transferSize: 0, encodedBodySize: 0, decodedBodySize: 0, startTime: 3, duration: 0 },
    );

    const entries = readNetwork(window, { type: "resource" });
    assert.equal(entries[0].timingRestricted, true);
    assert.equal(entries[1].timingRestricted, undefined);
    assert.equal(entries[2].timingRestricted, undefined);
});

test("a restricted entry is marked even though its duration is real", () => {
    const { observer, window } = loadInterceptor();
    // The timing allow check zeroes the byte counts and the connection-phase
    // fields, but leaves startTime and responseEnd readable — so the ordinary
    // uncached restricted resource has a real duration. Requiring duration === 0
    // would mark only the cached ones and let this case read as a cache hit.
    observer.records.push({
        name: "https://cdn.other.test/uncached.png",
        initiatorType: "img",
        transferSize: 0,
        encodedBodySize: 0,
        decodedBodySize: 0,
        startTime: 10,
        duration: 143,
    });

    const [entry] = readNetwork(window, { type: "resource" });
    assert.equal(entry.timingRestricted, true);
    assert.equal(entry.duration, 143);
});

test("XHR and fetch capture still install when PerformanceObserver is unavailable", async () => {
    const { window } = loadInterceptor({ observerThrows: true });

    await window.fetch("https://example.test/api/feed");

    assert.deepEqual(readNetwork(window, { type: "fetch" }).map((r) => r.url), [
        "https://example.test/api/feed",
    ]);
    assert.deepEqual(readNetwork(window, { type: "resource" }), []);
});


// The wrappers sit in front of every request the page makes, so a capture bug
// is a broken page. Each of these is a call the native function accepts.
test("fetch with a null init is captured and reaches the native call unchanged", async () => {
    const { window, nativeFetchCalls } = loadInterceptor();

    const response = await window.fetch("https://example.test/api/feed", null);

    assert.equal(response.status, 200);
    assert.deepEqual(nativeFetchCalls[0], ["https://example.test/api/feed", null]);
    assert.deepEqual(readNetwork(window, { type: "fetch" }).map((r) => [r.method, r.url]), [
        ["GET", "https://example.test/api/feed"],
    ]);
});

test("a Request carries its own method into the capture", async () => {
    const { window, Request } = loadInterceptor();

    await window.fetch(new Request("https://example.test/api/feed", { method: "post" }));
    await window.fetch(new Request("https://example.test/api/feed", { method: "POST" }), { method: "put" });
    await window.fetch(new Request("https://example.test/api/feed"));

    assert.deepEqual(readNetwork(window, { type: "fetch" }).map((r) => r.method), ["POST", "PUT", "GET"]);
});

test("fetch with a URL object or an odd init is still captured", async () => {
    const { window } = loadInterceptor();

    await window.fetch(new URL("https://example.test/api/feed"), { method: 5 });
    await window.fetch("https://example.test/api/feed", undefined);

    assert.deepEqual(readNetwork(window, { type: "fetch" }).map((r) => r.method), ["5", "GET"]);
});

test("a throwing init getter does not turn into a wrapper failure", async () => {
    const { window } = loadInterceptor();
    let reads = 0;
    const init = { get method() { reads++; throw new Error("getter"); } };

    // The native fake does not read it, so the call succeeds; what matters is
    // that the capture's own read of it could not take the request down.
    const response = await window.fetch("https://example.test/api/feed", init);

    assert.equal(response.status, 200);
    assert.equal(reads, 0);
});

test("XMLHttpRequest.open tolerates a method that is not a string", () => {
    const { XMLHttpRequest } = loadInterceptor();

    for (const method of [undefined, null, 5, { toString: () => "get" }]) {
        const xhr = new XMLHttpRequest();
        assert.doesNotThrow(() => xhr.open(method, "https://example.test/x"), String(method));
        // The native open sees exactly what the page passed.
        assert.equal(xhr.opened[0], method);
    }
});

test("XMLHttpRequest.open with a lowercase method is captured upper-cased", () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();

    xhr.open("post", "https://example.test/api/feed");
    xhr.send();
    xhr.finish();

    assert.deepEqual(readNetwork(window, { type: "xhr" }).map((r) => [r.method, r.url]), [
        ["POST", "https://example.test/api/feed"],
    ]);
});

test("an XMLHttpRequest the page reuses records each request once", () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();

    // Open, send and finish three times on the one object. A listener left
    // behind by each send recorded the first request once, the second twice and
    // the third three times.
    for (const path of ["one", "two", "three"]) {
        xhr.open("GET", `https://example.test/api/${path}`);
        xhr.send();
        xhr.finish();
    }

    assert.deepEqual(readNetwork(window, { type: "xhr" }).map((r) => r.url), [
        "https://example.test/api/one",
        "https://example.test/api/two",
        "https://example.test/api/three",
    ]);
});

const xhrRecords = (window) => readNetwork(window, { type: "xhr" })
    .map(({ url, status, responseSize, error }) => ({ url, status, responseSize, ...(error ? { error } : {}) }));

// A polling loop reuses its XHR from the handler that hears the last one end.
// That handler runs before the capture's own `loadend`, so by the time the
// capture looked, the object already described the next request: the first was
// recorded as the second, still in flight, twice, and the second never at all.
for (const handler of ["onload", "onreadystatechange"]) {
    test(`a page that sends the next request from ${handler} records each once`, () => {
        const { window, XMLHttpRequest } = loadInterceptor();
        const xhr = new XMLHttpRequest();
        let sentNext = false;
        xhr[handler] = () => {
            if (xhr.readyState !== 4 || sentNext) return;
            sentNext = true;
            xhr.open("POST", "https://example.test/api/b");
            xhr.send();
        };

        xhr.open("GET", "https://example.test/api/a");
        xhr.send();
        xhr.finish(200, "four");
        xhr.finish(200, "twelve bytes");

        assert.deepEqual(xhrRecords(window), [
            { url: "https://example.test/api/a", status: 200, responseSize: 4 },
            { url: "https://example.test/api/b", status: 200, responseSize: 12 },
        ]);
    });
}

test("re-opening a request in flight records it as aborted and the next one once", () => {
    // `open` drops a request in flight and fires nothing for it, so its end
    // is only ever seen here.
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();

    xhr.open("GET", "https://example.test/api/a");
    xhr.send();
    xhr.readyState = 3;
    xhr.status = 200;
    xhr.open("GET", "https://example.test/api/b");
    xhr.send();
    xhr.finish(200, "done");

    assert.deepEqual(xhrRecords(window), [
        { url: "https://example.test/api/a", status: 0, responseSize: 0, error: "Aborted: the page opened the request again before it finished" },
        { url: "https://example.test/api/b", status: 200, responseSize: 4 },
    ]);
});

test("an XMLHttpRequest opened twice before it was sent records only what it sent", () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();

    xhr.open("GET", "https://example.test/api/never-sent");
    xhr.open("GET", "https://example.test/api/sent");
    xhr.send();
    xhr.finish(200, "ok");

    assert.deepEqual(xhrRecords(window).map((r) => r.url), ["https://example.test/api/sent"]);
});

test("XMLHttpRequest.open tolerates a url that cannot become a string", () => {
    const { XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();
    const hostile = { toString() { throw new Error("no string for you"); } };

    assert.doesNotThrow(() => xhr.open("GET", hostile));
    assert.doesNotThrow(() => xhr.send());
});

test("resource URLs have a per-entry cap with a truncation marker", () => {
    const { observer, window } = loadInterceptor();
    pushResources(observer, ["https://example.test/" + "x".repeat(100_000)]);
    const result = readNetwork(window, { type: "resource" });
    assert.equal(result[0].url.length, 2048);
    assert.equal(result[0].truncated, true);
});

test("network checkpoints preserve independent readers and identify replaced documents", async () => {
    const { window } = loadInterceptor();
    const read = window.__mcpGetNetworkRequests;
    const [{ cursor }] = read({ after: "latest" });
    await window.fetch("/feed");
    const [page, row] = read({ after: cursor });
    assert.equal(page.count, 1);
    assert.equal(page.gap, false);
    assert.equal(row.url, "/feed");
    assert.equal(row.cursor, page.cursor);
    assert.equal(read({ after: cursor })[1].cursor, row.cursor);
    assert.equal(read({ after: cursor, type: "resource" })[0].stale, true);
    assert.equal(loadInterceptor().window.__mcpGetNetworkRequests({ after: cursor })[0].stale, true);
    read({ clear: true });
    assert.equal(read({ after: cursor })[0].gap, true);
    assert.equal(read({ after: row.cursor })[0].gap, false);
});

test("network journal reports evictions and reserves one transport entry for its header", () => {
    const { window, observer } = loadInterceptor();
    pushResources(observer, Array.from({ length: 501 }, (_, i) => "https://example.test/" + i));
    const read = (after) => window.__mcpGetNetworkRequests({ after, type: "resource" });
    const [first, ...rows] = read("start");
    assert.equal(first.evicted, 1);
    assert.equal(first.gap, true);
    assert.equal(first.more, true);
    assert.equal(rows.length, 499);
    const [last, row] = read(first.cursor);
    assert.equal(last.gap, false);
    assert.equal(last.more, false);
    assert.equal(row.url, "https://example.test/500");
});

test("a delayed filtered clear from another document cannot erase a new request", async () => {
    const first = loadInterceptor().window;
    const next = loadInterceptor().window;
    await first.fetch("/feed");
    await next.fetch("/feed");
    const [{ id }] = first.__mcpGetNetworkRequests({ includeIds: true });
    next.__mcpGetNetworkRequests({ includeIds: true });
    next.__mcpGetNetworkRequests({ clearIds: [id] });
    assert.equal(next.__mcpGetNetworkRequests().length, 1);
});

test("response evidence reads only approved headers on same-origin responses and omits arbitrary values", () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();
    const reads = [];
    xhr.getResponseHeader = name => {
        reads.push(name);
        return name === "content-type" ? "application/problem+json; private=secret" : "1024";
    };
    for (const host of ["example.test", "other.test"]) {
        xhr.responseURL = "https://" + host + "/api";
        xhr.open("GET", xhr.responseURL);
        xhr.send();
        xhr.finish();
    }
    const entries = window.__mcpGetNetworkRequests({});
    assert.deepEqual(reads, ["content-type", "content-length", "cache-control", "content-encoding", "retry-after", "age"]);
    assert.equal(entries.find(e => e.url.includes("example.test")).responseKind, "json");
    assert.equal(entries.find(e => e.url.includes("example.test")).contentLength, 1024);
    assert.equal(entries.find(e => e.url.includes("other.test")).contentLength, undefined);
    assert.ok(!JSON.stringify(entries).includes("secret"));
});

test("detailed reads expose stable request IDs and normalized facts without arbitrary headers", () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const xhr = new XMLHttpRequest();
    xhr.responseURL = "https://example.test/queue";
    const headers = {
        "content-type":"application/json; extra=SECRET", "content-length":"2",
        "cache-control":'no-cache, private, max-age=60, custom="SECRET"',
        "content-encoding":"Br", age:"9", "retry-after":"42", "set-cookie":"SECRET",
    };
    xhr.getResponseHeader = name => headers[name];
    xhr.open("GET", xhr.responseURL);
    xhr.send();
    xhr.finish(429);
    const read = window.__mcpGetNetworkRequests;
    assert.equal(read()[0].details, undefined);
    const [row] = read({ details:true });
    assert.match(row.cursor, /^[a-z0-9]+\.n\.1$/);
    assert.deepEqual(JSON.parse(JSON.stringify(row.details)), {
        cache:["private","no-cache"], maxAgeSeconds:60, encoding:"br", retryAfterSeconds:42, ageSeconds:9, redirected:null,
    });
    assert.doesNotMatch(JSON.stringify(row), /SECRET/);
    const [, page] = read({ after:"start", details:true });
    assert.equal(page.cursor, row.cursor);
    assert.deepEqual(page.details, row.details);
    const [clear] = read({ details:true, includeIds:true, clear:true });
    assert.equal(clear.id, row.cursor);
    assert.equal(read().length, 0);
});

test("resource timing details preserve unavailable and restricted phases", () => {
    const { window, observer } = loadInterceptor();
    const row = { name:"https://example.test/page", nextHopProtocol:"h2", domainLookupStart:1, domainLookupEnd:4,
        connectStart:4, connectEnd:6, requestStart:7, responseStart:18, responseEnd:24, startTime:1, duration:23,
        transferSize:0, encodedBodySize:0, decodedBodySize:0 };
    observer.records.push(row, { ...row, name:"https://other.test/page" });
    const [first, other] = window.__mcpGetNetworkRequests({ type:"resource", details:true });
    assert.match(first.cursor, /\.r\.1$/);
    assert.deepEqual({ ...first.details }, { protocol:"h2", dnsMs:3, connectMs:2, tlsMs:null, firstByteMs:11, downloadMs:6 });
    assert.equal(other.details, null);
    assert.equal(other.timingRestricted, true);
});

test("activity tracks overlapping fetch and XHR, reuse, clears and hook replacement", async () => {
    const { window, XMLHttpRequest } = loadInterceptor();
    const activity = () => window.__mcpGetNetworkRequests({ activity: true })[0];
    const counts = () => [activity().pending, activity().transitions];
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/one");
    xhr.send();
    const fetching = window.fetch("/feed");
    assert.deepEqual(counts(), [2, 2]);
    xhr.open("GET", "/two");
    assert.deepEqual(counts(), [1, 3]);
    xhr.send();
    await fetching;
    assert.deepEqual(counts(), [1, 5]);
    xhr.finish();
    window.__mcpGetNetworkRequests({ clear: true });
    assert.deepEqual(counts(), [0, 6]);
    assert.equal(activity().intact, true);
    window.fetch = async () => ({});
    assert.equal(activity().intact, false);
});

test("timed header capture is origin-bound, expires, stops and never retains unrelated values", async () => {
    let now = 5000;
    const fields = {
        "content-type": "application/json; private=SECRET",
        "cache-control": "private, max-age=42, custom=SECRET",
        "set-cookie": "SECRET", "x-frame-options": "SAMEORIGIN", "referrer-policy": "SECRET",
        "x-ratelimit-limit": "60", "x-ratelimit-remaining": "12345SECRET", "location": "SECRET",
    };
    const { window, XMLHttpRequest } = loadInterceptor({
        clock: { now: () => now },
        fetch: async url => ({ status: 200, url, headers: { get: key => fields[key] } }),
    });
    const read = window.__mcpGetNetworkRequests;
    const url = "https://example.test/orders";
    const xhr = new XMLHttpRequest();
    xhr.responseURL = url;
    xhr.getResponseHeader = key => fields[key];
    const arm = headerSeconds => read({ after: "latest", headerSeconds })[0];
    assert.throws(() => arm(301));
    await window.fetch(url);
    const checkpoint = arm(1);
    assert.equal(checkpoint.headerSeconds, 1);
    await window.fetch(url);
    xhr.open("GET", url);
    xhr.send();
    xhr.finish();
    await window.fetch("https://other.test/orders");
    now += 1000;
    await window.fetch(url);
    arm(60);
    arm(0);
    await window.fetch(url);
    assert.doesNotMatch(JSON.stringify(read()), /responseHeaders/);
    const rows = read({ details: true });
    assert.equal(rows[0].details.responseHeaders, undefined);
    const expected = { "content-type": "application/json", "cache-control": "private, max-age=42",
        "x-frame-options": "sameorigin", "x-ratelimit-limit": "60" };
    for (const row of rows.slice(1, 3)) assert.deepEqual({ ...row.details.responseHeaders }, expected);
    assert.equal(rows[3].details, null);
    for (const row of rows.slice(4)) assert.equal(row.details.responseHeaders, undefined);
    assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
});
