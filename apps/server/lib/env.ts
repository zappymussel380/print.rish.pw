/** Typed server-side environment access with development defaults.
 *  Secrets have NO defaults — missing values fail loudly at first use. */

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

const isProduction = process.env.NODE_ENV === "production";
const PLACEHOLDER_RE = /^(?:change-me|changeme|password|secret|example)(?:[-_].*)?$/i;

function secret(name: string, minBytes = 32): string {
  const value = required(name);
  if (Buffer.byteLength(value, "utf8") < minBytes || PLACEHOLDER_RE.test(value)) {
    throw new Error(`${name} must be at least ${minBytes} bytes and not a placeholder`);
  }
  return value;
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Loopback, or an IPv4 address in a private range (10/8, 172.16/12,
 *  192.168/16): somewhere only this computer or its home network can reach.
 *  Takes a URL's hostname, which WHATWG URL has already normalised to dotted
 *  decimal (so "0xC0A80107" arrives as "192.168.1.7"). */
export function isPrivateNetworkHost(hostname: string): boolean {
  if (isLoopbackHost(hostname)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function appOrigin(): string {
  const raw = process.env.APP_ORIGIN;
  if (!raw && isProduction) throw new Error("Missing required environment variable APP_ORIGIN");
  let url: URL;
  try {
    url = new URL(raw ?? "http://localhost:3001");
  } catch {
    throw new Error("APP_ORIGIN must be a valid absolute origin");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("APP_ORIGIN must contain only scheme, host, and optional port");
  }
  // Loopback or a home-network address may stay plain HTTP (the installer's
  // local test mode); anything reachable from the internet must be HTTPS in
  // production.
  if (isProduction && url.protocol !== "https:" && !isPrivateNetworkHost(url.hostname)) {
    throw new Error(
      "APP_ORIGIN must use HTTPS in production (plain HTTP only for localhost or a private network address)",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("APP_ORIGIN must use HTTP or HTTPS");
  }
  return url.origin;
}

/** The admin password hash the environment sets, or null: then the owner's
 *  own, kept in the database (lib/admin-auth.ts). */
function bcryptHash(): string | null {
  const value = process.env.ADMIN_PASSWORD_HASH ?? "";
  if (value === "") return null;
  const match = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/.exec(value);
  if (!match || Number(match[1]) < 12) {
    throw new Error("ADMIN_PASSWORD_HASH must be a valid bcrypt hash with cost 12 or higher");
  }
  return value;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const HARD_MAX_UPLOAD_MB = 300;

export const env = {
  get sessionSecret() {
    return secret("SESSION_SECRET");
  },
  get adminPasswordHash() {
    return bcryptHash();
  },
  /** One-time first-run code (container log) that lets the first visitor
   *  create the admin password; "" once there is one. */
  get setupCode() {
    return (process.env.SETUP_CODE ?? "").trim();
  },
  get serverSettingsFile() {
    return process.env.SERVER_SETTINGS_FILE ?? "";
  },
  get printersFile() {
    return process.env.PRINTERS_FILE ?? "";
  },
  /** Settings the container's environment sets, which the browser can't change. */
  get serverSettingsLocked(): ReadonlySet<string> {
    return new Set((process.env.SERVER_SETTINGS_LOCKED ?? "").split(",").filter(Boolean));
  },
  get appOrigin() {
    return appOrigin();
  },
  get uploadDir() {
    return process.env.UPLOAD_DIR ?? "./data/uploads";
  },
  get pdfDir() {
    return process.env.PDF_DIR ?? "./data/pdfs";
  },
  get maxUploadBytes() {
    return Math.min(int("MAX_UPLOAD_MB", HARD_MAX_UPLOAD_MB), HARD_MAX_UPLOAD_MB) * 1024 * 1024;
  },
  get maxUploadMb() {
    return this.maxUploadBytes / 1024 / 1024;
  },
  get maxSessionUploadBytes() {
    return int("MAX_SESSION_UPLOAD_MB", 900) * 1024 * 1024;
  },
  get uploadWindowBytes() {
    return int("UPLOAD_WINDOW_MB", 900) * 1024 * 1024;
  },
  get downloadWindowBytes() {
    return int("DOWNLOAD_WINDOW_MB", 1200) * 1024 * 1024;
  },
  get storageReserveBytes() {
    return int("STORAGE_RESERVE_MB", 2048) * 1024 * 1024;
  },
  get maxModelsPerSession() {
    return int("MAX_MODELS_PER_SESSION", 20);
  },
  get uploadRetentionHours() {
    return int("UPLOAD_RETENTION_HOURS", 48);
  },
  get fileRetentionDays() {
    return int("FILE_RETENTION_DAYS", 30);
  },
  /** Mirrors the worker: the environment can only shorten the 90 days. */
  get quotationRetentionDays() {
    return Math.min(int("QUOTATION_RETENTION_DAYS", 90), 90);
  },
  // Contact form sender until admin → Settings → Email is saved (see
  // lib/mail-settings.ts, which reads RESEND_API_KEY / MAIL_TO itself). No
  // default: without one, mail stays off until the owner sets a sender.
  get contactFrom() {
    return (process.env.CONTACT_FROM ?? "").trim();
  },
  // Optional Telegram order notifications. Empty values disable notifications
  // without affecting checkout.
  get telegramBotToken() {
    return process.env.TELEGRAM_BOT_TOKEN ?? "";
  },
  get telegramChatId() {
    return process.env.TELEGRAM_CHAT_ID ?? "";
  },
  get telegramMessageThreadId() {
    const raw = process.env.TELEGRAM_MESSAGE_THREAD_ID;
    if (!raw) return undefined;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  },
  // Shiprocket rate calculator, when admin → Shipping hasn't been saved (see
  // lib/shipping-settings.ts, which reads SHIPROCKET_EMAIL/PASSWORD itself).
  get shiprocketPickupPincode() {
    return (process.env.SHIPROCKET_PICKUP_PINCODE ?? "").trim();
  },
};
