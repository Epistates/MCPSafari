# Edit an active field while Safari is in the background

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

**Choose this path for a precise edit in the already active field.** To replace the entire value, use [direct text entry](native.md#replace-or-append-plain-text). To send a shortcut to the frontmost application, review [physical input](tools.md#synthetic-and-native-input) first.

## Check the field and selection

Use `press_key` with `native: true` and `axSetValue: true` to perform a verified text edit in a selected HTTPS tab. Safari can stay behind another application. This mode uses Accessibility to set text or adjust a selection. No keyboard events are posted. Text changes leave caret placement to Safari. Selection-only changes require exact range verification. Use ordinary foreground native input for a page that requires actual keyboard events.

Start with the [direct Accessibility requirements](native.md#shared-requirements). Both `press_key` and `type_text` must be allowed. The field must already be the active element in the top document. Supply a current UID, the exact non-sensitive field text, and both endpoints of the current selection in UTF-16 units. The end is exclusive. Equal offsets specify a caret.

| Key | Nonempty selection | Caret |
| --- | --- | --- |
| `Backspace` | Delete selection | Delete the preceding grapheme |
| `Delete` | Delete selection | Delete the following grapheme |
| `Space` | Replace selection with one space | Insert one space |
| `Enter` in a textarea | Replace selection with one line break | Insert one line break |
| Single printable ASCII character | Replace selection with that character | Insert that character |
| `ArrowLeft` | Collapse to the lower offset | Move one grapheme toward the beginning |
| `ArrowRight` | Collapse to the higher offset | Move one grapheme toward the end |
| `Home` or `End` | Collapse to the beginning or end of the field | Move to the beginning or end of the field |
| `Shift+ArrowLeft` or `Shift+ArrowRight` | Refused | Select one preceding or following grapheme |
| `Shift+Home` or `Shift+End` | Refused | Select from the caret to the beginning or end of the field |
| `Meta+A` or `Cmd+A` | Select all text in the field | Select all text in the field |

Movement follows logical string order, including in multiline and bidirectional text. Home and End apply to the whole value. Shift selection requires a collapsed caret because the Accessibility range omits the selection direction. From offset 3 in `a🙂b`, `Shift+ArrowLeft` selects the emoji at offsets 1 through 3 (exclusive). These operations set only `AXSelectedTextRange`. They require a writable range, an unchanged value and matching selection readback from Accessibility and the document. Safari may scroll the field to reveal the caret. Use foreground input for visual line navigation or application shortcuts.

Send printable characters literally. For example, `"key":"A"` inserts an uppercase A and `"key":"+"` inserts a plus sign. Use `Space` for a blank and `type_text` for Unicode or longer strings. `Enter` inserts a newline only in a verified textarea. It never requests form submission. A single-line field rejects the edit.

For example, the caret in `a🙂b` immediately after the emoji is at UTF-16 offset 3. This edit leaves `ab`.

```json
{
  "tabId": "p1t4", "uid": "f0e17", "key": "Backspace",
  "native": true, "axSetValue": true,
  "axExpectedValue": "a🙂b",
  "axSelectionStart": 3, "axSelectionEnd": 3
}
```

Only the spellings in the table are supported, with case-insensitive named keys. Deleting past either field boundary leaves the value unchanged. Current and resulting values are limited to 1,000 UTF-16 units. Selection endpoints must lie on grapheme boundaries. Accessibility and the page must agree on the original value and range. The server checks the result through both paths. If verification fails after a write, inspect the actual field before any further edit. Use a fresh baseline and selection for every operation.
