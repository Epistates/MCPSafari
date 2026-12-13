/**
 * Clicking and entering values: clicks, React-compatible value setting,
 * typing, form fills and select options.
 */

(() => {
    const mcp = window.__mcpSafari;
    if (!mcp || mcp.loaded.has("input")) return;
    mcp.loaded.add("input");
    const { assertPageFocused, assertReachable, deepActiveElement, deepQueryFirst, elementAtPoint, elementText, eventInit, firesKeypress, keyboardEvent, mouseEvent, pointerEvent, resolveElement, scrollToTarget, toolError } = mcp;

    // --- Click -------------------------------------------------------

    function clickElement(params, ready) {
        // Click by coordinates
        if (params.x !== undefined && params.y !== undefined) {
            const el = elementAtPoint(params.x, params.y);
            if (!el)
                throw toolError(
                    "target_not_found",
                    `No element at coordinates (${params.x}, ${params.y})`,
                    false,
                    "take_snapshot"
                );
            if (params.contextClick) return dispatchContextClick(el, params);
            simulateClick(el, params.doubleClick, { x: params.x, y: params.y });
            return `Clicked element at (${params.x}, ${params.y}): <${el.tagName.toLowerCase()}>`;
        }

        // Click by selector or text
        const el = ready?.element ?? resolveElement(params);
        if (!el) {
            throw toolError(
                "invalid_input",
                "click requires uid, selector, text, or x and y",
                false,
                "fix_input"
            );
        }

        const point = ready?.point ?? scrollToTarget(el);
        if (!ready && !params.force) assertReachable(el, point);
        if (params.contextClick) return dispatchContextClick(el, point);
        simulateClick(el, params.doubleClick, point, ready?.verify, params.requireHidden);
        const desc = el.tagName.toLowerCase();
        const text = elementText(el, 50);
        return `Clicked <${desc}>${text ? ': "' + text + '"' : ""}`;
    }

    function dispatchContextClick(element, { x, y }) {
        const mouse = { view: window, clientX: x, clientY: y, button: 2, buttons: 0 };
        const pointer = { ...mouse, pointerId: 1, pointerType: "mouse", isPrimary: true };
        const pressed = element.dispatchEvent(pointerEvent("pointerdown", { ...pointer, buttons: 2 }));
        if (pressed) element.dispatchEvent(mouseEvent("mousedown", { ...mouse, buttons: 2 }));
        element.dispatchEvent(pointerEvent("pointerup", pointer));
        if (pressed) element.dispatchEvent(mouseEvent("mouseup", mouse));
        element.dispatchEvent(mouseEvent("contextmenu", mouse));
        return "Dispatched synthetic contextmenu";
    }

    function simulateClick(element, doubleClick, point, verify = null, avoidFocus = false, guardOption = null) {
        const dispatch = (event) => {
            guardOption?.();
            return element.dispatchEvent(event);
        };
        const { x, y } = point;

        const eventOpts = {
            view: window,
            clientX: x,
            clientY: y,
            button: 0,
            buttons: 0,
        };
        const pointerOpts = { ...eventOpts, pointerId: 1, pointerType: "mouse", isPrimary: true };

        // Real pointer order: pointer family first. Cancelling pointerdown
        // suppresses the compatibility mouse events and the focus change, which
        // is how pointer-driven toggles (Radix, Headless UI) keep a click from
        // re-toggling what pointerdown just opened.
        const press = () => {
            const pressed = dispatch(pointerEvent("pointerdown", { ...pointerOpts, buttons: 1 }));
            if (pressed && dispatch(mouseEvent("mousedown", { ...eventOpts, buttons: 1 })) && !avoidFocus) {
                element.focus();
            }
            dispatch(pointerEvent("pointerup", pointerOpts));
            if (pressed) dispatch(mouseEvent("mouseup", eventOpts));
            dispatch(mouseEvent("click", eventOpts));
        };

        dispatch(pointerEvent("pointerover", pointerOpts));
        dispatch(mouseEvent("mouseover", eventOpts));
        press();

        if (doubleClick) {
            verify?.();
            press();
            dispatch(mouseEvent("dblclick", eventOpts));
        }
    }

    // --- React-Compatible Value Setting -----------------------------

    function setInputValue(el, value, append = false, exact = false) {
        if (el.isContentEditable) {
            setEditableText(el, value, append, exact);
            return;
        }
        if (!insertAsTyped(el, value, append)) setValueAndAnnounce(el, value, append);
        el.dispatchEvent(new Event("change", eventInit("change")));
    }

    function setValueAndAnnounce(el, value, append, data = null) {
        // Use the native setter to bypass React's synthetic event system.
        // React overrides the `value` property on inputs; setting it directly
        // doesn't trigger React's onChange. The native setter does.
        const proto = el instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const nativeSetter = Object.getOwnPropertyDescriptor(proto, "value")?.set;

        const newValue = append ? el.value + value : value;

        if (nativeSetter) {
            nativeSetter.call(el, newValue);
        } else {
            el.value = newValue;
        }

        // Dispatch events that React and other frameworks listen for
        el.dispatchEvent(data === null ? new Event("input", eventInit("input"))
            : new InputEvent("input", eventInit("input", { data, inputType: "insertText" })));
    }

    // The text controls whose value a keyboard edits.
    const TYPED_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

    function acceptsTyping(el) {
        return el.isContentEditable || el.tagName === "TEXTAREA"
            || (el.tagName === "INPUT" && TYPED_INPUT_TYPES.has(el.type));
    }

    // How many of `text`'s characters a text control kept when its maxlength
    // cut the edit short, as it cuts typing short, or null when it took them
    // all. `before` is what it held, and `append` whether the text went after it.
    function keptUnderMaxLength(el, before, text, append) {
        const tag = el.tagName.toLowerCase();
        const typed = tag === "textarea" || (tag === "input" && TYPED_INPUT_TYPES.has(el.type));
        if (!typed || !(el.maxLength >= 0)) return null;
        const asked = (append ? before : "") + text;
        if (asked.length <= el.maxLength || el.value === asked) return null;
        return Math.max(0, Array.from(el.value).length - (append ? Array.from(before).length : 0));
    }

    // Typing reaches a text control as trusted beforeinput and input events.
    // The setter above dispatches an untrusted `input` instead, and a page that
    // ignores untrusted input, or renders the field again from its own model,
    // drops the value. execCommand edits the focused control the way typing
    // does, so it goes first. It acts on whatever holds focus, so it runs only
    // once the field does. Returns whether the page heard the edit: a page
    // that refused or undid it has answered, so the setter runs only when the
    // command never reached it. A page can stop beforeinput before the field's
    // own listener hears it and still let the edit through, so a changed value
    // counts as heard too; the setter would otherwise append the text again.
    function insertAsTyped(el, value, append) {
        const tag = el.tagName.toLowerCase();
        const typed = tag === "textarea" || (tag === "input" && TYPED_INPUT_TYPES.has(el.type));
        if (!typed || el.disabled || el.readOnly || deepActiveElement() !== el) return false;
        const selected = selectForInsert(el, append);
        // Selection can synchronously invoke a page handler. execCommand is
        // document-scoped and would otherwise write to the new focus owner.
        if (deepActiveElement() !== el || el.isConnected === false || el.disabled || el.readOnly) {
            throw toolError("target_changed", "Field changed during selection. No insertion was attempted.", false, "take_snapshot");
        }
        if (!selected) return false;

        const before = el.value;
        let heard = false;
        const hear = () => { heard = true; };
        el.addEventListener("beforeinput", hear, true);
        try {
            if (value === "") document.execCommand("delete", false);
            else document.execCommand("insertText", false, value);
        } finally {
            el.removeEventListener("beforeinput", hear, true);
        }
        return heard || el.value !== before;
    }

    // Selects what the insertion replaces: everything, or nothing at the end
    // for an append. email and number report no selection, so in a field that
    // already holds text there is no telling where an insertion would go.
    function selectForInsert(el, append) {
        if (!append || el.value === "") {
            el.select();
            if (el.value === "") return true;
            return el.selectionStart === 0 && el.selectionEnd === el.value.length;
        }
        try {
            el.setSelectionRange(el.value.length, el.value.length);
            return true;
        } catch (_) {
            return false;
        }
    }

    // Model-backed editors (ProseMirror, Lexical, Slate) apply edits from the
    // inputType/data on beforeinput/input and re-render from their own
    // document, discarding direct DOM mutation. execCommand("insertText")
    // produces those events, so the edit survives; a bare `input` carrying
    // neither field does not.
    function setEditableText(el, value, append, exact) {
        if (append && value === "") return;

        const selection = window.getSelection();
        if (!selection) throw toolError("input_not_applied", "Editor selection is unavailable.", false, "inspect_error");
        const caretInside = selection.rangeCount === 1
            && el.contains(selection.getRangeAt(0).startContainer)
            && el.contains(selection.getRangeAt(0).endContainer);
        if (!append || exact || !caretInside) {
            const range = document.createRange();
            range.selectNodeContents(el);
            if (append) range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
        }

        // A model-backed editor may handle or cancel the command while
        // execCommand returns false. Never replay an observed edit.
        const original = el.textContent;
        let heard = false;
        const hear = () => { heard = true; };
        const canEdit = () => {
            const active = deepActiveElement();
            return el.isConnected !== false && (!active || active === el);
        };
        if (!canEdit()) throw toolError("target_changed", "Editor lost focus before insertion.", false, "take_snapshot");
        el.addEventListener?.("beforeinput", hear, true);
        el.addEventListener?.("input", hear, true);
        try {
            const applied = value === ""
                ? document.execCommand("delete", false)
                : document.execCommand("insertText", false, value);
            if (applied || heard || original !== el.textContent || !canEdit()) return;
        } finally {
            el.removeEventListener?.("beforeinput", hear, true);
            el.removeEventListener?.("input", hear, true);
        }

        const detail = {
            inputType: value === "" ? "deleteContentBackward" : "insertText",
            data: value || null,
        };
        const before = new InputEvent("beforeinput", eventInit("beforeinput", detail));
        if (!el.dispatchEvent(before) || original !== el.textContent || !canEdit()) return;
        // Replacing a rich tree with one text node silently strips markup.
        if (el.childElementCount > 0) return;
        el.textContent = append ? original + value : value;
        el.dispatchEvent(new InputEvent("input", eventInit("input", detail)));
    }

    // --- Type Text ---------------------------------------------------

    // Elements that hold a nested document. When the keyboard is inside one,
    // this document's focus stops at the element.
    const FRAME_HOSTS = new Set(["iframe", "frame", "object", "embed"]);

    function prepareNativeInput(params) {
        const named = Boolean(params.uid || params.selector);
        let el = named ? resolveElement(params) : deepActiveElement();
        // With no field named, typing goes to whatever holds the keyboard, and
        // the background asks each frame in turn which one that is. A frame
        // answers only when the keyboard is on one of its own elements. The top
        // document has focus while any frame in the page does, so without it
        // the keyboard is outside the page, and no frame should be asked.
        if (!named && window === window.top) assertPageFocused("native typing");
        if (!named && el && (FRAME_HOSTS.has(el.tagName.toLowerCase())
            || (window !== window.top && !document.hasFocus()))) {
            throw toolError("focus_elsewhere", "The keyboard is not in this frame", false, "retry");
        }
        // With nothing focused, a document's active element is its body.
        if (!named && el && !el.isContentEditable
            && (el === document.body || el === document.documentElement)) {
            el = null;
        }
        if (!el) {
            throw toolError(
                "target_not_found",
                "No element to type into",
                false,
                "take_snapshot"
            );
        }

        const tag = el.tagName.toLowerCase();
        if (mcp.isSensitiveInput(el)) {
            throw toolError("sensitive_native_target", "Use synthetic input for a sensitive field.", false, "use_synthetic_input");
        }
        const isTextInput = tag === "textarea"
            || (tag === "input" && TYPED_INPUT_TYPES.has(el.type));
        if ((!isTextInput && !el.isContentEditable) || el.disabled || el.readOnly) {
            throw toolError(
                "unsupported_native_target",
                `Native typing requires an editable text control; received <${tag}>`,
                false,
                "use_synthetic_input"
            );
        }

        el.scrollIntoView({ block: "center", inline: "center" });
        el.focus({ preventScroll: true });
        const active = deepActiveElement();
        if (active !== el && !el.contains(active)) {
            throw toolError(
                "native_input_focus_failed",
                `Could not focus <${tag}> for native typing`,
                true,
                "retry"
            );
        }
        // After the check above, which only says which element the page thinks
        // is active: with the address bar focused that stays true.
        assertPageFocused(`native typing into <${tag}>`);
        return `Focused <${tag}> for native typing`;
    }

    // A text-only editing host may contain a single paragraph, sometimes
    // with a placeholder break. Never flatten formatting or replace a widget.
    function plainEditingLeaf(host) {
        if (!host.isContentEditable || host.parentElement?.isContentEditable ||
            !["DIV", "P", "SPAN", "SECTION", "BODY"].includes(host.tagName)) return null;
        const child = host.childNodes.length === 1 ? host.childNodes[0] : null;
        const leaf = child && ["P", "DIV"].includes(child.tagName) ? child : host;
        if (!leaf.isContentEditable || (leaf !== host && (optionDisabledByTree(leaf) || !optionVisible(leaf)))) return null;
        if (leaf.childNodes.length === 1 && leaf.childNodes[0].tagName === "BR") return leaf;
        return Array.from(leaf.childNodes).every(node => node.nodeType === Node.TEXT_NODE) ? leaf : null;
    }

    // Do not retry through another input method after any event. Pages can
    // move focus or replace a control in a synchronous key handler.
    async function typeKeys(params) {
        const { selector, uid, text, actionDeadlineMs: deadline } = params;
        if (!params.perKey || !Number.isFinite(deadline) || typeof text !== "string" || !text.length ||
            text.length > 512 || /[\x00-\x1f\x7f-\x9f]/.test(text) || !!uid === !!selector) {
            throw toolError("invalid_input", "Use a unique text control and 1 to 512 printable UTF-16 units.", false, "fix_input");
        }
        const lookup = () => {
            if (uid) return resolveElement(params);
            const found = mcp.deepQueryAll(selector, 2);
            return found.length === 1 ? found[0] : null;
        };
        const el = lookup();
        const editable = Boolean(el?.isContentEditable);
        const leaf = editable ? plainEditingLeaf(el) : null;
        const read = () => editable ? leaf.textContent : el.value;
        const available = () => el && el.isConnected && acceptsTyping(el) &&
            (editable ? leaf && plainEditingLeaf(el) === leaf : !el.isContentEditable) &&
            !el.readOnly && !optionDisabledByTree(el) && !mcp.isSensitiveInput(el, editable) &&
            document.visibilityState === "visible" && Date.now() < deadline;
        if (!available() || !optionVisible(el) || (editable && read().length > 32768) ||
            (!editable && el.maxLength >= 0 && (params.clearFirst ? 0 : el.value.length) + text.length > el.maxLength)) {
            throw toolError("invalid_input", "Choose one visible writable, non-sensitive text control with enough space.", false, "fix_input");
        }
        let expected = read();
        let count = 0;
        const stop = () => { throw toolError("input_not_applied", "Typing stopped. Inspect the possibly partial edit before continuing.", false, "inspect_error"); };
        const verify = () => {
            if (!available() || !optionVisible(el) || deepActiveElement() !== el || read() !== expected || lookup() !== el) stop();
        };
        const selectText = (append) => {
            const selection = window.getSelection();
            if (!selection) stop();
            const range = document.createRange();
            range.selectNodeContents(leaf);
            if (append) range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
            verify();
        };
        el.focus();
        verify();
        for (const key of text) {
            const opts = { key, code: mcp.keyCode(key) };
            const send = (event) => {
                verify();
                if (!el.dispatchEvent(event)) stop();
                verify();
            };
            try {
                const append = count > 0 || !params.clearFirst;
                if (editable) selectText(append);
                send(keyboardEvent("keydown", opts));
                send(keyboardEvent("keypress", opts));
                send(new InputEvent("beforeinput", eventInit("beforeinput", { inputType: "insertText", data: key })));
                expected = (append ? expected : "") + key;
                if (editable) {
                    // Write only to the bound node. A page handler can move
                    // the document selection during the keyboard events.
                    leaf.textContent = expected;
                    selectText(true);
                    el.dispatchEvent(new InputEvent("input", eventInit("input", { data: key, inputType: "insertText" })));
                } else {
                    setValueAndAnnounce(el, key, append, key);
                }
                count++;
            } finally {
                if (el.isConnected && deepActiveElement() === el) el.dispatchEvent(keyboardEvent("keyup", opts));
            }
            await new Promise((resolve) => setTimeout(resolve, 0));
            verify();
        }
        if (!editable) el.dispatchEvent(new Event("change", eventInit("change")));
        if (typeof window.requestAnimationFrame === "function" &&
            await mcp.nextSample(Math.min(1000, deadline - Date.now()), true) !== "frame") stop();
        await new Promise((resolve) => setTimeout(resolve, 0));
        verify();
        return { characters: count, verified: true, synthetic: true };
    }

    async function typeText(params, ready) {
        const el = ready?.element ?? ((params.uid || params.selector)
            ? resolveElement(params)
            : deepActiveElement());
        if (!el) {
            throw toolError(
                "target_not_found",
                "No element to type into",
                false,
                "take_snapshot"
            );
        }

        if (params.requireHidden) {
            // Neither focus nor document-scoped selection/execCommand is safe
            // for a background edit. Restrict it to one writable form control.
            if (!acceptsTyping(el) || el.isContentEditable || el.readOnly || el.matches(":disabled") ||
                el.closest('[inert], [aria-disabled="true" i], [aria-readonly="true" i]')) {
                throw toolError("invalid_input", "Inactive typing requires a writable input or textarea.", false, "fix_input");
            }
        } else {
            el.focus();
            ready?.verify();
        }

        const readBack = () => (el.isContentEditable ? el.textContent : el.value);
        const before = readBack();

        const exact = Boolean(ready || params.strict || params.submitKey || params.requireHidden);
        // One replacement lets a model-backed editor handle the whole edit.
        // A separate delete can detach the editor before insertion.
        if (params.clearFirst && !exact) {
            setInputValue(el, "", false);
        }

        const text = params.text || "";
        if (params.requireHidden) {
            const expected = (params.clearFirst ? "" : before) + text;
            if (el.maxLength >= 0 && expected.length > el.maxLength) {
                throw toolError("invalid_input", "Inactive edit exceeds the field's maxlength.", false, "fix_input");
            }
            setValueAndAnnounce(el, text, !params.clearFirst);
            el.dispatchEvent(new Event("change", eventInit("change")));
        } else {
            setInputValue(el, text, !params.clearFirst, exact);
        }
        // A page that renders the field again from its own model does so after
        // the event that changed it, so the field is read once that has run.
        await new Promise((resolve) => setTimeout(resolve, 0));

        if (ready) await ready.afterEdit();

        // An editor that re-renders from its own model can discard the edit
        // after reporting nothing; success must mean the content changed.
        // A detached element cannot be re-read meaningfully, and clearFirst
        // with identical text legitimately produces no difference.
        const unchanged = text !== ""
            && el.isConnected !== false
            && readBack() === before
            && !(params.clearFirst && text === before);
        const kept = keptUnderMaxLength(el, before, text, !params.clearFirst);
        if (unchanged && kept === 0 && before.length >= el.maxLength) {
            throw toolError(
                "input_not_applied",
                `<${el.tagName.toLowerCase()}> is full: it takes at most ${el.maxLength} characters. Use clearFirst to replace its text`,
                false,
                "fix_input"
            );
        }
        if (unchanged) {
            throw toolError(
                "input_not_applied",
                `Typing did not change <${el.tagName.toLowerCase()}>; the page discarded or blocked the input`,
                false,
                "use_native_input"
            );
        }

        if (exact) {
            const expected = (params.clearFirst ? "" : String(before ?? "")) + text;
            if (el.isConnected === false || kept !== null || readBack() !== expected) {
                throw toolError("input_not_applied", "The field detached, shortened or changed the requested edit. No submit key was sent. Inspect the field.", false, "inspect_error");
            }
        }

        // Press a key after typing (e.g., Enter, Tab)
        if (params.submitKey) {
            ready?.verify();
            const keyOpts = {
                key: params.submitKey,
                code: params.submitKey,
            };
            // A page that handles the key cancels it, and the browser then does
            // nothing more with it. That includes the submission below.
            let handled = !el.dispatchEvent(keyboardEvent("keydown", keyOpts));
            if (!handled && firesKeypress(params.submitKey, keyOpts)) {
                handled = !el.dispatchEvent(keyboardEvent("keypress", keyOpts));
            }
            el.dispatchEvent(keyboardEvent("keyup", keyOpts));

            if (params.submitKey === "Enter" && !handled) submitImplicitly(el);
        }

        // A count, as native typing reports, and not the text. The caller sent
        // the text, so echoing it adds nothing but a second copy of what may be
        // a password, in a result that is kept and shown to the model.
        // Counted by code point, which is the server's count of characters for
        // most text; a character built from several, such as a flag, counts more.
        // A maxlength that cut the text short is said, as typing would have
        // stopped there too.
        const typed = Array.from(text).length;
        const count = kept === null ? `${typed}` : `${kept} of ${typed}`;
        const limit = kept === null ? "" : `, which takes at most ${el.maxLength}`;
        return `Typed ${count} character(s) into <${el.tagName.toLowerCase()}>${limit}${params.submitKey ? ` then pressed ${params.submitKey}` : ""}`;
    }

    // Enter in a text field submits its form, by the HTML implicit submission
    // rules. A bare `requestSubmit()` is not that: it submitted from a textarea,
    // which takes Enter as a newline, and it skipped the form's default button,
    // so the click handlers and the submitter the page expected never ran.
    //
    // These are the types the spec calls fields that block implicit submission.
    const IMPLICIT_SUBMIT_TYPES = new Set([
        "text", "search", "url", "tel", "email", "password",
        "date", "month", "week", "time", "datetime-local", "number",
    ]);

    function submitImplicitly(field) {
        const form = field.form;
        if (!form || field.tagName.toLowerCase() !== "input" || !IMPLICIT_SUBMIT_TYPES.has(field.type)) return;

        const controls = Array.from(form.elements);
        const isSubmitButton = (control) => {
            const tag = control.tagName.toLowerCase();
            return (tag === "button" && control.type === "submit")
                || (tag === "input" && (control.type === "submit" || control.type === "image"));
        };

        // With a submit button, Enter clicks the first one, and a disabled one
        // means the form does not submit at all.
        const defaultButton = controls.find(isSubmitButton);
        if (defaultButton) {
            if (!defaultButton.disabled) defaultButton.click();
            return;
        }

        // Without one, Enter submits only when it cannot be ambiguous which
        // field it was meant for.
        const typed = controls.filter(
            (control) => control.tagName.toLowerCase() === "input" && IMPLICIT_SUBMIT_TYPES.has(control.type)
        );
        if (typed.length <= 1) form.requestSubmit();
    }

    // --- Form Input --------------------------------------------------

    function formSubmitter(targets, selector, deadline, beforeEdit = false) {
        const refuse = () => { throw toolError("input_not_applied", "Expected unique fields in one form and one enabled submit control. Inspect field state. No submit control was activated.", false, "inspect_error"); };
        if (!Number.isFinite(deadline) || Date.now() >= deadline || document.visibilityState !== "visible") refuse();
        const form = targets[0]?.el?.form;
        if (!form || !form.isConnected || new Set(targets.map(({ el }) => el)).size !== targets.length) refuse();
        for (const { el, selector: field } of targets) {
            const found = mcp.deepQueryAll(field, 2);
            if (!el?.isConnected || el.form !== form || found.length !== 1 || found[0] !== el ||
                !optionVisible(el) || optionDisabledByTree(el) || el.readOnly ||
                !(acceptsTyping(el) || (el.tagName === "SELECT" && !el.multiple))) refuse();
        }
        const submit = (node) => node.form === form && (node.tagName === "BUTTON" || node.tagName === "INPUT") && node.type === "submit";
        const buttons = selector ? mcp.deepQueryAll(selector, 2) : Array.from(form.elements).filter(submit);
        const button = buttons[0];
        if (buttons.length !== 1 || !submit(button) || !optionVisible(button) || (!beforeEdit && optionDisabledByTree(button))) refuse();
        return button;
    }

    async function formInput(params, submit = false) {
        const entries = Object.entries(params.fields || {});
        if (entries.length === 0) {
            throw toolError(
                "invalid_input",
                "form_input requires at least one CSS selector and value",
                false,
                "fix_input"
            );
        }

        // Resolve all selectors before the first edit, including syntax errors.
        const targets = entries.map(([selector, value]) => ({ selector, value, el: deepQueryFirst(selector) }));
        // Frame fallback is safe only before any edits and when no selector matched.
        if (params.strict && targets.every(({ el }) => !el)) {
            throw toolError("target_not_found", "No form field matched in this frame.", true, "take_snapshot");
        }
        if (params.strict && targets.some(({ el }) => !el || el.disabled || el.readOnly)) {
            const fields = targets.map(({ selector, el }) => ({ selector, state: !el ? "missing" : el.disabled || el.readOnly ? "unavailable" : "skipped" }));
            throw Object.assign(toolError("input_not_applied", "A required field is missing or unavailable. No fields were edited.", false, "take_snapshot"), { fields });
        }
        const button = submit && formSubmitter(targets, params.submitSelector, params.actionDeadlineMs, true);
        if (button && (!params.submit || !params.strict)) throw toolError("invalid_input", "Submission requires strict verification.", false, "fix_input");
        const results = [];
        const missing = [];
        const failed = [];
        const filled = [];

        for (const target of targets) {
            const { selector, value } = target;
            const el = params.strict ? target.el : deepQueryFirst(selector);
            if (!el) {
                missing.push(selector);
                results.push(`${selector}: not found`);
                continue;
            }
            // One field that cannot take its value is reported with the others,
            // not thrown: the fields before it are already filled, and an error
            // would hide that.
            try {
                if (el.isConnected === false) throw new Error("Field detached");
                const before = el.isContentEditable ? null : el.value;
                el.focus();
                fillField(el, value);
                filled.push({ selector, el, before, value: String(value), line: results.length });
                results.push(`${selector}: filled`);
            } catch (error) {
                failed.push(selector);
                results.push(`${selector}: ${error.message}`);
            }
        }

        // As in type_text: a field whose page refused a value, or put the old
        // one back on its next render, or that can't hold it (a date in the
        // wrong form), has kept its old value, and a maxlength cuts a value
        // short as it cuts typing short. Each is said on its field's line.
        const refused = [];
        if (params.strict || filled.some(({ before }) => typeof before === "string")) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (params.strict) {
            const fields = targets.map(({ selector, el, value }) => {
                const expected = String(value);
                const actual = el.isContentEditable ? el.textContent : el.value;
                const byLabel = el.tagName.toLowerCase() === "select"
                    && !Array.from(el.options).some((option) => option.value === expected)
                    && el.options[el.selectedIndex]?.textContent?.trim() === expected;
                const state = failed.includes(selector) ? "failed"
                    : el.isConnected === false || deepQueryFirst(selector) !== el ? "detached"
                    : actual === expected || byLabel ? "verified" : "changed";
                return { selector, state };
            });
            if (fields.some(({ state }) => state !== "verified")) {
                const summary = fields.map(({ selector, state }) => selector + ": " + state).join(", ");
                throw Object.assign(toolError("input_not_applied", "Partial edit. Inspect before repeating. " + summary, false, "inspect_error"), { fields });
            }
            if (button) {
                const point = scrollToTarget(button);
                if (button !== formSubmitter(targets, params.submitSelector, params.actionDeadlineMs)) {
                    throw toolError("target_changed", "Submit control changed. Inspect edits before continuing.", false, "inspect_error");
                }
                assertReachable(button, point);
                if (Array.from(button.form.elements).some((control) => control.willValidate && !control.validity.valid)) {
                    throw toolError("input_not_applied", "Form validation failed. No submit control was activated.", false, "inspect_error");
                }
                button.click();
                return { fields, submitDispatched: true };
            }
            return { fields };
        }
        for (const { selector, el, before, value, line } of filled) {
            if (typeof before !== "string" || el.tagName.toLowerCase() === "select" || el.isConnected === false) continue;
            if (el.value === before && value !== before) {
                refused.push(selector);
                results[line] = `${selector}: not applied, the field kept its old value`;
                continue;
            }
            const kept = keptUnderMaxLength(el, before, value, false);
            if (kept !== null) {
                results[line] = `${selector}: filled with ${kept} of ${Array.from(value).length} characters, the field takes at most ${el.maxLength}`;
            }
        }

        // A partial fill still reports per-field results, but filling nothing is a
        // failure rather than a success whose body happens to say "not found".
        if (missing.length + failed.length + refused.length === entries.length) {
            if (failed.length === 0 && refused.length > 0) {
                throw toolError(
                    "input_not_applied",
                    `No form field took its value: ${results.join("; ")}`,
                    false,
                    "use_native_input"
                );
            }
            if (failed.length > 0) {
                throw toolError(
                    "invalid_input",
                    `No form field could be filled: ${results.join("; ")}`,
                    false,
                    "fix_input"
                );
            }
            throw toolError(
                "target_not_found",
                `No form fields matched: ${missing.join(", ")}`,
                false,
                "take_snapshot"
            );
        }

        return results.join("\n");
    }

    // A text control takes the value as typed; a select takes the option it
    // names, by value or else by label. Anything else has nowhere to put it,
    // and the native setters would throw an "Illegal invocation" for it.
    function fillField(el, value) {
        const tag = el.tagName.toLowerCase();
        if (tag === "select") {
            const byValue = Array.from(el.options).some((option) => option.value === String(value));
            chooseOption(el, byValue ? { value } : { label: String(value) });
        } else if (tag === "input" || tag === "textarea" || el.isContentEditable) {
            setInputValue(el, value, false);
        } else {
            throw toolError("invalid_input", `<${tag}> is not a fillable field`, false, "fix_input");
        }
    }

    // --- Select Option -----------------------------------------------

    // Only rendered DOM participates. In particular, a combobox can point
    // to a list mounted in a portal, but an unrelated open list is never a
    // substitute for a missing or ambiguous aria-controls link.
    const normalizedLabel = (value) => value.replace(/\s+/g, " ").trim();
    const optionFailure = (code, message) => toolError(code, message, false, "take_snapshot");

    function optionVisible(el) {
        if (!el?.isConnected || !el.getClientRects().length || mcp.visibilityOf(el) !== "visible") return false;
        for (let p = el.parentElement || el.getRootNode()?.host; p; p = p.parentElement || p.getRootNode()?.host) {
            if (mcp.visibilityOf(p) === "pruned") return false;
        }
        return true;
    }

    function optionDisabledByTree(el) {
        return el.matches(":disabled") || Boolean(el.closest('[inert], [aria-disabled="true" i], [aria-readonly="true" i]'));
    }

    function optionRoot(selector) {
        if (!selector) throw optionFailure("invalid_input", "Use one listbox or expanded combobox selector.");
        const targets = mcp.deepQueryAll(selector, 2);
        if (targets.length !== 1) throw optionFailure("target_not_unique", "Expected exactly one ARIA control.");
        const root = targets[0];
        if (mcp.isSensitiveInput(root) || root.tagName === "SELECT" || !optionVisible(root)) {
            throw optionFailure("invalid_input", "Expected a visible, non-sensitive ARIA control.");
        }
        return root;
    }

    function ariaTarget(selector) {
        const root = optionRoot(selector);
        let list = root;
        if (root.getAttribute("role") === "combobox") {
            const ids = new Set([root.getAttribute("aria-controls"), root.getAttribute("aria-owns")]
                .filter(Boolean).flatMap((v) => v.trim().split(/\s+/)));
            const [id] = ids;
            if (root.getAttribute("aria-expanded") !== "true" || ids.size !== 1 || !id) {
                throw optionFailure("target_not_found", "Open the combobox and identify a single linked listbox.");
            }
            const linked = root.getRootNode().querySelectorAll('[id="' + mcp.escapeCssString(id) + '"]');
            if (linked.length !== 1) throw optionFailure("target_not_unique", "Expected exactly one linked listbox.");
            list = linked[0];
        }
        if (list.getAttribute("role") !== "listbox" || !optionVisible(list)) {
            throw optionFailure("target_not_found", "Expected an open visible ARIA listbox.");
        }
        return { root, list };
    }

    function ariaMenu(selector) {
        const { root, list } = ariaTarget(selector);
        const nodes = list.querySelectorAll('[role="option"]');
        const entries = [];
        let truncated = nodes.length > 200;
        for (let i = 0; i < Math.min(nodes.length, 200); i++) {
            const node = nodes[i];
            if (node.closest('[role="listbox"]') !== list || !optionVisible(node)) continue;
            // Never derive labels from control values, hidden IDs or markup.
            if (node.matches("input,textarea,select,[contenteditable]") ||
                node.querySelector("input,textarea,select,[contenteditable]") || typeof node.innerText !== "string") {
                truncated = true;
                continue;
            }
            // Icon-only React Select rows can name the option directly.
            // Never follow arbitrary ID references into hidden page text.
            const label = normalizedLabel(node.innerText) || normalizedLabel(node.getAttribute("aria-label") ?? "");
            if (label.length > 256) { truncated = true; continue; }
            const state = node.getAttribute("aria-selected");
            entries.push({ node, label, disabled: optionDisabledByTree(root) || optionDisabledByTree(node),
                selected: state === "true" ? true : state === "false" ? false : null });
        }
        return { root, list, entries, truncated, index: ariaIndex(entries), multiple: list.getAttribute("aria-multiselectable") === "true" };
    }

    // ARIA positions identify logical options even when the list recycles
    // the same node for every row. Never treat a sparse window as a complete
    // set, or infer a set size from the last visible label.
    function ariaIndex(entries) {
        const attrs = entries.map(({ node }) => [node.getAttribute("aria-posinset"), node.getAttribute("aria-setsize")]);
        if (!attrs.some(([pos, size]) => pos !== null || size !== null)) return null;
        const parse = (v) => /^[1-9]\d{0,8}$/.test(v) ? Number(v) : null;
        const total = parse(attrs[0][1]);
        const positions = attrs.map(([pos]) => parse(pos));
        const valid = attrs.every(([, size], i) =>
            (total === null ? size === null || size === "-1" : parse(size) === total) &&
            positions[i] !== null && (total === null || positions[i] <= total) &&
            (i === 0 || positions[i] > positions[i - 1]));
        return { total: valid ? total : null, positions: valid ? positions : [], valid };
    }

    const menuBusy = ({ root, list }) =>
        root.getAttribute("aria-busy") === "true" || list.getAttribute("aria-busy") === "true";

    function menuSignature({ list, entries, index, truncated, multiple }) {
        return JSON.stringify([index, truncated, multiple, list.scrollHeight, list.clientHeight,
            entries.map(({ label, selected, disabled }) => [label, selected, disabled])]);
    }

    const incompleteWindow = ({ index, entries }) => index && index.total !== entries.length;

    // Only an opt-in action may move the list. The passive options reader
    // returns exactly the currently rendered window and its declared extent.
    function readAriaOptions(selector) {
        const menu = ariaMenu(selector);
        const { entries, truncated, multiple, index, list } = menu;
        return { source: "rendered", truncated: truncated || !!incompleteWindow(menu) || menuBusy(menu),
            multiple, ...(index ? { total: index.total } : {}),
            items: entries.map(({ node, ...item }, i) => index?.valid ? { ...item, position: index.positions[i] } : item) };
    }

    function optionPoint(list, node) {
        const box = list.getBoundingClientRect();
        const row = node.getBoundingClientRect();
        const left = Math.max(0, row.left, box.left);
        const top = Math.max(0, row.top, box.top);
        const right = Math.min(window.innerWidth, row.left + row.width, box.left + box.width);
        const bottom = Math.min(window.innerHeight, row.top + row.height, box.top + box.height);
        return { x: (left + right) / 2, y: (top + bottom) / 2, visible: right > left && bottom > top };
    }

    async function traverseAriaOptions(params) {
        const { selector, actionDeadlineMs, label } = params;
        if (params.traverse !== true || params.aria !== true || params.value != null ||
            (label != null && (typeof label !== "string" || !normalizedLabel(label) || label.length > 256)) ||
            !Number.isFinite(actionDeadlineMs) || Date.now() >= actionDeadlineMs || document.visibilityState !== "visible") {
            throw optionFailure("invalid_input", "Use a visible ARIA list with traverse=true and an optional exact label.");
        }
        const { root, list, multiple } = ariaMenu(selector);
        if (label != null && multiple) throw optionFailure("invalid_input", "Use a single-choice list for selection.");
        if (list === document.scrollingElement || list === document.body || list === document.documentElement) {
            throw optionFailure("invalid_input", "Use a listbox with its own scroll area.");
        }
        const query = root.tagName === "INPUT" ? root.value : null;
        const deadline = Math.min(actionDeadlineMs, Date.now() + 3500);
        const origin = list.scrollTop;
        let expected = origin;
        let windows = 0;
        let total = null;
        let indexed = false;
        let reason = "";
        let moved = false;
        let restored = false;
        const rows = new Map();

        // A changed query can mean an entirely different filtered collection
        // in the very same DOM list. Do not move it, even during cleanup.
        function current() {
            if (document.visibilityState !== "visible" || list.scrollTop !== expected ||
                (query !== null && root.value !== query)) return false;
            try {
                const live = ariaTarget(selector);
                return live.root === root && live.list === list &&
                    (list.getAttribute("aria-multiselectable") === "true") === multiple;
            } catch { return false; }
        }

        // Wait for the virtualizer after an instant scroll. Require two
        // matching, non-busy samples before using a recycled row.
        async function sample(top) {
            if (Date.now() >= deadline) { reason = "deadline"; return null; }
            if (!current()) { reason = "target_changed"; return null; }
            if (expected !== top) {
                list.scrollTo({ top, behavior: "instant" });
                expected = list.scrollTop;
                moved = true;
                if (Math.abs(expected - top) > 1) { reason = "scroll_blocked"; return null; }
            }
            let last;
            const until = Math.min(deadline, Date.now() + 350);
            do {
                await new Promise((resolve) => setTimeout(resolve, 25));
                if (Date.now() >= deadline) break;
                if (!current()) { reason = "target_changed"; return null; }
                const menu = ariaMenu(selector);
                if (menuBusy(menu) || !menu.entries.length) { last = null; continue; }
                const signature = menuSignature(menu);
                if (last === signature) return menu;
                last = signature;
            } while (Date.now() < until);
            reason = Date.now() >= deadline ? "deadline" : "unsettled";
            return null;
        }

        // When there are no declared positions, use content offsets only to
        // coalesce overlapping observations. This cannot prove completeness
        // and is never sufficient to dispatch a selection.
        function collect(menu) {
            if (menu.index && !menu.index.valid) return "invalid_positions";
            if (rows.size === 0) {
                total = menu.index?.total ?? null;
                indexed = !!menu.index;
            }
            if ((menu.index?.total ?? null) !== total || !!menu.index !== indexed) return "set_changed";
            const box = list.getBoundingClientRect();
            for (const [i, { node, ...item }] of menu.entries.entries()) {
                const position = menu.index?.positions[i];
                const key = position ?? Math.round(expected + node.getBoundingClientRect().top - box.top);
                const old = rows.get(key);
                if (old && (old.item.label !== item.label || old.item.selected !== item.selected ||
                    old.item.disabled !== item.disabled)) return "set_changed";
                if (!old && rows.size >= 200) return "option_limit";
                const visible = optionPoint(list, node).visible;
                if (!old || (visible && !old.visible)) {
                    // Overscan can render an off-screen match before it enters
                    // the viewport. Aim for its center if it never enters.
                    const row = node.getBoundingClientRect();
                    const center = expected + row.top - box.top + (row.height - list.clientHeight) / 2;
                    const top = visible ? expected : Math.max(0, Math.min(center, list.scrollHeight - list.clientHeight));
                    rows.set(key, { item: position ? { ...item, position } : item, top, visible });
                }
            }
            return menu.truncated ? "unsupported_option" : "";
        }

        let selection;
        try {
            let top = 0;
            while (windows < 32) {
                const menu = await sample(top);
                if (!menu) break;
                windows++;
                reason = collect(menu);
                if (reason || rows.size === total) break;
                if (rows.size >= 200) { reason = "option_limit"; break; }
                const next = Math.min(list.scrollHeight - list.clientHeight, expected + Math.max(1, Math.floor(list.clientHeight * 0.8)));
                if (!(next > expected)) {
                    reason = total !== null ? "missing_positions" : indexed ? "unknown_size" : "unindexed";
                    break;
                }
                top = next;
            }
            if (!reason && rows.size !== total) reason = "window_limit";
            if (label != null) {
                if (reason) throw optionFailure("incomplete_options", "Could not verify the full option set (" + reason + "). No option was clicked.");
                const matches = [...rows.values()].filter(({ item }) => item.label === normalizedLabel(label));
                if (!matches.length) throw optionFailure("target_not_found", "No option matches the label.");
                if (matches.length > 1) throw optionFailure("ambiguous_target", "More than one option matches the label.");
                const target = matches[0];
                const menu = await sample(target.top);
                if (!menu || collect(menu) || !menu.index?.positions.includes(target.item.position)) {
                    throw optionFailure("target_changed", "The indexed choice changed before selection.");
                }
                const position = target.item.position;
                const result = await selectAriaOption(params, { root, list, total, position, current });
                selection = { ...result, position };
            }
        } finally {
            if (moved && current()) {
                try {
                    if (expected !== origin) list.scrollTo({ top: origin, behavior: "instant" });
                    restored = list.scrollTop === origin;
                } catch { /* Do not retry or lose evidence of a dispatched click. */ }
            }
        }
        const traversal = { windows, total, restored: !moved || restored };
        return selection ? { ...selection, ...traversal } : {
            source: "rendered", ...traversal, multiple, truncated: !!reason, ...(reason ? { reason } : {}),
            items: [...rows].sort(([a], [b]) => a - b).map(([, row]) => row.item),
        };
    }

    function exactAriaOption(selector, label, traversal = null) {
        const menu = ariaMenu(selector);
        const { root, list, entries, truncated, multiple, index } = menu;
        if (traversal && (traversal.root !== root || traversal.list !== list || index?.total !== traversal.total)) {
            throw optionFailure("target_changed", "The ARIA list changed.");
        }
        if (!traversal && incompleteWindow(menu)) {
            throw optionFailure("incomplete_options", "Only part of this ARIA list is rendered. Use traverse=true.");
        }
        if (multiple || truncated || menuBusy(menu)) {
            throw optionFailure("invalid_input", "Use a complete, loaded single-choice list of up to 200 options.");
        }
        const matches = entries.filter((option) => option.label === label);
        if (!matches.length) throw optionFailure("target_not_found", "No rendered option matches the label.");
        if (matches.length !== 1) throw optionFailure("ambiguous_target", "More than one option matches the label.");
        const [match] = matches;
        if (traversal && index.positions[entries.indexOf(match)] !== traversal.position) {
            throw optionFailure("target_changed", "The option changed positions.");
        }
        if (match.disabled) throw optionFailure("invalid_input", "The matched option is disabled.");
        return { root, list, ...match };
    }

    // Some editable comboboxes clear the query and display the selected
    // label beside the input wrapper. Accept only a changed, visible sibling
    // in the same single-control container, after the menu has closed.
    function displayedChoice(root, label) {
        if (root.tagName !== "INPUT" || root.getAttribute("role") !== "combobox" || !["text", "search"].includes(root.type)) return null;
        if (normalizedLabel(root.value) === label) return "input";
        // React Select renders its non-searchable input directly beside
        // the value. The searchable variant wraps the input one level down.
        const wrapper = root.parentElement;
        for (const branch of [root, wrapper]) {
            const container = branch?.parentElement;
            if (!container || container === document.body || container.children.length !== 2 ||
                container.querySelectorAll('input,textarea,select,[role="combobox"]').length !== 1) continue;
            const display = Array.from(container.children).find((child) => child !== branch);
            const controls = 'input,textarea,select,[contenteditable],[role="listbox"],[role="combobox"],button,a,label';
            if (display && optionVisible(display) && !display.matches(controls) && !display.querySelector(controls) &&
                normalizedLabel(display.innerText ?? "") === label) return "display";
        }
        return null;
    }

    // Opening a menu can itself mutate the page. Use an action even when
    // only listing choices, and never repeat after a missing confirmation.
    async function openAriaOption(params, traverse = false) {
        const { selector, actionDeadlineMs: deadline } = params;
        const root = optionRoot(selector);
        const eligible = () => Date.now() < deadline && document.visibilityState === "visible" && optionRoot(selector) === root &&
            root.getAttribute("role") === "combobox" && !optionDisabledByTree(root);
        if (!params.open || !params.aria || !Number.isFinite(deadline) || !eligible() ||
            !["true", "false"].includes(root.getAttribute("aria-expanded"))) {
            throw optionFailure("invalid_input", "Choose one visible, enabled ARIA combobox.");
        }
        if (root.getAttribute("aria-expanded") === "false") {
            root.focus();
            if (!eligible() || deepActiveElement() !== root) throw optionFailure("target_changed", "Combobox lost focus.");
            if (root.getAttribute("aria-expanded") === "false") {
                const key = { key: "ArrowDown", code: "ArrowDown" };
                root.dispatchEvent(keyboardEvent("keydown", key));
                if (root.isConnected && deepActiveElement() === root) root.dispatchEvent(keyboardEvent("keyup", key));
            }
        }
        // Async comboboxes can retain old results while a portal is
        // mounting or a search is pending. Observe the current query only.
        const query = root.tagName === "INPUT" ? root.value : null;
        const wanted = params.label == null ? null : normalizedLabel(params.label);
        const end = Math.min(deadline, Date.now() + 1000);
        let previous, missing = false;
        do {
            if (!eligible() || (query !== null && root.value !== query)) {
                throw optionFailure("target_changed", "The combobox or its search changed before selection.");
            }
            let menu;
            if (root.getAttribute("aria-expanded") === "true") {
                try { menu = ariaMenu(selector); } catch { /* Portal may still be mounting. */ }
            }
            missing = false;
            if (menu && menu.entries.length && !menuBusy(menu)) {
                // Traversal has its own stability check and can find a
                // choice beyond the initial set of rendered options.
                if (traverse) return traverseAriaOptions(params);
                const signature = menuSignature(menu);
                if (previous?.list === menu.list && previous.signature === signature) {
                    if (wanted === null) return readAriaOptions(selector);
                    if (menu.truncated || incompleteWindow(menu) || menu.entries.some(row => row.label === wanted)) {
                        return selectAriaOption(params);
                    }
                    missing = true;
                }
                previous = { list: menu.list, signature };
            } else previous = null;
            await new Promise((resolve) => setTimeout(resolve, 25));
        } while (Date.now() < end);
        if (missing) throw optionFailure("target_not_found", "No rendered option matches the label.");
        throw optionFailure("outcome_unverified", "No loaded menu was confirmed. Inspect the combobox before continuing.");
    }

    async function selectAriaOption(params, traversal = null) {
        const { selector, actionDeadlineMs: deadline } = params;
        const label = normalizedLabel(params.label ?? "");
        if (!params.aria || !label || label.length > 256 || params.value != null || !Number.isFinite(deadline) ||
            document.visibilityState !== "visible" || Date.now() >= deadline) {
            throw optionFailure("invalid_input", "Use a visible open ARIA control with selector and label.");
        }
        const initial = exactAriaOption(selector, label, traversal);
        if (initial.selected) return { dispatched: false, verifiedBy: "aria-selected" };
        const query = initial.root.tagName === "INPUT" ? initial.root.value : null;
        const point = traversal ? optionPoint(initial.list, initial.node) : scrollToTarget(initial.node);
        const { root, list, node, selected } = exactAriaOption(selector, label, traversal);
        if (initial.root !== root || initial.list !== list || initial.node !== node || selected ||
            (query !== null && root.value !== query)) {
            throw optionFailure("target_changed", "The option changed before dispatch.");
        }
        assertReachable(node, point);
        const before = displayedChoice(root, label);
        if (document.visibilityState !== "visible" || Date.now() >= deadline) {
            throw optionFailure("action_timeout", "No ARIA option was clicked before the deadline.");
        }
        try {
            // Suppress explicit focus on the option. Blurring the input often
            // closes its menu before click on a composite widget.
            // A pointer handler can reuse the same node for another label
            // before the final click. Never dispatch to a recycled row.
            const guardOption = () => {
                if (Date.now() >= deadline || document.visibilityState !== "visible" ||
                    (query !== null && root.value !== query) || (traversal && !traversal.current())) throw new Error("List changed");
                const live = exactAriaOption(selector, label, traversal);
                if (live.root !== root || live.list !== list || live.node !== node) throw new Error("Option changed");
                assertReachable(node, point);
            };
            simulateClick(node, false, point, null, true, guardOption);
            const end = Math.min(Date.now() + 500, deadline);
            do {
                await new Promise((resolve) => setTimeout(resolve, 25));
                if (Date.now() >= deadline || document.visibilityState !== "visible" || optionRoot(selector) !== root) break;
                if (root.getAttribute("aria-busy") === "true") continue;
                if (root !== list && root.getAttribute("aria-expanded") === "false") {
                    const evidence = displayedChoice(root, label);
                    if (!before && evidence) return { dispatched: true, verifiedBy: evidence };
                } else {
                    // The portal may unmount before aria-expanded turns
                    // false. Poll for readback only, never repeat the click.
                    if (!list.isConnected || menuBusy({ root, list })) continue;
                    const current = exactAriaOption(selector, label, traversal);
                    if (current.list === list && current.selected) return { dispatched: true, verifiedBy: "aria-selected" };
                }
            } while (Date.now() < end);
        } catch { /* A replaced control or detached menu cannot confirm a selection. */ }
        throw toolError("outcome_unverified", "An option click may have run. Inspect the control before retrying.", false, "inspect_error");
    }

    function selectOption(params, ready) {
        const el = ready?.element ?? resolveElement(params);
        if (!el) {
            throw toolError(
                "invalid_input",
                "select_option requires uid or selector",
                false,
                "fix_input"
            );
        }
        if (el.tagName.toLowerCase() !== "select") {
            throw toolError(
                "target_not_found",
                `Element is not a <select>: <${el.tagName.toLowerCase()}>`,
                false,
                "take_snapshot"
            );
        }
        if (params.value === undefined && !params.label) {
            throw toolError(
                "invalid_input",
                "select_option requires value or label",
                false,
                "fix_input"
            );
        }

        if (params.requireHidden && (el.matches(":disabled") || el.closest('[inert], [aria-disabled="true" i]'))) {
            throw toolError("invalid_input", "Inactive select target is disabled.", false, "fix_input");
        }
        chooseOption(el, params.value !== undefined ? { value: params.value } : { label: params.label });
        const target = params.uid || params.selector || params.label || "select";
        return `Selected option in ${target}`;
    }

    const optionDisabled = (option) => option.disabled
        || (option.parentElement?.tagName === "OPTGROUP" && option.parentElement.disabled === true);

    function matchingOptions(select, { value, label }) {
        return Array.from(select.options).filter((option) =>
            value !== undefined ? option.value === String(value) : option.textContent.trim() === label);
    }

    function availableOption(select, params) {
        return matchingOptions(select, params).some((option) => !optionDisabled(option));
    }

    // Selects the option itself rather than assigning the select's `value`,
    // which picks the first option carrying that value (the wrong one, where a
    // label is what told them apart) and cannot tell a disabled option from any
    // other. A user cannot choose a disabled option, so neither can this. The
    // events are the ones a real choice fires, in order.
    /**
     * @param {HTMLSelectElement} select
     * @param {{ value?: any, label?: string }} choice
     */
    function chooseOption(select, { value, label }) {
        const byValue = value !== undefined;
        const matches = matchingOptions(select, { value, label });
        if (matches.length === 0) {
            throw toolError(
                "target_not_found",
                byValue ? `No option with value "${value}" in <select>` : `Option with label "${label}" not found`,
                false,
                "take_snapshot"
            );
        }
        const option = matches.find((candidate) => !optionDisabled(candidate));
        if (!option) {
            throw toolError(
                "invalid_input",
                `The option ${byValue ? `with value "${value}"` : `labelled "${label}"`} in <select> is disabled`,
                false,
                "fix_input"
            );
        }

        // A multiple select ends up with just this option, as assigning its
        // value always left it; a single one drops its old choice by itself.
        if (select.multiple) {
            for (const other of select.options) other.selected = other === option;
        } else {
            option.selected = true;
        }
        select.dispatchEvent(new Event("input", eventInit("input")));
        select.dispatchEvent(new Event("change", eventInit("change")));
    }


    Object.assign(mcp, { typeKeys, openAriaOption, traverseAriaOptions, acceptsTyping, availableOption, clickElement, formInput, prepareNativeInput, readAriaOptions, selectAriaOption, selectOption, typeText });
})();
