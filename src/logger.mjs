const LEVEL_ORDER = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

export const VALID_LOG_LEVELS = new Set(Object.keys(LEVEL_ORDER));

function formatValue(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const s = String(value).replace(/[\r\n]+/g, " ").trim();
  if (!s) return null;
  return /^[a-zA-Z0-9._:@/-]+$/.test(s) ? s : JSON.stringify(s);
}

/**
 * Lightweight level-filtered logger emitting single-line entries:
 *   2026-12-29T17:38:01.012Z [INFO] tool.call tool=get_recording status=ok ms=42 ...
 *
 * Designed for easy filtering in `docker logs` / Loki / grep without extra dependencies.
 */
export function createLogger({ level = "info", write } = {}) {
  const normalized = VALID_LOG_LEVELS.has(level) ? level : "info";
  const threshold = LEVEL_ORDER[normalized];

  function emit(entryLevel, event, fields = {}) {
    if (LEVEL_ORDER[entryLevel] < threshold) return;
    const ts = new Date().toISOString();
    const parts = [`${ts} [${entryLevel.toUpperCase()}] ${event}`];
    for (const [key, val] of Object.entries(fields)) {
      const formatted = formatValue(val);
      if (formatted !== null) parts.push(`${key}=${formatted}`);
    }
    const line = parts.join(" ");
    if (write) {
      write(entryLevel, line);
      return;
    }
    if (entryLevel === "error") console.error(line);
    else if (entryLevel === "warn") console.warn(line);
    else console.log(line);
  }

  return {
    level: normalized,
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
