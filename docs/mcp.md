# MCP endpoint

Node and Cloudflare accept Streamable HTTP at `POST /mcp`.
Send one JSON-RPC message per request. Notifications get an empty 202.
Negotiate `2025-11-25` (default) or `2025-06-18` with `initialize`.
Send the selected `MCP-Protocol-Version` on later requests.

## Client setup

Use environment expansion.

```json
{
  "mcpServers": {
    "pressbed": {
      "type": "http",
      "url": "https://pressbed.example.com/mcp",
      "headers": { "Authorization": "Bearer ${PRESSBED_API_KEY}" }
    }
  }
}
```

## Keys and scopes

Use `pressbed keys create --scope ro reader` or `rw` for writes.
Worker keys cannot use MCP. Turn tokens allow 13 non-prompt tools on one draft.

401 indicates invalid credentials, 403 insufficient permissions.
Follow `WWW-Authenticate` → `resource_metadata` for issuer discovery.
GET or HEAD `/.well-known/oauth-protected-resource` or its `/mcp` suffix without a key.

For [personal workspaces](auth-oidc.md#personal-workspaces-on-node), sign in after consent.
Use confidential authorization code with PKCE S256. Request only the HTTPS `mcp_resource` audience and `pressbed:read`, adding `pressbed:write` for writes.
Each call checks the same client's bearer by RFC 7662 (`client_secret_basic`), subject, times and grant.
Privileged accounts cannot delegate. Revoke the token or withdraw consent to stop access.

## Tool discovery

`tools/list` returns schemas and hints for 40 write-key tools or 15 read-key tools.
Use camelCase inputs. Check `isError` even on 200, then read `structuredContent` or JSON text.

| Task | Tools |
| --- | --- |
| Find drafts | `list_drafts`, `search_drafts`, `get_draft`, `read_text` |
| Change drafts | `upsert_draft`, `publish_ui`, `upload_file`, `tag_draft`, `move_draft_to_trash`, `restore_draft`, `refresh_draft_index` |
| Manage artifacts | `create_artifact`, `list_artifacts`, `get_artifact`, `update_artifact`, `delete_artifact` |
| Manage versions | `list_versions`, `commit_version`, `read_file`, `create_checkpoint` |
| Edit documents | `get_document`, `list_documents`, `upsert_document`, `patch_document`, `delete_document` |
| Discuss work | `list_comments`, `create_comment`, `reply_comment`, `set_comment_resolved`, `send_comment_to_agent`, `delete_comment` |
| Talk to agents | `list_chats`, `get_chat`, `create_chat`, `reply_chat`, `restart_chat_turn` |
| Reuse prompts | `list_prompts`, `get_prompt`, `upsert_prompt`, `patch_prompt` |

The 36 [v0.14.0 aliases](../scripts/mcp/aliases.toml) work in `tools/call` only.
They will stay for at least 30 days and one release.
Refresh cached tool lists when you upgrade. CLI commands and HTTP routes keep their names.

## Prompt templates

Call `upsert_prompt` with a template and a short description of its use.

```json
{
  "title": "Review a change",
  "whenToUse": "Before requesting a review",
  "body": "Review {{change}} for {{risk}}.",
  "variables": [
    { "name": "change", "description": "Change summary", "required": true },
    { "name": "risk", "default": "data loss" }
  ],
  "tags": ["review"]
}
```

The prompt starts private with status `active`. Other states are `draft`, `promoted` and `archived`.
Use `list_prompts` with `query` to search titles, tags, usage text and templates.
Only the owner can search or change tags.
Use `get_prompt` with `draftId` to read a template, its variables and its revision.

Send `draftId` to replace that template. Use `patch_prompt` to change selected fields such as `outcomeNotes`.
Send the last `rev` as `ifMatch` to reject stale writes.
Each save creates a checkpoint. Use `list_versions` and `commit_version` with `from` and `restoreDocs` to recover earlier text.
The shared document at path `prompt` stores `whenToUse` as `when_to_use` and `outcomeNotes` as `outcome_notes`.
Use `delete_artifact` with the prompt ID as `ref` to delete it and its versions.

Native clients call `prompts/list` and pass each `nextCursor` back as `cursor`.
Call `prompts/get` with the returned `name` and an `arguments` object of strings.
The server applies defaults and returns one user message. Supply values for undefined placeholders.

## Reading text

Pass `nextOffset` from `read_text` into the next request as `offset`.
A complete character can exceed the byte budget.
Use `contentBase64` to preserve bytes in another encoding.
For requests near the 3 MiB body limit, use `pressbed put FILE` instead.

## Provenance

Treat `X-Pressbed-Agent` and `X-Pressbed-Source` as client-supplied labels.
Never use them to grant access.

## Contract checks

Run `pnpm run check:mcp` to check the group, native tool list and compatibility with v0.14.0 offline.
Set `MCP_GATEWAY_CHECK_BIN` to the checker executable or its Node bundle.
Otherwise the check looks in `~/.local/bin`, the local gateway source build and `PATH`, in that order.
CI builds the pinned checker once and verifies the cached file before each run.
