#!/usr/bin/env node
import { loadConfig } from "./config.mjs";
import { createMcpHttpServer } from "./http-server.mjs";

const config = loadConfig();
const server = createMcpHttpServer(config);

server.listen(config.port, config.host, () => {
  console.log(
    `[speakr-mcp] v${config.version} listening on http://${config.host}:${config.port}${config.endpoint} ` +
      `(upstream=${config.apiUrl}, profile=${config.toolProfile}, ` +
      `auth=${config.requireAuth ? "bearer-passthrough" : "bearer-with-fallback"})`
  );
  if (!config.requireAuth) {
    console.warn(
      "[speakr-mcp] WARNING: SPEAKR_TOKEN fallback is active; unauthenticated callers will use it. " +
        "Unset SPEAKR_TOKEN (or set MCP_REQUIRE_AUTH=true) for multi-user deployments."
    );
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[speakr-mcp] received ${signal}, shutting down...`);
  const forceTimer = setTimeout(() => {
    console.error("[speakr-mcp] forced shutdown after timeout");
    process.exit(1);
  }, 8_000);
  forceTimer.unref();

  server.close((err) => {
    clearTimeout(forceTimer);
    if (err) {
      console.error("[speakr-mcp] error during shutdown:", err);
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
