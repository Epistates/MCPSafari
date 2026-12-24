/**
 * Reading the page: text extraction, shadow-DOM traversal, and the
 * accessibility snapshot with its roles, names and redaction.
 */

(() => {
    const mcp = window.__mcpSafari;
    if (!mcp || mcp.loaded.has("snapshot")) return;
    mcp.loaded.add("snapshot");
    const { clipText, escapeCssString, getUid } = mcp;

    // --- Page Reading ------------------------------------------------

    // A big application page runs to hundreds of kilobytes, which either
    // overruns the client's output limit or spends the model's context on one
    // call. Cut it and say so, rather than returning a clipped page that reads
    // like the whole thing.
    const MAX_PAGE_CHARS = 100000;
    // What a caller may ask for. The server brings `maxChars` down to this
    // before it sends, so it only matters to a caller that did not go through
    // the server: the limit has to hold here too.
    const MAX_REQUESTED_PAGE_CHARS = 1000000;

    function clampText(value, limit) {
        const max = limit > 0 ? Math.min(limit, MAX_REQUESTED_PAGE_CHARS) : MAX_PAGE_CHARS;
        if (value.length <= max) return value;
        const kept = clipText(value, max);
        return `${kept}\n\n[truncated: ${value.length} characters total, `
            + `${kept.length} returned. Use text_page for paged text, or find or snapshot to target a region.]`;
    }

    // A one-shot buffered sample. Each observer disconnects at the first
    // batch or the time limit. Do not retain element, URL or attribution data.
    async function bufferedMetric(type, summarize) {
        const Observer = window.PerformanceObserver;
        if (!Observer?.supportedEntryTypes?.includes(type)) return null;
        let observer, timer;
        try {
            return await new Promise((resolve) => {
                const consume = (entries) => {
                    if (entries.length > 10000) return resolve(null);
                    try { resolve(summarize(entries)); } catch { resolve(null); }
                };
                observer = new Observer((list) => consume(list.getEntries()));
                timer = setTimeout(() => resolve(null), 150);
                observer.observe({ type, buffered: true });
            });
        } catch { return null; }
        finally {
            clearTimeout(timer);
            observer?.disconnect();
        }
    }

    function maximumShiftWindow(entries) {
        let first = -Infinity, last = -Infinity, current = 0, maximum = 0;
        for (const entry of entries) {
            if (entry.hadRecentInput) continue;
            const at = entry.startTime;
            if (at - last >= 1000 || at - first >= 5000) {
                first = at;
                current = 0;
            }
            current += entry.value;
            maximum = Math.max(maximum, current);
            last = at;
        }
        return Number.isFinite(maximum) ? maximum : null;
    }

    async function pageTiming() {
        const timing = window.performance;
        const entry = /** @type {PerformanceNavigationTiming | undefined} */ (timing?.getEntriesByType("navigation")[0]);
        const [largestContentfulPaint, layoutShiftWindow] = await Promise.all([
            bufferedMetric("largest-contentful-paint", (entries) => entries.at(-1)?.startTime ?? null),
            bufferedMetric("layout-shift", maximumShiftWindow),
        ]);
        const resources = /** @type {PerformanceResourceTiming[] | undefined} */ (timing?.getEntriesByType("resource"));
        const groups = { script: 0, css: 0, img: 0, fetch: 0, xmlhttprequest: 0, other: 0 };
        for (const resource of resources?.slice(0, 2000) ?? []) {
            const type = resource.initiatorType;
            groups[Object.hasOwn(groups, type) ? type : "other"]++;
        }
        const paint = timing?.getEntriesByType("paint")?.find((item) => item.name === "first-contentful-paint");
        const memory = /** @type {any} */ (timing)?.memory;
        const heap = memory && ["usedJSHeapSize", "totalJSHeapSize", "jsHeapSizeLimit"]
            .every((field) => Number.isSafeInteger(memory[field]) && memory[field] >= 0)
            ? { usedBytes: memory.usedJSHeapSize, allocatedBytes: memory.totalJSHeapSize, limitBytes: memory.jsHeapSizeLimit }
            : null;
        return { readyState: document.readyState, heap,
            navigation: entry ? { type: entry.type, responseStart: entry.responseStart, responseEnd: entry.responseEnd,
                domInteractive: entry.domInteractive, domContentLoadedEventEnd: entry.domContentLoadedEventEnd,
                loadEventEnd: entry.loadEventEnd } : null,
            buffered: { firstContentfulPaint: paint?.startTime ?? null, largestContentfulPaint, layoutShiftWindow },
            resourcesRecorded: resources?.length ?? null, resourceCounts: resources ? groups : null,
            resourcesSampled: resources ? Math.min(resources.length, 2000) : null };
    }

    function webUrl(value) {
        return typeof value === "string" && /^https?:\/\//i.test(value) && value.length <= 2048 ? value : null;
    }

    function metadata(details, maxChars) {
        const content = (selector) => truncateText(document.querySelector(selector)?.getAttribute("content") || "");
        const report = {
            title: truncateText(document.title || ""), language: truncateText(document.documentElement.lang || ""),
            description: content('meta[name="description"]'), robots: content('meta[name="robots"]'),
            canonical: webUrl(/** @type {HTMLLinkElement | null} */ (document.querySelector('link[rel~="canonical"]'))?.href),
            openGraph: { title: content('meta[property="og:title"]'), type: content('meta[property="og:type"]'),
                description: content('meta[property="og:description"]'), site: content('meta[property="og:site_name"]'),
                image: webUrl(content('meta[property="og:image"]')), url: webUrl(content('meta[property="og:url"]')) },
            twitter: { card: content('meta[name="twitter:card"]'), title: content('meta[name="twitter:title"]'),
                description: content('meta[name="twitter:description"]'), image: webUrl(content('meta[name="twitter:image"]')) },
            structuredDataPresent: !!document.querySelector('script[type="application/ld+json"]'),
            alternates: [], truncated: false,
        };
        let budget = Math.min(maxChars || MAX_PAGE_CHARS, MAX_PAGE_CHARS) - JSON.stringify(report).length;
        for (const node of /** @type {NodeListOf<HTMLLinkElement>} */ (document.querySelectorAll('link[rel~="alternate"]'))) {
            const item = { href: webUrl(node.href), type: truncateText(node.type || "", 100),
                language: truncateText(node.hreflang || "", 100), title: truncateText(node.title || "", 200) };
            budget -= JSON.stringify(item).length;
            if (report.alternates.length >= 50 || budget < 0) { report.truncated = true; break; }
            report.alternates.push(item);
        }
        if (!details) return report;
        // Site verification tokens, CSP nonces and unrelated private metadata
        // do not belong in a social card report. Keep an explicit allowlist.
        const tags = [];
        const records = [];
        let skipped = 0;
        const metas = document.querySelectorAll('meta[content]');
        for (let i = 0; i < metas.length; i++) {
            if (i >= 200) { report.truncated = true; break; }
            const key = metas[i].getAttribute("name") || metas[i].getAttribute("property") || "";
            if (!/^(?:og:[\w:-]{1,80}|twitter:[\w:-]{1,80}|robots|author|keywords|description|theme-color)$/i.test(key)) continue;
            const entry = { key, content: truncateText(metas[i].getAttribute("content") || "") };
            budget -= JSON.stringify(entry).length;
            if (budget < 0) { report.truncated = true; break; }
            tags.push(entry);
        }
        let visited = 0;
        for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            if (++visited > 10 || budget <= 0) { report.truncated = true; break; }
            const raw = script.textContent || "";
            if (raw.length > Math.min(16384, budget)) { skipped++; continue; }
            try {
                const record = JSON.parse(raw);
                if (!record || typeof record !== "object") { skipped++; continue; }
                // Bound depth and node count before posting a structured object.
                const pending = [{ value: record, depth: 0 }];
                let count = 0;
                while (pending.length) {
                    const { value, depth } = pending.pop();
                    if (++count > 500 || depth > 12) throw new RangeError();
                    for (const key of Object.keys(value)) {
                        if (["__proto__", "constructor", "prototype"].includes(key) ||
                            /password|secret|token|cookie|credential|authorization|nonce|api[-_]?key/i.test(key)) delete value[key];
                        else if (typeof value[key] === "object" && value[key] !== null) pending.push({ value: value[key], depth: depth + 1 });
                    }
                }
                budget -= JSON.stringify(record).length;
                if (budget < 0) { report.truncated = true; break; }
                records.push(record);
            } catch { skipped++; }
        }
        return { ...report, tags, jsonLd: records, skippedJsonLd: skipped };
    }

    function applicationReadiness() {
        const meta = (name) => document.querySelector('meta[name="' + name + '"]')?.getAttribute("content")?.trim() || "";
        const report = {
            manifest: !!document.querySelector('link[rel~="manifest"][href]'),
            appleTouchIcon: !!document.querySelector('link[rel~="apple-touch-icon"][href]'),
            icon180: !!document.querySelector('link[rel~="apple-touch-icon"][sizes~="180x180"][href]'),
            appleCapable: meta("apple-mobile-web-app-capable").toLowerCase() === "yes",
            mobileCapable: meta("mobile-web-app-capable").toLowerCase() === "yes",
            statusBar: truncateText(meta("apple-mobile-web-app-status-bar-style"), 40),
            title: truncateText(meta("apple-mobile-web-app-title"), 100),
            themeColor: !!meta("theme-color"),
            secureContext: !!window.isSecureContext,
            standalone: window.matchMedia?.("(display-mode: standalone)").matches ?? null,
            controlled: null, issues: [],
        };
        try { report.controlled = !!window.navigator?.serviceWorker?.controller; } catch { /* restricted frame */ }
        for (const field of ["secureContext", "manifest", "appleTouchIcon", "icon180", "themeColor", "appleCapable"]) {
            if (!report[field]) report.issues.push({ code: field, severity: field === "secureContext" ? "error" : "warning" });
        }
        if (!["default", "black", "black-translucent"].includes(report.statusBar)) {
            report.issues.push({ code: "statusBar", severity: "info" });
        }
        if (!report.controlled) report.issues.push({ code: "controller_unconfirmed", severity: "info" });
        return report;
    }

    function analyzePage(maxNodes, maxChars) {
        const limit = Math.min(maxNodes ?? 2000, 2000);
        const nodes = deepQueryAll("h1,h2,h3,h4,h5,h6,a[href],img,form", limit + 1);
        const headings = [];
        const links = { total: 0, internal: 0, external: 0, nofollow: 0 };
        const images = { total: 0, missingAlt: 0, emptyAlt: 0 };
        let forms = 0, headingsTruncated = false;
        const meta = metadata(false, Math.min(5000, maxChars || MAX_PAGE_CHARS));
        let budget = Math.min(maxChars || MAX_PAGE_CHARS, 20000) - JSON.stringify(meta).length;
        for (const node of nodes.slice(0, limit)) {
            const tag = node.tagName.toLowerCase();
            if (tag === "a") {
                links.total++;
                if (webUrl(node.href)) {
                    if (node.origin !== window.origin) links.external++;
                    else links.internal++;
                }
                if (node.relList?.contains("nofollow")) links.nofollow++;
            } else if (tag === "img") {
                images.total++;
                if (node.getAttribute("alt") == null) images.missingAlt++;
                else if (!node.alt) images.emptyAlt++;
            } else if (tag === "form") forms++;
            else if (headings.length < 50 && budget > 0) {
                const title = { level: Number(tag[1]), text: renderedText(node, 200) };
                budget -= JSON.stringify(title).length;
                if (budget >= 0) headings.push(title);
                else headingsTruncated = true;
            } else headingsTruncated = true;
        }
        return { metadata: meta, href: webUrl(document.URL), links, images, headings, forms,
            scanned: Math.min(limit, nodes.length), truncated: nodes.length > limit || headingsTruncated || meta.truncated,
            preview: budget > 0 && document.body ? renderedText(document.body, Math.min(1000, budget)) : "" };
    }

    // One short-lived baseline per frame, in the isolated world. Compare the
    // live selection exactly, never serve cached text after the page changes.
    let textPage = null;
    function forgetTextPage() {
        if (textPage) clearTimeout(textPage.timer);
        textPage = null;
    }
    window.addEventListener("pagehide", forgetTextPage);

    function readTextPage({ selector, cursor, startAt, maxChars = 4000 }) {
        if (!Number.isInteger(maxChars) || maxChars < 2 || (cursor != null && startAt != null)) {
            throw mcp.toolError("invalid_input", "Use maxChars >= 2 and at most one of cursor or startAt.", false, "fix_input");
        }
        const stale = () => mcp.toolError("target_changed",
            "Text page changed or cursor expired. Restart without cursor.", false, "take_snapshot");
        if (cursor != null && (!textPage || cursor !== textPage.cursor || selector !== textPage.selector ||
            Date.now() >= textPage.expires)) throw stale();

        let root = document.body;
        if (selector != null) {
            const matches = deepQueryAll(selector, 2);
            if (matches.length !== 1) {
                throw mcp.toolError(matches.length ? "ambiguous_target" : "target_not_found",
                    "Match exactly one text container.", false, "take_snapshot");
            }
            root = matches[0];
            if (typeof root.innerText !== "string" || visibilityOf(root) !== "visible" ||
                !root.getClientRects().length) {
                throw mcp.toolError("target_not_found", "Choose a rendered text container.", false, "take_snapshot");
            }
        }
        const value = pageText(root).toWellFormed();
        if (value.length > 4_000_000) {
            throw mcp.toolError("invalid_input", "Text exceeds 4000000 characters. Choose a smaller selector.", false, "fix_input");
        }
        let offset = 0;
        if (cursor != null) {
            if (root !== textPage.root.deref() || document.URL !== textPage.url || value !== textPage.value) {
                forgetTextPage();
                throw stale();
            }
            offset = textPage.offset;
        } else if (startAt != null) {
            offset = value.indexOf(startAt);
            if (offset < 0) throw mcp.toolError("target_not_found", "startAt text not found.", false, "fix_input");
        }

        const text = clipText(value.slice(offset), Math.min(maxChars, MAX_REQUESTED_PAGE_CHARS));
        const end = offset + text.length;
        forgetTextPage();
        if (end < value.length) {
            textPage = {
                value, selector, url: document.URL, root: new WeakRef(root), offset: end,
                cursor: mcp.nextRequestId("text"), expires: Date.now() + 60000,
                timer: setTimeout(forgetTextPage, 60000),
            };
        }
        return { text, offset, total: value.length, nextCursor: textPage?.cursor ?? null };
    }

    function readPage(params) {
        const format = params.format || "text";
        const maxChars = Number(params.maxChars) > 0 ? Number(params.maxChars) : 0;
        switch (format) {
            case "text_page":
                return readTextPage(params);
            case "options":
                return mcp.readAriaOptions(params.selector);
            case "storage":
                return storageSummary();
            case "compatibility":
                return compatibilitySummary(params.maxNodes);
            case "viewport": {
                const view = window.visualViewport;
                const root = document.documentElement;
                const viewportMeta = truncateText(document.querySelector('meta[name="viewport"]')?.getAttribute("content") || "", 512);
                const directives = new Map(viewportMeta.toLowerCase().split(/[,;]/).map((entry) => {
                    const [name, value] = entry.trim().split(/\s*=\s*/);
                    return [name, value];
                }));
                const zoom = directives.get("maximum-scale");
                const restrictsZoom = ["no", "0"].includes(directives.get("user-scalable")) || (!!zoom && Number(zoom) < 2);
                const deviceWidth = directives.get("width") === "device-width";
                const initialScale = directives.get("initial-scale") ?? null;
                const viewportFit = directives.get("viewport-fit") ?? null;
                const issues = [];
                if (!viewportMeta) issues.push({ severity: "warning", code: "missing_viewport" });
                if (!deviceWidth) issues.push({ severity: "warning", code: "check_device_width" });
                if (Number(initialScale) !== 1) issues.push({ severity: "info", code: "check_initial_scale" });
                if (restrictsZoom) issues.push({ severity: "warning", code: "limited_zoom" });
                if (viewportFit === "cover") issues.push({ severity: "info", code: "check_safe_area" });
                return {
                    width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio,
                    scrollX: window.scrollX, scrollY: window.scrollY,
                    viewportMeta, deviceWidth, initialScale, viewportFit, restrictsZoom, issues,
                    scrollWidth: root.scrollWidth, scrollHeight: root.scrollHeight,
                    visual: view ? { width: view.width, height: view.height, scale: view.scale,
                        offsetLeft: view.offsetLeft, offsetTop: view.offsetTop } : null,
                    standalone: window.matchMedia?.("(display-mode: standalone)").matches ?? null,
                    reducedMotion: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? null,
                };
            }
            case "performance":
                return pageTiming();
            case "style": {
                const matches = deepQueryAll(params.selector, 2);
                if (!matches.length) throw mcp.toolError("target_not_found", "No element matched the selector", false, "take_snapshot");
                if (matches.length > 1) throw mcp.toolError("ambiguous_target", "Use a more specific CSS selector", false, "fix_input");
                const element = matches[0];
                const { x, y, width, height } = element.getBoundingClientRect();
                const style = window.getComputedStyle(element);
                const all = params.details === true;
                let truncated = false;
                const standard = ["display", "visibility", "opacity", "position", "zIndex", "pointerEvents", "overflowX",
                    "overflowY", "boxSizing", "margin", "padding", "fontSize", "lineHeight", "color", "backgroundColor"];
                const properties = [];
                if (all) {
                    const count = Math.min(style.length, 2000);
                    truncated = style.length > count;
                    for (let index = 0; index < count; index++) {
                        const key = style[index];
                        if (/^-?[a-z][a-z0-9-]{0,79}$/i.test(key) && key !== "content") properties.push(key);
                    }
                } else {
                    const requested = params.properties ?? standard;
                    if (!Array.isArray(requested) || !requested.length || requested.length > 32) {
                        throw mcp.toolError("invalid_input", "Supply 1 to 32 properties.", false, "fix_input");
                    }
                    properties.push(...requested);
                }
                const values = [];
                let remaining = Math.min(maxChars || MAX_PAGE_CHARS, MAX_PAGE_CHARS);
                for (const key of properties) {
                    if (typeof key !== "string" || !/^[a-z0-9-]{1,80}$/i.test(key) || key.startsWith("--") || key.toLowerCase() === "content") {
                        throw mcp.toolError("invalid_input", "Unsupported CSS property.", false, "fix_input");
                    }
                    const cssName = key.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
                    const value = style.getPropertyValue?.(cssName) || style[key];
                    const output = typeof value === "string" && !/(?:url|image-set)\s*\(/i.test(value)
                        ? truncateText(value, 512) : null;
                    remaining -= JSON.stringify([key, output]).length;
                    if (remaining < 0) { truncated = true; break; }
                    values.push([key, output]);
                }
                return { rect: { x, y, width, height }, style: Object.fromEntries(values), truncated };
            }
            case "forms": {
                const controls = deepQueryAll("input:not([type=hidden]), textarea, select, button, [contenteditable]:not([contenteditable=false i])", 201);
                const items = [];
                const forms = new Map();
                let remaining = maxChars || MAX_PAGE_CHARS;
                for (const control of controls.slice(0, 200)) {
                    const field = { uid: getUid(control), tag: control.tagName.toLowerCase(),
                        type: truncateText(control.type || "", 50), required: !!control.required,
                        disabled: control.matches(":disabled") || control.getAttribute("aria-disabled") === "true",
                        readOnly: !!control.readOnly || control.getAttribute("aria-readonly") === "true" };
                    field.formUid = control.form ? getUid(control.form) : null;
                    if (field.formUid && !forms.has(field.formUid)) {
                        // Named controls can shadow form.action or method.
                        const method = typeof control.form.method === "string" ? control.form.method.toLowerCase() : null;
                        const descriptor = { uid: field.formUid, action: webUrl(control.form.action),
                            method: ["get", "post", "dialog"].includes(method) ? method : null };
                        remaining -= JSON.stringify(descriptor).length;
                        if (remaining < 0) break;
                        forms.set(field.formUid, descriptor);
                    }
                    field.label = control.isContentEditable ? truncateText(control.getAttribute("aria-label") || "") : getAccessibleName(control);
                    const name = control.getAttribute("name");
                    if (name) field.name = truncateText(name, 160);
                    const id = control.getAttribute("id");
                    if (id && id.length <= 160) field.selector = '[id="' + escapeCssString(id) + '"]';
                    else if (name && name.length <= 160) field.selector = field.tag + '[name="' + escapeCssString(name) + '"]';
                    field.submit = field.type === "submit" || field.type === "image";
                    if (control.isContentEditable) field.editor = control.contentEditable === "plaintext-only" ? "plaintext" : "rich";
                    if (Number.isInteger(control.maxLength) && control.maxLength >= 0) field.maxLength = control.maxLength;
                    if (control.multiple) field.multiple = true;
                    remaining -= JSON.stringify(field).length;
                    if (remaining < 0) break;
                    items.push(field);
                }
                return { items, forms: [...forms.values()], truncated: controls.length > items.length };
            }
            case "images": {
                const limit = Math.min(params.maxNodes ?? 200, 200);
                const matches = deepQueryAll("img", limit + 1);
                const items = [];
                let remaining = maxChars || MAX_PAGE_CHARS;
                for (const image of matches.slice(0, limit)) {
                    const rect = image.getBoundingClientRect();
                    const visible = visibilityOf(image) === "visible" && rect.width > 0 && rect.height > 0;
                    const url = image.currentSrc || image.src;
                    const item = { uid: getUid(image), alt: truncateText(image.alt || ""),
                        src: /^https?:\/\//i.test(url) ? truncateText(url, 2048) : null,
                        width: image.naturalWidth, height: image.naturalHeight, complete: !!image.complete,
                        loading: image.loading === "lazy" ? "lazy" : "eager",
                        visible, inViewport: visible && rect.x < window.innerWidth && rect.y < window.innerHeight &&
                            rect.x + rect.width > 0 && rect.y + rect.height > 0 };
                    remaining -= JSON.stringify(item).length;
                    if (remaining < 0) break;
                    items.push(item);
                }
                return { items, truncated: matches.length > items.length };
            }
            case "pwa":
                return applicationReadiness();
            case "frame_summary":
                return { href: webUrl(document.URL), textLength: document.body?.innerText?.length ?? null };
            case "analysis":
                return analyzePage(params.maxNodes, maxChars);
            case "css":
                return inspectStyleSheets(params);
            case "metadata":
                return metadata(params.details, maxChars);
            case "links":
            case "tables": {
                const links = format === "links";
                const limit = Math.min(params.maxNodes ?? 200, links ? 200 : 50);
                const items = [];
                let remaining = maxChars || 100000;
                const matches = deepQueryAll(links ? "a[href]" : "tr", limit + 1);
                const tables = new Map();
                const rows = [];
                for (const el of matches.slice(0, limit)) {
                    if (links) {
                        const row = { name: getAccessibleName(el), href: truncateText(typeof el.href === "string" ? el.href : "", 2048),
                            target: truncateText(el.getAttribute("target") || "", 128), rel: truncateText(el.getAttribute("rel") || "", 256),
                            nofollow: !!el.relList?.contains("nofollow"),
                            external: el.protocol === "http:" || el.protocol === "https:" ? el.origin !== window.origin : null };
                        remaining -= JSON.stringify(row).length;
                        if (remaining < 0) break;
                        items.push(row);
                    } else {
                        const cells = Array.prototype.slice.call(el.cells || [], 0, 50);
                        const row = cells.map((cell) => renderedText(cell, 500));
                        const table = el.closest("table");
                        if (!tables.has(table)) tables.set(table, tables.size);
                        const info = { table: tables.get(table), headerCells: cells.flatMap((cell, i) => cell.tagName === "TH" ? [i] : []),
                            spans: cells.map((cell) => [cell.rowSpan, cell.colSpan]) };
                        remaining -= JSON.stringify(row).length + JSON.stringify(info).length;
                        if (remaining < 0) break;
                        items.push(row);
                        rows.push(info);
                    }
                }
                return { items, ...(links ? {} : { rows }),
                    truncated: items.length < matches.length || (!links && matches.some((el) => el.cells?.length > 50)) };
            }
            case "html":
                return clampText(document.documentElement.outerHTML, maxChars);
            case "text":
                return clampText(pageText(), maxChars);
            case "snapshot":
                return takeSnapshot(params);
            default:
                throw new Error(`Unknown format: ${format}.`);
        }
    }

    // A sandboxed frame can throw even on the storage getter. Never
    // stringify page-controlled values or exceptions in aggregate reports.
    function aggregateCount(read) {
        try {
            const count = read();
            return Number.isSafeInteger(count) && count >= 0 ? count : null;
        } catch {
            return null;
        }
    }

    async function storageSummary() {
        const summary = {
            localStorageEntries: aggregateCount(() => window.localStorage.length),
            sessionStorageEntries: aggregateCount(() => window.sessionStorage.length),
            usageBytes: null,
            quotaBytes: null,
            estimate: "unavailable",
        };
        let timer;
        try {
            const manager = window.navigator?.storage;
            if (typeof manager?.estimate !== "function") return summary;
            const expired = Symbol();
            const result = await Promise.race([
                manager.estimate(),
                new Promise((resolve) => { timer = setTimeout(() => resolve(expired), 500); }),
            ]);
            if (result === expired) {
                summary.estimate = "timeout";
            } else {
                summary.usageBytes = aggregateCount(() => result.usage);
                summary.quotaBytes = aggregateCount(() => result.quota);
                if (summary.usageBytes !== null && summary.quotaBytes !== null) summary.estimate = "available";
                else if (summary.usageBytes !== null || summary.quotaBytes !== null) summary.estimate = "partial";
            }
        } catch {
            // Keep the two independent Web Storage counts even if the
            // browser withholds its estimate for this storage partition.
        } finally {
            clearTimeout(timer);
        }
        return summary;
    }

    // A bounded CSSOM walk. Read only accessible rule lists and declarations.
    // Discarded invalid declarations cannot be recovered from the CSSOM.
    function inspectStyleSheets(params, declarations = false) {
        const result = { scanned: 0, matched: 0, skipped: 0, inaccessible: 0, truncated: false, sheets: [] };
        const stop = Date.now() + 100;
        const limit = Math.min(500, params.maxNodes ?? 200);
        const names = new Set(), unsupported = new Set(), prefixed = new Set(), unknown = new Set();
        const sheets = document.styleSheets;
        const available = !!sheets && typeof window.CSS?.supports === "function";
        let checks = 0;
        function testDeclaration(style) {
            for (let i = 0; i < style.length; i++) {
                if (++checks > 2000 || Date.now() >= stop) { result.truncated = true; break; }
                const key = style[i];
                if (!/^-?[a-z][a-z-]{0,79}$/i.test(key)) continue;
                const value = style.getPropertyValue(key);
                if (!value || value.length > 512) { unknown.add(key); continue; }
                names.add(key);
                const plain = key.replace(/^-webkit-/, "");
                try {
                    if (window.CSS.supports(plain, value)) continue;
                    if (window.CSS.supports("-webkit-" + plain, value)) prefixed.add(plain);
                    else unsupported.add(key);
                } catch { unknown.add(key); }
            }
        }
        function walk(rules, sheet, path) {
            for (let i = 0; i < rules.length; i++) {
                if (result.scanned >= limit || Date.now() >= stop) { result.truncated = true; return; }
                result.scanned++;
                sheet.scanned++;
                const rule = rules[i];
                if (declarations) {
                    if (rule.style && available) testDeclaration(rule.style);
                } else {
                    const selector = rule.selectorText;
                    if (!selector || selector.length > 512) { result.skipped++; sheet.skipped++; }
                    else {
                        try {
                            if (document.querySelector(selector)) { result.matched++; sheet.matched++; }
                            else if (params.details) sheet.unmatched.push([...path, i]);
                        } catch { result.skipped++; sheet.skipped++; }
                    }
                }
                if (result.truncated) return;
                let children;
                try { children = rule.cssRules; }
                catch { result.inaccessible++; continue; }
                if (children?.length) {
                    if (path.length === 12) { result.truncated = true; return; }
                    walk(children, sheet, [...path, i]);
                    if (result.truncated) return;
                }
            }
        }
        for (let i = 0; i < (sheets?.length ?? 0); i++) {
            if (i === 50 || Date.now() >= stop) { result.truncated = true; break; }
            let rules;
            try { rules = sheets[i].cssRules; }
            catch { result.inaccessible++; continue; }
            const sheet = { index: i, rules: rules.length, scanned: 0, matched: 0, skipped: 0, matchPercent: null };
            if (params.details) sheet.unmatched = [];
            walk(rules, sheet, []);
            const checked = sheet.scanned - sheet.skipped;
            if (checked) sheet.matchPercent = Math.round(sheet.matched * 10000 / checked) / 100;
            result.sheets.push(sheet);
            if (result.truncated) break;
        }
        if (declarations) return { available, rules: result.scanned, inaccessible: result.inaccessible,
            properties: names.size, unsupported: [...unsupported], requiresWebkit: [...prefixed],
            unknown: [...unknown], truncated: result.truncated };
        return result;
    }

    function compatibilitySummary(maxNodes) {
        // A parse or match result, never a claim about the pixels Safari
        // rendered. In particular, probing env() syntax needs no test node.
        function probe(read) {
            try {
                const value = read();
                return typeof value === "boolean" ? value : null;
            } catch {
                return null;
            }
        }
        const supports = (syntax) => probe(() => window.CSS.supports(syntax));
        const matches = (query) => probe(() => window.matchMedia(query).matches);
        return {
            cssSupports: {
                grid: supports("(display: grid)"),
                subgrid: supports("(grid-template-columns: subgrid)"),
                containerQueries: supports("(container-type: inline-size)"),
                hasSelector: supports("selector(:has(*))"),
                focusVisible: supports("selector(:focus-visible)"),
                dynamicViewportHeight: supports("(height: 100dvh)"),
                safeAreaSyntax: supports("(padding-top: env(safe-area-inset-top))"),
                sticky: supports("(position: sticky)"),
                backdropFilter: supports("(backdrop-filter: blur(1px))"),
                webkitBackdropFilter: supports("(-webkit-backdrop-filter: blur(1px))"),
            },
            mediaMatches: {
                dark: matches("(prefers-color-scheme: dark)"),
                reducedMotion: matches("(prefers-reduced-motion: reduce)"),
                increasedContrast: matches("(prefers-contrast: more)"),
                standalone: matches("(display-mode: standalone)"),
                hover: matches("(hover: hover)"),
                coarsePointer: matches("(pointer: coarse)"),
            },
            markup: inspectMarkup(maxNodes),
            declarations: inspectStyleSheets({ maxNodes }, true),
        };
    }

    // Visit a bounded prefix in document order. Querying element.labels or
    // getAccessibleName on every control can re-scan the entire document.
    // Keep only the short associations needed to count markup hints locally.
    function inspectMarkup(maxNodes) {
        const limit = Number.isSafeInteger(maxNodes) && maxNodes > 0 ? Math.min(maxNodes, 2000) : 2000;
        const headings = { total: 0, h1: 0, levelSkips: 0 };
        const images = { total: 0, missingAlt: 0, emptyAlt: 0 };
        const controls = { total: 0, withLabelHint: 0, withoutLabelHint: 0, unknown: 0 };
        const labelTargets = new Set();
        const unresolved = [];
        const walker = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
        let scanned = 0;
        let lastLevel = 0;
        let node = /** @type {Element} */ (walker.nextNode());
        while (node && scanned < limit) {
            scanned++;
            const tag = node.tagName;
            if (/^H[1-6]$/.test(tag)) {
                const level = Number(tag[1]);
                headings.total++;
                if (level === 1) headings.h1++;
                if (lastLevel && level > lastLevel + 1) headings.levelSkips++;
                lastLevel = level;
            } else if (tag === "IMG") {
                images.total++;
                const alt = node.getAttribute("alt");
                if (alt === null) images.missingAlt++;
                else if (alt === "") images.emptyAlt++;
            } else if (tag === "LABEL") {
                const target = node.getAttribute("for");
                if (target && target.length <= 256) labelTargets.add(target);
            } else if (tag === "SELECT" || tag === "TEXTAREA" || (tag === "INPUT" &&
                !["hidden", "button", "submit", "reset", "image"].includes(/** @type {HTMLInputElement} */ (node).type))) {
                controls.total++;
                if (node.getAttribute("aria-label") || node.getAttribute("aria-labelledby")) controls.withLabelHint++;
                else unresolved.push(node);
            }
            node = /** @type {Element} */ (walker.nextNode());
        }
        const truncated = !!node;
        for (const field of unresolved) {
            const id = field.getAttribute("id");
            if (id && id.length <= 256 && labelTargets.has(id)) {
                controls.withLabelHint++;
                continue;
            }
            let parent = field.parentElement;
            let wrapped = false;
            for (let depth = 0; parent && depth < 16; depth++) {
                if (parent.tagName === "LABEL" && parent.getAttribute("for") === null) {
                    wrapped = true;
                    break;
                }
                parent = parent.parentElement;
            }
            if (wrapped) controls.withLabelHint++;
            else if (parent || (id && (truncated || id.length > 256))) controls.unknown++;
            else controls.withoutLabelHint++;
        }
        return { scope: "light-dom", scanned, truncated, headings, images, controls };
    }

    // The page's text, laid out as the page shows it. `innerText` does that, but
    // WebKit leaves out everything inside an open shadow root, so a page built
    // on web components read as if its components were empty. On a page that
    // has one, the text is put together from the flattened tree instead: shadow
    // hosts, slots and the elements holding a host are walked, and every other
    // element is read with its own `innerText`, as the whole page was before.
    function pageText(body = document.body) {
        if (!body) return "";
        const holders = shadowHolders();
        if (holders.size === 0) return body.innerText;
        return layoutText(body, holders).replace(/[ \t]*\n[ \t]*/g, "\n").trim();
    }

    // Every open shadow host, and every element that holds one or holds a slot,
    // across shadow boundaries: a shadow root's top-level elements have no
    // parent element, and their way up is the root's host. An element around a
    // slot counts because its `innerText` leaves out what the slot shows.
    function shadowHolders() {
        const holders = new Set();
        const hold = (node) => {
            while (node && !holders.has(node)) {
                holders.add(node);
                node = node.parentElement || /** @type {ShadowRoot} */ (node.parentNode)?.host || null;
            }
        };
        for (const root of allRoots()) {
            if (root === document) continue;
            hold(/** @type {ShadowRoot} */ (root).host);
            for (const slot of root.querySelectorAll("slot")) hold(slot.parentElement);
        }
        return holders;
    }

    // A slot's `innerText` is its fallback content rather than what is assigned
    // to it, and an element with `display: contents` has no box for `innerText`
    // to lay out, so it reads back hidden text too. Both are walked as well.
    function layoutText(element, holders) {
        const readable = !holders.has(element)
            && typeof element.assignedNodes !== "function"
            && window.getComputedStyle(element).display !== "contents";
        if (readable) return element.innerText || "";

        const ownTextShows = visibilityOf(element) === "visible";
        let text = "";
        const endLine = () => {
            // Indentation between blocks collapses to a space. Don't turn it
            // into a blank line or rewrite line breaks inside innerText.
            if (text === " " || text.endsWith("\n ")) text = text.slice(0, -1);
            if (text && !text.endsWith("\n")) text += "\n";
        };
        for (const child of renderedChildNodes(element)) {
            if (child.nodeType === Node.TEXT_NODE) {
                if (ownTextShows) text += child.textContent.replace(/\s+/g, " ");
                continue;
            }
            if (visibilityOf(child) === "pruned" || NEVER_RENDERED_TAGS.has(child.tagName.toLowerCase())) continue;
            const part = layoutText(child, holders);
            if (!startsNewRun(child)) {
                text += part;
                continue;
            }
            endLine();
            text += part;
            endLine();
        }
        return text;
    }

    // No tool sends this action today, so the server's clamp does not stand in
    // front of it. It reads the page as `read_page` text does, with the same
    // default, ceiling and truncation notice.
    function getPageText(params = {}) {
        return readPage({ format: "text", maxChars: params.maxChars });
    }

    // --- Shadow DOM Traversal ----------------------------------------

    // Consult Safari only for author shadow hosts. Never enter the browser's
    // internal controls. A component can attach its root after the first read.
    const shadowHosts = new Set("article aside blockquote body div footer h1 h2 h3 h4 h5 h6 header main nav p section span".split(" "));
    const closedRoots = new WeakMap();
    function accessibleRoot(element) {
        const open = element.shadowRoot;
        if (open) return open;
        if (typeof browser === "undefined" || !browser.dom?.openOrClosedShadowRoot) return null;
        const tag = element.tagName?.toLowerCase();
        if (!tag || (!tag.includes("-") && !shadowHosts.has(tag))) return null;
        const known = closedRoots.get(element);
        if (known) return known;
        try {
            const root = browser.dom.openOrClosedShadowRoot(element);
            if (root && root.host === element) {
                closedRoots.set(element, root);
                return root;
            }
        } catch { /* Keep the boundary marker when Safari declines access. */ }
        return null;
    }

    // querySelector and TreeWalker each see a single tree, so anything inside
    // a shadow root is invisible to them and a page built on web components
    // returns results that look complete and are not. Every lookup below
    // repeats itself against each root Safari exposes.
    /** @param {Document | ShadowRoot} [root] */
    function* allRoots(root = document) {
        yield root;
        for (const element of root.querySelectorAll("*")) {
            const inner = accessibleRoot(element);
            if (inner) yield* allRoots(inner);
        }
    }

    function deepQueryFirst(selector) {
        for (const root of allRoots()) {
            const found = root.querySelector(selector);
            if (found) return found;
        }
        return null;
    }

    function deepQueryAll(selector, limit = Infinity, accepts = null) {
        const found = [];
        for (const root of allRoots()) {
            for (const element of root.querySelectorAll(selector)) {
                if (accepts && !accepts(element)) continue;
                found.push(element);
                if (found.length >= limit) return found;
            }
        }
        return found;
    }

    // A shadow host renders its shadow root, and the host's own children only
    // appear where a <slot> puts them, so walking both would report slotted
    // content twice. This follows the flattened tree the user actually sees.
    function renderedChildren(element) {
        const root = accessibleRoot(element);
        if (root) return Array.from(root.children);
        if (typeof element.assignedElements === "function") {
            // flatten resolves nested slots and falls back to the slot's own
            // children when nothing is assigned.
            return element.assignedElements({ flatten: true });
        }
        return Array.from(element.children);
    }

    // `shadowRoot` is null both for "no shadow root" and for a closed one, so a
    // closed root can only be inferred: a custom element that occupies space
    // while reporting no content of its own is rendering something we cannot
    // see. Marking it beats reporting an empty element that looks absent.
    function hasClosedShadowRoot(element) {
        if (accessibleRoot(element)) return false;
        if (!element.tagName || !element.tagName.includes("-")) return false;
        if (element.children.length > 0) return false;
        if (element.textContent && element.textContent.trim()) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
    }

    // --- Accessibility Snapshot --------------------------------------

    const MAX_TREE_DEPTH = 30;
    const MAX_SNAPSHOT_NODES = 2000;
    // One cap for the strings a node carries: its text, its name and its value.
    // Every string in a node comes from the page, so each has one. A single
    // `aria-label` of a megabyte, referenced by every node that names it, would
    // otherwise be copied into the tree once per node.
    const MAX_TEXT_CHARS = 500;
    // URLs get more room, since cutting one makes it useless as a link. A
    // frame's `src` is what the background matches the frame on, so a URL cut
    // here leaves that frame attached to its parent and counted as unmatched.
    const MAX_URL_CHARS = 2048;
    // The caps above hold each string, and the node limit holds the count, but
    // together they allow a tree of many megabytes: 10,000 nodes asked for with
    // five strings each. This is the ceiling for the whole tree, well above
    // anything a real page produces at the default node limit, and a snapshot
    // that reaches it stops there and says so, as it does for the node limit.
    const MAX_SNAPSHOT_CHARS = 2000000;

    // The id webNavigation lists the frame under, or null where Safari can't say.
    function frameIdOf(element) {
        try {
            const id = browser.runtime.getFrameId?.(element);
            return Number.isInteger(id) && id >= 0 ? id : null;
        } catch (_) {
            return null;
        }
    }

    function truncateText(text, max = MAX_TEXT_CHARS) {
        return text.length <= max ? text : `${clipText(text, max - 3)}...`;
    }

    function takeSnapshot(params = {}) {
        const root = params.selector ? deepQueryFirst(params.selector) : document.body || document.documentElement;
        if (params.selector && !root) throw mcp.toolError("target_not_found", "Snapshot scope was not found", false, "take_snapshot");
        for (const shadowRoot of allRoots()) watchForPasswordFields(shadowRoot);
        const requested = Number(params.maxNodes);
        // A page's frames share one budget, spent in order, so the background
        // asks each frame after the first with what the ones before it left:
        // `maxNodes` for the nodes, `charsLeft` for the characters. The rest of
        // the character ceiling counts as spent already.
        const charsLeft = Number(params.charsLeft);
        const allowed = charsLeft > 0 ? Math.min(charsLeft, MAX_SNAPSHOT_CHARS) : MAX_SNAPSHOT_CHARS;
        const budget = {
            remaining: requested > 0 ? requested : MAX_SNAPSHOT_NODES,
            chars: MAX_SNAPSHOT_CHARS - allowed,
            cut: false,
        };
        // The root is judged like any other element, except that the tree has to
        // hang from something: hidden by `visibility`, as a page that stops
        // itself flashing hides its body and shows `#app`, it still has a node,
        // with none of its own text, and the children that show under it.
        // Leaving it out returned no snapshot of a page `find` and `click` could see.
        const shown = visibilityOf(root);
        const tree = shown === "pruned" ? null : buildTree(root, 0, budget, shown === "visible");
        // Marked on the root as well, so a caller reading the top of a large
        // tree can tell a cut snapshot from a complete one without scanning it.
        if (params.interactive && tree) {
            const controls = new Set(["link", "button", "checkbox", "textbox", "searchbox", "combobox", "option", "radio", "switch", "slider", "tab", "menuitem", "spinbutton", "listbox"]);
            function retain(node) {
                if (controls.has(node.role) || ["input", "textarea", "select", "iframe", "frame"].includes(node.tag)) return true;
                if (node.children) node.children = node.children.filter(retain);
                return Boolean(node.children?.length);
            }
            retain(tree);
        }
        if (tree && budget.cut) tree.truncated = true;
        // For the background to hand on to the next frame. It takes this off
        // before the snapshot leaves the extension.
        if (tree) tree.budgetLeft = { nodes: budget.remaining, chars: MAX_SNAPSHOT_CHARS - budget.chars };
        return tree;
    }

    const budgetSpent = (budget) => budget.remaining <= 0 || budget.chars >= MAX_SNAPSHOT_CHARS;

    // Counts a string against the budget as it goes into the tree, and returns
    // it. The check is on entering a node, so the tree can run over by what one
    // node carries, which the per-string caps bound.
    function charge(budget, text) {
        budget.chars += text.length;
        return text;
    }

    // The node for an element the caller has found visible, or for the root
    // when `ownTextShows` is false because `visibility` hides it.
    function buildTree(element, depth, budget, ownTextShows = true) {
        if (budgetSpent(budget)) {
            budget.cut = true;
            return null;
        }
        budget.remaining -= 1;

        const role = getRole(element);
        const name = getAccessibleName(element);
        const uid = getUid(element);
        const tag = element.tagName ? element.tagName.toLowerCase() : "";

        const node = { uid, tag: charge(budget, truncateText(tag)), role: role && charge(budget, role) };

        // Value for inputs. Secrets report their presence, not their contents,
        // so a snapshot of a filled login or payment form is safe to hand to a model.
        if (element.value !== undefined && element.value !== "") {
            node.value = isSensitiveInput(element)
                ? REDACTED
                : charge(budget, truncateText(String(element.value)));
        }

        // States
        if (element.checked) node.checked = true;
        if (element.disabled) node.disabled = true;
        if (element.selected) node.selected = true;
        if (element.getAttribute("aria-expanded") !== null) {
            node.expanded = element.getAttribute("aria-expanded") === "true";
        }

        // Href for links
        // (An SVG anchor's `href` is an object, not a string, and is left out.)
        if (tag === "a" && element.href && typeof element.href === "string") {
            node.href = charge(budget, truncateText(element.href, MAX_URL_CHARS));
        }

        // A frame's document belongs to a different content script, so the
        // background splices it in here, by the frame's id where Safari gives
        // it and else by the resolved src, and drops these markers afterwards.
        // A frame made from markup, such as srcdoc, data:, blob: or a written
        // about:blank, is listed with no URL or its parent's, so only the id
        // finds its host.
        if (tag === "iframe" || tag === "frame") {
            node.frameSrc = charge(budget, truncateText(element.src || "", MAX_URL_CHARS));
            const frameId = frameIdOf(element);
            if (frameId !== null) node.frameId = frameId;
        }

        // Children
        const children = [];
        if (addChildNodes(children, element, depth, budget)) node.childrenTruncated = true;
        if (children.length === 0 && hasClosedShadowRoot(element)) node.shadowClosed = true;

        // A node reports its own direct text nodes, which for a leaf is all of
        // its text, and for mixed content such as <button><span>9</span>All
        // </button> keeps "All". That is only the element's own words: the
        // children carry the rest, and for a link, button or heading the whole
        // label in reading order is `name`. A child with no node takes its words
        // with it. Reading the whole `textContent` of a node left with no child
        // nodes claimed the words of children that were hidden, or cut at a
        // limit, as its own, so a button with a hidden "Delete account" read as
        // "CancelDelete account", and a deep button as words on the div above it.
        const rawText = ownTextShows ? ownTextContent(element) : "";
        // A textarea's text content is its default value, so a sensitive one
        // would otherwise leak here what the `value` redaction above withheld.
        let text = "";
        if (rawText && !(tag === "textarea" && isSensitiveInput(element))) {
            text = rawText.trim();
            if (text) node.text = charge(budget, truncateText(text));
        }

        // A name that only repeats the node's text adds nothing, and content
        // fallback gives one to every link, button and heading. Keep it when it
        // says something the text does not: inline markup, an aria-label, an
        // alt, a label from elsewhere. find and click read the name from the
        // page, not from the tree, so omitting it here loses no way to match.
        if (name && name !== truncateText(text.replace(/\s+/g, " "))) node.name = charge(budget, name);

        if (children.length > 0) node.children = children;

        return node;
    }

    // Appends the nodes `element`'s children contribute to `nodes`, and says
    // whether any were dropped. A child hidden only by `visibility` has no
    // node, but its own children may show, and those take its place.
    //
    // The tree stops MAX_TREE_DEPTH levels down, to spare the call stack, and a
    // cut there is marked like one at the budget, on the node and on the root,
    // so a tree with controls below the limit does not read as complete. `find`
    // reaches further.
    function addChildNodes(nodes, element, depth, budget) {
        let dropped = false;
        for (const child of renderedChildren(element)) {
            const shown = visibilityOf(child);
            if (shown === "pruned") continue;
            if (depth + 1 > MAX_TREE_DEPTH) {
                budget.cut = true;
                return true;
            }
            if (shown === "invisible") {
                if (addChildNodes(nodes, child, depth + 1, budget)) dropped = true;
                continue;
            }
            const childNode = buildTree(child, depth + 1, budget);
            if (childNode) nodes.push(childNode);
            else if (budgetSpent(budget)) dropped = true;
        }
        return dropped;
    }

    // Text of an element's direct text-node children only, in document order.
    // The children are the flattened ones: a shadow host's text is its shadow
    // root's, and a slot's is what is assigned to it, falling back to its own
    // children when nothing is. Reading a slot's own children left the button
    // in `<button><slot></slot></button>` empty however it was labelled.
    function ownTextContent(element) {
        let text = "";
        for (const child of renderedChildNodes(element)) {
            if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
        }
        return text;
    }

    // How an element shows, which is what the snapshot, names and text
    // targeting go by. Most ways of hiding take everything inside the element
    // with them, and nothing inside can undo them: `aria-hidden`, `hidden`,
    // `display: none` and `opacity: 0`. Those prune the subtree. `visibility:
    // hidden` (or `collapse`) hides the element and its own text only: it is
    // inherited, and a child that sets `visibility: visible` shows again, so
    // each child is still judged by its own style.
    /** @returns {"visible" | "invisible" | "pruned"} */
    function visibilityOf(element) {
        if (!element || element.nodeType !== Node.ELEMENT_NODE) return "pruned";
        if (element.getAttribute("aria-hidden") === "true") return "pruned";
        if (element.hidden) return "pruned";

        const style = window.getComputedStyle(element);
        if (style.display === "none") return "pruned";
        if (parseFloat(style.opacity) === 0) return "pruned";
        if (style.visibility === "hidden" || style.visibility === "collapse") return "invisible";

        return "visible";
    }

    // During readiness polling we only need to distinguish 0, 1 and many.
    // Avoid materializing the page text or every matching role for each poll.
    function roleCandidates(role, name, accepts) {
        const results = [];
        const root = document.body || document.documentElement;
        const visit = (node, depth) => {
            if (depth > MAX_RENDERED_DEPTH) {
                throw mcp.toolError("ambiguous_target", "Cannot establish uniqueness on a deeply nested page. Use a UID.", false, "take_snapshot");
            }
            const shown = visibilityOf(node);
            if (shown === "pruned") return;
            const tag = node.tagName.toLowerCase();
            if (NEVER_RENDERED_TAGS.has(tag)) return;
            if (shown === "visible" && node !== root && accepts(node) && getRole(node) === role
                && (name === undefined || getAccessibleName(node) === name)) {
                results.push(node);
            }
            if (results.length >= 2 || NAME_SKIPPED_TAGS.has(tag)) return;
            for (const child of renderedChildren(node)) {
                visit(child, depth + 1);
                if (results.length >= 2) break;
            }
        };
        if (root) visit(root, 0);
        return results;
    }

    function getRole(element) {
        // Explicit ARIA role
        const ariaRole = element.getAttribute("role");
        if (ariaRole) return truncateText(ariaRole);

        // Implicit roles by tag
        const tag = element.tagName ? element.tagName.toLowerCase() : "";
        if (tag === "input") return getInputRole(element);

        const implicitRoles = {
            a: "link",
            button: "button",
            select: "combobox",
            textarea: "textbox",
            img: "img",
            h1: "heading",
            h2: "heading",
            h3: "heading",
            h4: "heading",
            h5: "heading",
            h6: "heading",
            nav: "navigation",
            main: "main",
            aside: "complementary",
            footer: "contentinfo",
            header: "banner",
            form: "form",
            table: "table",
            ul: "list",
            ol: "list",
            li: "listitem",
            dialog: "dialog",
            details: "group",
            summary: "button",
        };

        return Object.hasOwn(implicitRoles, tag) ? implicitRoles[tag] : null;
    }

    // Fields whose contents must never reach a snapshot. The rule below is a
    // pure function of a field's attributes, and trace-interceptor.js keeps a
    // copy of it because that file runs in the page's world and cannot read
    // this one. Tests/sensitive-field-rule.test.mjs fails if the two drift
    // apart, so change both together.
    //
    // BEGIN sensitive-field-rule
    const SENSITIVE_AUTOCOMPLETE = new Set([
        "current-password",
        "new-password",
        "one-time-code",
        "cc-number",
        "cc-csc",
        "cc-exp",
        "cc-exp-month",
        "cc-exp-year",
    ]);
    // A name or label is only a hint, so short words must match whole (`pin`
    // is a secret, `shipping` is not) and long ones may sit inside a longer
    // run (`newpassword`, `confirmPassword`).
    const SECRET_HINT_WORDS = new Set([
        "pass", "pwd", "pin", "otp", "cvv", "cvc", "cvn", "cvv2", "cvc2", "ssn", "secret", "token", "2fa",
        "iban", "cardno", "ccnum",
    ]);
    // Matched inside the words run together, so `api_key`, `apiKey` and
    // `x-api-key` all read as `apikey`.
    const SECRET_HINT_FRAGMENTS = [
        "password", "passwd", "passcode", "passphrase", "pincode", "secret", "token", "onetime",
        "cardnum", "creditcard", "debitcard", "apikey", "privatekey", "accesskey", "socialsecurity", "routingnumber",
    ];
    // A hint is read from its start only. A label or placeholder can be as long
    // as the page likes, and what names a field is not found deep inside one.
    const MAX_HINT_CHARS = 256;
    // Types that carry a label or a fixed value rather than something typed.
    const NON_SECRET_TYPES = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "range", "color"]);

    function hintLooksSecret(hint) {
        const words = String(hint).slice(0, MAX_HINT_CHARS)
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(Boolean);
        const joined = words.join("");
        return words.some((word) => SECRET_HINT_WORDS.has(word))
            || SECRET_HINT_FRAGMENTS.some((fragment) => joined.includes(fragment));
    }

    function isSensitiveField({ tag, type, autocomplete, hints }) {
        if (tag !== "input" && tag !== "textarea") return false;
        const kind = String(type || "").toLowerCase();
        if (kind === "password") return true;
        if (String(autocomplete || "").toLowerCase().split(/\s+/).some((token) => SENSITIVE_AUTOCOMPLETE.has(token))) {
            return true;
        }
        if (tag === "input" && NON_SECRET_TYPES.has(kind)) return false;
        return hints.some((hint) => hint && hintLooksSecret(hint));
    }
    // END sensitive-field-rule

    const REDACTED = "[redacted]";

    // A show-password toggle flips the field to type=text, after which the type
    // alone no longer says it was a password. The page's own scripts do the
    // flipping, so the only way to know is to have been watching: every field
    // seen as a password stays in this set for the life of the page.
    //
    // Limits, both on purpose. A toggle that happened inside a shadow root
    // before the first snapshot was not watched, and the name and autocomplete
    // hints are what catch that field. And the set is per content script, so a
    // re-injection starts it empty.
    const everPassword = new WeakSet();
    const watchedRoots = new WeakSet();
    const isPasswordType = (element) => String(element.type || "").toLowerCase() === "password";

    const typeObserver = typeof MutationObserver === "function"
        ? new MutationObserver((records) => {
            for (const record of records) {
                const target = record.target;
                if (String(record.oldValue || "").toLowerCase() === "password" || isPasswordType(target)) {
                    everPassword.add(target);
                }
            }
        })
        : null;

    // Covers the document from the first snapshot's point of view, and each
    // open shadow root as the snapshot reaches it, since an observer on the
    // document does not see into those.
    function watchForPasswordFields(root) {
        if (!typeObserver || watchedRoots.has(root)) return;
        watchedRoots.add(root);
        typeObserver.observe(root, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
        for (const field of root.querySelectorAll("input")) {
            if (isPasswordType(field)) everPassword.add(field);
        }
    }

    watchForPasswordFields(document);

    function isSensitiveInput(element, textEditor = false) {
        const tag = textEditor ? "textarea" : (element.tagName ? element.tagName.toLowerCase() : "");
        if (tag !== "input" && tag !== "textarea") return false;
        if (everPassword.has(element)) return true;
        return isSensitiveField({
            tag,
            type: element.type,
            autocomplete: element.getAttribute("autocomplete"),
            // What the page calls the field in words as well as in markup: a
            // generic `name="field7"` is often labelled "Card number".
            hints: [
                element.getAttribute("name"),
                element.id,
                element.getAttribute("aria-label"),
                element.getAttribute("inputmode"),
                element.getAttribute("autocomplete"),
                element.getAttribute("placeholder"),
                element.getAttribute("title"),
                ...Array.from(element.labels || [], (label) => label.textContent),
            ],
        });
    }

    function getInputRole(element) {
        const type = (element.type || "text").toLowerCase();
        const inputRoles = {
            text: "textbox",
            email: "textbox",
            password: "textbox",
            search: "searchbox",
            tel: "textbox",
            url: "textbox",
            number: "spinbutton",
            range: "slider",
            checkbox: "checkbox",
            radio: "radio",
            button: "button",
            submit: "button",
            reset: "button",
        };
        return inputRoles[type] || "textbox";
    }

    // Capped here, at the one place a name leaves, so that no source of one
    // (an attribute, a label, a referenced element) can hand back more than a
    // node is allowed to carry.
    function getAccessibleName(element) {
        const name = accessibleNameFrom(element);
        return name ? truncateText(name) : name;
    }

    // Page text as a name: whitespace collapsed, so that source markup wrapping
    // a label across lines reads as one, and empty when nothing but whitespace
    // is there. A name that is only whitespace must fall through to the next
    // source rather than win with a blank, and callers test for emptiness. Only
    // the start is read: a name is cut to a few hundred characters anyway, and
    // normalizing a megabyte once for every node that refers to it adds up.
    function nameText(raw) {
        return raw ? clipText(String(raw), MAX_TEXT_CHARS * 4).replace(/\s+/g, " ").trim() : "";
    }

    // Joins the text of several elements in order, and stops reading once there
    // is more than a name can hold: a page can list thousands of ids, or point
    // at an element holding a megabyte.
    function joinedText(elements) {
        const parts = [];
        let length = 0;
        for (const labelEl of elements) {
            const text = nameText(labelEl.textContent);
            if (!text) continue;
            parts.push(text);
            length += text.length;
            if (length > MAX_TEXT_CHARS) break;
        }
        return parts.join(" ");
    }

    // `aria-labelledby` ids resolve within the element's own tree, so a control
    // inside a shadow root finds its label there. The document is tried too, so
    // a reference that used to resolve from a shadow root still does.
    function elementsById(element, ids) {
        const scope = element.getRootNode ? element.getRootNode() : document;
        const found = [];
        for (const id of ids) {
            const target = (typeof scope.getElementById === "function" && scope.getElementById(id))
                || document.getElementById(id);
            if (target) found.push(target);
        }
        return found;
    }

    function accessibleNameFrom(element) {
        // aria-label
        const ariaLabel = nameText(element.getAttribute("aria-label"));
        if (ariaLabel) return ariaLabel;

        // aria-labelledby takes a space-separated list of ids, joined in order.
        const labelledBy = element.getAttribute("aria-labelledby");
        if (labelledBy) {
            const ids = labelledBy.split(/\s+/).filter(Boolean);
            const labelText = joinedText(elementsById(element, ids));
            if (labelText) return labelText;
        }

        // Label elements for inputs, all of them joined in order, as a control
        // may have several. `labels` covers labelable controls directly; the
        // selector fallback must escape the id, because a raw id containing a
        // quote builds a malformed selector that throws and fails the snapshot.
        if (element.labels && element.labels.length > 0) {
            const labelText = joinedText(element.labels);
            if (labelText) return labelText;
        }
        if (element.id) {
            // `for` resolves within the element's own tree, so a control inside
            // a shadow root is labelled from that root and not from the document.
            const scope = element.getRootNode ? element.getRootNode() : document;
            const label = scope.querySelector(`label[for="${escapeCssString(element.id)}"]`);
            const labelText = label ? nameText(label.textContent) : "";
            if (labelText) return labelText;
        }

        // Alt text for images
        const alt = nameText(element.alt);
        if (alt) return alt;

        // Title attribute. A role named by its content only falls back to it
        // below: title is a tooltip, so `<a title="Read the full story">Read
        // more</a>` is "Read more" and the title is what is left when the
        // content says nothing.
        const fromContent = NAME_FROM_CONTENT_ROLES.has(getRole(element));
        const title = nameText(element.title);
        if (title && !fromContent) return title;

        // Placeholder for inputs
        const placeholder = nameText(element.placeholder);
        if (placeholder) return placeholder;

        // Name from content (WAI-ARIA). Without it a link such as
        // `Human <b>Brain</b> Organoids` has no name, and the tree shows only
        // its own text nodes ("Human  Organoids") with "Brain" as a separate
        // child, so the label reads out of order or, when every word sits in a
        // child, not at all.
        if (fromContent) {
            const text = contentName(element);
            if (text) return text;
            if (title) return title;
        }

        return null;
    }

    // Roles whose name is the text they contain, per the ARIA name-from-content
    // list, limited to the ones a page uses as controls and landmarks of text.
    // Rows and cells are left out on purpose: a table row named by its whole
    // row would repeat every cell's text on every row of the tree.
    const NAME_FROM_CONTENT_ROLES = new Set([
        "link", "button", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
        "option", "treeitem", "heading", "switch", "checkbox", "radio", "tooltip",
    ]);

    // ARIA lets an embedded control contribute its value to the name around it.
    // Here it contributes nothing: the snapshot withholds the value of a
    // password or card field, and a name is the one other place it could leak.
    const NAME_SKIPPED_TAGS = new Set(["input", "textarea", "select"]);

    // Their text is code or markup the browser never shows. The default
    // stylesheet hides all four, but a page can restyle them to display, and
    // `textContent` reads their contents either way.
    const NEVER_RENDERED_TAGS = new Set(["script", "style", "noscript", "template"]);

    // Block-level children are separate runs of text, so `<div>A</div><div>B</div>`
    // reads "A B" and not "AB". Inline ones stay joined.
    function startsNewRun(element) {
        const display = window.getComputedStyle(element).display;
        return display !== "inline" && display !== "contents";
    }

    // The children a user sees under an element: its open shadow root in place
    // of its light children, and a slot's assigned nodes (text included) in
    // place of the slot's own.
    function renderedChildNodes(element) {
        const root = accessibleRoot(element);
        if (root) return Array.from(root.childNodes);
        if (typeof element.assignedNodes === "function") {
            return element.assignedNodes({ flatten: true });
        }
        return Array.from(element.childNodes);
    }

    // The ARIA text alternative of an element's content, in document order.
    // This walks the nodes rather than reading innerText so that it follows
    // the same rules as the rest of the snapshot: whatever `visibilityOf`
    // prunes (aria-hidden, display:none) contributes nothing, an element hidden
    // by `visibility` contributes only the children that show, and form
    // controls are skipped by tag. An icon `<svg aria-hidden>` beside a label
    // therefore does not pollute the name. It stays cheap because it stops once
    // it has more than a name can hold.
    function contentName(element) {
        const parts = [];
        let length = 0;
        const add = (part) => {
            parts.push(part);
            length += part.length;
        };
        const walk = (node, depth) => {
            // Padding spaces collapse when the parts are joined, so allow
            // headroom before declaring the name long enough.
            if (length > MAX_TEXT_CHARS * 2 || depth > MAX_TREE_DEPTH) return;
            if (node.nodeType === Node.TEXT_NODE) {
                add(node.textContent);
                return;
            }
            if (node.nodeType !== Node.ELEMENT_NODE) return;
            const shown = visibilityOf(node);
            if (shown === "pruned") return;
            const tag = node.tagName.toLowerCase();
            if (NAME_SKIPPED_TAGS.has(tag) || NEVER_RENDERED_TAGS.has(tag)) return;
            if (shown === "invisible") {
                for (const child of renderedChildNodes(node)) {
                    if (child.nodeType === Node.ELEMENT_NODE) walk(child, depth + 1);
                }
                return;
            }
            // A nested element that names itself (an icon with aria-label, an
            // image with alt) is read by that name rather than by its insides.
            const label = nameText(node.getAttribute("aria-label") || node.alt);
            const separate = startsNewRun(node);
            if (separate) add(" ");
            if (label) add(label);
            else for (const child of renderedChildNodes(node)) walk(child, depth + 1);
            if (separate) add(" ");
        };
        for (const child of renderedChildNodes(element)) walk(child, 0);
        return truncateText(parts.join("").replace(/\s+/g, " ").trim());
    }

    // --- Rendered Text -----------------------------------------------

    // Past this the walk below gives up on a subtree rather than risk the call
    // stack on a pathologically deep page. Well beyond MAX_TREE_DEPTH, because
    // text targeting worked on deep pages before the snapshot's own limit
    // existed for it.
    const MAX_RENDERED_DEPTH = 500;

    // Every element the snapshot would show, with the text a user sees in it,
    // for which `test(element, text)` holds, in document order. `text` has its
    // whitespace collapsed and is lower case, so that source indentation and
    // capitals do not decide a match. Each result also names its `parent`
    // entry, which lets a caller tell which matches enclose which, across
    // shadow and slot boundaries that `parentElement` stops at.
    //
    // `textContent` is the wrong thing to match on. It includes the text of
    // hidden children, script and style, so `<button>Cancel<span hidden>Delete
    // account</span></button>` was found by "Delete account" and clicked. This
    // follows the same rules as the tree: whatever `visibilityOf` prunes goes
    // with everything under it, an element hidden by `visibility` is not
    // offered and has no text of its own but its children that show are, the
    // children are the flattened ones, and a form control contributes no text
    // of its own.
    function renderedElements(test) {
        return walkRendered(test).matched;
    }

    // Whether the page shows `text` anywhere, matched the way `find` and
    // `click` match it, so text an agent can target is text it can wait for.
    // `innerText`, which this used to search, leaves out open shadow roots in
    // WebKit, so a wait for a component's text ran out its whole timeout.
    function pageShowsText(text) {
        return collapseText(walkRendered(() => false).text).includes(collapseText(text));
    }

    // What rendered text is compared as: whitespace collapsed, lower case.
    const collapseText = (text) => text.replace(/\s+/g, " ").trim().toLowerCase();

    // The walk behind `renderedElements`: the entries that matched, in document
    // order, and the text of the whole page as the walk read it.
    function walkRendered(test) {
        const root = document.body || document.documentElement;
        const matched = [];
        let order = 0;
        const walk = (element, depth, parent) => {
            if (depth > MAX_RENDERED_DEPTH) return "";
            const shown = visibilityOf(element);
            if (shown === "pruned") return "";
            const tag = element.tagName.toLowerCase();
            if (NEVER_RENDERED_TAGS.has(tag)) return "";
            if (shown === "invisible") {
                if (NAME_SKIPPED_TAGS.has(tag)) return "";
                // Its children that show are offered under the nearest
                // ancestor that does, in its place.
                let text = "";
                for (const child of renderedChildNodes(element)) {
                    if (child.nodeType !== Node.ELEMENT_NODE) continue;
                    const run = walk(child, depth + 1, parent);
                    text += run && startsNewRun(child) ? ` ${run} ` : run;
                }
                return text;
            }

            const entry = { element, parent, order: order++ };
            let text = "";
            if (!NAME_SKIPPED_TAGS.has(tag)) {
                for (const child of renderedChildNodes(element)) {
                    if (child.nodeType === Node.TEXT_NODE) {
                        text += child.textContent;
                    } else if (child.nodeType === Node.ELEMENT_NODE) {
                        const run = walk(child, depth + 1, entry);
                        text += run && startsNewRun(child) ? ` ${run} ` : run;
                    }
                }
            }
            entry.text = collapseText(text);
            // The body itself is never offered: it holds everything, and so
            // matches whatever any element does.
            if (element !== root && test(element, entry.text)) matched.push(entry);
            return text;
        };
        const text = root ? walk(root, 0, null) : "";
        return { matched: matched.sort((a, b) => a.order - b.order), text };
    }

    // The text a user sees inside one element, read by the rules above, with
    // its whitespace collapsed, up to `max` characters. `find` and `click`
    // describe an element by it, so a button found by "Cancel" is not reported
    // as "CancelDelete account" from a hidden child, and a script's source is
    // not reported as page text. The element's own children are read whatever
    // it is, so a textarea gives its default text and a hidden element found
    // by selector gives what it holds. It stops once it has `max` characters,
    // and reads only the start of each text node, so describing a container
    // does not read the whole page under it.
    function renderedText(element, max) {
        let length = 0;
        // `ownText` is false under an element hidden by `visibility`, whose
        // own text doesn't show but whose children that show do.
        const read = (node, depth, ownText) => {
            let text = "";
            for (const child of renderedChildNodes(node)) {
                if (length > max) break;
                if (child.nodeType === Node.TEXT_NODE) {
                    if (!ownText) continue;
                    const part = clipText(child.textContent, max * 4).replace(/\s+/g, " ");
                    text += part;
                    length += part.length;
                } else if (child.nodeType === Node.ELEMENT_NODE) {
                    if (depth >= MAX_RENDERED_DEPTH) continue;
                    const shown = visibilityOf(child);
                    const tag = child.tagName.toLowerCase();
                    if (shown === "pruned" || NEVER_RENDERED_TAGS.has(tag) || NAME_SKIPPED_TAGS.has(tag)) continue;
                    const run = read(child, depth + 1, shown === "visible");
                    text += run && startsNewRun(child) ? ` ${run} ` : run;
                }
            }
            return text;
        };
        return clipText(read(element, 0, true).replace(/\s+/g, " ").trim(), max);
    }


    Object.assign(mcp, { accessibleRoot, roleCandidates, visibilityOf, allRoots, deepQueryAll, deepQueryFirst, getAccessibleName, getPageText, getRole, isSensitiveInput, pageShowsText, readPage, renderedElements, renderedText, takeSnapshot, truncateText });
})();
