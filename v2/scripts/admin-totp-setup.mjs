#!/usr/bin/env node
// Generates the admin 2FA secret (ADMIN_TOTP_SECRET) LOCALLY — it never leaves
// this machine except when you paste it into Vercel and your authenticator app.
//
//   node scripts/admin-totp-setup.mjs            → new secret + setup steps
//   node scripts/admin-totp-setup.mjs --check S  → print the current code for S,
//                                                  to compare with your phone
//
// Standard TOTP (SHA1, 6 digits, 30s) — works with Google Authenticator,
// Microsoft Authenticator, Bitwarden, 1Password, Authy, Aegis…
import crypto from "node:crypto";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const enc = (buf) => {
  let bits = 0, value = 0, out = "";
  for (const b of buf) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return bits ? out + B32[(value << (5 - bits)) & 31] : out;
};
const dec = (s) => {
  const c = s.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0, value = 0; const out = [];
  for (const ch of c) {
    const i = B32.indexOf(ch); if (i < 0) throw new Error(`invalid base32 character "${ch}"`);
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
};
const code = (key, step) => {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", key).update(msg).digest();
  const o = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
};
const now = () => Math.floor(Date.now() / 30000);

const i = process.argv.indexOf("--check");
if (i > 0) {
  const key = dec(process.argv[i + 1] || "");
  if (key.length < 16) { console.error("Secret too short (need ≥128 bits)."); process.exit(1); }
  console.log(`Current code: ${code(key, now())}  (changes every 30s; compare with the app)`);
  process.exit(0);
}

const secret = enc(crypto.randomBytes(20)); // 160 bits, RFC 4226 recommendation
const grouped = secret.match(/.{1,4}/g).join(" ");
const uri = `otpauth://totp/${encodeURIComponent("Cocos Apartments:admin")}?secret=${secret}&issuer=${encodeURIComponent("Cocos Apartments")}&algorithm=SHA1&digits=6&period=30`;

console.log(`
ADMIN 2FA SETUP — keep this window private, then close it.

1) Authenticator app → "+" → "Enter a setup key" (NOT "Scan QR"):
     Account name:  Cocos admin
     Key:           ${grouped}
     Type:          Time-based
   (Apps that accept a link can use:  ${uri})

2) Check the app now shows:  ${code(dec(secret), now())}
   (it may already have rolled to the next code — re-run with --check to compare)

3) Vercel → direct-booking → Settings → Environment Variables → Add:
     Key:   ADMIN_TOTP_SECRET
     Value: ${secret}
     Environment: Production (and Preview if you use admin there)
     Tick "Sensitive", Save.

4) Deployments → latest → ⋯ → Redeploy. From then on the admin login asks
   for password + 6-digit code, and every current session is signed out.

5) Save the key in your password manager as the BACKUP — if you lose the phone,
   that key re-adds the account on a new one. Never send it by email/chat.
`);
