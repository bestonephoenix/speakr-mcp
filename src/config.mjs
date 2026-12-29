import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { VALID_LOG_LEVELS } from "./logger.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8"));

export const SERVER_VERSION = pkg.version;

const VALID_PROFILES = new Set(["readonly", "qa"]);

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  return n;
}

function parseList(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Load and validate runtime configuration from environment variables.
 * Never logs or exposes secret values.
 */
export function loadConfig(env = process.env) {
  const apiUrlRaw = (env.SPEAKR_API_URL || "http://speakr:8000/api/v1").trim();
  let parsedUrl;
  try {
    parsedUrl = new URL(apiUrlRaw);
  } catch {
    throw new Error(`SPEAKR_API_URL must be a valid URL (got "${apiUrlRaw}")`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`SPEAKR_API_URL must use http:// or https:// (got "${parsedUrl.protocol}")`);
  }
  const apiUrl = apiUrlRaw.replace(/\/+$/, "");

  let publicUrl = null;
  if (env.SPEAKR_PUBLIC_URL && env.SPEAKR_PUBLIC_URL.trim()) {
    const rawPublic = env.SPEAKR_PUBLIC_URL.trim();
    let parsedPublic;
    try {
      parsedPublic = new URL(rawPublic);
    } catch {
      throw new Error(`SPEAKR_PUBLIC_URL must be a valid URL (got "${rawPublic}")`);
    }
    if (parsedPublic.protocol !== "http:" && parsedPublic.protocol !== "https:") {
      throw new Error(
        `SPEAKR_PUBLIC_URL must use http:// or https:// (got "${parsedPublic.protocol}")`
      );
    }
    publicUrl = rawPublic.replace(/\/+$/, "");
  }

  const toolProfile = (env.SPEAKR_TOOL_PROFILE || "qa").trim().toLowerCase();
  if (!VALID_PROFILES.has(toolProfile)) {
    throw new Error(
      `SPEAKR_TOOL_PROFILE must be one of ${[...VALID_PROFILES].join(", ")} (got "${toolProfile}")`
    );
  }

  const defaultToken = env.SPEAKR_TOKEN ? env.SPEAKR_TOKEN.trim() || null : null;
  const requireAuth = env.MCP_REQUIRE_AUTH === "true" || !defaultToken;

  const port = parsePositiveInt(env.MCP_PORT, 3000, "MCP_PORT");
  const host = (env.MCP_HOST || "0.0.0.0").trim();
  const endpointRaw = (env.MCP_ENDPOINT || "/mcp").trim();
  const endpoint = endpointRaw.startsWith("/") ? endpointRaw.replace(/\/+$/, "") || "/" : `/${endpointRaw}`;

  const apiTimeoutMs = parsePositiveInt(env.SPEAKR_TIMEOUT_MS, 30_000, "SPEAKR_TIMEOUT_MS");
  const qaTimeoutMs = parsePositiveInt(env.SPEAKR_QA_TIMEOUT_MS, 120_000, "SPEAKR_QA_TIMEOUT_MS");
  const maxBodyBytes = parsePositiveInt(env.MCP_MAX_BODY_BYTES, 1_048_576, "MCP_MAX_BODY_BYTES");
  const defaultTranscriptMaxSegments = parsePositiveInt(
    env.TRANSCRIPT_DEFAULT_MAX_SEGMENTS,
    100,
    "TRANSCRIPT_DEFAULT_MAX_SEGMENTS"
  );
  const maxTranscriptChars = parsePositiveInt(
    env.TRANSCRIPT_MAX_CHARS,
    100_000,
    "TRANSCRIPT_MAX_CHARS"
  );

  const allowedOrigins = parseList(env.MCP_ALLOWED_ORIGINS);
  const allowAnyOrigin = allowedOrigins.includes("*");

  const logLevel = (env.LOG_LEVEL || "info").trim().toLowerCase();
  if (!VALID_LOG_LEVELS.has(logLevel)) {
    throw new Error(
      `LOG_LEVEL must be one of ${[...VALID_LOG_LEVELS].join(", ")} (got "${logLevel}")`
    );
  }
  const logResolveUser = env.LOG_RESOLVE_USER !== "false";

  return {
    version: SERVER_VERSION,
    apiUrl,
    publicUrl,
    toolProfile,
    defaultToken,
    requireAuth,
    port,
    host,
    endpoint,
    apiTimeoutMs,
    qaTimeoutMs,
    maxBodyBytes,
    defaultTranscriptMaxSegments,
    maxTranscriptChars,
    allowedOrigins,
    allowAnyOrigin,
    logLevel,
    logResolveUser,
  };
}
