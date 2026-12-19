# Direct controls through macOS Accessibility

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Task | Input path | Effect on focus |
| --- | --- | --- |
| Ordinary page interaction | Synthetic DOM action | Can work in a background tab. |
| Activate a supported control in the selected tab | `native: true` with `axPress: true` | Safari can stay behind another app. |
| Edit a supported field | `native: true` with `axSetValue: true` | Check the current value or [selection](ax-keys.md) first. |
| Deliver physical input | [Native events](tools.md#synthetic-and-native-input) | Requires frontmost Safari and can move the pointer or type into the focused field. |

## Before using Accessibility

Native actions require personal mode and macOS Accessibility access. Check the [shared requirements](#shared-requirements) before dispatch.

Safari can stay behind another application while MCPSafari presses a control or edits plain text in the selected tab. These actions use macOS Accessibility. They make no request to raise Safari, select a tab, change keyboard focus, scroll the page or move the pointer. They send no global events and leave the clipboard alone. Safari and the page may react by transferring focus, navigating, opening a dialog or submitting a form.

Use `snapshot` to check the intended control, address and accessible name. Supply the same profile-qualified tab handle. Prefer a current top-frame UID. The identifiers here are examples.

## Press one control

Use `click` to request one `AXPress` on an HTML button, an input of type button, submit, reset, checkbox or radio, or a same-origin HTTPS link.

Custom widgets can use a focusable `div` or `span` with `tabindex="0"` and an explicit `button`, `checkbox` or `radio` role. Checkbox and radio widgets must expose `aria-checked="true"` or `aria-checked="false"`. Use a standalone control in a visible document. Nested interactive controls and editable regions are excluded. Safari must expose the corresponding Accessibility role.

```json
{ "tabId": "p0t7", "uid": "f0e123", "native": true, "axPress": true }
```

For a selector, replace the UID with a CSS selector of at most 1,024 UTF-16 units. It must match exactly one element in the visible top document. The extension repeats the lookup after checking the tab and rejects a replacement node or changed geometry.

```json
{ "tabId": "p0t7", "selector": "button.save", "native": true, "axPress": true }
```

To identify the control by a point, replace the UID with viewport coordinates in CSS pixels.

```json
{ "tabId": "p0t7", "x": 120, "y": 64, "native": true, "axPress": true }
```

The selected document must be visible. The point identifies a control for semantic activation. It sends no pointer events and cannot click an arbitrary canvas location. The extension checks the same element twice, including its identity, geometry and scroll offsets. Safari's Accessibility hit test must also resolve the requested point to that control after applying page zoom. The first measurement uses whatever occupies the point when the call arrives. Prefer a UID for changing pages.

For links, use an ordinary `<a href>` targeting the current tab. The document must be visible. The extension refuses links with credentials, `download`, `ping`, a different origin, a different browsing target or a resolved address over 4,096 UTF-16 units. Safari must expose the link as `AXLink` with an address matching the resolved destination including the query and fragment. Only the destination digest travels to the host. Some Safari versions may omit the required Accessibility attributes. Page handlers and redirects can still change the final destination. Verify it after the press.

A successful response means Safari accepted the press. Check the resulting page with `wait`, `snapshot` or `read_page` before relying on the effect. For example, after pressing a checkbox, use `wait` with the checkbox's selector and `expectChecked`. Avoid repeating a press that may already have toggled a checkbox.

See [verified key edits](ax-keys.md) for character insertion, deletion, caret movement and selection. For the separate foreground chooser, see [native file selection](assertions.md#experimental-native-file-selection).

## Replace or append plain text

Use `type_text` with `axSetValue` and `clearFirst: true` to replace the entire value of a visible HTTPS text field.

```json
{
  "tabId": "p0t7", "uid": "f0e125", "native": true, "axSetValue": true,
  "clearFirst": true, "axExpectedValue": "Draft", "text": "Ready for review"
}
```

To append to the end of a known value, specify `clearFirst: false`, supply `axExpectedValue` explicitly and omit both selection offsets. This example writes `Draft ready` in one operation, regardless of the caret location. Repeating the request while the field contains `Draft ready` fails the expected value check.

```json
{
  "tabId": "p0t7", "uid": "f0e125", "native": true, "axSetValue": true,
  "clearFirst": false, "axExpectedValue": "Draft", "text": " ready"
}
```

### Insert at a known caret or replace the current selection

With `clearFirst: false`, add both `axSelectionStart` and `axSelectionEnd` to require an exact selection. The start is inclusive and the end is exclusive. Both are zero-based UTF-16 offsets into `axExpectedValue`. The following request replaces a selected 📄 with `ready`, leaving `Draft ready`. The emoji occupies two UTF-16 units.

```json
{
  "tabId": "p0t7", "uid": "f0e125", "native": true, "axSetValue": true,
  "clearFirst": false, "axExpectedValue": "Draft 📄", "text": "ready",
  "axSelectionStart": 6, "axSelectionEnd": 8
}
```

Equal offsets require a collapsed caret and insert text there. To delete a nonempty selection supply an empty `text`. The field must already be active in the document. The DOM and Safari’s `AXSelectedTextRange` must both match. A missing selection or disagreement stops the edit. The host computes the new whole-field value and checks the text after writing. Safari controls the resulting caret position.

### Text checks

- Use a writable, non-sensitive textarea, plain text input or search input without a linked suggestion list. A search input must have role `searchbox` and expose `AXTextField` with subrole `AXSearchField`. The server checks for a settable `AXValue` and refuses fields with an unexpected Accessibility subrole. Passwords, rich editors and other input types are excluded.
- `axExpectedValue` defaults to empty for replacement. It must exactly match both the DOM and Accessibility values before writing. The initial and final strings are each limited to 1,000 UTF-16 units. Line feeds are allowed in textareas. Other control characters and `submitKey` are unsupported. Use `clearFirst: true` and an empty `text` to clear the field.
- The extension checks SHA-256 digests in its isolated content script. The measurement reply omits the field value. Separately requested snapshots and traces can include page data.
- An already matching field receives no write. Otherwise the server attempts a single `AXValue` change. It checks the exact Accessibility value and asks the same document to confirm the resulting text, field identity and geometry. A reload, replacement or layout change may prevent verification.
- Frameworks can ignore a value change, expect keyboard events or overwrite it later. Verify application acceptance and persistence separately. For key combinations and editors that require real keystrokes use [ordinary native input](tools.md#synthetic-and-native-input) with Safari in front.

## Shared requirements

- Personal mode must permit the requested tool. Background-only sessions exclude these actions. The app hosting the server needs macOS Accessibility permission. Both actions use the shared input lock, an unlocked screen and the existing five-second idle-user check.
- Keep the HTTP(S) tab selected in a non-minimized, non-private Safari window. The extension requires known site access and a live listener. It refuses a second tab at the same address in that window. Measurements never request a site grant or install a listener.
- Use an enabled control in the top document's light DOM. It needs a matching role, full viewport containment and an unobstructed center. Prefer a unique nonempty `id` of at most 256 UTF-16 units. Force, context and double clicks are excluded.
- The extension sends geometry, window measurements, title and SHA-256 digests for the address and identifier or label. The server checks the profile and tab, window identity, full address including fragment and page zoom. It refuses ambiguous windows, missing Accessibility data or a slow measurement.
- A Safari-scoped hit test must reach a single matching control under the verified web area. The control must be enabled, belong to the same window, expose a matching `AXDOMIdentifier` for a DOM ID and have matching bounds within two screen points. Some Safari builds and layouts may omit required attributes.

### Controls without IDs

A button such as `<button aria-label="Save draft">…</button>` or a field such as `<input aria-label="Notes">` can also qualify. Use a UID for editing. Presses also accept a selector or point. When the ID is empty or absent, the extension requires a visible document and a unique plain `aria-label` of up to 256 UTF-16 units without surrounding whitespace or an `aria-labelledby` override. It measures twice, checking the isolated element token, label and geometry for stability. The Safari control must expose exactly the same label through `AXDescription` and no conflicting DOM identifier. A duplicate ID still fails even with a unique label. File selection continues to require an ID.

## Failure handling

A failed initial measurement or identity check stops the action. Inspect the tab, take a fresh snapshot and check for intervening changes. An `outcome_unknown` means the effect may have occurred. Inspect the result before any further action. The server never falls back to a pointer click, keystrokes or paste.

DOM and Accessibility checks run in separate processes. Page changes can still race the final operation. Automated tests use simulated Safari and Accessibility data. Verify the target Safari build with a harmless test page before relying on these paths.
