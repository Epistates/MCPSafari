# Locating a single target

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| Starting point | How to avoid the wrong target |
| --- | --- |
| A current snapshot | Use the UID with `expectRole` and `expectName`. Refresh the snapshot if the node was removed. |
| Repeated labels | Add a unique `scope` and look up the role and name inside it. |
| A control that re-renders | Use a strict CSS or role locator with `actionTimeout` so the page can settle before dispatch. |

After dispatch, [verify the result](assertions.md) before deciding whether to repeat the action.

## Choose a strict locator

For synthetic `click`, `hover`, `type_text` and `select_option`, set `actionTimeout`, `role` or `scope` to opt into strict target checks. Calls with only an ordinary CSS selector retain their existing behavior. Use exactly one of `uid`, `selector` and `role`. Coordinate targeting, text targeting, `native: true` and `force: true` are incompatible with these checks.

For example, click the Save button in one form.

```json
{"scope":"#billing","role":"button","name":"Save","actionTimeout":4}
```

To replace the contents of a text field inside a known frame, pass these arguments to `type_text`.

```json
{"frameId":4,"selector":"input[name=city]","text":"Austin","clearFirst":true,"actionTimeout":2}
```

- CSS and role locators search one frame, defaulting to the top frame. `scope` must match one CSS ancestor in that frame. Its descendants can include [accessible shadow trees](tools.md#shadow-dom) and assigned slots. A CSS selector still follows CSS rules within each root.
- CSS uniqueness counts hidden matches too. Role matching uses the visible DOM and the same roles and bounded accessible names as `find`. Optional `name` is exact and case-sensitive. This approximation can differ from the macOS accessibility tree.
- A UID names its frame and document. Use `expectOrigin`, `expectRole` and `expectName` with a UID for additional checks. A removed UID fails immediately. A CSS or role target can be replaced before dispatch, which restarts the stability check.
- The timeout is in seconds, greater than zero and at most 15. Role and scope default to three seconds. The locator may scroll the target into view. It waits for two animation frames with the same node, position and size, then dispatches only if the visible center receives the hit test. Structural visibility, inert and disabled state, editability for typing, and enabled option availability for selects are checked too. Hit testing stays inside the selected frame and cannot confirm that an outer document leaves the iframe uncovered.
- An ambiguous match fails with `ambiguous_target`. A hidden document can fail with `page_hidden`. An expired readiness deadline returns `action_timeout` before dispatch. Safari can delay delivering the result while a tab is suspended. Delayed callbacks recheck the deadline before acting.
- There is no automatic replay after dispatch starts. A focus handler, first click of a double click or edit may already have changed the page when a later check fails. Inspect the page before retrying. Visibility and stability checks cannot grant trusted input, user activation or native CSS hover.

## Editing and inspection

`read_page` with `format: "forms"` reports up to 200 controls, including explicit contenteditable hosts. It omits values and editor text. The optional `editor` field is `plaintext` or `rich`. Applicable controls report `maxLength` and `multiple`.

With locator checks, `type_text` verifies the exact expected value after the event handlers and another animation frame, even if `strict` is omitted. It checks focus and target identity again before a requested submit key. For contenteditable hosts it compares `textContent`. A formatting editor may normalize whitespace, render later or store a different model. A failed verification does not roll back changes. The fallback skips canceled edits and avoids replacing an existing rich subtree with a single text node.
