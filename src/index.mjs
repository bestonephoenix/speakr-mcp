#!/usr/bin/env node
import { loadConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { createMcpHttpServer } from "./http-server.mjs";

const config = loadConfig();
const logger = createLogger({ level: config.logLevel });
const server = createMcpHttpServer(config, { logger });

server.listen(config.port, config.host, () => {
  logger.info("server.start", {
    version: config.version,
    listen: `${config.host}:${config.port}${config.endpoint}`,
    upstream: config.apiUrl,
    profile: config.toolProfile,
    auth: config.requireAuth ? "bearer-passthrough" : "bearer-with-fallback",
    logLevel: config.logLevel,
  });
  if (!config.requireAuth) {
    logger.warn("auth.fallback_enabled", {
      message: "SPEAKR_TOKEN fallback is active; unset it or set MCP_REQUIRE_AUTH=true for multi-user deployments",
    });
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("server.shutdown", { signal });
  const forceTimer = setTimeout(() => {
    logger.error("server.shutdown_timeout");
    process.exit(1);
  }, 8_000);
  forceTimer.unref();

  server.close((err) => {
    clearTimeout(forceTimer);
    if (err) {
      logger.error("server.shutdown_error", { error: err?.message || String(err) });
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
