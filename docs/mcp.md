# MCP endpoint

Connect a Streamable HTTP client to `POST /mcp` on either deployment.
Send one JSON-RPC message per request and expect a single JSON response.
Use `initialize` to check the protocol revision and `tools/list` to discover the current tools and input schemas for your key.

## Client setup

Use a client that expands environment variables in headers. Keep the key outside the config file.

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

Start with `pressbed keys create --scope ro reader`.
Use a separate `rw` key for writes. Worker keys cannot use MCP.
Check credentials on HTTP 401 and permissions on 403.
Check `isError` even on HTTP 200.

## Reading text

Pass `nextOffset` from `pressbed_read_text` into the next request.
A complete character can exceed the byte budget.
Use `contentBase64` to preserve bytes in another encoding.
For requests near the 3 MiB body limit, use `pressbed put FILE` instead.

## Provenance

Treat `X-Pressbed-Agent` and `X-Pressbed-Source` as client-supplied labels.
Never use them to grant access.
