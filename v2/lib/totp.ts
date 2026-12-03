import crypto from "crypto";

// RFC 6238 TOTP (the "6-digit code" of Google Authenticator / Bitwarden /
// Authy …), implemented on Node's crypto so the admin's second factor adds no
// third-party dependency. Parameters are the universal app defaults:
// HMAC-SHA1, 6 digits, 30-second steps — anything else breaks some apps.

const STEP_SEC = 30;
const DIGITS = 6;
/** Accept the previous/next step too, for phone↔server clock drift (±30s). */
const DRIFT_STEPS = 1;
/** 128 bits minimum (RFC 4226 §4); the setup script generates 160. */
const MIN_SECRET_BYTES = 16;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Decodes RFC 4648 base32 (case/space/padding tolerant). Null if malformed. */
export function base32Decode(input: string): Buffer | null {
  const clean = input.toUpperCase().replace(/[\s-]/g, "").replace(/=+$/, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** The decoded secret, or null if it is missing, malformed or too short. */
export function parseTotpSecret(raw: string | undefined | null): Buffer | null {
  if (!raw) return null;
  const key = base32Decode(raw);
  return key && key.length >= MIN_SECRET_BYTES ? key : null;
}

/** RFC 4226 HOTP value for one counter. */
export function hotp(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac("sha1", key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(bin).padStart(DIGITS, "0");
}

export function currentStep(nowMs = Date.now()): number {
  return Math.floor(nowMs / 1000 / STEP_SEC);
}

/**
 * Checks a submitted code against the steps around now. Returns the matching
 * time-step (so the caller can refuse to accept the same step twice — a code
 * seen over someone's shoulder or in a proxy log must not work again), or
 * null. Every candidate is compared in constant time.
 */
export function verifyTotp(key: Buffer, code: string, nowMs = Date.now()): number | null {
  const c = code.replace(/\s/g, "");
  if (!new RegExp(`^\\d{${DIGITS}}$`).test(c)) return null;
  const now = currentStep(nowMs);
  let matched: number | null = null;
  for (let step = now - DRIFT_STEPS; step <= now + DRIFT_STEPS; step++) {
    if (crypto.timingSafeEqual(Buffer.from(hotp(key, step)), Buffer.from(c)) && matched === null) {
      matched = step;
    }
  }
  return matched;
}

/** Seconds a used step must stay remembered: it can be accepted until now+DRIFT. */
export const TOTP_REPLAY_TTL_SEC = STEP_SEC * (2 * DRIFT_STEPS + 2);
