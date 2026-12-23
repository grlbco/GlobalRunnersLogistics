import "server-only";
import { adminDb } from "./admin";
import type { Stage } from "./stages";

/**
 * Everything that enters the CRM from Instantly, Quo or the website goes through here,
 * so a message is stored once (unique external id) and stage moves stay forward-only.
 */
const RANK: Record<Stage, number> = {
  new: 0, contacted: 1, replied: 2, interested: 3, form_sent: 4, chasing: 4.5, to_call: 4.8, bad_number: 4.85, new_number: 4.9, applied: 5, qualified: 6, documents: 6.5, sent_to_ken: 7, hired: 8,
  nurture: 1.5, not_fit: 9, not_interested: 9, unsubscribed: 10, bounced: 10,
};
const TERMINAL = new Set<Stage>(["hired", "not_fit", "unsubscribed", "bounced"]);

/** Automatic moves only go forward; opt-out/bounce always win. Humans can move anywhere (via the UI). */
export function advance(current: Stage, next: Stage): Stage {
  if (next === "unsubscribed" || next === "bounced") return next;
  if (TERMINAL.has(current)) return current;
  return RANK[next] > RANK[current] ? next : current;
}

export type Contact = { id: string; stage: Stage; email: string | null; phone: string | null; cell_phone: string | null; do_not_contact: boolean; sms_consent: boolean; agent_mode: string; first_name: string | null; bad_phones?: string[] | null };
const COLS = "id, stage, email, phone, cell_phone, do_not_contact, sms_consent, agent_mode, first_name, bad_phones";

export async function contactByEmail(email: string): Promise<Contact | null> {
  const { data } = await adminDb().from("contacts").select(COLS).eq("email", email.toLowerCase()).maybeSingle();
  return data as Contact | null;
}

export async function contactByPhone(phone: string): Promise<Contact | null> {
  const { data } = await adminDb().from("contacts").select(COLS).or(`phone.eq.${phone},cell_phone.eq.${phone}`).limit(1).maybeSingle();
  return data as Contact | null;
}

export async function createInboundContact(p: { email?: string; phone?: string; source: string }): Promise<Contact> {
  const { data, error } = await adminDb()
    .from("contacts")
    .insert({ email: p.email?.toLowerCase() ?? null, cell_phone: p.phone ?? null, source: p.source, stage: "replied", tags: ["inbound"] })
    .select(COLS)
    .single();
  if (error) throw error;
  const { emit } = await import("@/lib/automations/engine");
  await emit("contact_created", data.id, { source: p.source });
  return data as Contact;
}

export async function moveStage(contact: Contact, next: Stage, actor = "system", extra: Record<string, unknown> = {}, force = false) {
  // The caller may have loaded the card seconds ago (the assistant takes a while to write). Go by what it is NOW,
  // so a form submitted or a card dragged in the meantime is never undone.
  const { data: live } = await adminDb().from("contacts").select("stage").eq("id", contact.id).maybeSingle();
  if (live?.stage) contact = { ...contact, stage: live.stage as Stage };
  const to = force && !TERMINAL.has(contact.stage) && contact.stage !== "applied" ? next : advance(contact.stage, next);
  const patch: Record<string, unknown> = { ...extra };
  if (to !== contact.stage) Object.assign(patch, { stage: to, stage_changed_at: new Date().toISOString() });
  if (Object.keys(patch).length) await adminDb().from("contacts").update(patch).eq("id", contact.id);
  if (to !== contact.stage) {
    await adminDb().from("activities").insert({ contact_id: contact.id, type: "stage_changed", data: { from: contact.stage, to }, actor });
    const { emit } = await import("@/lib/automations/engine");
    await emit("stage_changed", contact.id, { from: contact.stage, to });
  }
  return { ...contact, ...patch, stage: to } as Contact;
}

export async function activity(contactId: string, type: string, data: Record<string, unknown> = {}, actor = "system") {
  await adminDb().from("activities").insert({ contact_id: contactId, type, data, actor });
}

export async function logEvent(source: "instantly" | "quo" | "website" | "system", type: string, payload: unknown, contactId?: string | null, externalId?: string | null) {
  await adminDb().from("events").insert({ source, type, payload, contact_id: contactId ?? null, external_id: externalId ?? null, processed_at: new Date().toISOString() });
}

async function conversationFor(contactId: string, channel: "email" | "sms" | "call", externalId?: string | null) {
  const db = adminDb();
  if (externalId) {
    const { data } = await db.from("conversations").select("id").eq("channel", channel).eq("external_id", externalId).maybeSingle();
    if (data) return data.id as string;
    // adopt a thread we started from the CRM before the provider gave us its id
    const { data: loose } = await db.from("conversations").select("id").eq("contact_id", contactId).eq("channel", channel).is("external_id", null).limit(1).maybeSingle();
    if (loose) {
      await db.from("conversations").update({ external_id: externalId }).eq("id", loose.id);
      return loose.id as string;
    }
    const { data: created } = await db.from("conversations").insert({ contact_id: contactId, channel, external_id: externalId }).select("id").single();
    return created?.id as string;
  }
  // no provider id: continue the contact's latest thread on this channel
  const { data } = await db.from("conversations").select("id").eq("contact_id", contactId).eq("channel", channel).order("last_message_at", { ascending: false, nullsFirst: false }).limit(1).maybeSingle();
  if (data) return data.id as string;
  const { data: created } = await db.from("conversations").insert({ contact_id: contactId, channel }).select("id").single();
  return created?.id as string;
}

export type NewMessage = {
  contactId: string;
  channel: "email" | "sms" | "call";
  direction: "inbound" | "outbound";
  author: "lead" | "campaign" | "agent" | "human" | "system";
  authorId?: string | null;
  subject?: string | null;
  body: string;
  externalId?: string | null;
  threadId?: string | null;
  status?: string;
  meta?: Record<string, unknown>;
  at?: string;
};

/** Inserts a message once. Returns the new row id, or null if it was already stored. */
export async function recordMessage(m: NewMessage): Promise<string | null> {
  const db = adminDb();
  const conversationId = await conversationFor(m.contactId, m.channel, m.threadId);
  const at = m.at ?? new Date().toISOString();
  const { data, error } = await db
    .from("messages")
    .insert({
      contact_id: m.contactId, conversation_id: conversationId, channel: m.channel, direction: m.direction, author: m.author,
      author_id: m.authorId ?? null, subject: m.subject ?? null, body: m.body, external_id: m.externalId ?? null,
      status: m.status ?? (m.direction === "inbound" ? "received" : "sent"), meta: m.meta ?? {}, created_at: at,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return null; // already stored
    throw error;
  }
  await db.from("conversations").update({ last_message_at: at, unread: m.direction === "inbound" }).eq("id", conversationId);
  await db.from("contacts").update(m.direction === "inbound" ? { last_inbound_at: at } : { last_outbound_at: at }).eq("id", m.contactId);
  return data.id as string;
}

/** STOP-style keywords + plain-language requests. Checked in code before any assistant reply. */
const OPT_OUT = /^\s*(stop[\s,.!]+(please|pls|now|it)|stop|stopall|unsubscribe|cancel|end|quit|revoke|opt[\s-]?out)\s*[.!]*\s*$/i;
const OPT_OUT_PHRASES = /\b(don'?t (text|email|contact|message) me|stop (texting|emailing|messaging|contacting)|remove me|take me off|unsubscribe me|leave me alone|do not contact|remove (this|my|the|our) (e-?mail|number|address|name)|remove (us )?from your|take (my|this) (e-?mail|number|name)( address)? off|unsub?scri(be|ption)|unsuscribe)\b/i;
/** "Please don't email", unless they only want another channel ("...text me instead"). */
const PLEASE_DONT = /\bplease (don'?t|do not) (text|e-?mail|contact|message|send)\b(?![^.\n]{0,40}\b(text|call|e-?mail|message) me\b)/i;
/** The first line the driver typed ("Stop" above a signature, "STOP." on a phone). */
const firstLine = (text: string) => text.split(/\r?\n/).map((l) => l.replace(/[*_~]/g, "").trim()).find(Boolean) ?? "";
export const isOptOut = (raw: string) => {
  const text = raw.replace(/[’‘]/g, "'"); // iPhones type ’
  return OPT_OUT.test(text) || OPT_OUT.test(firstLine(text)) || OPT_OUT_PHRASES.test(text) || PLEASE_DONT.test(text);
};

export async function suppress(contact: Contact, channel: "email" | "sms", reason: "stop" | "unsubscribe" | "bounce" | "complaint" | "manual" | "wrong_person") {
  const db = adminDb();
  const value = channel === "email" ? contact.email : contact.cell_phone ?? contact.phone;
  if (value) await db.from("suppressions").upsert({ channel, value, reason }, { onConflict: "channel,value", ignoreDuplicates: true });
  const patch = channel === "email" ? { email_consent: false } : { sms_consent: false };
  await db.from("contacts").update({ ...patch, ...(reason === "bounce" ? {} : { do_not_contact: true }) }).eq("id", contact.id);
  await db.from("outbox").update({ status: "cancelled", error: `suppressed: ${reason}` }).eq("contact_id", contact.id).in("status", ["pending", "draft"]);
  await db.from("followups").update({ status: "cancelled" }).eq("contact_id", contact.id).eq("status", "pending");
  await activity(contact.id, "suppressed", { channel, reason });
}

export async function isSuppressed(channel: "email" | "sms", value: string | null | undefined) {
  if (!value) return true;
  const { data } = await adminDb().from("suppressions").select("id").eq("channel", channel).eq("value", value).maybeSingle();
  return !!data;
}
