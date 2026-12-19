# One MCP connection, two Safari sessions

[Documentation](README.md) · [Tool reference](tools.md) · [Launch policies](deployment.md#launch-policies)

Use the extension for an existing sign-in. Enable the experimental Apple session when you also need a separate developer window. MCPSafari starts `/usr/bin/safaridriver --mcp` on demand and discovers the installed driver’s tools. Availability depends on the local driver and Safari settings.

Use personal mode with the full or compact catalog. Leave background-only mode, origin restrictions, `MCP_SAFARI_TOOLS` and file roots unset. The Apple allowlist below limits only the developer session.

## Configuration

Use a matching CLI and app. For a client supporting MCP stdio and environment settings, a limited developer catalog looks like this.

```json
{
  "mcpServers": {
    "safari": {
      "command": "/Applications/MCPSafari.app/Contents/Helpers/mcp-safari",
      "env": {
        "MCP_SAFARI_APPLE": "1",
        "MCP_SAFARI_APPLE_TOOLS": "list_tabs,create_tab,close_tab,page_info,get_page_content,set_viewport_size,set_emulated_media"
      }
    }
  }
}
```

The optional Apple list uses original tool names. Omitting it exposes all compatible tools in the installed catalog. Review each discovered schema for operations that could execute JavaScript, expose content or change developer session state. Original content, schemas and structured output pass directly to the client. Extension URL redaction, leases and file restrictions do not apply to Apple tools.

## Choose the target before acting

| Task | Tools | Scope |
| --- | --- | --- |
| Inspect a signed-in account | `tabs_context`, `snapshot`, `find`, `click` | Extension tabs like `p0t5` |
| Compare viewport sizes on a test site | `apple_list_tabs`, `apple_create_tab`, `apple_set_viewport_size`, `apple_get_page_content` | Developer window and Apple tab handles |
| Diagnose a request on a test site | `apple_list_network_requests` and `apple_get_network_request` when enabled | Developer session traffic |

Use `tools/list` to discover the installed tools and arguments. Each Apple name has an `apple_` prefix, including `apple_browser_dialogs` when available. Keep references and request IDs in their original sessions. Apple tools cannot be extension batch steps. They can open windows or change focus.

The host does not copy logins, storage or tab state between sessions. It never repeats a failed operation on the other backend. Explicitly open a public or synthetic fixture for a cross-session comparison. Keep private URLs and signed-in data in their original session.

## Discovery and recovery

The first catalog request starts one driver process. Discovery has a four-second budget. `status` reports `structuredContent.apple` with state and tool count. The initial state can be `idle` before discovery. A ready session advertises the discovered tools. With Apple mode enabled, the host advertises `tools.listChanged` and sends `notifications/tools/list_changed` when it withdraws an advertised catalog. Request `tools/list` again to refresh a local cache. Direct calls to a retired session fail. Extension tools remain available.

The driver transport processes one newline-delimited message at a time, up to 16 MiB in each direction. Oversized requests fail before dispatch. An oversized reply can follow an action that already ran. The host limits discovery to 16 pages, 256 driver tools, 4 KiB per cursor and 2 MiB of serialized tool definitions after filtering.

The optional `reason` field helps diagnose an unavailable session without forwarding private driver logs.

| Reason | What to check |
| --- | --- |
| `launch_failed`, `driver_exited` | Check Safari version and remote automation settings. A natural driver exit can include a numeric `exitCode`. |
| `discovery_failed`, `invalid_catalog` | The MCP handshake or catalog was unusable. Check the installed driver version. |
| `no_matching_tools` | Check the original names in `MCP_SAFARI_APPLE_TOOLS`. |
| `driver_message_too_large` | A reply exceeded the message limit. Inspect the result before attempting a smaller operation in a fresh session. |
| `catalog_changed` | The driver announced a tool change. Restart the host to discover and review the new schemas. |
| `timeout`, `cancelled`, `call_failed` | A deadline expired, the request was cancelled or the call failed. Inspect any action that may have reached Safari. |

A lost reply, cancellation during an Apple call or a 60-second call timeout retires the session. The host closes the child pipes and requests termination. If the driver is still running after a short grace period, the host requests forced termination. Inspect the result before repeating any mutation. Extension receipts cannot reconcile Apple actions. Restart the host to start a new session.

Offline tests exercise a synthetic MCP child.
