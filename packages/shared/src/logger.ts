/**
 * Structured JSON logger (replaces pino; same line shape: level number, time,
 * msg, and the merged object). Customer contact fields are redacted wherever
 * they appear at the top level or one level down, so a handler logging a
 * request body or `{ customer }` cannot leak them.
 */

const LEVELS = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;
type Level = keyof typeof LEVELS;

const REDACT = new Set(["email", "phone", "notes"]);
const REDACT_CUSTOMER = new Set(["email", "phone", "notes", "name"]);
const CENSOR = "[redacted]";

function redact(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Error) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (REDACT.has(key)) {
      out[key] = CENSOR;
    } else if (inner && typeof inner === "object" && !Array.isArray(inner) && !(inner instanceof Error)) {
      const fields = key === "customer" ? REDACT_CUSTOMER : REDACT;
      const nested: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(inner)) nested[k] = fields.has(k) ? CENSOR : v;
      out[key] = nested;
    } else {
      out[key] = inner;
    }
  }
  return out;
}

function serializeError(error: Error): Record<string, unknown> {
  return { type: error.name, message: error.message, stack: error.stack };
}

export interface Logger {
  trace(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  fatal(obj: unknown, msg?: string): void;
  child(bindings: Record<string, unknown>): Logger;
}

function threshold(): number {
  const name = (process.env.LOG_LEVEL ?? "info") as Level;
  return LEVELS[name] ?? LEVELS.info;
}

export function createLogger(bindings: Record<string, unknown> = {}, write: (line: string) => void = (line) => process.stdout.write(line)): Logger {
  const min = threshold();
  const emit = (level: Level, obj: unknown, msg?: string) => {
    if (LEVELS[level] < min) return;
    let fields: Record<string, unknown> = {};
    let message = msg;
    if (typeof obj === "string" && msg === undefined) message = obj;
    else if (obj instanceof Error) fields = { err: serializeError(obj) };
    else if (obj && typeof obj === "object") {
      fields = redact(obj) as Record<string, unknown>;
      if (fields.err instanceof Error) fields.err = serializeError(fields.err);
    }
    const line = { level: LEVELS[level], time: Date.now(), pid: process.pid, ...bindings, ...fields, ...(message === undefined ? {} : { msg: message }) };
    let text: string;
    try {
      text = JSON.stringify(line);
    } catch {
      text = JSON.stringify({ level: LEVELS[level], time: line.time, msg: message, logError: "unserializable fields" });
    }
    write(`${text}\n`);
  };
  return {
    trace: (o, m) => emit("trace", o, m),
    debug: (o, m) => emit("debug", o, m),
    info: (o, m) => emit("info", o, m),
    warn: (o, m) => emit("warn", o, m),
    error: (o, m) => emit("error", o, m),
    fatal: (o, m) => emit("fatal", o, m),
    child: (more) => createLogger({ ...bindings, ...more }, write),
  };
}

export const logger: Logger = createLogger();

/** Keep operational error context without allowing upstream URLs/query values,
 * control characters, or large reflected strings into logs. */
export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/https?:\/\/\S+/gi, "[url]")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 300);
}
