import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadConfig } from "../src/config.mjs";
import { createLogger } from "../src/logger.mjs";
import { createMcpHttpServer } from "../src/http-server.mjs";

function startMockSpeakr() {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;

    calls.push({
      method: req.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      auth: req.headers.authorization || null,
      body,
    });

    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };

    if (url.pathname === "/api/v1/sso/status") {
      return json(200, { sso_token_exchange: false, exchange_client_allowed: null });
    }

    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token || token === "bad-token") {
      return json(401, { error: "Invalid token", code: "unauthorized" });
    }

    if (url.pathname === "/api/v1/recordings" && req.method === "GET") {
      return json(200, {
        recordings: [{ id: 1, title: `Rec for ${token}` }],
        pagination: { page: 1, per_page: 25, total: 1, total_pages: 1, has_next: false, has_prev: false },
      });
    }

    if (url.pathname === "/api/v1/search" && req.method === "GET") {
      return json(200, {
        query: url.searchParams.get("q"),
        mode_used: "keyword",
        results: [{ recording_id: 1, title: "Planning [Q4]", start_time: 75.8, snippet: "budget approved" }],
        page: 1,
        has_more: false,
      });
    }

    if (url.pathname === "/api/v1/recordings/changes" && req.method === "GET") {
      return json(200, {
        changes: [{ type: "upsert", recording: { id: 1, title: "Planning Sync" } }],
        next_cursor: "cur-2",
        has_more: false,
      });
    }

    if (url.pathname === "/api/v1/recordings/42" && req.method === "GET") {
      return json(200, {
        id: 42,
        title: "Architecture Review",
        status: "COMPLETED",
        summary: "Agreed on v2.",
        notes: "Check OAuth later.",
        events: [{ id: 7, title: "Follow-up" }],
        external_refs: [{ id: 9, system: "jira" }],
      });
    }

    if (url.pathname === "/api/v1/recordings/42/speakers" && req.method === "GET") {
      return json(200, { speakers: [{ label: "SPEAKER_00", identified_name: "Alice" }], suggestions: {} });
    }

    if (url.pathname === "/api/v1/recordings/42/status" && req.method === "GET") {
      return json(200, { id: 42, status: "COMPLETED", progress: null });
    }

    if (url.pathname === "/api/v1/recordings/42/transcript" && req.method === "GET") {
      const format = url.searchParams.get("format") || "json";
      if (format === "json") {
        return json(200, {
          format: "json",
          kind: "segments",
          duration: 600,
          next_start: 120,
          segments: [{ start: 0, end: 5, speaker: "Alice", text: "Hello team." }],
        });
      }
      return json(200, { format, content: "A".repeat(250) });
    }

    if (url.pathname === "/api/v1/recordings/42/chat" && req.method === "POST") {
      if (token === "read-only") {
        return json(403, {
          error: "Missing scope",
          code: "insufficient_scope",
          required_scopes: ["process"],
          token_scopes: ["read"],
        });
      }
      return json(200, { response: "They agreed on v2.", sources: [{ start_time: 10.4, text: "v2" }] });
    }

    if (url.pathname === "/api/v1/inquire" && req.method === "POST") {
      if (body?.question === "disabled") {
        return json(403, { error: "Inquire mode is disabled", code: "feature_disabled" });
      }
      return json(200, {
        answer: "Across meetings, v2 ships next.",
        citations: [{ n: 1, recording_id: 42, title: "Architecture Review", start_time: 120, url: "/recordings/42?t=120" }],
        mode_used: "rag",
        steps: 1,
      });
    }

    if (url.pathname === "/api/v1/tags") return json(200, { tags: [{ id: 3, name: "eng" }] });
    if (url.pathname === "/api/v1/folders") return json(200, { folders: [{ id: 5, name: "Work" }] });
    if (url.pathname === "/api/v1/speakers") return json(200, { speakers: [{ id: 8, name: "Alice" }] });
    if (url.pathname === "/api/v1/stats") return json(200, { recordings: { total: 10 } });
    if (url.pathname === "/api/v1/capabilities") return json(200, { api_version: "1.1", features: {} });
    if (url.pathname === "/api/v1/users/me") {
      return json(200, { id: 1, username: token === "super-secret-alice-token" ? "alice" : token });
    }

    return json(404, { error: "Not found", code: "not_found" });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/api/v1`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function startMcp(envOverrides = {}, opts = {}) {
  const config = loadConfig({
    MCP_PORT: "3000",
    LOG_LEVEL: "silent",
    ...envOverrides,
  });
  const server = createMcpHttpServer(config, opts);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        mcpUrl: `http://127.0.0.1:${port}/mcp`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function connectClient(mcpUrl, token) {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
    },
  });
  await client.connect(transport);
  return { client, transport };
}

test("loadConfig validates URL and tool profile", () => {
  assert.throws(() => loadConfig({ SPEAKR_API_URL: "ftp://example.com" }));
  assert.throws(() => loadConfig({ SPEAKR_TOOL_PROFILE: "admin" }));
  const cfg = loadConfig({ SPEAKR_API_URL: "http://speakr:8000/api/v1///" });
  assert.equal(cfg.apiUrl, "http://speakr:8000/api/v1");
  assert.equal(cfg.requireAuth, true);
  assert.equal(cfg.toolProfile, "qa");
});

test("health, ready, auth enforcement, origin check, and stateless method rules", async () => {
  const speakr = await startMockSpeakr();
  const mcp = await startMcp({ SPEAKR_API_URL: speakr.url });

  try {
    // /health
    const health = await fetch(`${mcp.baseUrl}/health`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, "healthy");
    assert.equal(healthJson.authMode, "bearer-passthrough");

    // /ready
    const ready = await fetch(`${mcp.baseUrl}/ready`);
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).status, "ready");

    // Missing Bearer token -> 401
    const unauth = await fetch(mcp.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get("www-authenticate") || "", /^Bearer/i);

    // Disallowed browser Origin -> 403
    const badOrigin = await fetch(mcp.mcpUrl, {
      method: "POST",
      headers: {
        Authorization: "Bearer alice-token",
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badOrigin.status, 403);

    // GET /mcp in stateless mode -> 405
    const getResp = await fetch(mcp.mcpUrl, { method: "GET" });
    assert.equal(getResp.status, 405);

    // Trailing slash works
    const slash = await fetch(`${mcp.mcpUrl}/`, { method: "POST", body: "{}" });
    assert.equal(slash.status, 401);
  } finally {
    await mcp.close();
    await speakr.close();
  }
});

test("exposes 5 curated tools in qa profile and 4 in readonly profile", async () => {
  const speakr = await startMockSpeakr();
  const mcpQa = await startMcp({ SPEAKR_API_URL: speakr.url, SPEAKR_TOOL_PROFILE: "qa" });
  const mcpRo = await startMcp({ SPEAKR_API_URL: speakr.url, SPEAKR_TOOL_PROFILE: "readonly" });

  try {
    const qa = await connectClient(mcpQa.mcpUrl, "alice-token");
    const qaTools = (await qa.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(qaTools, [
      "ask_recordings",
      "find_recordings",
      "get_library_info",
      "get_recording",
      "get_transcript",
    ]);
    await qa.client.close();

    const ro = await connectClient(mcpRo.mcpUrl, "alice-token");
    const roTools = (await ro.client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(roTools, [
      "find_recordings",
      "get_library_info",
      "get_recording",
      "get_transcript",
    ]);
    await ro.client.close();
  } finally {
    await mcpQa.close();
    await mcpRo.close();
    await speakr.close();
  }
});

test("cascaded tools route correctly and isolate per-user Bearer tokens", async () => {
  const speakr = await startMockSpeakr();
  const mcp = await startMcp({
    SPEAKR_API_URL: speakr.url,
    TRANSCRIPT_MAX_CHARS: "100",
    TRANSCRIPT_DEFAULT_MAX_SEGMENTS: "50",
  });

  try {
    const alice = await connectClient(mcp.mcpUrl, "alice-token");
    const bob = await connectClient(mcp.mcpUrl, "bob-token");

    // 1. Per-request Bearer isolation on find_recordings (list mode)
    const aliceList = JSON.parse(
      (await alice.client.callTool({ name: "find_recordings", arguments: {} })).content[0].text
    );
    const bobList = JSON.parse(
      (await bob.client.callTool({ name: "find_recordings", arguments: {} })).content[0].text
    );
    assert.equal(aliceList.mode, "list");
    assert.equal(aliceList.recordings[0].title, "Rec for alice-token");
    assert.equal(bobList.recordings[0].title, "Rec for bob-token");

    // 2. find_recordings -> search mode
    const search = JSON.parse(
      (await alice.client.callTool({ name: "find_recordings", arguments: { query: "budget" } })).content[0].text
    );
    assert.equal(search.mode, "search");
    assert.equal(search.mode_used, "keyword");

    // 3. find_recordings -> changes mode
    const changes = JSON.parse(
      (await alice.client.callTool({ name: "find_recordings", arguments: { cursor: "cur-1" } })).content[0].text
    );
    assert.equal(changes.mode, "changes");
    assert.equal(changes.next_cursor, "cur-2");

    // 4. get_recording omits events/external_refs by default and fetches speakers/status on demand
    const recDefault = JSON.parse(
      (await alice.client.callTool({ name: "get_recording", arguments: { recording_id: 42 } })).content[0].text
    );
    assert.equal(recDefault.summary, "Agreed on v2.");
    assert.equal(recDefault.events, undefined);
    assert.equal(recDefault.event_count, 1);

    const recFull = JSON.parse(
      (
        await alice.client.callTool({
          name: "get_recording",
          arguments: { recording_id: 42, include: ["summary", "speakers", "status", "events"] },
        })
      ).content[0].text
    );
    assert.equal(recFull.speakers.speakers[0].identified_name, "Alice");
    assert.equal(recFull.processing_status.status, "COMPLETED");
    assert.equal(recFull.events.length, 1);

    // 5. get_transcript defaults to windowed json with has_more
    const trJson = JSON.parse(
      (await alice.client.callTool({ name: "get_transcript", arguments: { recording_id: 42 } })).content[0].text
    );
    assert.equal(trJson.has_more, true);
    assert.equal(trJson.next_start, 120);
    const trCall = speakr.calls.find((c) => c.path === "/api/v1/recordings/42/transcript");
    assert.equal(trCall.query.max_segments, "50");

    // 6. get_transcript truncates oversized text
    const trText = JSON.parse(
      (
        await alice.client.callTool({
          name: "get_transcript",
          arguments: { recording_id: 42, format: "text" },
        })
      ).content[0].text
    );
    assert.equal(trText.truncated, true);
    assert.equal(trText.content.length, 100);
    assert.equal(trText.original_chars, 250);

    // 7. ask_recordings -> single-recording chat vs cross-recording inquire
    const chat = JSON.parse(
      (
        await alice.client.callTool({
          name: "ask_recordings",
          arguments: { recording_id: 42, question: "What did we agree?" },
        })
      ).content[0].text
    );
    assert.equal(chat.mode, "recording_chat");
    assert.equal(chat.response, "They agreed on v2.");

    const inquire = JSON.parse(
      (
        await alice.client.callTool({
          name: "ask_recordings",
          arguments: { question: "When does v2 ship?", tag_ids: [3] },
        })
      ).content[0].text
    );
    assert.equal(inquire.mode, "inquire");
    assert.match(inquire.answer, /v2 ships next/);

    // 8. ask_recordings rejects combining recording_id with multi-recording filters
    const invalid = await alice.client.callTool({
      name: "ask_recordings",
      arguments: { recording_id: 42, tag_ids: [3], question: "test" },
    });
    assert.equal(invalid.isError, true);

    // 9. get_library_info always requests scope=user for stats
    const stats = JSON.parse(
      (await alice.client.callTool({ name: "get_library_info", arguments: { kind: "stats" } })).content[0].text
    );
    assert.equal(stats.recordings.total, 10);
    const statsCall = speakr.calls.find((c) => c.path === "/api/v1/stats");
    assert.equal(statsCall.query.scope, "user");

    // 10. Friendly insufficient_scope error for read-only token calling ask_recordings
    const roClient = await connectClient(mcp.mcpUrl, "read-only");
    const scopeErr = await roClient.client.callTool({
      name: "ask_recordings",
      arguments: { recording_id: 42, question: "test" },
    });
    assert.equal(scopeErr.isError, true);
    assert.match(scopeErr.content[0].text, /Insufficient token scope/);
    assert.match(scopeErr.content[0].text, /process/);

    await alice.client.close();
    await bob.client.close();
    await roClient.client.close();
  } finally {
    await mcp.close();
    await speakr.close();
  }
});

test("edge cases: payload limit, parse error, fallback token, feature_disabled, include=[]", async () => {
  const speakr = await startMockSpeakr();
  const mcpFallback = await startMcp({
    SPEAKR_API_URL: speakr.url,
    SPEAKR_TOKEN: "fallback-user",
    MCP_MAX_BODY_BYTES: "256",
  });
  const mcpStrict = await startMcp({
    SPEAKR_API_URL: speakr.url,
    SPEAKR_TOKEN: "fallback-user",
    MCP_REQUIRE_AUTH: "true",
  });

  try {
    // Fallback token works when caller omits Authorization header
    const fbResp = await fetch(mcpFallback.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_library_info", arguments: { kind: "me" } },
      }),
    });
    assert.equal(fbResp.status, 200);
    const fbJson = await fbResp.json();
    assert.equal(JSON.parse(fbJson.result.content[0].text).username, "fallback-user");

    // MCP_REQUIRE_AUTH=true overrides SPEAKR_TOKEN fallback
    const strictResp = await fetch(mcpStrict.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(strictResp.status, 401);

    // Oversized body -> 413
    const big = await fetch(mcpFallback.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(400) }),
    });
    assert.equal(big.status, 413);

    // Malformed JSON -> 400
    const badJson = await fetch(mcpFallback.mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(badJson.status, 400);

    // include: [] passes include=none and ask_recordings translates feature_disabled
    const client = await connectClient(mcpStrict.mcpUrl, "alice-token");
    await client.client.callTool({ name: "get_recording", arguments: { recording_id: 42, include: [] } });
    const recCall = speakr.calls.find((c) => c.path === "/api/v1/recordings/42");
    assert.equal(recCall.query.include, "none");

    const disabled = await client.client.callTool({
      name: "ask_recordings",
      arguments: { question: "disabled" },
    });
    assert.equal(disabled.isError, true);
    assert.match(disabled.content[0].text, /Feature disabled/);

    // Non-loopback allowed origin passes
    const mcpCors = await startMcp({
      SPEAKR_API_URL: speakr.url,
      MCP_ALLOWED_ORIGINS: "https://chat.example.com",
    });
    try {
      const okOrigin = await fetch(mcpCors.mcpUrl, {
        method: "POST",
        headers: {
          Authorization: "Bearer alice-token",
          Origin: "https://chat.example.com",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(okOrigin.status, 200);
    } finally {
      await mcpCors.close();
    }

    await client.client.close();
  } finally {
    await mcpFallback.close();
    await mcpStrict.close();
    await speakr.close();
  }
});

test("INFO audit logs record who connected/interacted without leaking secrets or content", async () => {
  const speakr = await startMockSpeakr();
  const entries = [];
  const logger = createLogger({
    level: "info",
    write: (level, line) => entries.push({ level, line }),
  });
  const mcp = await startMcp(
    { SPEAKR_API_URL: speakr.url, LOG_LEVEL: "info", LOG_RESOLVE_USER: "true" },
    { logger }
  );

  try {
    const secretToken = "super-secret-alice-token";
    const { client } = await connectClient(mcp.mcpUrl, secretToken);
    await client.listTools();
    await client.callTool({ name: "find_recordings", arguments: { query: "confidential-budget" } });
    await client.callTool({ name: "get_recording", arguments: { recording_id: 42 } });
    await client.callTool({ name: "get_transcript", arguments: { recording_id: 42, format: "text" } });
    await client.callTool({
      name: "ask_recordings",
      arguments: { recording_id: 42, question: "sensitive-question-xyz" },
    });
    await client.close();

    // Cached user lookup should have fired only once for the same token
    const meCalls = speakr.calls.filter((c) => c.path === "/api/v1/users/me");
    assert.equal(meCalls.length, 1);

    const allLines = entries.map((e) => e.line).join("\n");

    // Must contain INFO level tag and actor/operation metadata
    const connectLine = entries.find((e) => e.line.includes("mcp.connect"))?.line || "";
    assert.match(connectLine, /\[INFO\] mcp\.connect/);
    assert.match(connectLine, /user=alice/);
    assert.match(connectLine, /auth=bearer/);
    assert.match(connectLine, /tok=[0-9a-f]{8}/);
    assert.match(connectLine, /ip=127\.0\.0\.1/);
    assert.match(connectLine, /client=test-client\/1\.0\.0/);

    assert.ok(entries.some((e) => /\[INFO\] mcp\.tools_list/.test(e.line)));
    assert.ok(entries.some((e) => /\[INFO\] tool\.call tool=find_recordings op=search status=ok ms=\d+/.test(e.line)));
    assert.ok(entries.some((e) => /\[INFO\] tool\.call tool=get_recording status=ok ms=\d+/.test(e.line)));
    assert.ok(entries.some((e) => /\[INFO\] tool\.call tool=get_transcript op=text status=ok ms=\d+/.test(e.line)));
    assert.ok(entries.some((e) => /\[INFO\] tool\.call tool=ask_recordings op=chat status=ok ms=\d+/.test(e.line)));

    // Must NOT leak token, query, question, recording ID, or pulled content
    assert.doesNotMatch(allLines, /super-secret-alice-token/);
    assert.doesNotMatch(allLines, /confidential-budget/);
    assert.doesNotMatch(allLines, /sensitive-question-xyz/);
    assert.doesNotMatch(allLines, /recording_id/);
    assert.doesNotMatch(allLines, /Agreed on v2/);

    // Verify LOG_LEVEL=warn filters out INFO
    const warnLines = [];
    const warnLogger = createLogger({ level: "warn", write: (_l, line) => warnLines.push(line) });
    warnLogger.info("mcp.connect", { ip: "127.0.0.1" });
    warnLogger.warn("auth.rejected", { ip: "127.0.0.1" });
    assert.equal(warnLines.length, 1);
    assert.match(warnLines[0], /\[WARN\] auth\.rejected/);
  } finally {
    await mcp.close();
    await speakr.close();
  }
});

test("attaches clickable Speakr deep links and server instructions", async () => {
  assert.throws(() => loadConfig({ SPEAKR_PUBLIC_URL: "javascript:alert(1)" }));
  const cfg = loadConfig({ SPEAKR_PUBLIC_URL: "https://speakr.example.com///" });
  assert.equal(cfg.publicUrl, "https://speakr.example.com");

  const speakr = await startMockSpeakr();
  const mcpPublic = await startMcp({
    SPEAKR_API_URL: speakr.url,
    SPEAKR_PUBLIC_URL: "https://speakr.example.com/",
  });
  const mcpRelative = await startMcp({ SPEAKR_API_URL: speakr.url });

  try {
    const pub = await connectClient(mcpPublic.mcpUrl, "alice-token");
    assert.match(pub.client.getInstructions() || "", /https:\/\/speakr\.example\.com\/recordings\/42/);

    // list mode
    const list = JSON.parse(
      (await pub.client.callTool({ name: "find_recordings", arguments: {} })).content[0].text
    );
    assert.equal(list.recordings[0].url, "https://speakr.example.com/recordings/1");
    assert.equal(list.recordings[0].recording_id, 1);
    assert.equal(
      list.recordings[0].markdown_link,
      "[Rec for alice-token (#1)](https://speakr.example.com/recordings/1)"
    );

    // search mode with timestamp + bracket escaping
    const search = JSON.parse(
      (await pub.client.callTool({ name: "find_recordings", arguments: { query: "budget" } })).content[0].text
    );
    assert.equal(search.results[0].url, "https://speakr.example.com/recordings/1?t=75");
    assert.equal(
      search.results[0].markdown_link,
      "[Planning \\[Q4\\] (#1)](https://speakr.example.com/recordings/1?t=75)"
    );

    // changes mode
    const changes = JSON.parse(
      (await pub.client.callTool({ name: "find_recordings", arguments: { cursor: "cur-1" } })).content[0].text
    );
    assert.equal(changes.changes[0].recording.url, "https://speakr.example.com/recordings/1");

    // get_recording
    const rec = JSON.parse(
      (await pub.client.callTool({ name: "get_recording", arguments: { recording_id: 42 } })).content[0].text
    );
    assert.equal(rec.recording_id, 42);
    assert.equal(rec.url, "https://speakr.example.com/recordings/42");
    assert.equal(
      rec.markdown_link,
      "[Architecture Review (#42)](https://speakr.example.com/recordings/42)"
    );

    // get_transcript with start offset
    const tr = JSON.parse(
      (await pub.client.callTool({ name: "get_transcript", arguments: { recording_id: 42, start: 90 } })).content[0]
        .text
    );
    assert.equal(tr.url, "https://speakr.example.com/recordings/42?t=90");
    assert.equal(tr.markdown_link, "[Recording #42](https://speakr.example.com/recordings/42?t=90)");

    // ask_recordings (chat sources + inquire citations)
    const chat = JSON.parse(
      (
        await pub.client.callTool({
          name: "ask_recordings",
          arguments: { recording_id: 42, question: "What?" },
        })
      ).content[0].text
    );
    assert.equal(chat.url, "https://speakr.example.com/recordings/42");
    assert.equal(chat.sources[0].url, "https://speakr.example.com/recordings/42?t=10");

    const inquire = JSON.parse(
      (await pub.client.callTool({ name: "ask_recordings", arguments: { question: "When?" } })).content[0].text
    );
    assert.equal(inquire.citations[0].url, "https://speakr.example.com/recordings/42?t=120");
    assert.equal(
      inquire.citations[0].markdown_link,
      "[Architecture Review (#42)](https://speakr.example.com/recordings/42?t=120)"
    );

    await pub.client.close();

    // Relative fallback when SPEAKR_PUBLIC_URL is unset
    const rel = await connectClient(mcpRelative.mcpUrl, "alice-token");
    assert.match(rel.client.getInstructions() || "", /relative paths/);
    const relRec = JSON.parse(
      (await rel.client.callTool({ name: "get_recording", arguments: { recording_id: 42 } })).content[0].text
    );
    assert.equal(relRec.url, "/recordings/42");
    await rel.client.close();
  } finally {
    await mcpPublic.close();
    await mcpRelative.close();
    await speakr.close();
  }
});
