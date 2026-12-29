import http from "node:http";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createSpeakrClient } from "./speakr-client.mjs";
import { registerSpeakrTools, buildServerInstructions } from "./tools.mjs";
import { createLogger } from "./logger.mjs";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const USER_CACHE_TTL_MS = 10 * 60 * 1000;
const USER_CACHE_NEG_TTL_MS = 60 * 1000;
const USER_CACHE_MAX_ENTRIES = 500;
const USER_LOOKUP_TIMEOUT_MS = 2_000;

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

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  const raw =
    typeof xff === "string" && xff.trim()
      ? xff.split(",")[0].trim()
      : req.socket?.remoteAddress || "unknown";
  return raw.replace(/^::ffff:/, "");
}

function tokenFingerprint(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 8);
}

function formatClientInfo(message, req) {
  const info = message?.params?.clientInfo;
  if (info && typeof info.name === "string" && info.name.trim()) {
    const ver = typeof info.version === "string" && info.version.trim() ? `/${info.version.trim()}` : "";
    return `${info.name.trim()}${ver}`.slice(0, 80);
  }
  const ua = req.headers["user-agent"];
  if (typeof ua === "string" && ua.trim()) {
    return ua.trim().slice(0, 80);
  }
  return undefined;
}

function createUserResolver({ enabled, clientFactory }) {
  const cache = new Map();
  const inFlight = new Map();

  return async function resolveUser(token, tokHash) {
    if (!enabled || !token) return undefined;

    const now = Date.now();
    const cached = cache.get(tokHash);
    if (cached && cached.expiresAt > now) {
      return cached.username ?? undefined;
    }

    if (inFlight.has(tokHash)) {
      return inFlight.get(tokHash);
    }

    const promise = (async () => {
      let username = null;
      let ttl = USER_CACHE_NEG_TTL_MS;
      try {
        const client = clientFactory(token);
        const me = await client.get("/users/me", {
          timeoutMs: USER_LOOKUP_TIMEOUT_MS,
          context: "log.resolve_user",
        });
        if (me && typeof me.username === "string" && me.username.trim()) {
          username = me.username.trim();
          ttl = USER_CACHE_TTL_MS;
        }
      } catch {
        username = null;
      }

      if (cache.size >= USER_CACHE_MAX_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(tokHash, { username, expiresAt: Date.now() + ttl });
      inFlight.delete(tokHash);
      return username ?? undefined;
    })();

    inFlight.set(tokHash, promise);
    return promise;
  };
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
export function createMcpHttpServer(config, { fetchImpl = fetch, logger: providedLogger } = {}) {
  const logger = providedLogger || createLogger({ level: config.logLevel });
  const startTime = Date.now();

  const makeClient = (token) =>
    createSpeakrClient({
      apiUrl: config.apiUrl,
      token,
      apiTimeoutMs: config.apiTimeoutMs,
      qaTimeoutMs: config.qaTimeoutMs,
      fetchImpl,
    });

  const resolveUser = createUserResolver({
    enabled: config.logResolveUser,
    clientFactory: makeClient,
  });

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
        logger.warn("ready.check_failed", {
          reason: err?.name === "TimeoutError" ? "timeout" : "unreachable",
        });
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

    const ip = getClientIp(req);

    // Origin validation (DNS rebinding protection for Streamable HTTP)
    const origin = req.headers.origin;
    if (!isOriginAllowed(origin, config)) {
      logger.warn("origin.rejected", { ip, origin });
      sendJson(res, 403, { error: "Origin not allowed" });
      return;
    }

    // Stateless Streamable HTTP: only POST carries JSON-RPC requests
    if (req.method !== "POST") {
      logger.debug("method.rejected", { ip, method: req.method });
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
    const auth = inboundToken ? "bearer" : !config.requireAuth && config.defaultToken ? "fallback" : null;
    const token = inboundToken || (!config.requireAuth ? config.defaultToken : null);

    if (!token || !auth) {
      logger.warn("auth.rejected", { ip, reason: req.headers.authorization ? "invalid_scheme" : "missing_bearer" });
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
        logger.warn("request.rejected", { ip, auth, reason: "payload_too_large" });
        sendJson(res, 413, {
          jsonrpc: "2.0",
          error: { code: -32000, message: err.message },
          id: null,
        });
        return;
      }
      logger.warn("request.rejected", { ip, auth, reason: "parse_error" });
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
        id: null,
      });
      return;
    }

    const tok = tokenFingerprint(token);
    const user = await resolveUser(token, tok);
    const clientLabel = formatClientInfo(message, req);
    const actor = { user, auth, tok, ip, client: clientLabel };

    // Log high-level MCP lifecycle/discovery interactions (tool calls are logged
    // inside tools.mjs with coarse op, status, and duration — no pulled details).
    const rpcMethod = typeof message?.method === "string" ? message.method : undefined;
    if (rpcMethod === "initialize") {
      logger.info("mcp.connect", actor);
    } else if (rpcMethod === "tools/list") {
      logger.info("mcp.tools_list", actor);
    } else if (rpcMethod && rpcMethod !== "tools/call") {
      logger.debug("mcp.request", { method: rpcMethod, ...actor });
    }

    const client = makeClient(token);
    const mcpServer = new McpServer(
      {
        name: "speakr",
        version: config.version,
      },
      {
        instructions: buildServerInstructions(config),
      }
    );
    registerSpeakrTools(mcpServer, client, config, { logger, actor });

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
      logger.error("request.error", { ...actor, error: err?.message || String(err) });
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
