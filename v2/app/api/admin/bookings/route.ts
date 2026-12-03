import {
  MAX_BLOCK_DATES,
  audit,
  blockDates,
  claimOnce,
  deleteConfirmedBooking,
  getActiveHolds,
  getBookingPii,
  getConfirmedBookings,
  getManualBlocks,
  isStoreConfigured,
  releaseHold,
  unblockDates,
} from "@/lib/bookingStore";
import {
  ADMIN_COOKIE,
  adminConfigProblem,
  clearSessionCookieHeader,
  isAdminConfigured,
  isTotpEnabled,
  issueSession,
  passwordEpoch,
  readCookie,
  sessionCookieHeader,
  totpKey,
  verifyPassword,
  verifySession,
} from "@/lib/adminAuth";
import {
  CALENDAR_CSS,
  buildDayCells,
  renderCalendar,
  resolveView,
} from "@/lib/adminCalendar";
import { addDaysYmd, isValidYmd, propertyToday } from "@/lib/availability";
import { getRawBusyRanges } from "@/lib/ical";
import { clientIp, firstExceeded, hashId, rateCount, rateLimit } from "@/lib/rateLimit";
import { getResendClient } from "@/lib/resend";
import { TOTP_REPLAY_TTL_SEC, verifyTotp } from "@/lib/totp";
import { siteConfig } from "@/content/siteConfig";

// Owner-only admin for this site's calendar. Two jobs:
//
//  1. CALENDAR — see every night in the booking window with what is holding it
//     (direct booking, Airbnb, Booking.com, a live pay link, or a block you
//     made), and open/close nights by hand. The motivating case is turnover
//     time: a booking ends on the 14th and there's no time to clean before a
//     new arrival, so the 14th gets blocked and the next guest arrives on the
//     15th at the earliest.
//  2. BOOKINGS — list confirmed direct bookings, REOPEN (delete) one, and
//     one-click the cleaning buffer on either side of a stay.
//
// Guarded by a password → short-lived signed cookie (lib/adminAuth). The
// session cookie is SameSite=Lax and the CSP sets `form-action 'self'`, so a
// third-party page can't drive these POSTs on the owner's behalf.
//
// Everything here is server-rendered HTML with no client JS, which keeps it
// compatible with the site's strict nonce-based CSP (see middleware.ts).
//
// Reach: a manual block affects THIS site immediately, and reaches Airbnb /
// Booking.com through the published feed at /api/calendar.ics whenever they
// next re-import it (they poll every few hours). Reopening a booking is
// likewise a this-site-only action — it does not refund or notify anyone.

export const dynamic = "force-dynamic";

const SELF = "/api/admin/bookings";

// Brute-force defence, two layers:
//  - per IP: 8 attempts / 5 min (slows a single machine);
//  - GLOBAL: 20 failed attempts / hour across ALL IPs, after which sign-in is
//    refused for everyone — even with the right password — until the window
//    ends. This is what stops a botnet that rotates through thousands of IPs.
// Trade-off: an attacker can keep the owner locked out of this page. That is
// deliberate — a lockout costs some convenience (bookings keep flowing via the
// emailed approve links), a guessed password costs the calendar and guest PII.
// The owner is emailed when the lock trips, and rotating ADMIN_PASSWORD +
// redeploying resets it at once (the key is scoped to the password epoch).
const GLOBAL_FAIL_LIMIT = 20;
const GLOBAL_FAIL_WINDOW_SEC = 60 * 60;

export async function GET(req: Request) {
  if (!isAdminConfigured()) return page("Admin unavailable", `<p>${escapeHtml(adminConfigProblem() ?? "")}</p>`, 503);
  if (!isStoreConfigured()) return page("Store off", `<p>${STORE_OFF}</p>`, 503);

  if (!verifySession(readCookie(req, ADMIN_COOKIE))) return loginPage();
  const params = new URL(req.url).searchParams;
  return adminPage({
    confirmCode: params.get("confirm") ?? undefined,
    view: params.get("view"),
  });
}

export async function POST(req: Request) {
  if (!isAdminConfigured()) return page("Admin unavailable", `<p>${escapeHtml(adminConfigProblem() ?? "")}</p>`, 503);
  if (!isStoreConfigured()) return page("Store off", `<p>${STORE_OFF}</p>`, 503);

  const form = await req.formData().catch(() => null);
  const action = (form?.get("action") as string) ?? "";

  if (action === "login") {
    const rl = await firstExceeded([
      { key: `admin:login:${hashId(clientIp(req))}:5m`, limit: 8, windowSec: 300 },
    ]);
    if (rl) {
      await audit("rate.limited", { endpoint: "admin.login" });
      return loginPage("Too many attempts. Wait a few minutes and try again.", 429);
    }

    const globalKey = `admin:loginfail:${passwordEpoch()}:1h`;
    if ((await rateCount(globalKey)) >= GLOBAL_FAIL_LIMIT) {
      await audit("rate.limited", { endpoint: "admin.login.global" });
      return loginPage(LOCKED_MSG, 429);
    }

    const passwordOk = verifyPassword((form?.get("password") as string) ?? "");
    // The code is only checked (and its time-step only "spent") once the
    // password is right — otherwise a password typo would burn the owner's
    // valid code and force a 30s wait for the next one.
    const codeOk = passwordOk && (await checkSecondFactor((form?.get("code") as string) ?? ""));

    if (!passwordOk || !codeOk) {
      const fails = await rateLimit(globalKey, GLOBAL_FAIL_LIMIT, GLOBAL_FAIL_WINDOW_SEC);
      await audit(passwordOk ? "admin.totp_failed" : "admin.login_failed", {});
      // Right password + wrong code is the one failure that tells us something
      // specific: the password itself is known to someone. Tell the owner —
      // once per hour, so a flood can't turn this into an email bomb.
      if (passwordOk && !codeOk) {
        const first = await rateLimit(`admin:totpfail-alert:${passwordEpoch()}:1h`, 1, 3600);
        if (first.ok) {
          await notifyOwner(req, "⚠️ Admin password was CORRECT but the 2FA code was wrong", [
            "Someone entered the right admin password, but the 6-digit authenticator code was wrong, so they were NOT let in.",
            "If this wasn't you mistyping a code, your admin password is known to someone else. Change ADMIN_PASSWORD in Vercel and redeploy.",
          ]);
        }
      }
      // remaining hits 0 exactly once per window: the failure that trips the lock.
      if (fails.ok && fails.remaining === 0) {
        await audit("admin.locked", { failures: GLOBAL_FAIL_LIMIT });
        await notifyOwner(req, "⚠️ Admin sign-in LOCKED — repeated wrong passwords", [
          `${GLOBAL_FAIL_LIMIT} wrong passwords were tried on the admin page within the last hour, so sign-in is now locked for up to an hour.`,
          "If this wasn't you, someone is trying to guess the password. Consider changing ADMIN_PASSWORD in Vercel and redeploying — that also lifts the lock immediately.",
        ]);
      }
      return loginPage(isTotpEnabled() ? "Wrong password or code." : "Wrong password.", 401);
    }
    await audit("admin.login", { twoFactor: isTotpEnabled() });
    await notifyOwner(req, "New sign-in to the bookings admin", [
      isTotpEnabled()
        ? "Someone just signed in to the admin page with the correct password and authenticator code."
        : "Someone just signed in to the admin page with the correct password.",
      "If this wasn't you: change ADMIN_PASSWORD in Vercel and redeploy straight away — that signs every session out — then check the calendar and bookings.",
    ]);
    return new Response(null, {
      status: 303,
      headers: { Location: SELF, "Set-Cookie": sessionCookieHeader(issueSession()) },
    });
  }

  if (action === "logout") {
    await audit("admin.logout", {});
    return new Response(null, {
      status: 303,
      headers: { Location: SELF, "Set-Cookie": clearSessionCookieHeader() },
    });
  }

  // Every other action requires a valid session.
  if (!verifySession(readCookie(req, ADMIN_COOKIE))) return loginPage("Please sign in.", 401);

  // The month the owner was looking at, echoed back so an action doesn't jump
  // them to today.
  const view = (form?.get("view") as string) ?? null;

  if (action === "reopen") {
    const orderCode = ((form?.get("orderCode") as string) ?? "").trim();
    if (!orderCode) return adminPage({ notice: "No booking specified.", view });
    // Deliberate-act check: the owner must retype the last 4 characters of the
    // order code, so a mis-click (or a hurried intruder) can't free the dates
    // of a guest who has already paid.
    const typed = ((form?.get("confirmTail") as string) ?? "").trim();
    if (typed !== orderTail(orderCode)) {
      return adminPage({
        notice: "Nothing changed — type the last 4 characters of the order code to confirm.",
        confirmCode: orderCode,
        view,
      });
    }
    const removed = await deleteConfirmedBooking(orderCode);
    await audit("booking.reopened", { orderCode, removed });
    if (removed) {
      await notifyOwner(req, `Booking ${orderCode} was reopened in the admin`, [
        `Order ${orderCode} was deleted from the website and its dates are free again.`,
        "If this wasn't you, someone has access to the admin: change ADMIN_PASSWORD in Vercel, redeploy, and check for a double booking.",
      ]);
    }
    return adminPage({
      notice: removed
        ? `✓ Reopened order ${escapeHtml(orderCode)}. Those dates are now free on the website.`
        : `Order ${escapeHtml(orderCode)} was not found (already reopened?).`,
      view,
    });
  }

  if (action === "reveal") {
    const orderCode = ((form?.get("orderCode") as string) ?? "").trim();
    if (!orderCode) return adminPage({ notice: "No booking specified.", view });
    await audit("pii.revealed", { orderCode, field: "taxId" });
    return adminPage({ revealId: orderCode, view });
  }

  if (action === "release") {
    const holdId = ((form?.get("holdId") as string) ?? "").trim();
    if (!holdId) return adminPage({ notice: "No hold specified.", view });
    const { released, pendingRemoved } = await releaseHold(holdId);
    await audit("hold.released", { holdId, released, pendingRemoved });
    return adminPage({
      notice: released
        ? `✓ Released the hold. Those dates are free again${pendingRemoved ? " and the unpaid order's details were deleted" : ""}.`
        : "That hold was not found (already expired or released?).",
      view,
    });
  }

  if (action === "block" || action === "unblock") {
    const { dates, rejected } = cleanDates(form?.getAll("dates") ?? []);
    if (dates.length === 0) {
      return adminPage({
        notice: rejected
          ? "Those dates are outside the booking window — nothing changed."
          : "No nights selected. Tick one or more days first.",
        view,
      });
    }
    if (dates.length > MAX_BLOCK_DATES) {
      return adminPage({
        notice: `Too many nights at once (max ${MAX_BLOCK_DATES}). Split it into smaller batches.`,
        view,
      });
    }

    // A store hiccup here must not hand the owner a stack trace: this page is
    // how they fix the calendar, so it has to stay usable and say what failed.
    let changed: number;
    try {
      changed = action === "block" ? await blockDates(dates) : await unblockDates(dates);
    } catch (err) {
      console.error(`[admin] ${action} failed:`, err);
      return adminPage({
        notice: "Could not reach the booking store — nothing changed. Try again in a moment.",
        view,
      });
    }
    await audit(action === "block" ? "dates.blocked" : "dates.unblocked", {
      count: dates.length,
      changed,
      first: dates[0],
      last: dates[dates.length - 1],
    });

    const what = `${changed} night${changed === 1 ? "" : "s"}`;
    let notice: string;
    if (changed === 0) {
      notice =
        action === "block"
          ? "Those nights were already blocked — nothing changed."
          : "Those nights weren't blocked — nothing changed.";
    } else if (action === "block") {
      notice = `✓ Blocked ${what}. They're closed on the website now, and will close on Airbnb / Booking.com once they re-read the feed.`;
    } else {
      notice = `✓ Reopened ${what}. They're bookable again on the website, and will reopen on the platforms once they re-read the feed.`;
    }
    return adminPage({ notice, view });
  }

  return adminPage({ notice: "Unknown action.", view });
}

// ---------------------------------------------------------------------------

/**
 * Filters posted date values down to real, bookable nights: valid YYYY-MM-DD,
 * not in the past, not past the horizon, deduped and sorted. Anything else is
 * dropped rather than trusted — this is a POST body, not the UI's word.
 */
function cleanDates(raw: FormDataEntryValue[]): { dates: string[]; rejected: boolean } {
  const today = propertyToday();
  const lastDay = addDaysYmd(today, siteConfig.calendarHorizonDays);
  const seen = new Set<string>();
  let rejected = false;
  for (const value of raw) {
    const v = typeof value === "string" ? value.trim() : "";
    if (isValidYmd(v) && v >= today && v <= lastDay) seen.add(v);
    else if (v) rejected = true;
  }
  return { dates: [...seen].sort(), rejected };
}

async function adminPage(opts: {
  notice?: string;
  confirmCode?: string;
  revealId?: string;
  view?: string | null;
}): Promise<Response> {
  const { notice, confirmCode, revealId } = opts;
  const today = propertyToday();
  const lastDay = addDaysYmd(today, siteConfig.calendarHorizonDays);
  const view = resolveView(opts.view, today, lastDay);

  const [ranges, manualMap, bookings, holds] = await Promise.all([
    getRawBusyRanges().catch((err) => {
      console.error("[admin] busy ranges failed:", err);
      return [];
    }),
    getManualBlocks(today).catch(() => ({})),
    getConfirmedBookings().catch(() => []),
    getActiveHolds().catch(() => []),
  ]);
  const manual = new Set(Object.keys(manualMap));

  const cells = buildDayCells(today, lastDay, ranges, manual, today);
  const calendar = renderCalendar({ self: SELF, cells, view, today, lastDay });

  const body = `
    ${
      isTotpEnabled()
        ? ""
        : `<p class="notice">⚠️ Two-factor sign-in is OFF — anyone with the password gets in. Set ADMIN_TOTP_SECRET (run <code>node scripts/admin-totp-setup.mjs</code>) and redeploy.</p>`
    }
    <div style="display:flex;justify-content:space-between;align-items:center;gap:12px">
      <h1>Calendar &amp; bookings</h1>
      <form method="POST" action="${SELF}">
        <input type="hidden" name="action" value="logout" />
        <button type="submit" class="chip">Sign out</button>
      </form>
    </div>
    ${notice ? `<p class="notice">${notice}</p>` : ""}
    ${calendar}
    ${renderHolds(holds, view)}
    ${await renderBookings(bookings, manual, { today, lastDay, view, confirmCode, revealId })}`;
  return page("Bookings admin", body);
}

function renderHolds(
  holds: Awaited<ReturnType<typeof getActiveHolds>>,
  view: string
): string {
  if (holds.length === 0) return "";
  const sorted = [...holds].sort((a, b) => a.checkin.localeCompare(b.checkin));
  const rows = sorted
    .map(
      (h) => `
        <tr>
          <td class="nowrap">${h.checkin} → ${h.checkout}</td>
          <td class="muted">expires ${escapeHtml(h.expiresAt)}</td>
          <td>
            <form method="POST" action="${SELF}" style="display:inline">
              <input type="hidden" name="action" value="release" />
              <input type="hidden" name="holdId" value="${escapeHtml(h.id)}" />
              <input type="hidden" name="view" value="${view.slice(0, 7)}" />
              <button type="submit" class="danger">Release</button>
            </form>
          </td>
        </tr>`
    )
    .join("");
  return `
    <h2>Pending pay links</h2>
    <table>
      <tr><th>Dates</th><th>Hold</th><th></th></tr>
      ${rows}
    </table>
    <p class="muted">
      A live checkout link for a guest who hasn't paid yet. It frees itself automatically once it expires —
      use "Release" to open the dates immediately and delete the unpaid order's guest details right away.
    </p>`;
}

async function renderBookings(
  bookings: Awaited<ReturnType<typeof getConfirmedBookings>>,
  manual: Set<string>,
  ctx: { today: string; lastDay: string; view: string; confirmCode?: string; revealId?: string }
): Promise<string> {
  const sorted = [...bookings].sort((a, b) => a.checkin.localeCompare(b.checkin));

  // Best-effort guest name (from the retained-PII key) to help identify a row.
  const withPii = await Promise.all(
    sorted.map(async (b) => ({ ...b, pii: await getBookingPii(b.id).catch(() => null) }))
  );

  const rows = withPii
    .map((b) => {
      const amt = b.amountCents != null ? `${(b.amountCents / 100).toFixed(2)}€` : "—";
      const who = b.pii?.guestName ? escapeHtml(b.pii.guestName) : "<span class=muted>—</span>";
      // ΑΦΜ / passport is masked by default (shoulder-surfing, screenshots,
      // an unattended laptop); revealing it is a deliberate, audited POST.
      const viewParam = `view=${encodeURIComponent(ctx.view.slice(0, 7))}`;
      const idKind = b.pii?.isForeign ? ' <span class="muted">(passport/ID)</span>' : "";
      const taxId = !b.pii?.taxId
        ? "<span class=muted>—</span>"
        : ctx.revealId === b.id
          ? `${escapeHtml(b.pii.taxId)}${idKind} <a href="${SELF}?${viewParam}" class="cancel">Hide</a>`
          : `<span class="nowrap">${escapeHtml(maskId(b.pii.taxId))}${idKind}</span>
             <form method="POST" action="${SELF}" style="display:inline">
               <input type="hidden" name="action" value="reveal" />
               <input type="hidden" name="orderCode" value="${escapeHtml(b.id)}" />
               <input type="hidden" name="view" value="${ctx.view.slice(0, 7)}" />
               <button type="submit" class="chip">Show</button>
             </form>`;
      // Two-step reopen (no inline JS, so it survives the strict CSP): the
      // "Reopen" link re-renders this row as a confirm prompt whose POST does
      // it. Both links carry the month being viewed so confirming or cancelling
      // doesn't scroll the calendar back to today.
      const control =
        ctx.confirmCode === b.id
          ? `<form method="POST" action="${SELF}" style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
               <input type="hidden" name="action" value="reopen" />
               <input type="hidden" name="orderCode" value="${escapeHtml(b.id)}" />
               <input type="hidden" name="view" value="${ctx.view.slice(0, 7)}" />
               <label class="muted" for="tail-${escapeHtml(b.id)}">Guest${amtNote(b.amountCents)} — not refunded. Type <strong>${escapeHtml(orderTail(b.id))}</strong> to confirm:</label>
               <input id="tail-${escapeHtml(b.id)}" name="confirmTail" class="tail" autocomplete="off" maxlength="4" required />
               <button type="submit" class="danger">Reopen</button>
               <a href="${SELF}?${viewParam}" class="cancel">Cancel</a>
             </form>`
          : `<a href="${SELF}?${viewParam}&amp;confirm=${encodeURIComponent(b.id)}" class="reopen">Reopen</a>`;
      return `
        <tr${ctx.confirmCode === b.id ? ' class="active"' : ""}>
          <td class="nowrap">${b.checkin} → ${b.checkout}</td>
          <td>${bufferControls(b.checkin, b.checkout, manual, ctx)}</td>
          <td>${who}</td>
          <td>${taxId}</td>
          <td>${amt}</td>
          <td class="muted">${escapeHtml(b.id)}</td>
          <td>${control}</td>
        </tr>`;
    })
    .join("");

  if (sorted.length === 0) {
    return `
      <h2>Confirmed bookings</h2>
      <p class="muted">No confirmed direct bookings. (Airbnb/Booking.com bookings are not listed here — they live in those platforms, but their dates do show in the calendar above.)</p>`;
  }

  return `
    <h2>Confirmed bookings</h2>
    <table>
      <tr><th>Dates</th><th>Turnover</th><th>Guest</th><th>ΑΦΜ / ID</th><th>Paid</th><th>Order</th><th></th></tr>
      ${rows}
    </table>
    <p class="muted">
      <strong>Turnover</strong> closes the night on either side of a stay so nobody arrives the day the last
      guest leaves (or leaves the day the next one arrives) — the cleaning gap. Click a chip to toggle it.
    </p>
    <p class="muted">“Reopen” deletes the booking from this site only and frees the dates immediately. It does not refund the guest or notify Airbnb/Booking.com.</p>`;
}

/**
 * The two one-click cleaning buffers around a stay.
 *
 * A stay of [10, 14) occupies the nights 10–13. Somebody could still check out
 * on the morning of the 10th (the arrival day) or check in on the 14th (the
 * departure day) — two same-day turnovers. Closing them means blocking the
 * night BEFORE check-in and the night OF checkout, which is what these do.
 */
function bufferControls(
  checkin: string,
  checkout: string,
  manual: Set<string>,
  ctx: { today: string; lastDay: string; view: string }
): string {
  const before = addDaysYmd(checkin, -1);
  const chips = [
    { date: before, label: "before" },
    { date: checkout, label: "after" },
  ]
    .filter((c) => c.date >= ctx.today && c.date <= ctx.lastDay)
    .map((c) => {
      const on = manual.has(c.date);
      const day = c.date.slice(8, 10);
      const month = c.date.slice(5, 7);
      return `<form method="POST" action="${SELF}" style="display:inline">
          <input type="hidden" name="action" value="${on ? "unblock" : "block"}" />
          <input type="hidden" name="dates" value="${c.date}" />
          <input type="hidden" name="view" value="${ctx.view.slice(0, 7)}" />
          <button type="submit" class="chip${on ? " on" : ""}"
            title="${on ? "Blocked" : "Block"} the night of ${c.date} (${c.label} this stay)">${
              on ? "✓ " : "+ "
            }${c.label} ${day}/${month}</button>
        </form>`;
    });
  return chips.length ? chips.join(" ") : `<span class="muted">—</span>`;
}

function loginPage(error?: string, status = 200): Response {
  const body = `
    <h1>Owner sign in</h1>
    ${error ? `<p class="notice">${escapeHtml(error)}</p>` : ""}
    <form method="POST" action="${SELF}">
      <input type="hidden" name="action" value="login" />
      <input type="password" name="password" placeholder="Admin password" autofocus autocomplete="current-password" required />
      ${
        isTotpEnabled()
          ? `<br/><input type="text" name="code" placeholder="6-digit code" inputmode="numeric" pattern="[0-9 ]{6,7}" maxlength="7" autocomplete="one-time-code" required class="code" />`
          : ""
      }
      <br/><button type="submit">Sign in</button>
    </form>`;
  return page("Sign in", body, status);
}

/**
 * The second factor. True when 2FA is off (password-only mode), or when the
 * code is valid AND its time-step had not been used before. Any store error
 * while recording the step → false (fail closed: no replay check, no entry).
 */
async function checkSecondFactor(code: string): Promise<boolean> {
  if (!isTotpEnabled()) return true;
  const key = totpKey();
  if (!key) return false;
  const step = verifyTotp(key, code);
  if (step === null) return false;
  try {
    return await claimOnce(`admin:totp:used:${passwordEpoch()}:${step}`, TOTP_REPLAY_TTL_SEC);
  } catch (err) {
    console.error("[admin] could not record TOTP step — refusing sign-in:", err);
    return false;
  }
}

const LOCKED_MSG =
  "Sign-in is temporarily locked after too many wrong passwords. Try again within the hour — or change ADMIN_PASSWORD in Vercel and redeploy to unlock now.";

/** Last 4 characters of an order code — what the owner retypes to confirm a reopen. */
function orderTail(orderCode: string): string {
  return orderCode.slice(-4);
}

function amtNote(amountCents: number | null | undefined): string {
  return amountCents != null ? ` paid ${(amountCents / 100).toFixed(2)}€` : "";
}

/** Masks an ΑΦΜ / document number down to its last 4 characters. */
function maskId(id: string): string {
  const t = id.replace(/\s+/g, "");
  return t.length <= 4 ? "••••" : `•••• ${t.slice(-4)}`;
}

/**
 * Best-effort security email to the owner. Never throws and never blocks the
 * admin action: a Resend outage must not lock the owner out or undo a change.
 */
async function notifyOwner(req: Request, subject: string, lines: string[]): Promise<void> {
  const to = process.env.OWNER_NOTIFICATION_EMAIL;
  const from = process.env.RESEND_FROM_EMAIL;
  if (!to || !from || !process.env.RESEND_API_KEY) return;
  const when = new Date().toLocaleString("en-GB", { timeZone: "Europe/Athens" });
  const ua = (req.headers.get("user-agent") || "unknown").slice(0, 200);
  const html = `
    <div style="font-family:system-ui,sans-serif;line-height:1.5;color:#1f2d2b">
      ${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}
      <p style="color:#888;font-size:13px">
        Time: ${escapeHtml(when)} (Athens)<br/>
        IP: ${escapeHtml(clientIp(req))}<br/>
        Browser: ${escapeHtml(ua)}
      </p>
    </div>`;
  try {
    await getResendClient().emails.send({ from, to, subject: `[${siteConfig.name}] ${subject}`, html });
  } catch (err) {
    console.error("[admin] security notification failed:", err);
  }
}

const STORE_OFF = "The booking store (KV) is not configured, so there are no direct bookings to manage.";

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width, initial-scale=1"/>
      <meta name="robots" content="noindex,nofollow"/>
      <title>${escapeHtml(title)} — ${escapeHtml(siteConfig.name)}</title>
      <style>
        body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:960px;margin:48px auto;padding:0 20px;color:#1f2d2b;line-height:1.5}
        h1{font-size:22px}
        table{border-collapse:collapse;margin:16px 0;width:100%}
        th,td{padding:8px 10px;border-bottom:1px solid #eee;text-align:left;vertical-align:middle}
        th{color:#888;font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
        input.code{padding:10px 12px;border:1px solid #ccc;border-radius:8px;font-size:18px;letter-spacing:.2em;width:100%;max-width:280px;margin:0 0 8px;font-family:ui-monospace,monospace}
        input[type=password]{padding:10px 12px;border:1px solid #ccc;border-radius:8px;font-size:15px;width:100%;max-width:280px;margin:8px 0}
        button{background:#c65a3a;color:#fff;border:0;border-radius:9999px;padding:9px 18px;font-weight:600;font-size:14px;cursor:pointer}
        button.danger{background:#b23b2e;padding:6px 14px;font-size:13px}
        button.chip{background:#f2f2f2;color:#555;border:1px solid #ddd;padding:3px 10px;font-size:12px;font-weight:600;white-space:nowrap}
        button.chip:hover{border-color:#c65a3a;color:#c65a3a}
        button.chip.on{background:#e3e3e3;color:#1f2d2b;border-color:#b9b9b9}
        form{margin:0}
        a.reopen{color:#b23b2e;font-weight:600;font-size:13px;text-decoration:none}
        a.reopen:hover{text-decoration:underline}
        a.cancel{color:#888;font-size:13px;text-decoration:none}
        input.tail{width:64px;padding:5px 8px;border:1px solid #ccc;border-radius:6px;font-size:14px;font-family:ui-monospace,monospace}
        tr.active{background:#fff4e5}
        td.nowrap{white-space:nowrap}
        .muted{color:#888;font-size:13px}
        .notice{background:#fff4e5;border:1px solid #f0c987;border-radius:8px;padding:10px 12px;font-size:14px}
        ${CALENDAR_CSS}
      </style></head><body>${body}</body></html>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } }
  );
}
