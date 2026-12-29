# speakr-mcp (v2)

Curated, read-first [MCP](https://modelcontextprotocol.io/) server for [Speakr](https://github.com/murtaza-nasir/speakr) over **stateless Streamable HTTP** (`enableJsonResponse: true`).

Designed to run beside Speakr on the same Docker network, exposing **5 focused tools** instead of blindly mirroring 100+ raw REST/admin endpoints, with **per-request Bearer token passthrough** ready for multiple users.

## What changed in v2

- **5 curated/cascaded tools** (zero admin, delete, webhook, token, share, upload, or management tools)
- **Per-request `Authorization: Bearer <token>` passthrough** — works with personal scoped Speakr API tokens *and* Speakr SSO JWT access tokens (OAuth 2.1 RFC 9728 discovery is planned for a future release)
- **Dropped `@ivotoby/openapi-mcp-server`** — uses the official `@modelcontextprotocol/sdk` directly with Zod validation and a minimal dependency tree
- **Stateless HTTP transport** — no session memory leaks, no reconnect loops after restarts, clean horizontal scaling, full Hermes compatibility (`enableJsonResponse: true`)
- **Context-safe transcript reading** — defaults to windowed JSON segments (`max_segments: 100`) using Speakr's `start`/`end`/`max_segments` pagination (`next_start`/`has_more`)
- **Clickable recording deep links** — set `SPEAKR_PUBLIC_URL` so every recording, search hit, transcript, chat source, and citation includes `recording_id`, `url` (`<public>/recordings/<id>?t=<sec>`), and `markdown_link` (`[Title (#id)](url)`), reinforced via MCP server `instructions`
- **HTTP hardening & ops** — `Origin` validation, request body size cap, upstream timeouts, `/health` + `/ready`, graceful `SIGTERM`/`SIGINT` shutdown, `read_only` Docker setup, and automated tests in CI

## Tools

| Tool | Purpose | Upstream Speakr API v1 | Scope |
|---|---|---|---|
| `find_recordings` | Browse recordings, search (`keyword`/`semantic`/`auto`), or read incremental changes (`cursor`) | `GET /recordings`, `GET /search`, `GET /recordings/changes` | `read` |
| `get_recording` | Metadata, summary, notes, plus optional `speakers`, `status`, `events`, `external_refs` (never dumps the full transcript) | `GET /recordings/{id}`, `/speakers`, `/status` | `read` |
| `get_transcript` | Transcript or translation in `json` (windowed), `text`, `srt`, or `vtt` with safety caps | `GET /recordings/{id}/transcript` | `read` |
| `ask_recordings` | Single-recording Q&A (`recording_id` → `/chat` with sources) or cross-recording Q&A (`/inquire`) | `POST /recordings/{id}/chat`, `POST /inquire` | `process` |
| `get_library_info` | Read-only lookups: `tags`, `folders`, `speakers`, `stats` (own user), `capabilities`, `me` | `GET /tags`, `/folders`, `/speakers`, `/stats`, `/capabilities`, `/users/me` | `read` |

Set `SPEAKR_TOOL_PROFILE=readonly` to omit `ask_recordings` (requiring only the `read` scope in Speakr).

> **Recommended Speakr token scopes**: create a scoped token in Speakr → **Account Settings → API Tokens** with `read` (for `readonly` profile) or `read` + `process` (for default `qa` profile). Never give an agent reading transcripts a full-access token.

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `SPEAKR_API_URL` | no | `http://speakr:8000/api/v1` | Internal Speakr API v1 base URL as seen from this container. |
| `SPEAKR_PUBLIC_URL` | no | *(relative paths)* | Public browser URL of Speakr (e.g. `https://speakr.example.com`). When set, tool responses return full clickable deep links (`.../recordings/<id>?t=<sec>`) and `markdown_link` citations. |
| `SPEAKR_TOOL_PROFILE` | no | `qa` | `qa` (5 tools) or `readonly` (4 tools, omits `ask_recordings`). |
| `SPEAKR_TOKEN` | no | — | Optional single-user fallback token. **Leave unset** for multi-user Bearer passthrough. |
| `MCP_REQUIRE_AUTH` | no | `true` if `SPEAKR_TOKEN` unset | Force inbound `Authorization: Bearer <token>` even if `SPEAKR_TOKEN` is set. |
| `MCP_PORT` | no | `3000` | HTTP listen port. |
| `MCP_HOST` | no | `0.0.0.0` | HTTP bind address. |
| `MCP_ENDPOINT` | no | `/mcp` | MCP Streamable HTTP path. |
| `MCP_ALLOWED_ORIGINS` | no | *(loopback only)* | Comma-separated allowed browser `Origin` values (`*` to allow all). Clients without `Origin` are always allowed. |
| `MCP_MAX_BODY_BYTES` | no | `1048576` | Max JSON-RPC request body size (bytes). |
| `TRANSCRIPT_DEFAULT_MAX_SEGMENTS` | no | `100` | Default segment window for `get_transcript` (`format="json"`). |
| `TRANSCRIPT_MAX_CHARS` | no | `100000` | Truncation ceiling for `text`/`srt`/`vtt` transcripts. |
| `SPEAKR_TIMEOUT_MS` | no | `30000` | Upstream read request timeout (ms). |
| `SPEAKR_QA_TIMEOUT_MS` | no | `120000` | Upstream `ask_recordings` timeout (ms). |
| `LOG_LEVEL` | no | `info` | Log level: `debug`, `info`, `warn`, `error`, or `silent`. |
| `LOG_RESOLVE_USER` | no | `true` | Resolve the Speakr username via cached `GET /users/me` for `INFO` logs. |

## Logging

Logs are single-line and level-prefixed (`[DEBUG]`, `[INFO]`, `[WARN]`, `[ERROR]`) so you can filter them cleanly with `docker logs` or any log aggregator:

```text
2026-12-29T17:38:01.012Z [INFO] mcp.connect user=alice auth=bearer tok=9f4a2c11 ip=172.18.0.5 client=hermes/1.0
2026-12-29T17:38:02.345Z [INFO] tool.call tool=find_recordings op=search status=ok ms=84 user=alice auth=bearer tok=9f4a2c11 ip=172.18.0.5
2026-12-29T17:38:05.120Z [INFO] tool.call tool=get_transcript op=json status=ok ms=42 user=alice auth=bearer tok=9f4a2c11 ip=172.18.0.5
```

`INFO` logs record **who** connected or called a tool (`user`, `auth`, short SHA-256 token prefix `tok`, `ip`, `client`), **which** tool/operation ran, and the outcome/duration — **never** tokens, recording IDs, search queries, questions, or transcript/summary content.

## Docker Compose

See [`docker-compose.example.yml`](docker-compose.example.yml) and [`.env.example`](.env.example).

```bash
cp .env.example .env
docker compose up -d
```

The example binds `127.0.0.1:3000:3000`, runs `read_only: true` with `cap_drop: [ALL]` and `no-new-privileges`, and expects each client to pass its own `Authorization: Bearer <token>`.

## Connecting Clients

### Hermes (native MCP client)

```yaml
mcp_servers:
  speakr:
    url: "http://127.0.0.1:3000/mcp"
    headers:
      Authorization: "Bearer ${SPEAKR_TOKEN}"
    timeout: 120
```

### Any Streamable HTTP MCP client

Point it at `http://<host>:3000/mcp` with `Authorization: Bearer <your-speakr-token>`.

- Liveness: `GET /health`
- Upstream reachability: `GET /ready`

> Because v2 runs statelessly with `enableJsonResponse: true`, every `POST /mcp` returns its JSON-RPC response directly in the HTTP 200 body (`GET /mcp` and `DELETE /mcp` return `405`).

### Verification

```bash
curl -s http://127.0.0.1:3000/health

curl -s -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer $SPEAKR_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Multi-User Roadmap

v2 already forwards each caller's Bearer token on every request with zero shared auth state, so multiple users can connect to the same instance today using either:
- their own scoped Speakr API tokens, or
- an SSO JWT access token (when Speakr enables `SSO_API_TOKENS_ENABLED`).

Planned next: **OAuth 2.1 Protected Resource Metadata** (`/.well-known/oauth-protected-resource`, RFC 9728) so MCP clients can trigger browser SSO sign-in directly against the same OIDC provider as Speakr.

## Development

```bash
npm ci
npm test
SPEAKR_API_URL=http://localhost:8000/api/v1 npm start
```

## License

[MIT](LICENSE)
