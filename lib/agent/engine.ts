import "server-only";
import { formUrl } from "@/lib/site";
import { z } from "zod";
import { adminDb } from "@/lib/crm/admin";
import { activity, moveStage, suppress, type Contact } from "@/lib/crm/ingest";
import { getAssistantSettings } from "@/lib/crm/settings";
import { notifyTeam } from "@/lib/crm/notify";
import { sendTelegram, esc, ownWords, DIVIDER } from "@/lib/integrations/telegram";
import { localTime } from "@/lib/crm/timezones";
import { company } from "@/content/facts";
import { chatJson, chatText, extractJson, type ChatMsg } from "@/lib/integrations/deepseek";
import { checkReply } from "./checks";
import { STAGES_AGENT_MAY_SET, buildMessages, type PhoneFixCtx, type Turn } from "./prompt";
import { phoneFixFallback, phoneIsBad, primaryPhone, saysNumberIsRight } from "@/lib/crm/phone-numbers";
import { phoneDisplay } from "@/lib/crm/format";
import { FORM_CHASE_STAGES } from "@/lib/crm/card-moves";

const str = z.preprocess((v) => (v === undefined || v === null ? null : String(v)), z.string().nullable());
// Models sometimes put an email body under "body"/"email"/"message": fold those into replies.
const foldBody = (v: unknown) => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const o = v as Record<string, unknown>;
  const has = Array.isArray(o.replies) ? o.replies.some((x) => typeof x === "string" && x.trim()) : typeof o.replies === "string" && o.replies.trim();
  if (has) return o;
  const alt = [o.body, o.email, o.email_body, o.message, o.text].find((x) => typeof x === "string" && x.trim());
  return alt ? { ...o, replies: [alt] } : o;
};
const Decision = z.preprocess(foldBody, z.object({
  intent: z.preprocess((v) => (typeof v === "string" ? v : "other"), z.string()),
  replies: z.preprocess((v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()) : typeof v === "string" && v.trim() ? [v] : []), z.array(z.string())).default([]),
  reply: str.optional(),
  subject: str.optional(),
  stage: z.enum(STAGES_AGENT_MAY_SET).nullable().optional().catch(null),
  facts: z.preprocess((v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([, x]) => ["string", "number", "boolean"].includes(typeof x))) : {}), z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))).default({}),
  summary: str.optional(),
  next_step: str.optional(),
  followup_hours: z.preprocess((v) => (typeof v === "number" ? v : v == null ? null : Number(v) || null), z.number().min(1).max(720).nullable()).optional().catch(null),
  handoff: str.optional(),
  mood: str.optional(),
  sms_replies: z.preprocess((v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()) : typeof v === "string" && v.trim() ? [v] : []), z.array(z.string())).default([]),
}));
export type Decision = z.infer<typeof Decision>;

// Before the form link is out: a light ladder (most replies come from follow-ups, 3-day median gaps).
const FOLLOWUP_LADDER_H = [24, 72, 168, 336];
const MAX_TEXT_FOLLOWUPS = 3;
/**
 * After the form link is out and 2h pass without it: the chase. Front-loaded like inbound-lead cadences
 * (3 touches in the first 48h, 8 in 14 days, never more than 2 a day), texts and emails alternating,
 * stops the second they fill it or reply. Then monthly nurture emails.
 */
type ChaseStep = { gapH: number; ch: "both" | "sms" | "email" };
export const CHASE: ChaseStep[] = [
  { gapH: 2, ch: "both" },   // 1: 2h after the link: text + email
  { gapH: 20, ch: "sms" },   // 2: next day
  { gapH: 24, ch: "email" }, // 3: day 2
  { gapH: 24, ch: "sms" },   // 4: day 3
  { gapH: 48, ch: "email" }, // 5: day 5
  { gapH: 48, ch: "sms" },   // 6: day 7
  { gapH: 72, ch: "email" }, // 7: day 10, last one, then Nurture
];
/** Any form of yes, in any language, counts as interest (the model classifies; these intents are positive). */
/** Puts the form link into a reply that lacks it: drops any "want me to send the form?" and keeps the signature last. */
export function withFormLink(text: string, url: string, channel: "sms" | "email") {
  const lines = text.split("\n");
  const sig = lines.findIndex((l, i) => i > 0 && /^\s*claudia\b/i.test(l));
  const ask = /(do you )?want me to send (you )?(over )?the (short )?(form|application)[^\n?]*\?\s*/gi;
  const add = channel === "sms" ? `here's the short form, takes about 2 min: ${url}` : `Here's the short form, it takes about 2 minutes and our team calls you once it's in: ${url}`;
  const body = (sig > 0 ? lines.slice(0, sig) : lines).join("\n").replace(ask, "").trimEnd();
  const signature = sig > 0 ? lines.slice(sig).join("\n") : "";
  return channel === "sms" ? `${body} ${add}`.trim() : [body, add, signature].filter(Boolean).join("\n\n");
}

export const POSITIVE_INTENTS = ["interested", "ready", "call_request", "no_form"];
/** The team calls these drivers instead of chasing the form. */
export const CALL_INTENTS = ["call_request", "no_form"];
/** Intents after which we never push the form again. */
export const NEGATIVE_INTENTS = ["not_interested", "stop", "wrong_person"];

/** Just the driver's own words from a reply: drops the quoted thread (English, Spanish, Chinese, Outlook headers). */
export function ownReply(body: string) {
  const out: string[] = [];
  for (const l of body.replace(/[’‘]/g, "'").split(/\r?\n/)) {
    const t = l.trim();
    if (/^>/.test(t) || /^(El|Em|Le|Am|Il) .{6,}\d{4}.*(<|:)/i.test(t) || /\b(wrote|escribi[oó]|escreveu|ha scritto|a écrit|schrieb)\s*:\s*$/i.test(t) || /^On .{6,}(wrote:)?$/i.test(t) && /\d{4}/.test(t) || /写道[:：]?\s*$/.test(t) || /^-{2,}\s*Original Message/i.test(t) || /^(From|De):\s/i.test(t) || /^_{5,}$/.test(t)) break;
    out.push(l);
  }
  return out.join("\n").trim();
}

/**
 * A plain "yes" in the driver's own words, any common wording or language. Code-level safety net:
 * the model can mislabel "yes" as a question ("yes, what's the pay?"); this can't.
 */
/** "Where did you get my email?" is a real reply, but answering it with a form link or a new text makes it worse. */
export const asksSource = (body: string | null | undefined) => /\b(where|how)\b.{0,25}\b(get|got|find|found|have|obtain)\b.{0,20}\b(my|this)\b.{0,15}\b(e-?mail|number|info|cell|phone|contact)/i.test(ownReply(body ?? ""));

/**
 * Owner's rule (2026-12-23): no reply = not interested. Any real reply that isn't a no (a question, "maybe", "what's the pay")
 * = an interested lead: form link by email AND text, then the follow-ups.
 */
const LEAD_INTENTS = ["question", "objection", "small_talk", "not_fit", "other"];
const LEAD_STAGES = ["new", "contacted", "nurture", ...FORM_CHASE_STAGES];
export const isLeadReply = (intent: string, stage: string, body: string | null | undefined) =>
  LEAD_INTENTS.includes(intent) && LEAD_STAGES.includes(stage) && !!ownReply(body ?? "") && !saysNo(body) && !asksSource(body);

export const saysNo = (body: string | null | undefined) => /\b(not interested|no interest|no,? thank(s| you)|i'?ll pass|ill pass)\b/i.test(ownReply(body ?? ""));

export function looksLikeYes(body: string | null | undefined) {
  const t = ownReply(body ?? "").toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/\s+/g, " ").trim();
  if (!t || t.split(" ").length > 25) return false;
  if (/\b(not|no longer|don't|dont|stop|unsubscribe|remove|no thanks|nah|not interested)\b/.test(t) && !/\b(why not|no problem)\b/.test(t)) return false;
  return /^(yes|yeah|yea|yep|yup|ya|ye|sure|ok|okay|k|absolutely|definitely|of course|interested|i'?m interested|i am interested|sounds good|send( it| me| the| info| details)?|tell me more|more info|info please|details|i'?m in|count me in|let'?s do it|how do i apply|apply|si|sí|claro|me interesa|por favor|dale|go ahead|please)(?=\s|$)/u.test(t)
    || /\b(i'?m|i am|very|definitely|yes,? i'?m) interested\b/.test(t) || /\bhow (do|can) i (apply|sign up|get started)\b/.test(t);
}

/** "CALL", "call me", "just call me please": the way out our follow-ups offer to drivers who won't do the form. */
export const asksCall = (body: string | null | undefined) => /^\W*(yes\W+|ok(ay)?\W+|please\W+|just\W+|can you\W+)*call(\s+me)?(\s+(please|pls|now|back|today))*\W*$/i.test(ownReply(body ?? "").split("\n")[0]);
/** The same offer, for a follow-up where the assistant forgot it. */
export function withCallOffer(text: string) {
  if (/\breply\W+call\b/i.test(text)) return text;
  const lines = text.split("\n");
  const sig = lines.findIndex((l, i) => i > 0 && /^\s*claudia\b/i.test(l));
  const offer = "Rather skip the form? Just reply CALL and our team will call you.";
  return sig < 0 ? `${text}\n${offer}` : [...lines.slice(0, sig), offer, "", ...lines.slice(sig)].join("\n");
}

/** Last link-bearing message check: was the form link in one of our last 2 messages? */
const linkRecentlySent = (turns: Turn[], url: string) => turns.filter((t) => t.direction === "outbound").slice(-2).some((t) => t.body.includes(url));
const NURTURE_GAP_H = 30 * 24;
const NURTURE_MAX = 3;
export type FollowupKind = "nudge" | "chase" | "chase_extra" | "nurture" | "phone_fix";
// Asking for a person, legal words, threats. ("are you human?" / "is this a scam?" get an honest answer instead.)
// Checked on the driver's OWN words only (never the quoted email, which mentions "Ken, our hiring manager").
// A bare "manager" isn't enough ("I was a fleet manager"): it has to be a request for one.
export const HUMAN_WORDS = new RegExp([
  // asks for a person (hand-off). Everything else, Claudia answers herself.
  String.raw`\b(talk|speak|chat|get)\s+(to|with)\s+(a\s+|an\s+|your\s+|the\s+|someone\s+)?(real\s+)?(person|human|manager|supervisor|someone|somebody|recruiter|boss|ken|dispatcher|anyone)\b`,
  String.raw`\b(can|could|will|would)\s+(someone|somebody|a person|a recruiter|ken|your (manager|boss|recruiter))\s+(call|text|phone|contact)\s+me\b`,
  String.raw`\b(is there|what'?s|give me)\s+(a|the|your)\s+(number|phone( number)?)\s+(i can|to)\s+call\b`,
  String.raw`\b(your|the|a)\s+(manager|supervisor|boss)\s+(call|contact|email|reach)`,
  String.raw`\b(i want|i need|i'd like)\s+(a|to talk to a|to speak to a)\s+(real\s+)?(person|human)\b`,
  // legal / safety words (hand-off)
  String.raw`\b(lawyer|attorney(?! at law)|sue (you|your)|lawsuit|(file|filing|make|making) a complaint|harass\w*|police|report you)\b`,
].join("|"), "i");
/** Just the legal / safety part: "can someone call me" is good news from a driver whose number we're asking for. */
export const LEGAL_WORDS = /\b(lawyer|attorney(?! at law)|sue (you|your)|lawsuit|(file|filing|make|making) a complaint|harass\w*|police|report you)\b/i;

/** Moves a follow-up time into a good texting window in the driver's zone: 10-11am or 5-6:30pm, Mon-Sat. */
export function inGoodWindow(due: Date, tz: string | null): Date {
  tz ??= "America/Chicago"; // unknown zone: Central keeps 10–11am / 5–6:30pm reasonable coast to coast
  const local = (d: Date) => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "numeric", hour12: false, weekday: "short" }).formatToParts(d);
    return { h: Number(p.find((x) => x.type === "hour")?.value) % 24, m: Number(p.find((x) => x.type === "minute")?.value), wd: p.find((x) => x.type === "weekday")?.value };
  };
  let d = new Date(due);
  for (let i = 0; i < 96 * 3; i++) { // up to 3 days ahead (Saturday evening → Monday morning)
    const { h, m, wd } = local(d);
    const mins = h * 60 + m;
    if (wd !== "Sun" && ((mins >= 600 && mins <= 660) || (mins >= 1020 && mins <= 1110))) return new Date(d.getTime() + Math.random() * 20 * 60_000);
    d = new Date(d.getTime() + 15 * 60_000);
  }
  return due;
}
/** Last-mile cleanup so texts read human: no em/en dashes, no semicolons, no wrapping quotes. */
const clean = (t: string) => t.trim().replace(/\s*[—–]\s*/g, ", ").replace(/;\s*/g, ". ").replace(/^["“]|["”]$/g, "").replace(/,\s*,/g, ",").trim();
const siteUrl = () => process.env.NEXT_PUBLIC_SITE_URL || company.url;

/** The driver's live document upload link (CRM → Documents), if the team created one. */
async function documentLinkFor(contactId: string) {
  try {
    const { latestRequest, linkState, docLinkUrl, docCatalog } = await import("@/lib/crm/documents");
    const { progress, requestedList } = await import("@/lib/crm/documents-shared");
    const req = await latestRequest(contactId);
    if (!req || !["open", "complete"].includes(linkState(req))) return null;
    const { data: files } = await adminDb().from("documents").select("id, type_key, label, status, created_at").eq("contact_id", contactId);
    const p = progress(requestedList(req.types, req.custom, await docCatalog(true)), files ?? []);
    return { url: docLinkUrl(req.code), missing: p.items.filter((i) => !i.file).map((i) => i.label), complete: p.complete };
  } catch {
    return null;
  }
}

export async function formLinkFor(contactId: string) {
  const db = adminDb();
  const { data: existing } = await db.from("form_links").select("token, code, sent_at, opened_at, step_reached, completed_at").eq("contact_id", contactId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  const row = existing ?? (await db.from("form_links").insert({ contact_id: contactId }).select("token, code, sent_at, opened_at, step_reached, completed_at").single()).data!;
  return { url: formUrl(row.code as string), token: row.token as string, form: { sent: !!row.sent_at, opened: !!row.opened_at, step: row.step_reached ?? 0, completed: !!row.completed_at } };
}

type RunInput = { simTurns?: Turn[]; contactId: string; trigger: "text_received" | "email_received" | "followup" | "form_abandoned" | "form_submitted" | "manual" | "test"; formSubmitted?: { form: string; sendDriverForm?: boolean }; inputMessageId?: string | null; followupAttempt?: number; followupKind?: FollowupKind; followupChannel?: "email" | "sms" | null; runId?: string; dryRunMessage?: { channel: "email" | "sms"; body: string } };
export type RunResult = { action: string; reply?: string | null; channel?: "email" | "sms"; decision?: Decision; problems?: string[]; reason?: string; costUsd?: number; /** a follow-up that has to wait (daily limit, someone on the team is writing) */ retryAt?: Date };

/** How many times we contacted them: a text in 3 bubbles is one touch, not three. */
export function countTouches(rows: { created_at: string; channel: string }[]) {
  const last: Record<string, number> = {};
  let n = 0;
  for (const r of [...rows].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const at = new Date(r.created_at).getTime();
    if (last[r.channel] === undefined || at - last[r.channel] > 60_000) n++;
    last[r.channel] = at;
  }
  return n;
}

/** One assistant decision for one driver. Never throws: failures hand the driver to a person. */
export async function runAgent(input: RunInput): Promise<RunResult> {
  const db = adminDb();
  const dry = input.trigger === "test" || !!input.simTurns; // harness runs never write or send
  const log = async (patch: Record<string, unknown>) => {
    if (dry) return;
    if (input.runId) await db.from("agent_runs").update(patch).eq("id", input.runId);
    else await db.from("agent_runs").insert({ contact_id: input.contactId, trigger: input.trigger, input_message_id: input.inputMessageId ?? null, ...patch });
  };

  try {
    const settings = await getAssistantSettings();
    const { data: c } = await db.from("contacts").select("*").eq("id", input.contactId).single();
    if (!c) return { action: "ignored", reason: "contact not found" };
    // Wrong number: the assistant asks for the right one, by email only. New number: the team is about to call.
    const phoneFix = input.followupKind === "phone_fix";
    const numberStage = c.stage === "bad_number" || c.stage === "new_number";
    const badPhone = phoneIsBad(c);
    if (badPhone) c.sms_consent = false; // for this run: never text a number that doesn't work
    if (phoneFix && !dry && c.stage !== "bad_number") return (await log({ action: "ignored", decision: { reason: "card left Wrong number" } }), { action: "ignored", reason: "Card is no longer in Wrong number" });
    if (!dry) {
      if (!settings.enabled) return (await log({ action: "ignored", decision: { reason: "assistant is off" } }), { action: "ignored", reason: "Assistant is off" });
      if (c.agent_mode !== "auto") return (await log({ action: "ignored", decision: { reason: "manual" } }), { action: "ignored", reason: "A person is handling this driver" });
      if (c.do_not_contact) return (await log({ action: "ignored", decision: { reason: "do not contact" } }), { action: "ignored", reason: "Do not contact" });
      // The card left the form stages (a person moved it, or they applied): a leftover follow-up must not fire.
      const formChase = input.trigger === "followup" && ["nudge", "chase", "chase_extra"].includes(input.followupKind ?? "");
      if ((formChase && !FORM_CHASE_STAGES.includes(c.stage)) || (input.trigger === "followup" && input.followupKind === "nurture" && c.stage !== "nurture"))
        return (await log({ action: "ignored", decision: { reason: `card is in ${c.stage}` } }), { action: "ignored", reason: "The card moved on" });
      if (input.trigger !== "manual" && c.agent_paused_until && new Date(c.agent_paused_until) > new Date()) {
        if (input.trigger === "text_received" || input.trigger === "email_received")
          await db.from("tasks").insert({ contact_id: c.id, title: `Driver replied while you were handling: ${[c.first_name, c.last_name].filter(Boolean).join(" ") || "driver"}`, due_at: new Date().toISOString(), created_by: "agent" });
        return (await log({ action: "ignored", decision: { reason: "a person replied recently (paused)" } }), { action: "ignored", reason: "Paused: a person replied recently", retryAt: inGoodWindow(new Date(new Date(c.agent_paused_until).getTime() + 18 * 3600_000), c.timezone) });
      }
      // 5) monthly AI budget
      const cap = Number(process.env.DEEPSEEK_MONTHLY_CAP_USD ?? 0);
      if (cap > 0) {
        const month = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString();
        const { data: spent } = await db.from("agent_runs").select("cost_usd").gte("created_at", month).limit(50000);
        const total = (spent ?? []).reduce((t, r) => t + Number(r.cost_usd ?? 0), 0);
        if (total >= cap) {
          const { count: warned } = await db.from("agent_runs").select("*", { count: "exact", head: true }).eq("action", "budget_cap").gte("created_at", month);
          if (!warned) await sendTelegram(`💸 <b>Assistant paused:</b> this month's AI budget ($${cap}) is used up ($${total.toFixed(2)}). Drivers who write now go to the team as tasks. Raise DEEPSEEK_MONTHLY_CAP_USD to resume.`);
          if (input.trigger === "text_received" || input.trigger === "email_received" || input.trigger === "form_submitted")
            await db.from("tasks").insert({ contact_id: c.id, title: `Reply to driver (AI budget used up): ${[c.first_name, c.last_name].filter(Boolean).join(" ") || "driver"}`, due_at: new Date().toISOString(), created_by: "agent" });
          return (await log({ action: "budget_cap", decision: { reason: `monthly AI budget $${cap} used` } }), { action: "ignored", reason: "Monthly AI budget used up" });
        }
      }
      const since = new Date(Date.now() - 86400_000).toISOString();
      // Daily cap is for messages we start (follow-ups). Answering a driver who wrote is never capped.
      const proactive = input.trigger === "followup" || input.trigger === "form_abandoned";
      const { data: today } = proactive && !phoneFix ? await db.from("outbox").select("created_at, channel").eq("contact_id", c.id).eq("author", "agent").eq("is_reply", false).gte("created_at", since).neq("status", "cancelled").order("created_at") : { data: [] };
      if (countTouches(today ?? []) >= Math.max(settings.max_per_day, 4))
        return (await log({ action: "ignored", decision: { reason: "daily limit" } }), { action: "ignored", reason: "Daily message limit reached for this driver", retryAt: inGoodWindow(new Date(new Date(today![0].created_at).getTime() + 24 * 3600_000 + 60_000), c.timezone) });
    }

    // Context
    const [{ data: msgs }, { data: mem }, link] = await Promise.all([
      db.from("messages").select("created_at, direction, channel, author, body").eq("contact_id", c.id).neq("channel", "call").order("created_at", { ascending: false }).limit(16),
      db.from("agent_memory").select("facts, summary, next_step").eq("contact_id", c.id).maybeSingle(),
      formLinkFor(c.id),
    ]);
    const turns: Turn[] = input.simTurns ?? (msgs ?? []).reverse().map((m) => ({ at: m.created_at, direction: m.direction, channel: m.channel, author: m.author, body: m.body }));
    if (input.dryRunMessage) turns.push({ at: new Date().toISOString(), direction: "inbound", channel: input.dryRunMessage.channel, author: "lead", body: input.dryRunMessage.body });
    // A form submission is the driver's latest action: put it in the conversation so the reply is about it.
    if (!input.simTurns) {
      const { data: sub } = await db.from("crm_form_submissions").select("data, created_at, form:crm_forms(name, schema)").eq("contact_id", input.contactId).order("created_at", { ascending: false }).limit(1).maybeSingle();
      if (sub && (input.trigger === "form_submitted" || Date.now() - new Date(sub.created_at).getTime() < 3 * 3600_000)) {
        const f = sub.form as unknown as { name: string; schema: { pages: { fields: { id: string; label: string; type: string }[] }[] } } | null;
        const qa = (f?.schema.pages ?? []).flatMap((p) => p.fields).filter((x) => x.type !== "statement" && x.type !== "consent").map((x) => { const v = (sub.data as Record<string, unknown>)[x.id]; return v == null || v === "" ? null : `${x.label} ${Array.isArray(v) ? v.join(", ") : String(v)}`; }).filter(Boolean).join("; ");
        turns.push({ at: sub.created_at, direction: "inbound", channel: "sms", author: "lead", body: `[filled out the "${f?.name ?? "web"}" form: ${qa}]` });
        turns.sort((x, y) => x.at.localeCompare(y.at));
      }
    }
    const startedAt = Date.now();
    const lastInboundTurn = [...turns].reverse().find((t) => t.direction === "inbound");

    // Hand-off words are caught in code, before the model (asks for a person, legal words, anger).
    const ownLast = lastInboundTurn ? ownReply(lastInboundTurn.body) : "";
    // Instantly's AI (or a person) already marked this driver Interested: a question like "what's the pay?"
    // from them is a yes too, so they get the full workflow (answer + link by email + texts + chase).
    const markedInterested = c.stage === "interested";
    // After a no, "ok thanks" is a goodbye, not a yes. A real yes still counts: the model labels it interested.
    const plainYes = (body: string | undefined) => c.stage !== "not_interested" && looksLikeYes(body);
    // On the call list, or collecting documents after the call: the form chase is over.
    const onCallList = c.stage === "to_call" || c.stage === "documents" || numberStage;
    if (!dry && lastInboundTurn && input.trigger !== "followup" && (numberStage ? LEGAL_WORDS : HUMAN_WORDS).test(ownLast)) {
      await handoff(c, `Driver wrote: "${ownLast.slice(0, 200)}"`);
      await log({ action: "handed_off", decision: { reason: "hand-off words" } });
      return { action: "handed_off", reason: "hand-off words" };
    }
    // No endless loops: 14+ assistant messages in 7 days while the driver keeps talking but never fills the form → a person takes it.
    if (!dry && !input.simTurns && (input.trigger === "text_received" || input.trigger === "email_received")) {
      const since7 = new Date(Date.now() - 7 * 86400_000).toISOString();
      // while asking for a number, the daily emails don't count as conversation
      const { count: sent7 } = numberStage
        ? await db.from("outbox").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("author", "agent").eq("is_reply", true).eq("status", "sent").gte("created_at", since7)
        : await db.from("messages").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("author", "agent").gte("created_at", since7);
      if ((sent7 ?? 0) >= 14) {
        await handoff(c, "Long conversation without the form (14+ assistant messages in 7 days)");
        await log({ action: "handed_off", decision: { reason: "conversation limit" } });
        return { action: "handed_off", reason: "conversation limit" };
      }
    }
    if (link.form.completed && !phoneFix && input.trigger !== "test" && input.trigger !== "text_received" && input.trigger !== "email_received" && input.trigger !== "form_submitted")
      return (await log({ action: "ignored", decision: { reason: "form already completed" } }), { action: "ignored", reason: "Form already completed" });

    // Reply on the channel they used; follow-ups prefer text when allowed.
    const lastInbound = [...turns].reverse().find((t) => t.direction === "inbound");
    let channel: "email" | "sms" = (lastInbound?.channel as "email" | "sms") ?? (c.sms_consent ? "sms" : "email");
    if (input.trigger === "form_submitted") channel = c.sms_consent ? "sms" : "email";
    if (input.trigger === "followup") channel = input.followupChannel ?? (c.sms_consent && (input.followupAttempt ?? 1) <= MAX_TEXT_FOLLOWUPS ? "sms" : "email");
    if (channel === "email" && !(c.email && (dry || (await canEmailContact(c.id))))) channel = "sms";
    // First chase touch: the card moves to "Following up".
    if (!dry && input.followupKind === "chase" && (input.followupAttempt ?? 1) === 1) await moveStage(c as Contact, "chasing", "agent");
    // Driver answered an email: text them too (multi-channel, like a recruiter would). Texting turns on when the
    // email reply is positive (owner's decision 2026-11-15); the first text carries the STOP line.
    let alsoText = false;
    let mayTextNew = false; // texting not on yet, but turns on if this reply is a yes
    if (!dry && input.trigger === "email_received" && !numberStage && !badPhone && (c.cell_phone || c.phone) && !c.do_not_contact) {
      mayTextNew = !c.sms_consent && !(await smsSuppressed(c.cell_phone || c.phone));
      if (c.sms_consent || mayTextNew) {
        const { count: recentSms } = await db.from("messages").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("channel", "sms").eq("direction", "outbound").gte("created_at", new Date(Date.now() - 12 * 3600_000).toISOString());
        alsoText = !recentSms;
      }
    }
    // "Reply now" from staff: answer the driver if they wrote last, otherwise a fresh nudge.
    const promptTrigger = input.trigger === "manual" ? (turns.at(-1)?.direction === "inbound" ? "text_received" : "followup") : input.trigger === "test" ? "text_received" : input.trigger;
    if (channel === "sms" && !c.sms_consent) channel = "email";
    if (!dry && channel === "email" && !(c.email && (await canEmailContact(c.id))))
      return (await log({ action: "ignored", decision: { reason: "no way to reach: no text consent and no email thread" } }), { action: "ignored", reason: "Can't text (no consent) and no email thread yet" });

    const name = [c.first_name, c.last_name].filter(Boolean).join(" ") || "the driver";
    const { data: subs } = await db.from("crm_form_submissions").select("created_at, form:crm_forms(name)").eq("contact_id", c.id).order("created_at", { ascending: false }).limit(3);
    const { getCallHours, inCallHours } = await import("@/lib/crm/callme");
    const kenAvailable = inCallHours(await getCallHours());
    const otherForms = (subs ?? []).map((s) => `${(s.form as unknown as { name: string } | null)?.name ?? "form"} (${s.created_at.slice(0, 10)})`);
    const docLink = await documentLinkFor(c.id);
    const extraUrls = docLink ? [docLink.url] : [];
    const shown = (p: string | null | undefined) => phoneDisplay(p) ?? null;
    const lastBad = badPhone ? primaryPhone(c) : (c.bad_phones as string[] | null)?.at(-1);
    let phoneCtx: PhoneFixCtx | undefined;
    if (numberStage || badPhone) {
      const { count: confirmed } = await db.from("activities").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("type", "number_received").contains("data", { again: true });
      phoneCtx = { state: c.stage === "new_number" ? "got" : "waiting", tried: shown(lastBad), current: c.stage === "new_number" ? shown(primaryPhone(c)) : null, confirmedBefore: !!confirmed };
    }
    const extraAllowed = phoneCtx ? [phoneCtx.tried, phoneCtx.current].filter((x): x is string => !!x) : [];
    const base = { phoneFix: phoneCtx, docLink, name, city: c.city, state: c.state, localTime: localTime(c.timezone), stage: c.stage, channel, smsConsent: c.sms_consent, hasPhone: !!(c.cell_phone || c.phone), formUrl: link.url, form: link.form, memory: { facts: (mem?.facts as Record<string, unknown>) ?? {}, summary: mem?.summary, next_step: mem?.next_step }, turns, trigger: promptTrigger, followupAttempt: input.followupAttempt, followupKind: input.followupKind, chaseTotal: CHASE.length, alsoText, formSubmitted: input.formSubmitted, otherForms, kenAvailable };

    // Decide: JSON first (2 tries with the checker's feedback), then a plain-text fallback so a driver is never left hanging.
    const messages: ChatMsg[] = buildMessages(base);
    let decision: Decision | null = null;
    let problems: string[] = [];
    let raw = "";
    let costUsd = 0, tokensIn = 0, tokensOut = 0, latency = 0, model = "";
    const track = (r: { costUsd: number; tokensIn: number; tokensOut: number; latencyMs: number; model: string }) => {
      costUsd += r.costUsd; tokensIn += r.tokensIn; tokensOut += r.tokensOut; latency += r.latencyMs; model = r.model;
    };
    const partsOf = (d: Decision) => {
      const raw = (d.replies.length ? d.replies : d.reply ? [d.reply] : []).map(clean).filter(Boolean);
      return channel === "email" ? (raw.length ? [raw.join("\n\n")] : []) : raw.slice(0, 3);
    };
    for (let attempt = 0; attempt < 2 && !decision; attempt++) {
      let r: Awaited<ReturnType<typeof chatJson>>;
      try {
        r = await chatJson(messages, { temperature: attempt ? 0.5 : 0.8 });
      } catch (e) {
        if (!phoneFix) throw e;
        problems = [`AI unavailable: ${e instanceof Error ? e.message.slice(0, 200) : e}`];
        break; // the day's email still goes out, with fixed wording
      }
      track(r);
      raw = r.content;
      let parsed: Decision;
      try {
        parsed = Decision.parse(extractJson(r.content));
      } catch {
        problems = [`invalid JSON (finish: ${r.finish ?? "?"})`];
        messages.push({ role: "assistant", content: r.content.slice(0, 2000) }, { role: "user", content: "[INSTRUCTION] That wasn't valid JSON. Return ONLY the JSON object, nothing else." });
        continue;
      }
      // A yes signed "Owner Operator" is a yes: most of our leads had their own authority. And on a follow-up they said
      // nothing new, so that label must not end the chase.
      if (parsed.intent === "owner_operator") {
        if (input.trigger === "followup") parsed.intent = "other";
        else if (saysNo(lastInboundTurn?.body)) parsed.intent = "not_interested";
        else if (plainYes(lastInboundTurn?.body) || plainYes(ownReply(lastInboundTurn?.body ?? "").split("\n")[0]) || (ownReply(lastInboundTurn?.body ?? "").includes("?") && !asksSource(lastInboundTurn?.body))) parsed.intent = "interested";
      }
      // Our follow-ups say "just reply CALL": that one word must always work.
      if (input.trigger !== "followup" && !numberStage && c.stage !== "to_call" && asksCall(ownLast)) parsed.intent = "call_request";
      // "The number is right" has to be in their words, not just in the model's label.
      if (parsed.intent === "number_ok" && !saysNumberIsRight(ownLast)) parsed.intent = "question";
      const parts = partsOf(parsed);
      if (!parts.length || parsed.handoff) { decision = parsed; problems = []; break; }
      const bad = parts.flatMap((t) => checkReply(t, { channel, formUrl: link.url, extraUrls, extraAllowed }).problems);
      const replyTrig = input.trigger === "email_received" || input.trigger === "text_received";
      const saidYes = replyTrig && !NEGATIVE_INTENTS.includes(parsed.intent) && (POSITIVE_INTENTS.includes(parsed.intent) || parsed.stage === "interested" || markedInterested || plainYes(lastInboundTurn?.body));
      const chasing = input.trigger === "followup" && (input.followupKind === "chase" || input.followupKind === "chase_extra");
      const engaged = replyTrig && c.stage !== "not_interested" && parsed.intent !== "owner_operator" && !asksSource(lastInboundTurn?.body) && !NEGATIVE_INTENTS.includes(parsed.intent) && !linkRecentlySent(turns, link.url);
      const callPath = onCallList || CALL_INTENTS.includes(parsed.intent);
      if (!numberStage && CALL_INTENTS.includes(parsed.intent) && !parts.some((t) => t.includes(company.phone.display))) bad.push(`tell them one of our team members will call them soon, and give our number in case they want to call us: ${company.phone.vanity} ${company.phone.display}`);
      // Waiting for a number: every message asks for it (unless they said no, or say the number we have is right).
      if (c.stage === "bad_number" && ![...NEGATIVE_INTENTS, "number_ok"].includes(parsed.intent) && !parts.some((t) => /\bnumber\b/i.test(t))) bad.push("ask for a phone number that works (use the word number)");
      if (phoneFix && parts.some((t) => t.includes(link.url))) bad.push("no form link in this email, only ask for their number");
      // Drivers on the call list get a call, not the form.
      if (!callPath && !link.form.completed && !parts.some((t) => t.includes(link.url))) {
        if (saidYes) bad.push(`the driver said yes, so this reply must include the form link ${link.url} (don't ask whether to send it, send it)`);
        else if (chasing) bad.push(`this is a form follow-up, it must include the form link ${link.url}`);
        else if (engaged) bad.push(`end this reply with the form link ${link.url} (answer them first, then the link)`);
      }
      if (!callPath && saidYes && !link.form.completed && alsoText && !parsed.sms_replies.some((t) => t.includes(link.url))) bad.push(`the driver said yes and has a phone: "sms_replies" needs 1-2 short texts, the last one with the form link ${link.url}`);
      if (!bad.length) { decision = { ...parsed, replies: parts }; problems = []; break; }
      problems = bad;
      messages.push({ role: "assistant", content: r.content.slice(0, 2000) }, { role: "user", content: `[INSTRUCTION] Your texts broke these rules: ${bad.join("; ")}. Rewrite them so every rule is followed. Return the full JSON again.` });
    }
    if (!decision && phoneFix) {
      const first = (c.first_name ?? "").trim().split(/\s+/)[0] || null;
      decision = { intent: "other", replies: [phoneFixFallback(input.followupAttempt ?? 1, first, shown(lastBad))], sms_replies: [], facts: {}, stage: null, followup_hours: null, summary: mem?.summary ?? null } as Decision;
      problems = [...problems, "fixed wording used"];
    }
    if (!decision) {
      // Plain-text fallback: just the reply, no JSON.
      const r = await chatText([...buildMessages(base).slice(0, -1), { role: "user", content: `[INSTRUCTION] Reply to their latest message on ${channel}. Write ONLY the message text${channel === "sms" ? " (1-2 short sentences, under 200 characters)" : ""}, nothing else. No em dashes.` }], { temperature: 0.6, maxTokens: 400 });
      track(r);
      const text = clean(r.content.replace(/^["']|["']$/g, ""));
      const check = checkReply(text, { channel, formUrl: link.url, extraUrls, extraAllowed });
      if (text && check.ok) decision = { intent: "other", replies: [text], sms_replies: [], facts: {}, stage: null, followup_hours: null } as Decision;
      else problems = [...problems, ...check.problems.map((x) => `fallback: ${x}`)];
    }
    const meta = { model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd: costUsd, latency_ms: latency };

    if (dry) return decision ? { action: decision.handoff ? "handed_off" : decision.replies.length ? "would_reply" : "no_reply", reply: decision.replies.join("\n\n"), channel, decision, problems, costUsd } : { action: "failed", problems, costUsd };

    // Freshness: if the driver texted again while we were writing, drop this reply; the next run answers everything.
    if (!dry && !input.simTurns) {
      const { data: newer } = await db.from("messages").select("id").eq("contact_id", c.id).eq("direction", "inbound").gt("created_at", new Date(Math.max(startedAt - 2000, lastInboundTurn ? new Date(lastInboundTurn.at).getTime() + 1 : 0)).toISOString()).limit(1);
      if (newer?.length) {
        await log({ action: "superseded", decision: { reason: "driver texted again while writing" }, ...{ model, tokens_in: tokensIn, tokens_out: tokensOut, cost_usd: costUsd, latency_ms: latency } });
        return { action: "superseded", reason: "newer message" };
      }
    }

    if (!decision) {
      await handoff(c, `Couldn't write a safe reply: ${problems.join("; ")}`);
      await log({ action: "handed_off", checks: { problems, raw: raw.slice(0, 1500) }, ...meta });
      return { action: "handed_off", problems, costUsd };
    }

    // Memory
    const facts = { ...((mem?.facts as Record<string, unknown>) ?? {}), ...(decision.facts ?? {}) };
    await db.from("agent_memory").upsert({ contact_id: c.id, facts, summary: decision.summary ?? mem?.summary ?? null, next_step: decision.next_step ?? null, mood: decision.mood ?? null, updated_at: new Date().toISOString() });

    // Stop / wrong person
    if (decision.intent === "stop") {
      await suppress(c as Contact, channel, channel === "sms" ? "stop" : "unsubscribe");
      await moveStage(c as Contact, "unsubscribed", "agent");
      await log({ action: "unsubscribed", decision, ...meta });
      return { action: "unsubscribed", decision };
    }
    const callPath = onCallList || CALL_INTENTS.includes(decision.intent);
    // In "Wrong number" there's nothing to call yet; in "New number" the team was told a moment ago (remind them if it's been an hour).
    const callable = !numberStage || (c.stage === "new_number" && Date.now() - new Date(c.stage_changed_at).getTime() > 3600_000);
    if (CALL_INTENTS.includes(decision.intent) && callable) {
      const { requestCall } = await import("@/lib/crm/callme");
      await requestCall({ contactId: c.id, source: "assistant", notifyDriver: false, reason: decision.intent === "no_form" ? "no_form" : "asked" }); // the assistant's own reply tells the driver
    }
    // "No, that's my number, try again": the team gets it back with an alert.
    if (c.stage === "bad_number" && decision.intent === "number_ok" && input.trigger !== "followup") {
      const { confirmNumber } = await import("@/lib/crm/phonefix");
      await confirmNumber(c.id, lastInboundTurn?.body ?? "");
      c.stage = "new_number";
    }
    // Not our driver: they're off the list, so an answer couldn't be sent anyway.
    if (decision.intent === "wrong_person") {
      await suppress(c as Contact, channel, "wrong_person");
      await moveStage(c as Contact, "not_interested", "agent");
      await log({ action: "no_reply", decision, ...meta });
      return { action: "no_reply", decision };
    }
    // We never disqualify: "not_fit" is not a stage the assistant may set (the calling team decides).
    if (decision.stage) await moveStage(c as Contact, decision.stage, "agent");
    // A yes (any wording, any language): Interested in the CRM and in Instantly, texting on, one alert to the team.
    const replyTrigger = input.trigger === "email_received" || input.trigger === "text_received";
    const positive = replyTrigger && !NEGATIVE_INTENTS.includes(decision.intent) && (POSITIVE_INTENTS.includes(decision.intent) || decision.stage === "interested" || markedInterested || plainYes(lastInboundTurn?.body));
    const lead = positive || (replyTrigger && !link.form.completed && isLeadReply(decision.intent, c.stage, lastInboundTurn?.body));
    if (lead) {
      // They said no before and changed their mind: back to work.
      if (c.stage === "not_interested") c.stage = (await moveStage(c as Contact, "interested", "agent", {}, true)).stage;
      if (["new", "contacted", "replied", "nurture"].includes(c.stage)) await moveStage(c as Contact, "interested", "agent");
      if (mayTextNew) {
        await db.from("contacts").update({ sms_consent: true, sms_consent_source: positive ? "positive email reply" : "email reply with a question" }).eq("id", c.id);
        await activity(c.id, "sms_consent", { source: positive ? "positive email reply" : "email reply with a question" }, "agent");
        c.sms_consent = true;
      }
      if (c.email && input.trigger === "email_received") {
        const { setInterest } = await import("@/lib/integrations/instantly");
        await setInterest(c.email, 1).catch((e) => console.error("instantly interest", e));
      }
      if (!numberStage) await replyAlert(c, lastInboundTurn?.body ?? "");
    }

    if (decision.handoff) {
      await handoff(c, decision.handoff);
      await log({ action: "handed_off", decision, ...meta });
      return { action: "handed_off", decision, reason: decision.handoff };
    }

    // Writing takes a few seconds. If their number came in (or the card was moved) meanwhile, don't ask for it.
    if (c.stage === "bad_number" && !dry) {
      const { data: live } = await db.from("contacts").select("stage").eq("id", c.id).maybeSingle();
      if (live?.stage === "new_number" || (phoneFix && live?.stage !== "bad_number")) {
        await log({ action: "ignored", decision: { reason: "card left Wrong number while writing" }, ...meta });
        return { action: "ignored", reason: "Card is no longer in Wrong number" };
      }
    }

    let action = "no_reply";
    // A yes always gets the form: if the reply still lacks the link, add it ourselves (before the signature).
    const mustLink = positive
      || (input.trigger === "followup" && (input.followupKind === "chase" || input.followupKind === "chase_extra"))
      || (replyTrigger && c.stage !== "not_interested" && decision.intent !== "owner_operator" && !asksSource(lastInboundTurn?.body) && !NEGATIVE_INTENTS.includes(decision.intent) && !linkRecentlySent(turns, link.url));
    if (mustLink && !callPath && !decision.handoff && !link.form.completed && decision.replies.length && !decision.replies.some((t) => t.includes(link.url))) {
      decision.replies[decision.replies.length - 1] = withFormLink(decision.replies[decision.replies.length - 1], link.url, channel);
      problems = [...problems, "form link added by code"];
    }
    const offerCall = input.trigger === "followup" && (input.followupKind === "nurture" || (input.followupKind === "chase" && (input.followupAttempt ?? 1) >= 2));
    if (offerCall && !callPath && !numberStage && !link.form.completed && decision.replies.length && (c.cell_phone || c.phone))
      decision.replies[decision.replies.length - 1] = withCallOffer(decision.replies[decision.replies.length - 1]);
    if (lead && !callPath && !link.form.completed && alsoText && !decision.sms_replies.some((t) => t.includes(link.url))) {
      const first = (c.first_name ?? "").trim().split(/\s+/)[0];
      decision.sms_replies = [`hi${first ? ` ${first}` : ""}, it's Claudia from Global Runners about the CDL-A job you replied to`, `here's the short form, takes about 2 min: ${link.url}`];
    }
    const parts = decision.replies;
    if (parts.length) {
      const manual = input.trigger === "manual";
      // Human timing: quick in a live back-and-forth, slower after a long silence; extra texts follow like someone typing.
      const lastOut = [...turns].reverse().find((t) => t.direction === "outbound");
      const live = !!lastOut && Date.now() - new Date(lastOut.at).getTime() < 20 * 60_000;
      const replying = input.trigger === "text_received" || input.trigger === "email_received" || input.trigger === "form_submitted";
      // Human cadence (GoHighLevel uses ~60-90s for SMS): live chat 30-75s, reply after a silence 60-150s, plus "typing" time.
      // First answer to a fresh reply lands about a minute after the driver wrote (40s debounce + 20-45s here).
      const base = manual ? 5 : phoneFix && input.followupAttempt === 1 ? 0 : replying ? (live ? 30 + Math.random() * 45 : 20 + Math.random() * 25) : settings.delay_min_s + Math.random() * Math.max(0, settings.delay_max_s - settings.delay_min_s);
      let at = Date.now() + 1000 * base;
      if (input.followupKind !== "chase_extra")
        await db.from("outbox").update({ status: "cancelled", error: "replaced by a newer reply" }).eq("contact_id", c.id).eq("author", "agent").in("status", ["draft", "pending"]);
      const isReply = input.trigger === "text_received" || input.trigger === "email_received" || input.trigger === "form_submitted" || manual;
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) at += 1000 * (8 + Math.random() * 12 + parts[i].length * 0.15);
        await db.from("outbox").insert({
          contact_id: c.id, channel, author: "agent", subject: i === 0 ? decision.subject ?? null : null, body: parts[i],
          status: settings.draft_mode ? "draft" : "pending", send_after: new Date(at).toISOString(), is_reply: isReply,
        });
      }
      // The extra text that goes with an email reply.
      const textOk = alsoText && (c.sms_consent || (mayTextNew && lead));
      const texts = textOk ? decision.sms_replies.map(clean).filter((t) => t && checkReply(t, { channel: "sms", formUrl: link.url, extraUrls }).ok).slice(0, 2) : [];
      // First text ever to this driver: add the opt-out line.
      if (texts.length && !/\bstop\b/i.test(texts.join(" "))) {
        const { count: everTexted } = await db.from("messages").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("channel", "sms").eq("direction", "outbound");
        if (!everTexted) texts[texts.length - 1] = `${texts[texts.length - 1]} Reply STOP to opt out.`;
      }
      let tAt = at + 1000 * (15 + Math.random() * 20);
      for (const t of texts) {
        await db.from("outbox").insert({ contact_id: c.id, channel: "sms", author: "agent", body: t, status: settings.draft_mode ? "draft" : "pending", send_after: new Date(tAt).toISOString(), is_reply: false });
        tAt += 1000 * (10 + Math.random() * 15);
      }
      if ([...parts, ...texts].some((t) => t.includes(link.url)) && !link.form.sent) {
        await db.from("form_links").update({ sent_at: new Date().toISOString() }).eq("token", link.token);
        await moveStage(c as Contact, "form_sent", "agent");
      }
      action = settings.draft_mode ? "draft" : "replied";
    }

    // Next touch. The extra email of a "text + email" chase step leaves the schedule alone.
    if (input.followupKind !== "chase_extra") {
      const planned = db.from("followups").update({ status: "cancelled" }).eq("contact_id", c.id).eq("status", "pending");
      // Step 1 is a text plus an email 4 minutes later: the text must not cancel its own email.
      await (input.trigger === "followup" && input.followupKind === "chase" ? planned.neq("kind", "chase_extra") : planned);
      const done = callPath || c.stage === "not_interested" || ["not_interested", "stop", "wrong_person", "owner_operator"].includes(decision.intent) || decision.stage === "not_interested";
      const linkOut = link.form.sent || [...parts].some((t) => t.includes(link.url)) || decision.sms_replies.some((t) => t.includes(link.url));
      // Still no number: they may have asked something, so answer now and ask again tomorrow.
      if (c.stage === "bad_number" && !NEGATIVE_INTENTS.includes(decision.intent) && decision.stage !== "not_interested") {
        const { planPhoneFix } = await import("@/lib/crm/phonefix");
        await planPhoneFix(c.id);
      } else if (decision.intent === "owner_operator" && FORM_CHASE_STAGES.concat("new", "contacted").includes(c.stage) && !link.form.completed) {
        // Has their own truck and didn't say yes: no form chase, but one friendly email a month.
        await scheduleNext(c, { linkOut: true, kind: "chase", attempt: CHASE.length, maxNudges: 0 });
      } else if (!done && !link.form.completed) await scheduleNext(c, { linkOut, kind: input.trigger === "followup" ? input.followupKind ?? "nudge" : null, attempt: input.followupAttempt ?? 0, maxNudges: settings.max_followups });
    }

    await log({ action, decision, reply: parts.join("\n\n") || null, checks: { problems }, ...meta });
    return { action, reply: parts.join("\n\n"), channel, decision, costUsd };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    await log({ action: "failed", decision: { error: reason.slice(0, 500) } }).catch(() => {});
    return { action: "failed", reason };
  }
}

/** Email can only go out as a reply in an existing Instantly thread (the first email always comes from a campaign). */
/** Can we email this driver at all? An Instantly thread, or direct email through Resend. */
export async function canEmailContact(contactId: string) {
  const { resendConfigured } = await import("@/lib/integrations/resend");
  return resendConfigured() || hasEmailThread(contactId);
}

async function hasEmailThread(contactId: string) {
  const { data } = await adminDb().from("messages").select("meta").eq("contact_id", contactId).eq("channel", "email").eq("direction", "inbound").not("external_id", "is", null).order("created_at", { ascending: false }).limit(1).maybeSingle();
  return !!(data?.meta as { eaccount?: string } | null)?.eaccount;
}

/** Plans the next follow-up. Replies restart the chase from step 1 (2h later), the way a recruiter restarts after a conversation. */
export async function scheduleNext(
  c: { id: string; sms_consent: boolean; email: string | null; timezone: string | null; stage: string },
  p: { linkOut: boolean; kind: FollowupKind | null; attempt: number; maxNudges: number },
) {
  const db = adminDb();
  const add = (attempt: number, kind: FollowupKind, channel: "email" | "sms", due: Date, label: string) =>
    db.from("followups").insert({ contact_id: c.id, due_at: due.toISOString(), attempt, kind, channel, reason: label });
  const canText = c.sms_consent;
  const canEmail = !!c.email && (await canEmailContact(c.id));

  if (p.kind === "nurture" || (p.kind === "chase" && p.attempt >= CHASE.length)) {
    const n = p.kind === "nurture" ? p.attempt + 1 : 1;
    if (n > NURTURE_MAX || !canEmail) return;
    if (n === 1) await moveStage(c as unknown as Contact, "nurture", "agent", {}, true);
    await add(n, "nurture", "email", inGoodWindow(new Date(Date.now() + NURTURE_GAP_H * 3600_000), c.timezone), `Nurture email #${n}`);
    return;
  }

  if (p.linkOut) {
    // chase: next step (or step 1 after a reply), skipping text-only steps when we can't text
    let i = p.kind === "chase" ? p.attempt : 0; // CHASE index of the next step
    let gap = 0;
    while (i < CHASE.length) {
      gap += CHASE[i].gapH;
      const ch = CHASE[i].ch;
      if (ch === "both" || (ch === "sms" && canText) || (ch === "email" && canEmail)) break;
      i++;
    }
    if (i >= CHASE.length) return;
    const step = CHASE[i];
    const raw = new Date(Date.now() + gap * 3600_000);
    const due = i === 0 ? raw : inGoodWindow(raw, c.timezone);
    const n = i + 1;
    if (step.ch === "both") {
      if (canText) await add(n, "chase", "sms", due, `Form follow-up #${n} (text)`);
      if (canEmail) await add(n, canText ? "chase_extra" : "chase", "email", new Date(due.getTime() + (canText ? 4 * 60_000 : 0)), `Form follow-up #${n} (email)`);
      if (!canText && !canEmail) return;
    } else {
      await add(n, "chase", step.ch, due, `Form follow-up #${n} (${step.ch === "sms" ? "text" : "email"})`);
    }
    return;
  }

  // before the link: gentle ladder
  const n = p.kind === "nudge" ? p.attempt + 1 : 1;
  if (n > Math.min(p.maxNudges, FOLLOWUP_LADDER_H.length)) return;
  const ch: "email" | "sms" = canText && n <= MAX_TEXT_FOLLOWUPS ? "sms" : canEmail ? "email" : "sms";
  if (ch === "sms" && !canText) return;
  await add(n, "nudge", ch, inGoodWindow(new Date(Date.now() + FOLLOWUP_LADDER_H[n - 1] * 3600_000), c.timezone), `Follow-up #${n} (${ch === "sms" ? "text" : "email"})`);
}

/** Is this phone on the SMS opt-out list? */
async function smsSuppressed(phone: string | null) {
  if (!phone) return true;
  const { count } = await adminDb().from("suppressions").select("*", { count: "exact", head: true }).eq("channel", "sms").eq("value", phone);
  return (count ?? 0) > 0;
}

/** Resend the "Lead replied" card for a driver (e.g. after their profile was filled in). */
export async function resendReplyAlert(contactId: string) {
  const db = adminDb();
  const { data: c } = await db.from("contacts").select("*").eq("id", contactId).maybeSingle();
  if (!c) return;
  const { data: m } = await db.from("messages").select("body").eq("contact_id", contactId).eq("direction", "inbound").order("created_at", { ascending: false }).limit(1).maybeSingle();
  await replyAlert(c, m?.body ?? "", true);
}

/** Telegram "Lead replied", once per driver: everything the team needs to know at a glance. */
async function replyAlert(c: Record<string, unknown> & { id: string }, said: string, force = false) {
  const db = adminDb();
  const { count } = await db.from("activities").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("type", "reply_alert");
  if (count && !force) return;
  await activity(c.id, "reply_alert", force ? { resent: true } : {}, "agent");
  const s = (k: string) => (c[k] == null || c[k] === "" ? null : String(c[k]));
  const name = [s("first_name"), s("last_name")].filter(Boolean).join(" ") || "Unknown";
  const phone = s("cell_phone") ?? s("phone");
  const fmt = (p: string) => p.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
  const place = [s("city"), s("state")].filter(Boolean).join(", ");
  const words = said ? ownWords(said) : "";
  const lines = [
    `🟢 <b>LEAD REPLIED</b> · interested`,
    DIVIDER,
    `👤 <b>${esc(name)}</b>`,
    s("company_name") ? `🚛 ${esc(s("company_name"))}${s("usdot") ? ` · USDOT ${esc(s("usdot"))}` : ""}` : null,
    place || s("tier_label") ? `📍 ${esc([place, s("tier_label") ? `Tier ${s("tier_label")}` : null].filter(Boolean).join(" · "))}` : null,
    phone ? `📞 <a href="tel:${esc(phone)}">${esc(fmt(phone))}</a>` : null,
    s("email") ? `✉️ ${esc(s("email"))}` : null,
    `\n💬 <b>They wrote</b>\n<blockquote>${words ? esc(words) : "<i>(empty reply, just their signature)</i>"}</blockquote>`,
    `🤖 Claudia is sending the form link by email${phone ? " and text" : ""}.`,
  ].filter(Boolean) as string[];
  await sendTelegram(lines.join("\n"), [[{ text: "👤 Open in GRL Command", url: `${siteUrl()}/crm/contacts/${c.id}` }]]);
}

async function handoff(c: { id: string; first_name: string | null; last_name: string | null }, reason: string) {
  const db = adminDb();
  await db.from("contacts").update({ agent_mode: "manual" }).eq("id", c.id);
  await db.from("tasks").insert({ contact_id: c.id, title: `Reply to driver: ${reason}`.slice(0, 300), created_by: "agent", due_at: new Date(Date.now() + 3600_000).toISOString() });
  await activity(c.id, "handed_to_person", { reason }, "agent");
  await notifyTeam(`Driver needs a person: ${[c.first_name, c.last_name].filter(Boolean).join(" ") || "unknown"}`, `${reason}\n\nOpen: ${siteUrl()}/crm/contacts/${c.id}`);
  await sendTelegram(
    `🙋 <b>NEEDS A PERSON</b>\n${DIVIDER}\n👤 <b>${esc([c.first_name, c.last_name].filter(Boolean).join(" ") || "Unknown")}</b>\n\n<blockquote>${esc(reason)}</blockquote>\nClaudia paused for this driver. Reply from the CRM.`,
    [[{ text: "👤 Open in GRL Command", url: `${siteUrl()}/crm/contacts/${c.id}` }]],
  );
}

/** Worker: queued runs (new inbound messages) + due follow-ups. */
export async function processAgentQueue(limit = 10, stopAt = Infinity) {
  const db = adminDb();
  const out: { contactId: string; action: string }[] = [];
  const { data: queued } = await db.from("agent_runs").select("id, contact_id, trigger, input_message_id, decision").eq("action", "queued").order("created_at").limit(limit);
  // Collapse several queued runs for one driver into one: the newest wins (it sees everything), form info is carried along.
  const latest = new Map<string, NonNullable<typeof queued>[number]>();
  const formInfo = new Map<string, { form: string; sendDriverForm?: boolean }>();
  for (const q of queued ?? []) {
    if (q.trigger === "form_submitted") formInfo.set(q.contact_id, q.decision as { form: string; sendDriverForm?: boolean });
    latest.set(q.contact_id, q);
  }
  for (const q of queued ?? []) {
    if (latest.get(q.contact_id)?.id !== q.id) await db.from("agent_runs").update({ action: "merged" }).eq("id", q.id);
  }
  const seen = new Set<string>();
  for (const q of latest.values()) {
    if (Date.now() > stopAt) return out;
    // Trailing-edge debounce: wait until the driver stops sending for 40s, then answer all their texts at once.
    const { data: lastIn } = await db.from("messages").select("created_at").eq("contact_id", q.contact_id).eq("direction", "inbound").order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (lastIn && Date.now() - new Date(lastIn.created_at).getTime() < 40_000) continue;
    if (seen.has(q.contact_id)) {
      await db.from("agent_runs").update({ action: "merged" }).eq("id", q.id);
      continue;
    }
    seen.add(q.contact_id);
    // only one worker gets it, even when two ticks overlap
    const { data: mine } = await db.from("agent_runs").update({ action: "running" }).eq("id", q.id).eq("action", "queued").select("id").maybeSingle();
    if (!mine) continue;
    const fi = formInfo.get(q.contact_id);
    const trig = (fi && q.trigger !== "text_received" && q.trigger !== "email_received" ? "form_submitted" : q.trigger) as RunInput["trigger"];
    const r = await runAgent({ contactId: q.contact_id, trigger: trig, inputMessageId: q.input_message_id, runId: q.id, formSubmitted: fi });
    out.push({ contactId: q.contact_id, action: r.action });
  }
  const { data: due } = await db.from("followups").select("id, contact_id, attempt, kind, channel, tries").eq("status", "pending").lte("due_at", new Date().toISOString()).order("due_at").limit(limit);
  for (const f of due ?? []) {
    if (Date.now() > stopAt) return out;
    const { data: mine } = await db.from("followups").update({ status: "running" }).eq("id", f.id).eq("status", "pending").select("id").maybeSingle();
    if (!mine) continue;
    const r = await runAgent({ contactId: f.contact_id, trigger: "followup", followupAttempt: f.attempt, followupKind: (f.kind as FollowupKind) ?? "nudge", followupChannel: (f.channel as "email" | "sms" | null) ?? null });
    // A failed follow-up must not end the chase: try again in 15 min, 3 times, then the watchdog alerts the team.
    const tries = (f.tries ?? 0) + 1;
    if (r.action === "failed" && tries < 3) await db.from("followups").update({ status: "pending", tries, due_at: new Date(Date.now() + 15 * 60_000).toISOString() }).eq("id", f.id);
    // Daily limit, or someone on the team is writing: it waits. (It used to be dropped, and the driver never heard from us again.)
    else if (r.retryAt && f.kind !== "phone_fix") await db.from("followups").update({ status: "pending", due_at: r.retryAt.toISOString() }).eq("id", f.id);
    // An "ask for the number" email that couldn't run today (someone on the team is talking to them) doesn't use up a day.
    else await db.from("followups").update({ status: r.action === "failed" ? "failed" : f.kind === "phone_fix" && r.action === "ignored" ? "cancelled" : "done", tries }).eq("id", f.id);
    out.push({ contactId: f.contact_id, action: `followup:${r.action}` });
  }
  return out;
}
