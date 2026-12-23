import "server-only";
import { textWithLinks } from "@/lib/email-html";
import { adminDb } from "./admin";
import { isSuppressed, recordMessage } from "./ingest";
import * as quo from "@/lib/integrations/quo";
import * as instantly from "@/lib/integrations/instantly";

/**
 * The only place that sends. Every check runs here right before the API call:
 * kill switch, do-not-contact, suppression list, consent, quiet hours (automatic sends), thread availability.
 */
import { isSendingOn } from "./sending";
/** @deprecated use isSendingOn() (env + CRM switch). */
export const sendingEnabled = () => process.env.SENDING_ENABLED === "true";

type Row = { id: string; contact_id: string; channel: "email" | "sms"; author: "agent" | "human" | "workflow"; author_id: string | null; subject: string | null; body: string; attempts: number; is_reply: boolean; created_at: string };

/**
 * Quiet hours apply only to texts WE start (follow-ups, automations): 8am–9pm driver time.
 * Replies to a driver who just messaged us go out 24/7. Email has no quiet hours.
 */
export function inQuietHours(tz: string | null, at = new Date()) {
  const hourIn = (zone: string) => Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", hour12: false }).formatToParts(at).find((p) => p.type === "hour")?.value ?? 12) % 24;
  // Unknown zone (new contact from a text, call or form): only when it's 8am–9pm everywhere in the lower 48 → 11am–9pm Eastern.
  if (!tz) {
    const ny = hourIn("America/New_York");
    return ny < 11 || ny >= 21;
  }
  const hour = hourIn(tz);
  return hour < 8 || hour >= 21;
}

/** "Re: x" for any subject, never "Re: Re: x". */
export const reSubject = (s: string) => `Re: ${s.replace(/^\s*((re|fwd?)\s*:\s*)+/i, "").trim()}`;

/** Subject of the first email in this driver's conversation (the campaign's opener), without "Re:". */
async function threadSubject(contactId: string): Promise<string | null> {
  const { data } = await adminDb()
    .from("messages")
    .select("subject")
    .eq("contact_id", contactId).eq("channel", "email").not("subject", "is", null).neq("subject", "")
    .order("created_at", { ascending: true }).limit(1).maybeSingle();
  const s = (data?.subject ?? "").replace(/^\s*((re|fwd?)\s*:\s*)+/i, "").trim();
  return s || null;
}

export type SendOutcome = { ok: true; messageId: string | null } | { ok: false; reason: string; retry?: boolean };

async function sendOne(row: Row): Promise<SendOutcome> {
  const db = adminDb();
  if (!(await isSendingOn())) return { ok: false, reason: "Sending is switched off (Settings → All sending, or SENDING_ENABLED)", retry: true };
  const { data: c } = await db.from("contacts").select("id, email, phone, cell_phone, bad_phones, timezone, do_not_contact, email_consent, sms_consent").eq("id", row.contact_id).single();
  if (!c) return { ok: false, reason: "Contact not found" };
  if (c.do_not_contact) return { ok: false, reason: "Contact is do-not-contact" };
  if (row.channel === "sms" && row.author !== "human" && !row.is_reply && inQuietHours(c.timezone)) return { ok: false, reason: "Follow-up waits for 8am in the driver's time zone", retry: true };

  if (row.channel === "sms") {
    row = { ...row, body: textWithLinks(row.body) };
    const to = c.cell_phone ?? c.phone;
    if (!to) return { ok: false, reason: "No phone number on this contact" };
    if ((c.bad_phones ?? []).includes(to)) return { ok: false, reason: "This number is marked as not working (Wrong number). Email them instead." };
    if (!c.sms_consent) return { ok: false, reason: "No text consent yet (driver must text us first or tick the form box)" };
    if (await isSuppressed("sms", to)) return { ok: false, reason: "Number is on the opt-out list" };
    const r = await quo.sendText(to!, row.body);
    const messageId = await recordMessage({ contactId: c.id, channel: "sms", direction: "outbound", author: row.author === "workflow" ? "system" : row.author, authorId: row.author_id, body: row.body, externalId: r.id ?? null, status: "sent" });
    return { ok: true, messageId };
  }

  if (!c.email_consent) return { ok: false, reason: "Email is off for this contact (unsubscribed)" };
  if (await isSuppressed("email", c.email)) return { ok: false, reason: "Email is on the opt-out list" };
  // Gmail and Outlook split a conversation when the subject changes, so every email
  // we send to a driver reuses the subject of the first email in the conversation.
  const rootSubject = await threadSubject(c.id);
  // Replies go in the existing Instantly thread from the inbox that's talking to the driver.
  // Always answer the DRIVER'S last email: Instantly addresses a reply to whoever sent the email it answers,
  // so answering one of our own sends it to our own inbox (found 2026-12-23: 209 emails never reached drivers).
  const { data: last } = await db
    .from("messages")
    .select("external_id, subject, meta")
    .eq("contact_id", c.id).eq("channel", "email").eq("direction", "inbound").not("external_id", "is", null).not("meta->>eaccount", "is", null)
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  const eaccount = (last?.meta as { eaccount?: string } | null)?.eaccount;
  if (!last?.external_id || !eaccount) {
    // no campaign thread (driver came by text, website or a form): send directly through Resend
    const { resendConfigured, sendDirectEmail } = await import("@/lib/integrations/resend");
    if (!c.email) return { ok: false, reason: "No email address" };
    if (!resendConfigured()) return { ok: false, reason: "No email thread yet and Resend isn't set up" };
    // Direct email only to people who engaged with us. Cold leads are emailed by Instantly campaigns, never from our main domain.
    const { count: engaged } = await db.from("messages").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("direction", "inbound");
    const { data: src } = await db.from("contacts").select("source").eq("id", c.id).single();
    if (!engaged && (!src?.source || src.source === "toss_import" || src.source === "manual")) return { ok: false, reason: "Never wrote to us: cold leads get email only through an Instantly campaign" };
    const { data: prev } = await db.from("messages").select("subject").eq("contact_id", c.id).eq("channel", "email").not("subject", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
    const subject = rootSubject ? reSubject(rootSubject) : row.subject ?? (prev?.subject ? reSubject(prev.subject) : "Driving with Global Runners");
    const r = await sendDirectEmail({ to: c.email, subject, text: row.body });
    const messageId = await recordMessage({ contactId: c.id, channel: "email", direction: "outbound", author: row.author === "workflow" ? "system" : row.author, authorId: row.author_id, subject, body: row.body, externalId: r.id ? `resend:${r.id}` : null, meta: { via: "resend" }, status: "sent" });
    return { ok: true, messageId };
  }
  const subject = reSubject(rootSubject ?? last.subject ?? row.subject ?? "Driving with Global Runners");
  const r = await instantly.replyToEmail({ eaccount, replyToUuid: last.external_id, subject, text: row.body });
  if (r.to_address_email_list && r.to_address_email_list.trim().toLowerCase() === eaccount.toLowerCase()) return { ok: false, reason: "Instantly addressed this email to our own inbox, not to the driver" };
  const messageId = await recordMessage({ contactId: c.id, channel: "email", direction: "outbound", author: row.author === "workflow" ? "system" : row.author, authorId: row.author_id, subject, body: row.body, externalId: r.id ?? null, meta: { eaccount }, status: "sent" });
  return { ok: true, messageId };
}

/** Claims and sends one outbox row. */
/** A person wrote to the driver: the assistant steps back for 2 hours so nobody talks over each other. */
export async function pauseAssistantForHuman(contactId: string, hours = 2) {
  const db = adminDb();
  await db.from("contacts").update({ agent_paused_until: new Date(Date.now() + hours * 3600_000).toISOString() }).eq("id", contactId);
  await db.from("outbox").update({ status: "cancelled", error: "a person replied" }).eq("contact_id", contactId).eq("author", "agent").in("status", ["draft", "pending"]);
}

const HICCUP = /timeout|timed out|aborted|fetch failed|network|ECONN|ENOTFOUND|socket|^\w+ (429|5\d\d)\b/i;

/** After a timeout the message may have gone out anyway; the sync then put it on the timeline. */
async function wentOutAnyway(row: Row) {
  const longest = (row.channel === "sms" ? textWithLinks(row.body) : row.body).split("\n").sort((a, b) => b.length - a.length)[0].trim().slice(0, 60).replace(/[%_\\]/g, "");
  const { data } = await adminDb().from("messages").select("id").eq("contact_id", row.contact_id).eq("channel", row.channel).eq("direction", "outbound").gte("created_at", row.created_at).ilike("body", `%${longest}%`).limit(1);
  return !!data?.length;
}

export async function processRow(id: string): Promise<SendOutcome> {
  const db = adminDb();
  const { data: row } = await db.from("outbox").update({ status: "sending" }).eq("id", id).eq("status", "pending").select("id, contact_id, channel, author, author_id, subject, body, attempts, is_reply, created_at").maybeSingle();
  if (!row) return { ok: false, reason: "Already sent or cancelled" };
  try {
    if (row.attempts > 0 && (await wentOutAnyway(row as Row))) {
      await db.from("outbox").update({ status: "sent", error: null }).eq("id", id);
      return { ok: true, messageId: null };
    }
    const out = await sendOne(row as Row);
    if (out.ok) {
      await db.from("outbox").update({ status: "sent", message_id: out.messageId, attempts: row.attempts + 1 }).eq("id", id);
      if (row.author === "human") await pauseAssistantForHuman(row.contact_id);
    }
    else if (out.retry) await db.from("outbox").update({ status: "pending", send_after: new Date(Date.now() + 30 * 60_000).toISOString(), error: out.reason }).eq("id", id);
    else await db.from("outbox").update({ status: "failed", error: out.reason, attempts: row.attempts + 1 }).eq("id", id);
    return out.ok ? out : { ...out, reason: friendlySendError(out.reason) };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    // A hiccup at Instantly or Quo: try again in 10 minutes, up to 4 times. (A person sees the error and decides themselves.)
    if (row.author !== "human" && row.attempts < 3 && HICCUP.test(reason)) {
      await db.from("outbox").update({ status: "pending", send_after: new Date(Date.now() + 10 * 60_000).toISOString(), error: reason.slice(0, 500), attempts: row.attempts + 1 }).eq("id", id);
      return { ok: false, reason: friendlySendError(reason), retry: true };
    }
    await db.from("outbox").update({ status: "failed", error: reason.slice(0, 500), attempts: row.attempts + 1 }).eq("id", id);
    return { ok: false, reason: friendlySendError(reason) };
  }
}

/** Turns raw provider errors into something the team can act on (the raw text stays in the outbox row). */
export function friendlySendError(reason: string): string {
  if (/quo 402|prepaid credits/i.test(reason)) return "Text not sent: the Quo account is out of prepaid credits. An admin needs to add credits in Quo (Settings → Billing). Meanwhile, copy the link and send it from your phone.";
  if (/quo 401|quo 403/i.test(reason)) return "Text not sent: the Quo connection was refused. An admin should check the Quo API key in the CRM settings.";
  if (/quo 429/i.test(reason)) return "Text not sent: Quo is limiting how fast we send. Try again in a minute.";
  return reason;
}

export async function processDue(limit = 20) {
  if (!(await isSendingOn())) return []; // everything waits while sending is off
  const { data } = await adminDb().from("outbox").select("id").eq("status", "pending").lte("send_after", new Date().toISOString()).order("send_after").limit(limit);
  const results = [];
  for (const r of data ?? []) results.push({ id: r.id, ...(await processRow(r.id)) });
  return results;
}
