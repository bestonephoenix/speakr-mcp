import http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createSpeakrClient } from "./speakr-client.mjs";
import { registerSpeakrTools } from "./tools.mjs";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function isOriginAllowed(origin, config) {
  if (!origin) return true; // Non-browser MCP clients (Hermes, Claude Desktop, curl, MCPO)
  if (config.allowAnyOrigin) return true;
  if (config.allowedOrigins.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    if (LOOPBACK_HOSTS.has(parsed.hostname)) return true;
  } catch {
    return false;
  }
  return false;
}

function extractBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") return null;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

async function readJsonBody(req, maxBytes) {
  const chunks = [];
  let total = 0;

  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Request body exceeds limit of ${maxBytes} bytes`);
      err.code = "PAYLOAD_TOO_LARGE";
      throw err;
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

/**
 * Create the stateless Streamable HTTP MCP server.
 * Each POST /mcp request gets a fresh McpServer + Transport bound strictly to
 * that request's Bearer token — zero cross-user token leakage, zero session leaks.
 */
export function createMcpHttpServer(config, { fetchImpl = fetch } = {}) {
  const startTime = Date.now();

  const server = http.createServer(async (req, res) => {
    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendJson(res, 400, { error: "Bad request URL" });
      return;
    }

    const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;

    // Liveness check — zero secrets, zero upstream dependency
    if (normalizedPath === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        status: "healthy",
        version: config.version,
        toolProfile: config.toolProfile,
        authMode: config.requireAuth ? "bearer-passthrough" : "bearer-with-fallback",
        uptime: Math.floor((Date.now() - startTime) / 1000),
      });
      return;
    }

    // Readiness check — probes Speakr's public /sso/status endpoint when available
    if (normalizedPath === "/ready" && req.method === "GET") {
      try {
        const resp = await fetchImpl(`${config.apiUrl}/sso/status`, {
          signal: AbortSignal.timeout(5_000),
        });
        // Older Speakr versions return 401/404 for /sso/status, which still proves reachability.
        const reachable = resp.ok || resp.status === 401 || resp.status === 404;
        sendJson(res, reachable ? 200 : 503, {
          status: reachable ? "ready" : "degraded",
          upstreamStatus: resp.status,
        });
      } catch (err) {
        sendJson(res, 503, {
          status: "unavailable",
          error: err?.name === "TimeoutError" ? "upstream timeout" : "upstream unreachable",
        });
      }
      return;
    }

    if (normalizedPath !== config.endpoint) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    // Origin validation (DNS rebinding protection for Streamable HTTP)
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config)) {
      sendJson(res, 403, { error: "Origin not allowed" });
      return;
    }

    // Stateless Streamable HTTP: only POST carries JSON-RPC requests
    if (req.method !== "POST") {
      res.writeHead(405, {
        Allow: "POST",
        "Content-Type": "application/json",
      });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Method not allowed. Use POST in stateless mode." },
          id: null,
        })
      );
      return;
    }

    // Resolve caller token: per-request Bearer header takes precedence
    const inboundToken = extractBearerToken(req);
    const token = inboundToken || (!config.requireAuth ? config.defaultToken : null);

    if (!token) {
      sendJson(
        res,
        401,
        {
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Unauthorized: provide a Speakr API or SSO token via Authorization: Bearer <token>",
          },
          id: null,
        },
        { "WWW-Authenticate": 'Bearer realm="speakr-mcp"' }
      );
      return;
    }

    let message;
    try {
      message = await readJsonBody(req, config.maxBodyBytes);
    } catch (err) {
      if (err?.code === "PAYLOAD_TOO_LARGE") {
        sendJson(res, 413, {
          jsonrpc: "2.0",
          error: { code: -32000, message: err.message },
          id: null,
        });
        return;
      }
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
      return;
    }

    const client = createSpeakrClient({
      apiUrl: config.apiUrl,
      token,
      apiTimeoutMs: config.apiTimeoutMs,
      qaTimeoutMs: config.qaTimeoutMs,
      fetchImpl,
    });

    const mcpServer = new McpServer({
      name: "speakr",
      version: config.version,
    });
    registerSpeakrTools(mcpServer, client, config);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      // Answer requests directly with JSON on the POST body (required for
      // Hermes keepalive and clean stateless HTTP clients).
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, message);
    } catch (err) {
      console.error("[speakr-mcp] error handling request:", err?.message || err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  return server;
}
