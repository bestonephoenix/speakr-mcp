/**
 * Thin HTTP client for the Speakr REST API v1.
 * Every call carries the caller's own Bearer token — no global mutable auth state.
 */

export class SpeakrApiError extends Error {
  constructor(message, { status = 500, code = "api_error", details = null } = {}) {
    super(message);
    this.name = "SpeakrApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function buildQuery(params = {}) {
  const sp = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      sp.set(key, value.join(","));
    } else if (typeof value === "boolean") {
      sp.set(key, value ? "true" : "false");
    } else {
      sp.set(key, String(value));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : "";
}

function formatFriendlyError(status, body, fallbackText, context = "") {
  const code = body && typeof body === "object" ? body.code : undefined;
  const serverMessage =
    body && typeof body === "object" && typeof body.error === "string"
      ? body.error
      : fallbackText?.trim() || `HTTP ${status}`;

  if (status === 401) {
    return new SpeakrApiError(
      `Speakr rejected the Bearer token (401 Unauthorized). Check that the token is valid and not expired.`,
      { status, code: code || "unauthorized" }
    );
  }

  if (status === 403 && code === "insufficient_scope") {
    const required = Array.isArray(body?.required_scopes) ? body.required_scopes.join(", ") : "unknown";
    const held = Array.isArray(body?.token_scopes) ? body.token_scopes.join(", ") : "unknown";
    return new SpeakrApiError(
      `Insufficient token scope for ${context || "this operation"}. Required: [${required}]. Token has: [${held}].`,
      { status, code, details: { required_scopes: body?.required_scopes, token_scopes: body?.token_scopes } }
    );
  }

  if (status === 403 && code === "feature_disabled") {
    return new SpeakrApiError(
      `Feature disabled on this Speakr instance: ${serverMessage}`,
      { status, code }
    );
  }

  if (status === 409 && code === "semantic_unavailable") {
    return new SpeakrApiError(
      `Semantic search is not enabled on this Speakr instance. Retry with mode="keyword" or mode="auto".`,
      { status, code }
    );
  }

  if (status === 410 && code === "cursor_expired") {
    return new SpeakrApiError(
      `Change-feed cursor expired (410). Restart without a cursor to perform a fresh pass.`,
      { status, code }
    );
  }

  if (status === 429) {
    return new SpeakrApiError(
      `Speakr rate limit exceeded (${code || "rate_limited"}). ${serverMessage}`,
      { status, code: code || "rate_limited" }
    );
  }

  return new SpeakrApiError(
    `Speakr API error (${status}${code ? ` ${code}` : ""}): ${serverMessage}`,
    { status, code: code || "api_error" }
  );
}

export function createSpeakrClient({ apiUrl, token, apiTimeoutMs = 30_000, qaTimeoutMs = 120_000, fetchImpl = fetch }) {
  async function request(method, path, { query, body, timeoutMs = apiTimeoutMs, context } = {}) {
    const url = `${apiUrl}${path}${buildQuery(query)}`;
    const headers = {
      Accept: "application/json",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let resp;
    try {
      resp = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new SpeakrApiError(
          `Speakr API request timed out after ${timeoutMs}ms (${method} ${path}).`,
          { status: 504, code: "timeout" }
        );
      }
      throw new SpeakrApiError(
        `Could not reach Speakr API (${method} ${path}): ${err?.message || String(err)}`,
        { status: 502, code: "upstream_unreachable" }
      );
    }

    const rawText = await resp.text();
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!resp.ok) {
      throw formatFriendlyError(resp.status, parsed, rawText.slice(0, 500), context || `${method} ${path}`);
    }

    if (parsed !== null) return parsed;
    return { raw: rawText };
  }

  return {
    get: (path, opts = {}) => request("GET", path, opts),
    post: (path, body, opts = {}) => request("POST", path, { ...opts, body }),
    qaTimeoutMs,
  };
}
