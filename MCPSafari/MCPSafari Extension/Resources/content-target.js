/**
 * Turning a uid, selector or text into one element, and deciding whether a
 * real pointer could reach it.
 */

(() => {
    const mcp = window.__mcpSafari;
    if (!mcp || mcp.loaded.has("target")) return;
    mcp.loaded.add("target");
    const { accessibleRoot, clipText, deepQueryAll, deepQueryFirst, getAccessibleName, getElementByUid, getRole, getUid, isSensitiveInput, renderedElements, renderedText, toolError, truncateText } = mcp;

    // --- Element Finding ---------------------------------------------

    // One cap for every match strategy, so a broad selector cannot return an
    // unbounded result set and swamp the caller's context.
    const MAX_FIND_RESULTS = 50;

    // What the rendered text of an element is compared with: the same
    // whitespace collapsing and lower case that renderedElements applies to it.
    const collapseText = (text) => text.trim().replace(/\s+/g, " ").toLowerCase();

    function findElements(params) {
        if (!params.selector && !params.text && !params.role) {
            throw toolError(
                "invalid_input",
                "find requires selector, text, or role",
                false,
                "fix_input"
            );
        }

        const results = [];
        const limit = params.unique ? MAX_FIND_RESULTS : Math.min(params.limit ?? MAX_FIND_RESULTS, MAX_FIND_RESULTS);

        if (params.selector) {
            for (const el of deepQueryAll(params.selector, limit)) {
                results.push(describeElement(el, params.details));
            }
        }

        if (params.text) {
            const needle = collapseText(params.text);
            // Also match the accessible name, so an icon button labelled only
            // by aria-label is reachable by the name snapshots report for it.
            const matches = renderedElements((node, text) =>
                text.includes(needle) ||
                getAccessibleName(node)?.toLowerCase().includes(needle)
            );
            for (const { element, text } of matches) {
                if (results.length >= limit) break;
                // Only include leaf-ish elements (avoid returning <body> etc.)
                if (element.children.length === 0 || text.length < 200) {
                    results.push(describeElement(element, params.details));
                }
            }
        }

        if (params.role) {
            for (const { element } of renderedElements((node) => getRole(node) === params.role && (params.name === undefined || getAccessibleName(node) === params.name))) {
                if (results.length >= limit) break;
                results.push(describeElement(element, params.details));
            }
        }

        return results;
    }

    // The text an element is described by, up to `max`: what a user sees in
    // it, as the snapshot reads it. A textarea's text is its default value,
    // which for a sensitive one is what the snapshot's value redaction
    // withholds, so such a field gives none here.
    function elementText(element, max) {
        return isSensitiveInput(element) ? "" : renderedText(element, max);
    }

    function describeElement(element, details = false) {
        const uid = getUid(element);
        const tag = element.tagName ? element.tagName.toLowerCase() : "";
        const role = getRole(element);
        const name = getAccessibleName(element);
        const text = elementText(element, 100);

        const desc = { uid, tag: truncateText(tag) };
        if (role) desc.role = role;
        if (name) desc.name = name;
        if (text && text !== name) desc.text = text;
        if (element.id) desc.id = truncateText(element.id);
        if (element.className && typeof element.className === "string") {
            desc.className = clipText(element.className, 100);
        }

        const rect = element.getBoundingClientRect();
        desc.bounds = {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        };

        if (details) {
            desc.visible = mcp.visibilityOf(element) === "visible" && rect.width > 0 && rect.height > 0;
            desc.inViewport = desc.visible && rect.x < window.innerWidth && rect.y < window.innerHeight &&
                rect.x + rect.width > 0 && rect.y + rect.height > 0;
            const attributes = {};
            for (const key of ["type", "name", "placeholder", "title", "alt", "role", "aria-label", "aria-expanded",
                "aria-checked", "aria-disabled", "required", "readonly", "disabled", "tabindex", "data-testid"]) {
                const value = element.getAttribute(key);
                if (value != null) attributes[key] = truncateText(value, 160);
            }
            desc.attributes = attributes;
            if (tag === "a" && typeof element.href === "string" && /^https?:\/\//i.test(element.href)) {
                desc.href = truncateText(element.href, 2048);
            }
            if (["input", "textarea", "select"].includes(tag) && !["hidden", "file", "password"].includes(element.type) &&
                !isSensitiveInput(element) && typeof element.value === "string") {
                desc.value = truncateText(element.value);
            }
            if (text) desc.text = text;
        }
        return desc;
    }

    // --- Element Resolution ------------------------------------------

    function resolveElement(params) {
        // By UID (preferred: most precise, from snapshot)
        if (params.uid) {
            const el = getElementByUid(params.uid);
            // An element the page removed is still alive as long as something
            // holds it, which a framework's cache often does. Acting on it
            // dispatches events to a node nobody can see and reports success.
            if (!el || el.isConnected === false) {
                throw toolError(
                    "stale_uid",
                    `No element found for uid: ${params.uid}. Take a new snapshot; UIDs may have changed.`,
                    false,
                    "take_snapshot"
                );
            }
            if ((params.expectOrigin !== undefined && window.origin !== params.expectOrigin)
                || (params.expectRole !== undefined && getRole(el) !== params.expectRole)
                || (params.expectName !== undefined && getAccessibleName(el) !== params.expectName)) {
                throw toolError("target_changed", "The UID no longer matches the expected frame origin, role or accessible name.", false, "take_snapshot");
            }
            return el;
        }

        // By CSS selector
        if (params.selector) {
            const el = deepQueryFirst(params.selector);
            if (!el)
                throw toolError(
                    "target_not_found",
                    `No element found for selector: ${params.selector}`,
                    false,
                    "take_snapshot"
                );
            return el;
        }

        if (params.text) return resolveByText(params.text);

        return null;
    }

    // Elements a click anywhere inside activates. A focusable [tabindex]
    // container is not one: a click on one child does not reach another.
    const INTERACTIVE_SELECTOR =
        'button, a, input, select, textarea, summary, [role="button"], [role="link"]';
    const MAX_LISTED_CANDIDATES = 5;

    // Every ancestor of a matching element matches too, so only the innermost
    // match on each branch is a candidate. Several equally good candidates are
    // refused: picking one would act on an element the caller may not mean.
    function resolveByText(text) {
        // Both sides have their whitespace collapsed, because source markup
        // wraps lines and indents between inline pieces while the name a
        // snapshot reports, which is what a caller copies from, does not.
        const needle = collapseText(text);
        // The text is what a user sees: a hidden child, a script or a style
        // inside a control does not make the control match.
        const matches = renderedElements((node, rendered) =>
            rendered.includes(needle) && node.getClientRects().length > 0
        );
        const enclosing = new Set();
        for (const { parent } of matches) {
            for (let up = parent; up && !enclosing.has(up.element); up = up.parent) {
                enclosing.add(up.element);
            }
        }
        const innermost = matches.filter((match) => !enclosing.has(match.element));
        if (innermost.length === 0)
            throw toolError(
                "target_not_found",
                `No element found with text: "${text}"`,
                false,
                "take_snapshot"
            );

        // Exact text beats a substring ("Save" over "Save as draft"), then a
        // control beats plain text (a "Delete" button over a "Delete" heading).
        // Scored in one pass: Math.max(...scores) passes one argument per match,
        // which overflows the call stack on a page with enough of them, and
        // scoring twice walked every candidate's ancestors twice over.
        let best = 0;
        const scored = innermost.map(({ element: node, text: rendered }) => {
            // Act on the control that holds the text, as a real click would focus it.
            const control = node.closest(INTERACTIVE_SELECTOR);
            const exact = rendered === needle;
            const value = (exact ? 2 : 0) + (control ? 1 : 0);
            if (value > best) best = value;
            return { target: control || node, value };
        });
        const top = [...new Set(
            scored.filter((entry) => entry.value === best).map((entry) => entry.target)
        )];
        if (top.length === 1) return top[0];

        const listed = top.slice(0, MAX_LISTED_CANDIDATES).map((node) => {
            const desc = describeElement(node);
            return `${desc.uid} <${desc.tag}> "${clipText(desc.name || desc.text || "", 40)}"`;
        });
        const more = top.length > listed.length ? `, and ${top.length - listed.length} more` : "";
        throw toolError(
            "ambiguous_target",
            `Text "${text}" matches ${top.length} elements equally: ${listed.join("; ")}${more}. Target one by uid.`,
            false,
            "fix_input"
        );
    }

    // The element that has the keyboard, which is what a call that names no
    // target acts on. `document.activeElement` is retargeted to the shadow host,
    // as the HTML spec says, so on a page built from web components it names
    // the component and never the field inside it. Each accessible root says which
    // of its own elements is focused, so this steps in until one does not.
    function deepActiveElement() {
        let active = document.activeElement;
        while (active) {
            const inner = accessibleRoot(active)?.activeElement;
            if (!inner || inner === active) break;
            active = inner;
        }
        return active;
    }

    // `document.elementFromPoint` stops at a shadow host: it answers with the
    // host and never the button inside, so a coordinate click on a web
    // component landed on the component rather than on what the user sees. Each
    // accessible root is asked in turn, as a pointer would descend into it.
    function elementAtPoint(x, y) {
        let hit = document.elementFromPoint(x, y);
        while (hit) {
            const inner = accessibleRoot(hit)?.elementFromPoint(x, y);
            if (!inner || inner === hit) break;
            hit = inner;
        }
        return hit;
    }

    // A synthetic event reaches its target even under a modal or a banner, so
    // without this a click no user could make would still report success.
    function assertReachable(element, point) {
        const tag = element.tagName.toLowerCase();
        if (!point.visible)
            throw toolError(
                "target_not_visible",
                `<${tag}> has no area inside the viewport, so a real pointer could not reach it.`,
                false,
                "take_snapshot"
            );
        const hit = element.getRootNode().elementFromPoint(point.x, point.y);
        // The hit may be decoration inside the control, not only inside the target.
        const control = element.closest(INTERACTIVE_SELECTOR) || element;
        if (hit && control.contains(hit)) return;
        // Styled checkboxes and radios hide the input under its label's content.
        if (hit?.closest("label")?.control === element) return;
        const desc = hit ? describeElement(hit) : null;
        throw toolError(
            "target_covered",
            `<${tag}> is covered at (${Math.round(point.x)}, ${Math.round(point.y)}) by ${desc ? `${desc.uid} <${desc.tag}>${desc.id ? `#${desc.id}` : ""}` : "nothing hit-testable"}. A real pointer would land there. Dismiss it first, or pass force: true to dispatch anyway.`,
            false,
            "take_snapshot"
        );
    }

    function scrollToTarget(element) {
        element.scrollIntoView({ behavior: "instant", block: "center" });
        return aimPoint(element);
    }

    // Aims at the middle of the element's part inside the viewport, so an
    // element wider or taller than the viewport is not aimed off-screen.
    // Separate from the scrolling because `drag` has two ends to scroll and
    // has to measure both of them once the page has stopped moving.
    function aimPoint(element, rect = element.getBoundingClientRect()) {
        const left = Math.max(rect.left, 0);
        const top = Math.max(rect.top, 0);
        const right = Math.min(rect.left + rect.width, window.innerWidth);
        const bottom = Math.min(rect.top + rect.height, window.innerHeight);
        const visible = right > left && bottom > top;
        return visible
            ? { x: (left + right) / 2, y: (top + bottom) / 2, visible }
            : { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, visible };
    }

    const composedParent = (node) => node.assignedSlot || node.parentElement || node.getRootNode()?.host;

    function within(node, ancestor) {
        for (let parent = node; parent; parent = composedParent(parent)) {
            if (parent === ancestor) return true;
        }
        return false;
    }

    function unique(matches) {
        if (matches.length > 1) {
            throw toolError("ambiguous_target", "The locator or its scope has multiple matches in this frame.", false, "fix_input");
        }
        return matches[0];
    }

    function cssCandidate(selector, accepts = null) {
        try {
            return unique(deepQueryAll(selector, 2, accepts));
        } catch (error) {
            if (error.name !== "SyntaxError") throw error;
            throw toolError("invalid_input", "Invalid CSS selector or scope.", false, "fix_input");
        }
    }

    function locate(params) {
        if (params.uid) return { element: resolveElement(params) };
        const scope = params.scope ? cssCandidate(params.scope) : null;
        if (params.scope && !scope) return {};
        const accepts = (el) => !scope || (el !== scope && within(el, scope));
        const element = params.role
            ? unique(mcp.roleCandidates(params.role, params.name, accepts))
            : cssCandidate(params.selector, accepts);
        return { element, scope };
    }

    function unavailable(element, action, params) {
        if (!element || element.isConnected === false) return "missing or detached";
        for (let node = element; node; node = composedParent(node)) {
            const visibility = mcp.visibilityOf(node);
            if (visibility === "pruned" || (node === element && visibility !== "visible")) return "hidden";
            if (node.inert || node.disabled || node.matches(":disabled") || node.getAttribute("aria-disabled") === "true") return "disabled or inert";
        }
        if (action === "type_text" && (!mcp.acceptsTyping(element) || element.readOnly
            || element.getAttribute("aria-readonly") === "true")) return "not editable";
        if (action === "select_option" && (element.tagName !== "SELECT" || !mcp.availableOption(element, params))) {
            return "select or enabled option unavailable";
        }
        return null;
    }

    function sample(action, params, previous, scroll = true) {
        const { element, scope } = locate(params);
        const reason = unavailable(element, action, params);
        if (reason) return { reason };
        if (scroll && element !== previous?.element) {
            element.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
        }
        const rect = element.getBoundingClientRect();
        const point = aimPoint(element, rect);
        const hit = point.visible && elementAtPoint(point.x, point.y);
        if (!hit || (!within(hit, element) && hit.closest("label")?.control !== element)) {
            return { reason: point.visible ? "obstructed" : "outside viewport", element };
        }
        const geometry = [rect.left, rect.top, rect.width, rect.height, point.x, point.y];
        const stable = element === previous?.element && scope === previous.scope
            && geometry.every((value, i) => value === previous.geometry?.[i]);
        return { element, scope, geometry, point, stable };
    }

    // A hidden document may stop receiving animation frames. Abort on hide,
    // race every frame against the deadline, and check the clock again after
    // each DOM walk in case timers were suspended while the page was busy.
    function nextSample(remaining, useFrame) {
        return new Promise((resolve) => {
            let frame;
            const finish = (status) => {
                if (frame !== undefined) window.cancelAnimationFrame(frame);
                clearTimeout(timer);
                document.removeEventListener("visibilitychange", hide);
                window.removeEventListener("pagehide", hide);
                resolve(status);
            };
            const hide = () => finish("hidden");
            const timer = setTimeout(() => finish(useFrame ? "expired" : "retry"), useFrame ? remaining : Math.min(60, remaining));
            document.addEventListener("visibilitychange", hide);
            window.addEventListener("pagehide", hide);
            if (useFrame) frame = window.requestAnimationFrame(() => finish("frame"));
        });
    }

    async function withReadyTarget(action, params, dispatch, timing) {
        if (params.actionTimeout === undefined && params.role === undefined && params.scope === undefined) {
            return dispatch(params);
        }
        const seconds = params.actionTimeout ?? 3;
        if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 15
            || [params.uid, params.selector, params.role].filter(Boolean).length !== 1
            || (params.scope !== undefined && (!params.scope || params.uid))
            || (params.name !== undefined && !params.role) || params.force || params.native
            || params.x !== undefined || params.y !== undefined || (action !== "type_text" && params.text !== undefined)) {
            throw toolError("invalid_input", "Use one UID, CSS selector or role with a positive actionTimeout of up to 15 seconds.", false, "fix_input");
        }

        const deadline = Math.min(Date.now() + seconds * 1000, params.actionDeadlineMs ?? Infinity);
        let lastReason = "no animation frame";
        let previous;
        let status;
        while (Date.now() < deadline && status !== "expired") {
            if (status === "hidden" || document.visibilityState === "hidden") {
                throw toolError("page_hidden", "The document stopped being visible before dispatch.", true, "retry");
            }
            const current = sample(action, params, previous);
            lastReason = current.reason || "waiting for stable geometry";
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            if (current.stable && previous.inFrame) {
                // No await or retry between the final check and dispatch. A
                // focus handler or first click can invalidate a compound edit.
                const verify = () => {
                    if (document.visibilityState === "hidden" || !sample(action, params, current, false).stable
                        || (action === "type_text" && deepActiveElement() !== current.element)
                        || Date.now() >= deadline) {
                        throw toolError("target_changed", "The target changed during the interaction. Inspect the page before continuing.", false, "take_snapshot");
                    }
                };
                const afterEdit = async () => {
                    const remaining = deadline - Date.now();
                    if (remaining <= 0 || document.visibilityState === "hidden"
                        || await nextSample(Math.min(remaining, 150), true) !== "frame") {
                        throw toolError("input_not_applied", "Could not verify the dispatched edit. Inspect the page before continuing.", false, "inspect_error");
                    }
                };
                const started = Date.now();
                if (started >= deadline) break;
                timing.actionStartedAt = started;
                return dispatch(params, { ...current, verify, afterEdit });
            }
            previous = { ...current, inFrame: status === "frame" };
            status = await nextSample(remaining, !current.reason);
        }
        throw toolError("action_timeout", "No action dispatched before the deadline. Last check was " + lastReason + ".", true, "retry");
    }

    Object.assign(mcp, { withReadyTarget, nextSample, aimPoint, assertReachable, deepActiveElement, elementAtPoint, elementText, findElements, resolveElement, scrollToTarget });
})();
