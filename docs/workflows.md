# Safari workflows for agents

[Documentation](README.md) · [Setup](setup.md) · [Tool reference](tools.md)

Each example gives you a goal, a launch policy and a way to check the result. JSON blocks contain the arguments for the named tool. Substitute your own URLs, selectors and tab handles. A handle like `p0t5` only has meaning in the server run that returned it.

## Read a page and clean up

**Use the owned-tab setup from the [quick start](../README.md#quick-start).** This example needs only the core catalog and the origin `https://example.com`.

> Open example.com, return the main heading and the links on the page, then close your tab. Leave my other tabs alone.

Send these arguments to `run_steps`.

```json
{
  "steps": [
    {"tool": "tabs_create", "arguments": {"url": "https://example.com/"}},
    {"tool": "find", "tabFrom": 0, "arguments": {"selector": "h1"}},
    {"tool": "read_page", "tabFrom": 0, "arguments": {"format": "links"}},
    {"tool": "close_tab", "tabFrom": 0}
  ]
}
```

`tabFrom: 0` binds the later steps to the tab opened by the first step. Check `structuredContent.completedSteps` and the per-step results. The server validates the plan before running it. Execution stops on failure, so a later cleanup step can be skipped. If that happens, inspect the first result and close just the tab created by this run.

[Batch rules and failure handling](tools.md#bounded-action-batches)

## Verify a save without clicking twice

**Use a test account on a site you control.** Choose the full catalog with one allowed origin in owned mode. The response check needs `read_network`, which the core catalog omits.

> Save the billing form once. Confirm the orders endpoint returned 201 and the page says “Saved”. If either check fails, report the evidence you have and stop.

First call `click` with a unique role and name inside the billing form. The response expectation starts monitoring as part of the action.

```json
{
  "tabId": "p0t5",
  "scope": "#billing",
  "role": "button",
  "name": "Save",
  "actionTimeout": 4,
  "expectResponsePattern": "/api/orders",
  "expectResponseStatus": 201,
  "expectTimeout": 8
}
```

Check `structuredContent.observation.verified` and the matching response. Then call `wait` to verify what the person using the page sees.

```json
{"tabId": "p0t5", "selector": "#billing .notice", "expectText": "Saved", "timeout": 5}
```

A matching response can come from another request on the page. The visible confirmation supplies a second check. If the operation returns `outcome_unknown` or `outcome_unverified`, inspect the current page and any available receipt before deciding whether another action is appropriate.

[Strict locators](locators.md) · [Response checkpoints](events.md) · [Failure codes](tools.md#failures)

## Review a signed-in page in the background

**Choose Background reader in [Profiles](profiles.md)** and allow the exact site origin. Make sure the extension is enabled in the Safari profile containing that tab.

> Read the outstanding items in the open dashboard. Return the table rows and flag truncated results. Don’t change the page or bring Safari forward.

1. Check `status` for connected profiles. Use `tabs_context` to locate the handle. Managed listings can omit titles and URLs. If the target is ambiguous, ask the user which tab to use.
2. Call `read_page` with the handle and `format: "tables"`. Check the returned items, row metadata and truncation flag.
3. If the listener is missing, check website access in Safari and reload the tab. A background reader cannot trigger a permission probe.

[Page reports](inspection.md) · [Background restrictions](deployment.md#background-only-reads)

## Reproduce a layout problem

**Use personal mode and a dedicated window.** The resize affects every tab in the window. The screenshot can temporarily show the target tab.

> Measure the pricing page at a phone-sized viewport. Report the actual width, save a PNG and restore the original window size.

1. Call `resize_window` with the tab handle and `device: "phone"`. Record the result and restore information.
2. Call `read_page` with `format: "viewport"` to check the dimensions Safari delivered. Use `format: "style"` and a unique selector to inspect the affected element.
3. Use `screenshot` with a fresh absolute `filePath`. Set `fullPage: true` only when the whole document matters.
4. Follow the [restore procedure](viewport.md#restore-a-size) even if the capture failed.

A smaller desktop viewport helps isolate layout issues. Device hardware, touch handling and mobile browser chrome still need separate testing.

[Capture limits](full-page.md#limits-and-failure-handling) · [Developer session](apple-session.md)
