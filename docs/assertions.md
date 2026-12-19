# Verifying page changes

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

| What must be true? | Check |
| --- | --- |
| A confirmation appeared or a list changed | Use a `wait` assertion on a unique selector or count the matches. |
| An editor stored the intended text | [Read back the editor model](#replacing-an-editor-model) in personal mode with `javascript_tool` allowed. |
| A menu accepted a choice | [Check the ARIA widget](#open-aria-menus). The React Select adapter also needs personal mode and `javascript_tool`. |
| A form was submitted | [Check the input and submission](#verified-input-and-submission), then verify the resulting page or [response](events.md). |
| A file appeared in the page | [Check file selection](#assisted-file-selection) and the preview before submitting. |

## Assert a DOM change

Use `wait` with a CSS selector, one assertion and an optional timeout in seconds. A successful response includes `structuredContent.wait` with `matched: true` and the assertion name. The extension observes DOM changes and polls for changes to properties such as `value`. It does not click, scroll or focus the element.

```json
{"selector":"#cart .line-item","expectCount":2,"timeout":5}
```

| Argument | What must match |
| --- | --- |
| `expectCount` | Exactly 0–10,000 matches, including hidden elements. Use zero to wait for removal. |
| `expectText` | Visible element's rendered text, case-sensitive with whitespace collapsed and trimmed. |
| `expectValue` | Exact value of an input, textarea or select. For a multiselect this is the first selected value. |
| `expectChecked` | Checked state of a checkbox or radio. An indeterminate state matches neither boolean. |
| `expectVisible` | The element passes visibility checks and has a layout box. This does not test viewport position or occlusion. |
| `expectEnabled` | The element is outside disabled, inert and ARIA-disabled conditions. Read-only fields can still be enabled. |

All except count require exactly one match, even when expecting false. During a render, missing and duplicate targets are retried until the deadline. Assertions search the top document by default and include open shadow roots. Pass `frameId` to check one specific frame. They cannot be combined with `state`. A matching moment can be transient. Confirm the destination before asserting absence during navigation. Text and value checks refuse sensitive inputs and file or hidden inputs. Expected text can be present in client logs, so keep secrets out of assertions.

## Replacing an editor model

Use `type_text` on the editor root. For example, to replace only a known empty model, send

```json
{"selector":"#source .cm-editor","editor":"codemirror6","clearFirst":true,"expectEditorText":"","text":"const count = 2;\n"}
```

Use an unrestricted personal session with `javascript_tool` available. The selector must identify one connected root in the top document, outside shadow trees. The extension looks up a writable instance without creating one. No keyboard or DOM typing fallback runs.

| Editor | Required root and API |
| --- | --- |
| `monaco` | Editor DOM node or container exposed by `monaco.editor.getEditors()`. A model shared by multiple enumerated editors is refused. |
| `codemirror5` | Wrapper carrying its `CodeMirror` instance. |
| `codemirror6` | View root discoverable through `EditorView.findFromDOM` or a root exposing `editorView`. The view must confirm the exact root. |
| `ace` | Container with a bound `env.editor` instance and an existing session. |
| `prosemirror` | Contenteditable root exposing an `editorView` or `editor.view` with the same DOM node. Only unstyled paragraphs without attributes are accepted. Each newline starts a paragraph. |
| `lexical` | Contenteditable root with an exposed `lexicalEditor` or `editor` instance, or a page exposing `Lexical.getNearestEditorFromDOMNode`. The instance must identify that exact root. Supports plain version 1 paragraphs, text and line breaks in the [committed editor state](https://lexical.dev/docs/concepts/editor-state). Each input newline starts a paragraph. |
| `quill` | Contenteditable root bound through `Quill.find` on the enclosing `.ql-container` or a `quill` instance exposed on the root. Only plain text inserts in the [Quill Delta](https://quilljs.com/docs/api#getcontents) are accepted. Exactly one required final newline is excluded from comparisons, preserving user-entered trailing newlines. |

To check the model before another action, use `verifyOnly` and omit `clearFirst` and `expectEditorText`.

```json
{"selector":"#composer","editor":"lexical","verifyOnly":true,"strict":true,"text":"First paragraph\nSecond paragraph"}
```

By default a direct call returns a Boolean `match` even on mismatch. With `strict` enabled, a mismatch fails with `editor_mismatch`. This is the default in `run_steps` and prevents later steps from running on a failed comparison. Use `strict: false` only if the batch can safely continue on a mismatch. The comparison checks the full text, including whitespace. The editor result contains no model text. Additional snapshots or traces can include page content.

For replacement, `expectEditorText` is optional. A mismatch returns `editor_conflict` before writing. A replacement changes the entire model and can affect selection and undo history. A successful result reports `editor`, `changed`, `modelVerified` and `source: "page"`. Rich editors refuse unsupported formatting, embeds and custom nodes to avoid discarding data.

Visible documents with animation frames wait for a render callback and the following task before comparison or replacement, then repeat the check after replacement. Hidden documents may suspend frames, so they use a task boundary. The extension checks root and model identity at each stage. A page can still normalize text, change state later or keep application data separately. These checks cannot confirm persistence. On `outcome_unverified`, inspect the model before retrying. No private React traversal, simulated paste or keyboard fallback runs.

## Page context menus and file paste

Call `click` with `{"selector":"#item","contextClick":true}` to dispatch secondary pointer and mouse events followed by one `contextmenu`. This targets page event handlers. It cannot open Safari's native menu. Omit `doubleClick` and `native`.

Call `drop_file` with `{"selector":"#composer","filePath":"/absolute/path/report.txt","paste":true}` to dispatch a synthetic `paste` with the staged files in `clipboardData`. You can also use a UID or `filePaths`. Selectors must resolve uniquely in the top frame. The target is checked again before delivery. The extension consumes the transfer once without touching the system clipboard. If the browser strips the files, the call fails before dispatch.

Both actions produce untrusted events. A site may ignore them. Check the visible result with a separate assertion, for example `{"selector":"#composer .attachment","expectCount":1}`.

## Open ARIA menus

For native HTML selects, keep using `select_option` with `value` or `label`. For a custom combobox such as React Select, try `select_option` with `{"selector":"#country [role=combobox]","aria":true,"open":true}`. A collapsed combobox receives focus and, if still collapsed, one synthetic ArrowDown. The tool waits up to one second for two matching samples of a populated list. A busy combobox or listbox postpones selection. For an exact label, a populated list from an earlier search can refresh during the wait. Changing the query cancels selection. The checks depend on the widget exposing its loading state and cannot prove that every asynchronous result has arrived. Include `"label":"New Zealand"` to choose directly. Opening can change the page even if verification fails.

For widgets requiring a click, or when inspecting the menu in a separate step, these calls inspect and choose a country.

| Tool | Arguments |
| --- | --- |
| `click` | `{"selector":"#country [role=combobox]","actionTimeout":3}` |
| `read_page` | `{"format":"options","selector":"#country [role=combobox]"}` |
| `select_option` | `{"selector":"#country [role=combobox]","label":"New Zealand","aria":true}` |

The selector must identify one visible listbox or one expanded combobox linked to a single visible listbox using `aria-controls` or `aria-owns`. This can reach a menu mounted elsewhere in the same document tree. Both calls use the top document unless given a `frameId`.

Inspection reports rendered labels, disabled state and `selected` (null when unspecified). An icon-only option can supply a direct `aria-label` when it has no visible text. Inspection reads at most 200 DOM options without scrolling. When a list declares its extent through `aria-posinset` and `aria-setsize`, each item includes its one-based `position` and the result includes `total`. A partial or inconsistent window, busy list, or skipped long or complex label sets `truncated`. Lists without these attributes and filtered menus can expose a subset even when `truncated` is false. Closed lists, framework state and hidden values are outside this interface.

Selection requires a single-choice list and one enabled, unique exact label after collapsing whitespace. Matching is case-sensitive. An already selected option yields `dispatched: false`. Otherwise one synthetic click is followed by a check for `aria-selected` or, after menu closure, a matching change in an editable combobox input or adjacent visible value. The returned `verifiedBy` identifies the evidence. These checks can work with React Select and other controls exposing the corresponding DOM structure. Page state can change again later. A closed menu by itself is insufficient evidence. On `outcome_unverified`, inspect before repeating. ARIA selection needs a visible document and cannot be combined with inactive mode, automatic readiness, navigation settling or event expectations.

### Virtualized menus

Use `select_option` to scan a listbox that renders a moving window of options. This can trigger page scroll handlers and load more choices. Omit `open` if the menu is already visible. Omit `label` to list the choices.

```json
{"selector":"#country [role=combobox]","aria":true,"open":true,"traverse":true}
```

The scan moves the listbox itself, never the page or an outer scroll area. It samples up to 32 overlapping windows, 200 distinct options and 3.5 seconds, subject to the action deadline. The result includes `windows`, `total` and `restored`. The tool attempts to restore the original vertical offset while the same visible list, input query and last requested offset remain in place. It leaves a closed, replaced or independently scrolled list alone. Check `restored` before relying on the previous viewport.

For listing, inspect `truncated` and `reason`. A partial result can indicate a limit, missing positions, unknown size or changed collection. Without declared positions, the tool groups observations by approximate content offset. Such a list is always partial. For selection, add `"label":"New Zealand"`. The tool requires a complete set of consistent positions and a unique label. It revisits the row, checks its identity and availability through the pointer events, then verifies selection. An incomplete scan or duplicate label prevents the click. A verified selection reports its `position`. Page code supplies these attributes, so they cannot guarantee the state of a server-side dataset.

### React Select model access

In a personal session with `javascript_tool` available, call `select_option` with a unique top-document selector for the combobox input or its control. Omit both `value` and `label` to read the supplied options without opening the menu.

```json
{"selector":"#country","reactSelect":true}
```

On an unmodified React Select v5 widget, the adapter looks for one React Fiber binding on the chosen text or search input. It follows up to 32 parent links to find the owning class and verifies both the input and control references. This depends on private React implementation details. An unfamiliar renderer, multiple bindings, a disconnected control or a custom input can prevent discovery. Use the ARIA workflow above if needed.

An explicit component ref takes precedence over automatic discovery. Applications you control can publish one on the input or control to avoid relying on Fiber. For example, this fixture supplies two options and publishes a binding after mount.

```jsx
<Select
  inputId="country"
  options={[{ label: "Canada", value: "CA" }, { label: "Japan", value: "JP" }]}
  ref={instance => {
    if (instance?.inputRef) instance.inputRef.reactSelect = instance
  }}
/>
```

Rows contain `label`, `value`, `disabled` and `selected`. A single group level is flattened. Finite numeric values appear as strings. A React ref object with a `current` instance also works. A control selector can resolve a binding on its sole combobox when the instance identifies that control and input. The adapter waits up to one second while the component reports loading. A changed query, remount or multiple-selection component prevents dispatch. Limits are 500 options, 256 UTF-16 units per field and 32,768 units across all labels and values. An asynchronously loaded component may know only a subset of the site's choices.

Add one exact `value` or case-sensitive `label` to choose an enabled option. For example, to select Canada, send

```json
{"selector":"#country","reactSelect":true,"value":"CA"}
```

Ambiguous labels and repeated target values prevent dispatch. The extension skips an already selected item. It calls `selectOption` at most once and checks `getValue()` on the same instance after a render opportunity. A controlled parent has up to 500 ms after that checkpoint to commit while the previous choice remains unchanged. If the component remounts or rejects the change, inspect before repeating. Treat results as page evidence. They cannot prove a server commit.

### Stock widget check

Run from the repository root with Bun and Node 24. The dependencies live in a temporary directory. This test uses an unmodified single-select without an application-provided ref.

```sh
widget=$(mktemp -d)
printf '%s\n' '{"private":true}' > "$widget/package.json"
(cd "$widget" && bun add --ignore-scripts react@19.2.3 react-dom@19.2.3 react-select@5.10.2 jsdom@26.1.0)
node .github/scripts/check_react_select.mjs "$widget"
NODE_ENV=production node .github/scripts/check_react_select.mjs "$widget"
```

The test uses the adapter from the extension in jsdom. Run live Safari checks before relying on a different renderer or version.

## Verified input and submission

* `type_text` with `{"selector":"#query","text":"map","perKey":true}` dispatches synthetic keyboard and input events one Unicode code point at a time. Use a unique visible, writable, non-sensitive input, textarea or text-only contenteditable and up to 512 printable UTF-16 units. For nested frames, use `find` with `unique:true` first, then pass the returned UID instead of a selector. Alternatively provide a selector and `frameId`.
* Text appends unless `clearFirst` is true. Contenteditable targets can contain plain text, a placeholder break or one plain paragraph or div. Existing editor text is limited to 32,768 UTF-16 units. The extension checks focus, content and target identity between events and verifies the final result after a render opportunity. Cancellation, a focus change or an unexpected value can leave a partial edit. Inspect before continuing. This mode does not emulate IME composition, edit formatted text or accept submit keys.
* `form_input` with `{"fields":{"#name":"Ada"},"submit":true}` accepts visible text controls and single selects. It verifies the fields together in the same form before activating its single submit button. Supply `submitSelector` for a specific button when several exist. This requires access to `click`. A failed check may leave field edits. The browser or site can prevent submission, so verify the resulting state separately.
* `upload_file` with `verifyPreview: true` watches up to 512 candidate elements in the target frame for two seconds. It expects one distinct new visible blob or data source per file. It checks loaded HTML images and video frames. SVG images and single inline background URLs provide source evidence only. Unrelated gallery changes can produce false matches. Prefer a specific `previewSelector` when available. It takes precedence over automatic detection.
* `upload_file` with `{"selector":"#photo","filePath":"/absolute/path/photo.png","previewSelector":"#preview img"}` requires a changed, loaded, visible blob or data image within two seconds of file delivery. This verifies the preview only. It cannot confirm image identity or a server-side upload. A missing preview can mean the file was already delivered. Inspect before repeating.

## Drag points

For a synthetic `drag`, specify `fromX` and `fromY`, `toX` and `toY`, or both pairs in top-frame viewport CSS pixels. For example, `{"fromSelector":"#tile","toX":246,"toY":128}` drags from the tile to that point. A point fixes the viewport for both ends, disabling automatic scrolling. Both ends must be reachable. Omit `native` and `force` and verify the application's final state.

## Assisted file selection

Use this standalone mode when a site requires a trusted file selection. Tell the user the exact input and files before starting the call. Ask them to click the visible, empty top-frame input once and choose the named files in order while the call is waiting.

```json
{"tabId":"p0t7","selector":"#document","filePath":"/absolute/path/report.txt","userPicker":true}
```

The extension waits up to 45 seconds after staging. It observes the trusted click and selection, checks the target again and compares the names, sizes and bytes in order. A successful result includes `pickerVerified: true`. **The page can receive the files before verification finishes.** A mismatch cannot undo an upload. Cancellation, tab changes or missed events require inspection before another attempt. The observer never clicks, dismisses the chooser or retries. Use a separate call from preview verification and batches.

## Experimental native file selection

For a trusted HTTPS site requiring a real file chooser, use one standalone `upload_file` call in personal mode. Safari must already be in front on the intended tab. Use a disposable file and test profile first. This path needs the same Accessibility permission and idle session as native input. The launch policy must allow `click`, `press_key` and `upload_file`. Limit uploads with `MCP_SAFARI_UPLOAD_ROOT`.

```json
{"tabId":"p0t7","selector":"#report","filePath":"/Users/tester/Fixtures/report.txt","nativePicker":true}
```

Use one absolute canonical path to a regular file. Keep the file and its containing directories stable. Select a visible, enabled, empty top-frame file input with a unique DOM ID. A current top-frame UID can replace the selector. Omit `filePaths`, MIME overrides, preview options, `userPicker`, trace and snapshot options.

The extension binds a trusted click observer to that input. The server requests an Accessibility press and checks for a new sheet in the matching Safari window. It sends the Go to Folder shortcut to Safari, sets the path via Accessibility and checks the selected file URL against the staged file. The extension checks the input again before approval and compares the selected bytes after the page receives the file. A successful result reports `pickerVerified: true` and `files: 1`. This only establishes file selection.

**A failed call can leave the sheet open or follow a completed upload.** Inspect the page, dialog and server receipt before deciding what to do. The implementation never falls back to synthetic delivery or tries a second press after an uncertain result. A change between the final file check and the operating system opening the file can still reach the page. Post-selection verification cannot undo that exposure.

The chooser must expose a nested navigation sheet and a recognized pair of default button titles. Examples include `Open` / `Go`, `Choose` / `Go`, `Upload` / `Go`, `Ouvrir` / `Aller`, `Abrir` / `Ir` and `開く` / `移動`. The [title list](../MCPServer/Sources/mcp-safari/NativeFilePicker.swift) is exact. It does not guarantee support for a particular macOS version or language. The server rechecks the focused path field, nested sheet and buttons before entering the path and pressing Go. If Go is disabled while macOS resolves the path, the server waits briefly and repeats those checks without entering the path again.

The chooser must expose a single selected file URL through Accessibility selected rows, children or cells. In list view, a direct cell of the selected row can supply the URL. The server checks up to 32 children per row and rejects larger rows. All reported URLs from one control must agree. A different selected file or a failed Accessibility read stops approval. Multiple files, conflicting URLs, missing evidence and disabled approval buttons stop the operation. Safari and macOS versions can expose different roles or hide selection evidence. Live compatibility remains unverified. If the application needs an unsupported dialog, use the [assisted picker](#assisted-file-selection) for a fresh operation after ruling out prior delivery.
