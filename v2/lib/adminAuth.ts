import crypto from "crypto";
import { parseTotpSecret } from "./totp";

// Minimal owner-only auth for the admin booking tools. A single shared password
// (ADMIN_PASSWORD) is exchanged for a short-lived, HMAC-signed session cookie so
// the password never rides in URLs or repeats on every request. The cookie is
// signed with BOOKING_APPROVAL_SECRET (already required for booking links), so
// no new signing secret is introduced. Admin is OFF unless BOTH are set.
// Sessions are also bound to the current password (see passwordEpoch), so
// rotating ADMIN_PASSWORD signs everyone out.

export const ADMIN_COOKIE = "db_admin";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
export const SESSION_TTL_SEC = SESSION_TTL_MS / 1000;

function signingSecret(): string | null {
  return process.env.BOOKING_APPROVAL_SECRET || null;
}

/**
 * Optional second factor: ADMIN_TOTP_SECRET (base32, from
 * scripts/admin-totp-setup.mjs). When set, sign-in needs password + 6-digit
 * code. Set-but-malformed is treated as a config error that turns admin OFF
 * (fail closed) — never as a silent fallback to password-only.
 */
export function isTotpEnabled(): boolean {
  return Boolean(process.env.ADMIN_TOTP_SECRET);
}

export function totpKey(): Buffer | null {
  return parseTotpSecret(process.env.ADMIN_TOTP_SECRET);
}

/** Why admin can't run, or null if it can. */
export function adminConfigProblem(): string | null {
  if (!process.env.ADMIN_PASSWORD || !signingSecret()) {
    return "Admin is not enabled. Set ADMIN_PASSWORD (and BOOKING_APPROVAL_SECRET) in the environment.";
  }
  if (isTotpEnabled() && !totpKey()) {
    return "ADMIN_TOTP_SECRET is set but is not a valid base32 secret of at least 128 bits. Regenerate it with scripts/admin-totp-setup.mjs.";
  }
  return null;
}

/** True only when a password AND a signing secret exist (and any 2FA secret is valid). */
export function isAdminConfigured(): boolean {
  return adminConfigProblem() === null;
}

/** Constant-time password check against ADMIN_PASSWORD. */
export function verifyPassword(input: string): boolean {
  const expected = process.env.ADMIN_PASSWORD || "";
  if (!expected || !input) return false;
  const a = Buffer.from(input);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * A short, secret-keyed fingerprint of the CURRENT admin password. It is mixed
 * into every session signature, so changing ADMIN_PASSWORD (and redeploying)
 * instantly invalidates every outstanding session — including an intruder's.
 * HMAC'd with the signing secret, so the value never reveals anything about
 * the password even if it shows up in a store key or log.
 */
export function passwordEpoch(): string {
  const s = signingSecret();
  const pw = process.env.ADMIN_PASSWORD || "";
  if (!s || !pw) return "";
  // The 2FA secret is part of the epoch too: re-enrolling an authenticator
  // (e.g. a lost phone) signs everyone out, like a password change does.
  const totp = process.env.ADMIN_TOTP_SECRET || "";
  return crypto
    .createHmac("sha256", s)
    .update(`admin-pw|${pw}|${totp}`)
    .digest("base64url")
    .slice(0, 16);
}

function sign(value: string): string {
  const s = signingSecret();
  const epoch = passwordEpoch();
  if (!s || !epoch) return "";
  return crypto.createHmac("sha256", s).update(`admin-session|${epoch}|${value}`).digest("hex");
}

/** Issues a signed `<expiryMs>.<hmac>` session token. */
export function issueSession(): string {
  const exp = String(Date.now() + SESSION_TTL_MS);
  return `${exp}.${sign(exp)}`;
}

/** Verifies a session cookie's signature and that it hasn't expired. */
export function verifySession(cookieValue: string | undefined | null): boolean {
  if (!cookieValue) return false;
  const dot = cookieValue.lastIndexOf(".");
  if (dot <= 0) return false;
  const exp = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = sign(exp);
  if (!expected) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  if (!crypto.timingSafeEqual(a, b)) return false;
  return Number(exp) > Date.now();
}

/** Reads a single cookie value from a request's Cookie header. */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

/** Set-Cookie header value for the session (HttpOnly, Secure, scoped to /api/admin). */
export function sessionCookieHeader(value: string, maxAgeSec = SESSION_TTL_SEC): string {
  return `${ADMIN_COOKIE}=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/api/admin; Max-Age=${Math.round(maxAgeSec)}`;
}

/** Set-Cookie header value that deletes the session cookie (sign out). */
export function clearSessionCookieHeader(): string {
  return `${ADMIN_COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/api/admin; Max-Age=0`;
}
