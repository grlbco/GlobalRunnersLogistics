import "server-only";
import { adminDb } from "./admin";
import { activity, isSuppressed, moveStage, type Contact } from "./ingest";
import { stageLabel, type Stage } from "./stages";
import { phoneDisplay } from "./format";
import { anyClause, awaitingNumber, numberGiven, phoneIsBad, saysNumberIsDead, primaryPhone, PHONE_FIX_DAYS, type NumberGiven } from "./phone-numbers";
import { siteUrl } from "@/lib/site";
import { sendTelegram, esc, ownWords, DIVIDER } from "@/lib/integrations/telegram";

/**
 * Wrong number → New number.
 *
 * The recruiter drags a card to "Wrong number". That's the only way in: nothing marks a number as bad by itself.
 *   1. The number is put on the driver's bad list (never texted again) and the form chase stops.
 *   2. The assistant emails once a day, 7 days, in the same email thread, and keeps the conversation going if they ask something.
 *   3. A number arrives (email, text, a call from it, the profile, the form): emails stop, the card moves to
 *      "New number: call", the team gets a Telegram card and a call task.
 *   4. Nothing after 7 emails: Nurture, and the team is told.
 * The watchdog carries on with a sequence that got interrupted. It never starts one the recruiter didn't ask for.
 */
const HOUR = 3600_000;
const COLS = "id, stage, email, phone, cell_phone, bad_phones, phone_fix_started_at, do_not_contact, sms_consent, agent_mode, agent_paused_until, first_name, last_name, city, state, timezone";
type C = Contact & { last_name: string | null; city: string | null; state: string | null; timezone: string | null; phone_fix_started_at: string | null; agent_paused_until: string | null };

const load = async (id: string) => (await adminDb().from("contacts").select(COLS).eq("id", id).maybeSingle()).data as C | null;
const nameOf = (c: { first_name: string | null; last_name?: string | null }) => [c.first_name, c.last_name].filter(Boolean).join(" ") || "driver";
const link = (id: string) => `${siteUrl()}/crm/contacts/${id}`;

/** Cancels the emails that ask for a number: planned ones and one already written but not sent. */
export async function stopPhoneFix(contactId: string, why: string) {
  const db = adminDb();
  await db.from("followups").update({ status: "cancelled" }).eq("contact_id", contactId).eq("kind", "phone_fix").eq("status", "pending");
  await db.from("outbox").update({ status: "cancelled", error: why }).eq("contact_id", contactId).eq("author", "agent").eq("channel", "email").in("status", ["draft", "pending"]);
}

const closeCallTasks = (contactId: string) =>
  adminDb().from("tasks").update({ done_at: new Date().toISOString() }).eq("contact_id", contactId).is("done_at", null).ilike("title", "📞%");

/** The card landed in "Wrong number" (the stage itself is already saved). */
export async function startPhoneFix(contactId: string, actor: string) {
  const db = adminDb();
  const c = await load(contactId);
  if (!c) return;
  const bad = primaryPhone(c);
  const now = new Date().toISOString();
  // The form chase, waiting messages and "call this driver" tasks all rely on a number that doesn't work.
  await db.from("followups").update({ status: "cancelled" }).eq("contact_id", c.id).eq("status", "pending");
  await db.from("outbox").update({ status: "cancelled", error: "wrong number" }).eq("contact_id", c.id).eq("author", "agent").in("status", ["draft", "pending"]);
  await closeCallTasks(c.id);
  await db.from("contacts").update({
    bad_phones: [...new Set([...(c.bad_phones ?? []), ...(bad ? [bad] : [])])],
    phone_fix_started_at: now,
    agent_mode: "auto", // dropping the card here IS asking the assistant to take it
    agent_paused_until: null,
  }).eq("id", c.id);
  await activity(c.id, "number_bad", { phone: bad }, actor);

  const other = [c.cell_phone, c.phone].find((p) => p && p !== bad && !(c.bad_phones ?? []).includes(p));
  if (other) await db.from("tasks").insert({ contact_id: c.id, title: `📞 CALL: try the other number on file for ${nameOf(c)}, ${phoneDisplay(other)}`, due_at: now, created_by: "workflow" });

  const { canEmailContact } = await import("@/lib/agent/engine");
  if (c.do_not_contact || !c.email || !(await canEmailContact(c.id))) {
    await db.from("tasks").insert({ contact_id: c.id, title: `Wrong number and no way to email ${nameOf(c)}: find another contact`, due_at: now, created_by: "workflow" });
    return;
  }
  await planPhoneFix(c.id, { first: true });
}

type Ask = { contact_id: string; status: string; due_at: string; created_at: string };
const asksOf = async (ids: string[]) =>
  ((await adminDb().from("followups").select("contact_id, status, due_at, created_at").eq("kind", "phone_fix").in("contact_id", ids)).data ?? []) as Ask[];

/** Emails sent in this round, and when the last one was due. */
function progressOf(c: Pick<C, "id" | "phone_fix_started_at">, asks: Ask[]) {
  const start = new Date(c.phone_fix_started_at ?? 0).getTime();
  const rows = asks.filter((a) => a.contact_id === c.id && new Date(a.created_at).getTime() >= start);
  const past = rows.filter((r) => r.status !== "pending" && new Date(r.due_at).getTime() <= Date.now());
  return {
    sent: rows.filter((r) => r.status === "done" || r.status === "running").length,
    // "running" for 15+ min means the worker was cut off mid-way: count the day as used (never email twice) and move on
    waiting: rows.some((r) => r.status === "pending" || (r.status === "running" && Date.now() - new Date(r.due_at).getTime() < 15 * 60_000)),
    lastDue: past.length ? Math.max(...past.map((r) => new Date(r.due_at).getTime())) : null,
  };
}

/** Daytime Mon-Sat in the driver's zone: the first email goes out while the recruiter's call is still fresh. */
export function daytimeNow(tz: string | null, at = new Date()) {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: tz ?? "America/Chicago", hour: "numeric", hour12: false, weekday: "short" }).formatToParts(at);
  const h = Number(p.find((x) => x.type === "hour")?.value) % 24;
  return p.find((x) => x.type === "weekday")?.value !== "Sun" && h >= 8 && h < 20;
}

/** Plans the next daily email. Returns false when all 7 went out. */
export async function planPhoneFix(contactId: string, opts: { first?: boolean } = {}): Promise<boolean> {
  const db = adminDb();
  const c = await load(contactId);
  if (!c || c.stage !== "bad_number" || c.do_not_contact) return false;
  const { sent } = progressOf(c, await asksOf([c.id]));
  if (sent >= PHONE_FIX_DAYS) return false;
  const { inGoodWindow } = await import("@/lib/agent/engine");
  const now = Date.now();
  const due = opts.first
    ? daytimeNow(c.timezone) ? new Date(now + 5 * 60_000) : inGoodWindow(new Date(now), c.timezone) // 5 minutes to undo a wrong drag
    : inGoodWindow(new Date(now + 23 * HOUR), c.timezone);
  await db.from("followups").update({ status: "cancelled" }).eq("contact_id", c.id).eq("status", "pending");
  const { error } = await db.from("followups").insert({ contact_id: c.id, due_at: due.toISOString(), attempt: sent + 1, kind: "phone_fix", channel: "email", reason: `Ask for the right number, ${sent + 1} of ${PHONE_FIX_DAYS}` });
  if (error) throw new Error(`phone fix plan: ${error.message}`);
  return true;
}

/** We have a number to call. Stops the emails, moves the card, tells the team. Never throws on an alert. */
export async function receiveNumber(contactId: string, g: NumberGiven, p: { via: "email" | "text" | "call" | "form" | "profile"; said?: string; actor?: string }): Promise<C | null> {
  const db = adminDb();
  const c = await load(contactId);
  if (!c) return null;
  const old = primaryPhone(c);
  // already handled (e.g. the same number again in their signature)
  if (c.stage !== "bad_number" && !phoneIsBad(c) && g.phone === old) return c;
  const again = g.same || (c.bad_phones ?? []).includes(g.phone);
  const byDriver = p.via !== "profile";
  const patch: Record<string, unknown> = { cell_phone: g.phone, bad_phones: (c.bad_phones ?? []).filter((x) => x !== g.phone), phone_fix_started_at: null };
  // They gave it to us so we can reach them: same consent rule as any driver who sends their cell.
  // (A form has its own text-consent box, so a number typed there isn't consent by itself.)
  if (byDriver && p.via !== "form" && !again && !c.sms_consent && !(await isSuppressed("sms", g.phone))) Object.assign(patch, { sms_consent: true, sms_consent_source: `gave cell by ${p.via}` });
  const { error } = await db.from("contacts").update(patch).eq("id", c.id);
  if (error) throw new Error(`save new number: ${error.message}`);
  await stopPhoneFix(c.id, "got the number");
  const moved = await moveStage({ ...c, ...patch } as Contact, "new_number", p.actor ?? p.via, {}, c.stage === "not_interested"); // they said no before, now they send a number: call them
  await activity(c.id, "number_received", { phone: g.phone, old, via: p.via, again, others: g.others }, p.actor ?? p.via);
  await closeCallTasks(c.id);
  await db.from("tasks").insert({ contact_id: c.id, title: `📞 CALL: ${nameOf(c)}, ${again ? "says this number is right" : "new number"} ${phoneDisplay(g.phone)}`, due_at: new Date().toISOString(), created_by: "workflow" });
  if (byDriver) await numberAlert(c, g, { ...p, old, again, stage: moved.stage });
  return { ...c, ...moved } as C;
}

async function numberAlert(c: C, g: NumberGiven, p: { via: string; said?: string; old: string | null; again: boolean; stage: Stage }) {
  const { localTime } = await import("./timezones");
  const place = [c.city, c.state].filter(Boolean).join(", ");
  const time = localTime(c.timezone);
  const words = p.said ? ownWords(p.said) : "";
  const tel = (n: string) => `<a href="tel:${esc(n)}">${esc(phoneDisplay(n))}</a>`;
  await sendTelegram([
    p.again ? `🔁 <b>NUMBER CONFIRMED, TRY AGAIN</b>` : `📱 <b>NEW NUMBER</b> · call now`,
    DIVIDER,
    `👤 <b>${esc(nameOf(c))}</b>`,
    place || time ? `📍 ${esc([place, time ? `${time} there` : null].filter(Boolean).join(" · "))}` : null,
    `📞 ${tel(g.phone)}`,
    g.others.length ? `➕ Also gave: ${g.others.map(tel).join(", ")}` : null,
    p.again ? `${p.via === "email" || p.via === "form" ? "They say this number is right." : `They just ${p.via === "call" ? "called" : "texted"} from it.`} It was marked as not working.` : p.old && p.old !== g.phone ? `❌ Old: <s>${esc(phoneDisplay(p.old))}</s>` : null,
    words ? `\n💬 <b>They wrote</b>\n<blockquote>${esc(words)}</blockquote>` : null,
    `🤖 The card is in "${esc(stageLabel(p.stage))}".`,
  ].filter(Boolean).join("\n"), [[{ text: "👤 Open in GRL Command", url: link(c.id) }]]);
}

/** A driver wrote. If we're waiting for a number and there's one in their words, take it. */
export async function takeNumber(contact: Contact, own: string, via: "email" | "text"): Promise<Contact> {
  if (!awaitingNumber(contact)) return contact;
  const have = contact.stage === "new_number" && !phoneIsBad(contact);
  // Once we have a number, only one in the message itself counts, not the office line in their signature.
  let g = numberGiven(have || contact.stage === "not_interested" ? message(own) : own, contact.bad_phones ?? []);
  if (!g) return contact;
  if (have) {
    const { data } = await adminDb().from("activities").select("data").eq("contact_id", contact.id).eq("type", "number_received").order("created_at", { ascending: false }).limit(1).maybeSingle();
    const seen = new Set([contact.phone, contact.cell_phone, ...(((data?.data as { others?: string[] } | null)?.others) ?? [])]);
    const fresh = g.same ? [] : [g.phone, ...g.others].filter((p) => !seen.has(p));
    if (!fresh.length) return contact;
    g = { phone: fresh[0], same: false, others: fresh.slice(1) };
  }
  // A dead number sitting in their signature isn't an answer. Repeating it on purpose is.
  if (g.same && !repeatsOnPurpose(own)) return contact;
  return (await receiveNumber(contact.id, g, { via, said: own })) ?? contact;
}

/** What they typed, without the signature: the first paragraph (or the second, after a bare "Hi,"). */
const message = (own: string) => {
  const parts = own.split(/\n\s*\n|\n--/).map((x) => x.trim()).filter(Boolean);
  return (parts[0] ?? "").length < 12 && parts[1] && !/\d/.test(parts[0]) ? `${parts[0]}\n${parts[1]}` : parts[0] ?? "";
};

/** "it's 702-555-1234", "that number is right", or a reply that is nothing but the number. */
export function repeatsOnPurpose(own: string) {
  const first = message(own);
  const rest = first.replace(/[+\d().\-\s]/g, "");
  return (/\d{4}/.test(first) && rest.length < 25 && !saysNumberIsDead(first)) || anyClause(first, /\b(right|correct|same|good|works?|working|my) (number|phone|cell)\b|\b(number|phone|cell|that|it) (is|'?s) (right|correct|good|the same|working)\b|\btry (it )?again\b/i);
}

/** They reached us from a number: it works, whatever we thought of it. `at`: when, because old calls are synced again and again. */
export async function reachedUsFrom(contact: Contact, phone: string, via: "text" | "call", at: string): Promise<Contact> {
  if (contact.stage !== "bad_number" && !phoneIsBad(contact)) return contact;
  const c = await load(contact.id);
  if (c?.phone_fix_started_at && new Date(at).getTime() < new Date(c.phone_fix_started_at).getTime()) return contact; // from before the recruiter found it dead
  return (await receiveNumber(contact.id, { phone, same: (contact.bad_phones ?? []).includes(phone), others: [] }, { via })) ?? contact;
}

/** The driver says in words that the number we have is right (the assistant read it that way). */
export async function confirmNumber(contactId: string, said: string) {
  const c = await load(contactId);
  const phone = c && primaryPhone(c);
  if (c && phone) await receiveNumber(c.id, { phone, same: true, others: [] }, { via: "email", said });
}

/** A person moved the card out of "Wrong number": stop asking. Moving it back to work means the number is fine after all. */
export async function leavePhoneFix(contactId: string, to: string) {
  await stopPhoneFix(contactId, "card moved");
  if (["nurture", "not_fit", "not_interested", "unsubscribed", "bounced"].includes(to)) return;
  const c = await load(contactId);
  const p = c && primaryPhone(c);
  if (c) await adminDb().from("contacts").update({ phone_fix_started_at: null, bad_phones: (c.bad_phones ?? []).filter((x) => x !== p) }).eq("id", c.id);
}

/** Worker, every minute: keeps each "Wrong number" card moving, and closes it after the last email. */
export async function phoneFixWatch(): Promise<{ planned: number; ended: number }> {
  const db = adminDb();
  const res = { planned: 0, ended: 0 };
  const { data } = await db.from("contacts").select(`${COLS}, stage_changed_at`).eq("stage", "bad_number").eq("do_not_contact", false).not("email", "is", null).limit(1000);
  const cards = (data ?? []) as (C & { stage_changed_at: string })[];
  // one query per 60 cards, not one per card: this runs every minute
  const asks: Ask[] = [];
  for (let i = 0; i < cards.length; i += 60) asks.push(...(await asksOf(cards.slice(i, i + 60).map((c) => c.id))));
  for (const c of cards) {
    if (!c.phone_fix_started_at) {
      // The recruiter's drag was saved but the start got cut off. (Under 2 minutes it may still be saving.)
      if (Date.now() - new Date(c.stage_changed_at).getTime() < 2 * 60_000) continue;
      const { data: last } = await db.from("activities").select("actor").eq("contact_id", c.id).eq("type", "stage_changed").order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (!String(last?.actor ?? "").startsWith("user:")) continue; // only a person on the team starts this
      await startPhoneFix(c.id, String(last!.actor));
      res.planned++;
      continue;
    }
    if (c.agent_mode !== "auto") continue; // someone on the team took over
    const p = progressOf(c, asks);
    if (p.waiting) continue;
    const [{ data: busy }, { data: queued }] = await Promise.all([
      db.from("agent_runs").select("id").eq("contact_id", c.id).in("action", ["queued", "running"]).gte("created_at", new Date(Date.now() - HOUR).toISOString()).limit(1),
      db.from("outbox").select("id").eq("contact_id", c.id).in("status", ["draft", "pending", "sending"]).limit(1),
    ]);
    if (busy?.length || queued?.length) continue;
    if (p.sent < PHONE_FIX_DAYS) {
      const { canEmailContact } = await import("@/lib/agent/engine");
      if (!(await canEmailContact(c.id))) continue; // the team already has a task for this one
      await planPhoneFix(c.id, { first: p.lastDue === null });
      res.planned++;
      continue;
    }
    if (p.lastDue && Date.now() - p.lastDue < 24 * HOUR) continue; // give the last email a day
    const { scheduleNext, CHASE } = await import("@/lib/agent/engine");
    const parked = await moveStage(c, "nurture", "agent", { phone_fix_started_at: null }, true);
    await scheduleNext({ ...c, stage: parked.stage }, { linkOut: true, kind: "chase", attempt: CHASE.length, maxNudges: 0 }); // monthly email
    await activity(c.id, "number_not_received", { emails: p.sent }, "system");
    await sendTelegram(`📭 <b>No number after ${p.sent} emails</b>\n${DIVIDER}\n👤 <b>${esc(nameOf(c))}</b>\n\nMoved to Nurture. If they ever reply with a number, you'll get it here.`, [[{ text: "👤 Open in GRL Command", url: link(c.id) }]]);
    res.ended++;
  }
  return res;
}
