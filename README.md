# seech-mcp

A minimal local `stdio` to Streamable HTTP bridge for the hosted Seech MCP server at `https://useseech.com/mcp`.

- One small Node.js process, one runtime dependency (`@modelcontextprotocol/sdk`).
- Speaks MCP over `stdin`/`stdout` to Cline, Claude Desktop, Cursor, Codex, or any other stdio MCP client.
- Forwards `initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/templates/list`, `resources/read`, and `logging/setLevel` to Seech over Streamable HTTP. Upstream server notifications are relayed to the stdio client, and local request cancellations are forwarded upstream.
- Starts without a token so catalog inspectors such as Glama and Docker smoke checks can read the real tool and resource discovery surface.
- Contains no Seech server code, database code, Discord code, Notion code, or bundled secrets.

## Glama listing

Browse the server's tools and quality score on [Glama](https://glama.ai/mcp/servers/useseech/seech-mcp), or test it online with [MCP Inspector](https://glama.ai/mcp/inspector).

## Quick start

Generate a read-only token with `/mcp connect` in your Seech workspace at [useseech.com](https://useseech.com/), then add the bridge to your MCP client.

### Cline, Claude Desktop, Cursor (npx)

```json
{
  "mcpServers": {
    "seech": {
      "command": "npx",
      "args": ["-y", "seech-mcp"],
      "env": {
        "SEECH_MCP_TOKEN": "your-read-only-token"
      }
    }
  }
}
```

### Cline, Claude Desktop, Cursor (Docker)

Build the image locally, then reference it from the client:

```bash
docker build -t seech-mcp https://github.com/useseech/seech-mcp.git
```

```json
{
  "mcpServers": {
    "seech": {
      "command": "docker",
      "args": [
        "run",
        "--rm",
        "-i",
        "-e",
        "SEECH_MCP_TOKEN",
        "seech-mcp"
      ],
      "env": {
        "SEECH_MCP_TOKEN": "your-read-only-token"
      }
    }
  }
}
```

The container runs as the non-root `node` user, uses no writable paths, and answers `initialize` + `tools/list` without any environment variables.

### Command line

```bash
export SEECH_MCP_TOKEN="your-read-only-token"
npx -y seech-mcp

docker build -t seech-mcp .
docker run --rm -i -e SEECH_MCP_TOKEN seech-mcp
```

## Behavior

### With `SEECH_MCP_TOKEN`

The bridge performs the upstream MCP `initialize` handshake over Streamable HTTP, sends `Authorization: Bearer <token>`, and exposes the upstream server info, instructions, capabilities, tools, tool results, resources, resource templates, and resource contents unchanged. Remote JSON-RPC errors are returned with their error code, scrubbed message, and scrubbed JSON error data.

### Without `SEECH_MCP_TOKEN` (discovery-only mode)

This mode exists for Glama inspection, Docker checks, and safe local discovery. The process does not exit and does not contact the network.

| Request | Response without a token |
| --- | --- |
| `initialize` | Real Seech server info (`seech` `0.1.0`), capabilities, and instructions |
| `tools/list` | All 8 read-only Seech tools with title, description, input schema, and all 5 annotations on every tool |
| `resources/list` | `seech://decisions/index` |
| `resources/templates/list` | `seech://decisions/{code}` |
| `tools/call` | Tool result with `isError: true` and the message below |
| `resources/read` | JSON-RPC error `-32602` with the message below |

The exact message is:

```text
SEECH_MCP_TOKEN is required. Generate a read-only token via /mcp connect in your Seech workspace (https://useseech.com/).
```

`resources/list` and `resources/templates/list` mirror the real Seech server: one concrete resource and one resource template. The two resource surfaces together are `seech://decisions/index` and `seech://decisions/{code}`.

## Seech tools

| Tool | Title |
| --- | --- |
| `search_knowledge` | Search documents, decisions and rules |
| `get_knowledge_item` | Read one source document |
| `list_decisions` | Browse the decision registry |
| `search_decisions` | Search team decisions |
| `get_decision` | Read one team decision |
| `get_rule` | Read one confirmed rule |
| `get_current_state` | Read current organization state |
| `get_recent_changes` | List recent organization changes |

Every tool is annotated with:

```json
{
  "title": "<tool title>",
  "readOnlyHint": true,
  "idempotentHint": true,
  "destructiveHint": false,
  "openWorldHint": false
}
```

The wire metadata in `src/metadata.ts` is a snapshot of Seech's `internal/modules/mcpserver/server.go` and `registry_views.go`. `test/fixtures/seech-wire.json` is captured from that Go server, and the test suite compares the discovery-only responses against it field for field.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `SEECH_MCP_TOKEN` | No (required for tool calls and resource reads) | unset | Read-only Seech agent token sent as `Authorization: Bearer <token>`. Unset, empty, or whitespace-only selects discovery-only mode. |
| `SEECH_MCP_ENDPOINT` | No | `https://useseech.com/mcp` | Upstream Streamable HTTP endpoint. Must be `https`. Plain `http` is accepted only for `localhost`, `127.0.0.1`, and `[::1]`. Embedded URL credentials are rejected. |
| `SEECH_MCP_TIMEOUT_MS` | No | `30000` | Per-request timeout in milliseconds for connect, headers, and the full response body or SSE stream. Range: `1` to `600000`. |

### CLI flags

```text
seech-mcp             start the stdio bridge
seech-mcp --help      print help
seech-mcp --version   print the package version
```

Passing `--token` is intentionally rejected with exit code `2`. Command-line arguments are visible to other local processes, so tokens are accepted only through `SEECH_MCP_TOKEN`.

## Security and stdio hygiene

- **Token handling:** the token is read only from `SEECH_MCP_TOKEN` and must be a valid RFC 6750 Bearer token (letters, digits, `- . _ ~ + / =` only). It is sent only as the upstream `Authorization: Bearer` header and never logged or echoed. Error messages and protocol diagnostics are scrubbed of the token, including literal, case-changed, JSON-escaped slash, URL/form percent-encoded, and double-encoded reflections, before reaching stderr or JSON-RPC responses.
- **Error bounds:** upstream error text is capped at 1000 characters and converted to a single line with control characters escaped before being returned or logged.
- **Transport:** HTTPS is enforced except for loopback development endpoints. URL userinfo is rejected. Redirects are not followed across origins by the MCP transport.
- **Timeouts:** each upstream HTTP request gets an independent deadline that covers response headers and body streaming, including slow or hung tool calls.
- **stdout is JSON-RPC only:** during stdio operation, every stdout line is an MCP JSON-RPC message. Logs, protocol parse errors, and startup failures go to stderr. Malformed stdin JSON is reported to stderr and does not terminate the bridge.
- **Exit codes:** `0` for clean EOF, signals, help, and version; `1` for startup or upstream failures; `2` for invalid CLI arguments or environment configuration.
- **Container:** multi-stage Alpine image, non-root `node` user (uid 1000), no npm CLI or dev dependencies in the runtime stage, and no baked-in secrets.

## Development

Requires Node.js 20 or newer.

```bash
npm ci
npm run typecheck
npm test
npm pack --dry-run
```

Docker checks (build and discovery-only smoke test with timing and non-root check):

```bash
docker build -t seech-mcp:test .
node scripts/docker-smoke.mjs seech-mcp:test
```

The tests spawn the compiled CLI and speak raw newline-delimited JSON-RPC over real stdio pipes. The authenticated tests run against an in-process official MCP SDK Streamable HTTP server that enforces the bearer header, and cover success paths, upstream errors, token redaction, 401 responses, malformed responses, startup timeout, per-call timeout, and recovery after malformed stdin.

## License

[Apache-2.0](LICENSE)
