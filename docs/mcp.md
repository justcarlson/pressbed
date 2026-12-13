# MCP endpoint

Pressbed speaks MCP at `POST /mcp`.
It uses Streamable HTTP in JSON response mode.
Each request holds one JSON-RPC message. Each answer holds one JSON body.
The server sends no events, so `GET /mcp` answers 405.
It speaks protocol revision `2025-06-18` and answers `initialize` with it, whatever revision the client asks for.
That revision has no batches, so a JSON array answers 400.
The Node server and the Cloudflare Worker serve the same endpoint.

## Keys and scopes

Send an API key as a Bearer header. Create one with `pressbed keys create --scope ro|rw NAME`.

| Key | `tools/list` | `tools/call` |
| --- | --- | --- |
| none or bad | HTTP 401 | HTTP 401 |
| `worker` | HTTP 403 | HTTP 403 |
| `ro` | 4 read tools | read tools only. A write tool gets HTTP 403. |
| `rw` | 10 tools | all tools |

The read tools are `pressbed_list`, `pressbed_search`, `pressbed_get` and `pressbed_read_text`.
The write tools are `pressbed_put_doc`, `pressbed_put_file`, `pressbed_tag`, `pressbed_trash`, `pressbed_restore` and `pressbed_reindex`.

Each tool call runs as a normal API request with the same key.
The scope guard, the upload size limits, the rate limits and the Worker write fence all apply.
A refusal from the guard becomes an HTTP 401 or 403 with JSON-RPC code `-32001`.
Other API failures come back as a tool result with `isError` set.

## Reading text

`pressbed_read_text` returns one window of bytes at a time.
Each window starts and ends on a UTF-8 character boundary, and `nextOffset` says where the next one starts.
A window is never empty: a character bigger than `maxBytes` comes back whole.
A file that declares a single-byte charset, such as `windows-1252`, is decoded with it.
A file that declares any other charset gets a tool error.
`pressbed_put_file` takes `text` as UTF-8, so it refuses a `mimeType` that declares another charset. Send `contentBase64` for bytes in that charset.
`pressbed_get` gives `downloadUrl: null` and `files: null` for a disabled draft, because its download and file routes answer 404.
A request body over about 3 MiB gets HTTP 413 on both runtimes. The Worker stops reading it at that point.

## Client setup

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

Keep the key in the environment.

## Provenance

The endpoint passes `X-Pressbed-Agent` through from the client.
It sets `X-Pressbed-Source` to `mcp` when the client sends none.
The server stores both values with the draft.
