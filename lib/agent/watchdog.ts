import "server-only";
import { adminDb } from "@/lib/crm/admin";
import { activity, moveStage, type Contact } from "@/lib/crm/ingest";
import { sendTelegram, esc, DIVIDER } from "@/lib/integrations/telegram";
import { CHASE, formLinkFor, scheduleNext, withFormLink } from "./engine";

/**
 * Safety net that runs every minute. Each check finds drivers the workflow dropped, fixes what it can
 * on its own, and tells the team in Telegram once per problem. Nothing a driver did should go unanswered.
 *
 *  1. A driver wrote and got no answer (AI failed, timed out, or the queue lost it) → retry once, then alert.
 *  2. A driver said yes but has no form link after 10 min → send the link (email in the thread + texts) and alert.
 *  3. A message stuck in the outbox 20+ min past its time (not a quiet-hours hold) → alert.
 *  4. A form follow-up failed 3 times → alert.
 *  5. A driver in the form stages with no follow-up planned → plan the next one.
 *  6. A message that failed for good → alert (once a day for "out of credits").
 */
/** Refused on purpose: nothing for the team to do. */
const ON_PURPOSE = /do-not-contact|opt-out|consent|unsubscribed|marked as not working|never wrote to us/i;
/** After these the form isn't chased. */
const NO_CHASE = ["owner_operator", "not_interested", "stop", "wrong_person", "call_request", "no_form"];

/** Form stages, quiet for 20 h to 7 days, nothing planned: their follow-up got lost. Carry on from the next step. */
async function resumeLostChases(now: number) {
  const db = adminDb();
  const { data } = await db.from("contacts").select("*").in("stage", ["form_sent", "chasing"]).eq("agent_mode", "auto").eq("do_not_contact", false).order("stage_changed_at", { ascending: false }).limit(300);
  const quiet = (data ?? []).filter((c) => {
    const last = Math.max(new Date(c.last_inbound_at ?? 0).getTime(), new Date(c.last_outbound_at ?? 0).getTime());
    return now - last > 20 * 60 * MIN && now - last < 7 * 24 * 60 * MIN && !(c.agent_paused_until && new Date(c.agent_paused_until).getTime() > now);
  });
  if (!quiet.length) return 0;
  const { data: plans } = await db.from("followups").select("contact_id, kind, attempt, status, created_at").in("contact_id", quiet.map((c) => c.id)).order("created_at", { ascending: false });
  let n = 0;
  for (const c of quiet) {
    const mine = (plans ?? []).filter((f) => f.contact_id === c.id);
    if (mine.some((f) => ["pending", "running"].includes(f.status))) continue;
    const link = await formLinkFor(c.id);
    if (!link.form.sent || link.form.completed) continue;
    const [{ data: runs }, { data: waiting }] = await Promise.all([
      db.from("agent_runs").select("action, decision").eq("contact_id", c.id).order("created_at", { ascending: false }).limit(5),
      db.from("outbox").select("id").eq("contact_id", c.id).in("status", ["pending", "draft", "sending"]).limit(1),
    ]);
    if (waiting?.length || (runs ?? []).some((r) => ["queued", "running"].includes(r.action))) continue;
    const intent = (runs ?? []).map((r) => (r.decision as { intent?: string } | null)?.intent).find(Boolean);
    if (intent && NO_CHASE.includes(intent)) continue;
    // a reply restarts the steps, so only the ones after their last message count
    const step = Math.min(CHASE.length, Math.max(0, ...mine.filter((f) => f.kind === "chase" && f.status !== "cancelled" && String(f.created_at) >= String(c.last_inbound_at ?? "")).map((f) => Number(f.attempt))));
    if (!(await once(c.id, "chase_resumed", `${link.token}:${step}:${c.last_inbound_at ?? ""}`))) continue;
    await scheduleNext(c, { linkOut: true, kind: "chase", attempt: step, maxNudges: 7 });
    n++;
  }
  return n;
}
const MIN = 60_000;
const siteUrl = () => process.env.NEXT_PUBLIC_SITE_URL || "https://globalrunnerslogistics.com";
const name = (c: { first_name?: string | null; last_name?: string | null }) => [c.first_name, c.last_name].filter(Boolean).join(" ") || "Driver";

async function once(contactId: string, kind: string, ref: string) {
  const db = adminDb();
  const { data } = await db.from("activities").select("id").eq("contact_id", contactId).eq("type", "watchdog").contains("data", { kind, ref }).limit(1);
  if (data?.length) return false;
  await activity(contactId, "watchdog", { kind, ref }, "system");
  return true;
}

async function alert(c: { id: string; first_name?: string | null; last_name?: string | null }, title: string, detail: string, fixed: boolean) {
  await sendTelegram(
    `${fixed ? "🛠️" : "⚠️"} <b>${esc(title)}</b>\n${DIVIDER}\n👤 <b>${esc(name(c))}</b>\n\n${esc(detail)}${fixed ? "\n\n✅ Fixed automatically. Nothing for you to do." : "\n\n👉 Please check this driver."}`,
    [[{ text: "👤 Open in GRL Command", url: `${siteUrl()}/crm/contacts/${c.id}` }]],
  );
}

export async function watchdog() {
  const db = adminDb();
  const now = Date.now();
  const res = { retried: 0, linksSent: 0, alerts: 0, resumed: 0 };

  // 1) Unanswered driver messages (8 min to 48 h old)
  const { data: inbound } = await db
    .from("messages")
    .select("id, contact_id, channel, created_at, meta, contacts!inner(id, first_name, last_name, agent_mode, do_not_contact, stage, agent_paused_until)")
    .eq("direction", "inbound")
    .gte("created_at", new Date(now - 48 * 60 * MIN).toISOString())
    .lte("created_at", new Date(now - 8 * MIN).toISOString())
    .order("created_at", { ascending: false })
    .limit(200);
  const newestPerContact = new Map<string, NonNullable<typeof inbound>[number]>();
  for (const m of inbound ?? []) if (!newestPerContact.has(m.contact_id)) newestPerContact.set(m.contact_id, m);
  for (const m of newestPerContact.values()) {
    const c = m.contacts as unknown as { id: string; first_name: string | null; last_name: string | null; agent_mode: string; do_not_contact: boolean; stage: string; agent_paused_until?: string | null };
    if ((m.meta as { auto_reply?: boolean } | null)?.auto_reply) continue;
    if (c.agent_mode !== "auto" || c.do_not_contact || ["unsubscribed", "bounced", "not_fit"].includes(c.stage)) continue;
    const [{ data: outAfter }, { data: queuedOrSent }, { data: runs }] = await Promise.all([
      db.from("messages").select("id").eq("contact_id", c.id).eq("direction", "outbound").gt("created_at", m.created_at).limit(1),
      db.from("outbox").select("id").eq("contact_id", c.id).in("status", ["pending", "draft", "sending", "sent"]).gt("created_at", m.created_at).limit(1),
      db.from("agent_runs").select("action, created_at, decision").eq("contact_id", c.id).gte("created_at", m.created_at).order("created_at", { ascending: false }).limit(1),
    ]);
    if (outAfter?.length || queuedOrSent?.length) continue;
    const last = runs?.[0];
    // a deliberate no-answer (not interested, opted out, handed to a person, paused) is fine
    // Someone on the team was writing to them, but nobody answered this message: once the pause is over, the assistant does.
    const wasPaused = last?.action === "ignored" && /paused/.test((last.decision as { reason?: string } | null)?.reason ?? "");
    if (wasPaused && c.agent_paused_until && new Date(c.agent_paused_until).getTime() > now) continue;
    if (last && !wasPaused && ["no_reply", "unsubscribed", "handed_off", "ignored", "draft", "superseded", "merged"].includes(last.action)) continue;
    if (last && (last.action === "queued" || (last.action === "running" && now - new Date(last.created_at).getTime() < 5 * MIN))) continue;
    if (await once(c.id, "unanswered_retry", m.id)) {
      await db.from("agent_runs").insert({ contact_id: c.id, trigger: m.channel === "sms" ? "text_received" : "email_received", input_message_id: m.id, action: "queued" });
      res.retried++;
    } else if (now - new Date(m.created_at).getTime() > 25 * MIN && (await once(c.id, "unanswered_alert", m.id))) {
      await alert(c, "Driver message not answered", `They wrote ${m.channel === "sms" ? "a text" : "an email"} and the assistant couldn't answer, even after a retry.`, false);
      res.alerts++;
    }
  }

  // 2) Said yes, no form link after 10 minutes
  const { data: interested } = await db
    .from("contacts")
    .select("id, first_name, last_name, email, phone, cell_phone, sms_consent, timezone, stage, agent_mode, do_not_contact")
    .eq("stage", "interested")
    .eq("agent_mode", "auto")
    .eq("do_not_contact", false)
    .lte("stage_changed_at", new Date(now - 10 * MIN).toISOString())
    .limit(50);
  for (const c of interested ?? []) {
    const link = await formLinkFor(c.id);
    if (link.form.sent || link.form.completed) continue;
    const { data: waiting } = await db.from("outbox").select("id").eq("contact_id", c.id).in("status", ["pending", "draft", "sending"]).limit(1);
    const { data: busy } = await db.from("agent_runs").select("id").eq("contact_id", c.id).in("action", ["queued", "running"]).limit(1);
    if (waiting?.length || busy?.length) continue;
    if (!(await once(c.id, "yes_no_link", link.token))) continue;
    const first = (c.first_name ?? "").trim().split(/\s+/)[0];
    const at = (s: number) => new Date(now + s * 1000).toISOString();
    if (c.email) {
      const body = withFormLink(`Hi${first ? ` ${first}` : ""},\n\nThanks for getting back to us.\n\nClaudia\nGlobal Runners Logistics`, link.url, "email");
      await db.from("outbox").insert({ contact_id: c.id, channel: "email", author: "agent", body, status: "pending", send_after: at(5), is_reply: true });
    }
    if (c.sms_consent && (c.cell_phone || c.phone)) {
      const { count } = await db.from("messages").select("*", { count: "exact", head: true }).eq("contact_id", c.id).eq("channel", "sms").eq("direction", "outbound");
      await db.from("outbox").insert({ contact_id: c.id, channel: "sms", author: "agent", body: `hi${first ? ` ${first}` : ""}, it's Claudia from Global Runners about the CDL-A job you replied to`, status: "pending", send_after: at(30), is_reply: false });
      await db.from("outbox").insert({ contact_id: c.id, channel: "sms", author: "agent", body: `here's the short form, takes about 2 min: ${link.url}${count ? "" : " Reply STOP to opt out."}`, status: "pending", send_after: at(45), is_reply: false });
    }
    if (!c.email && !(c.sms_consent && (c.cell_phone || c.phone))) {
      await alert(c, "Said yes, no way to send the form", "They're interested but we have no email thread or textable phone.", false);
      res.alerts++;
      continue;
    }
    await db.from("form_links").update({ sent_at: new Date().toISOString() }).eq("token", link.token);
    await moveStage(c as unknown as Contact, "form_sent", "system");
    await db.from("followups").update({ status: "cancelled" }).eq("contact_id", c.id).eq("status", "pending");
    await scheduleNext(c, { linkOut: true, kind: null, attempt: 0, maxNudges: 7 });
    await alert(c, "Form link was missing, sent it", "They said yes but no form link went out. The watchdog sent it by email and text and started the form follow-ups.", true);
    res.linksSent++;
  }

  // 3) Outbox stuck past its time (a quiet-hours hold is fine)
  const { data: stuck } = await db
    .from("outbox")
    .select("id, contact_id, channel, error, send_after, contacts!inner(id, first_name, last_name)")
    .eq("status", "pending")
    .lte("send_after", new Date(now - 20 * MIN).toISOString())
    .limit(50);
  for (const o of stuck ?? []) {
    if ((o.error ?? "").includes("8am")) continue;
    const c = o.contacts as unknown as { id: string; first_name: string | null; last_name: string | null };
    if (await once(c.id, "outbox_stuck", o.id)) {
      await alert(c, `${o.channel === "sms" ? "Text" : "Email"} stuck, not sent`, `It was due 20+ minutes ago.${o.error ? ` Last error: ${o.error}` : ""}`, false);
      res.alerts++;
    }
  }

  // 3b) Messages that failed for good
  const { data: lost } = await db.from("outbox").select("id, contact_id, channel, author, error, contacts!inner(id, first_name, last_name)").eq("status", "failed").neq("author", "human").gte("created_at", new Date(now - 24 * 60 * MIN).toISOString()).limit(100);
  for (const o of lost ?? []) {
    const error = o.error ?? "";
    if (ON_PURPOSE.test(error)) continue;
    const c = o.contacts as unknown as { id: string; first_name: string | null; last_name: string | null };
    if (/quo 402|prepaid credits/i.test(error)) {
      const ref = new Date(now).toISOString().slice(0, 10);
      const { data: told } = await db.from("activities").select("id").eq("type", "watchdog").contains("data", { kind: "quo_credits", ref }).limit(1);
      if (told?.length || !(await once(c.id, "quo_credits", ref))) continue;
      await sendTelegram(`💳 <b>Texts are NOT going out</b>\n${DIVIDER}\nThe Quo account is out of credits, so drivers get no texts. Add credits in Quo (Settings → Billing).`);
    } else {
      if (!(await once(c.id, "send_failed", o.id))) continue;
      await alert(c, `${o.channel === "sms" ? "Text" : "Email"} not sent`, `It failed and won't be tried again: ${error.slice(0, 200) || "unknown error"}`, false);
    }
    res.alerts++;
  }
  // 4) Follow-ups that failed 3 times
  const { data: failed } = await db
    .from("followups")
    .select("id, contact_id, reason, contacts!inner(id, first_name, last_name)")
    .eq("status", "failed")
    .gte("created_at", new Date(now - 14 * 24 * 60 * MIN).toISOString())
    .limit(50);
  for (const f of failed ?? []) {
    const c = f.contacts as unknown as { id: string; first_name: string | null; last_name: string | null };
    if (await once(c.id, "followup_failed", f.id)) {
      await alert(c, "Follow-up failed", `${f.reason ?? "A follow-up"} couldn't be written after 3 tries, so the chase is paused for this driver.`, false);
      res.alerts++;
    }
  }
  // 4b) Follow-ups that got lost. One cut off in the middle ("running" for 15+ min) counts as used, so nobody gets it twice.
  await db.from("followups").update({ status: "done" }).eq("status", "running").neq("kind", "phone_fix").lte("due_at", new Date(now - 15 * MIN).toISOString());
  res.resumed = await resumeLostChases(now).catch((e) => { console.error("resume chase", e); return 0; });
  // 5) Alerts the team asked to (re)send, e.g. a corrected "APPLICATION IN" card
  const { data: asks } = await db.from("activities").select("id, contact_id, data").eq("type", "alert_requested").is("data->>sent", null).limit(10);
  for (const a of asks ?? []) {
    const d = (a.data ?? {}) as { kind?: string; note?: string };
    await db.from("activities").update({ data: { ...d, sent: new Date().toISOString() } }).eq("id", a.id);
    if (d.kind === "application") {
      const { sendApplicationAlert } = await import("@/lib/crm/forms");
      await sendApplicationAlert(a.contact_id, d.note);
      res.alerts++;
    }
    if (d.kind === "reply") {
      const { resendReplyAlert } = await import("@/lib/agent/engine");
      await resendReplyAlert(a.contact_id);
      res.alerts++;
    }
  }
  // 6) Drivers on the call list for 24 h: one reminder to the team
  const { data: toCall } = await db.from("contacts").select("id, first_name, last_name, stage, stage_changed_at").in("stage", ["to_call", "new_number"]).lte("stage_changed_at", new Date(now - 24 * 60 * MIN).toISOString()).limit(50);
  for (const c of toCall ?? []) {
    if (!(await once(c.id, "to_call_24h", String(c.stage_changed_at)))) continue;
    await alert(c, c.stage === "new_number" ? "New number, not called yet" : "Still on the call list", `${c.stage === "new_number" ? "They sent a new number 24 hours ago and the card hasn't moved." : "This driver has been waiting for a call for 24 hours."} Call them, then move the card (Qualified, With the team, Nurture, or back to Form sent). If the number doesn't work, drop the card in Wrong number.`, false);
    res.alerts++;
  }
  // 6b) Wrong number: every card keeps its daily email until the driver answers or 7 went out
  const { phoneFixWatch } = await import("@/lib/crm/phonefix");
  Object.assign(res, { phoneFix: await phoneFixWatch().catch((e) => { console.error("phone fix watch", e); return null; }) });
  // 7) Document links still missing files: a friendly text to the driver after 1 and 3 days (texts we start wait for 8am),
  //    and one heads-up to the team after 3 days.
  const { data: openDocs } = await db
    .from("doc_requests")
    .select("token, code, contact_id, types, custom, created_at, sent_at, reminders, contacts!inner(id, first_name, last_name, sms_consent, do_not_contact, cell_phone, phone, stage)")
    .is("completed_at", null).is("revoked_at", null)
    .gt("expires_at", new Date(now).toISOString())
    .lte("created_at", new Date(now - 24 * 60 * MIN).toISOString())
    .limit(100);
  if (openDocs?.length) {
    const { docCatalog, docLinkUrl, linkMessage } = await import("@/lib/crm/documents");
    const { progress, requestedList } = await import("@/lib/crm/documents-shared");
    const catalog = await docCatalog(true);
    for (const r of openDocs) {
      const c = r.contacts as unknown as { id: string; first_name: string | null; last_name: string | null; sms_consent: boolean; do_not_contact: boolean; cell_phone: string | null; phone: string | null; stage: string };
      if (c.do_not_contact || ["hired", "not_fit", "not_interested", "unsubscribed", "bounced"].includes(c.stage)) continue;
      const age = now - new Date(r.sent_at ?? r.created_at).getTime();
      const { data: files } = await db.from("documents").select("id, type_key, label, status, created_at").eq("contact_id", c.id);
      const p = progress(requestedList(r.types, r.custom as { key: string; label: string }[], catalog), files ?? []);
      if (p.complete || !p.total) continue;
      const missing = p.items.filter((i) => !i.file).map((i) => i.label);
      const due = (r.reminders === 0 && age >= 24 * 60 * MIN) || (r.reminders === 1 && age >= 72 * 60 * MIN);
      if (due && c.sms_consent && (c.cell_phone ?? c.phone)) {
        const { error } = await db.from("doc_requests").update({ reminders: r.reminders + 1 }).eq("token", r.token).eq("reminders", r.reminders);
        if (!error) {
          const first = (c.first_name ?? "").trim().split(/\s+/)[0] || null;
          const body = `${linkMessage(first, docLinkUrl(r.code), missing, "sms").replace("Please send", r.reminders ? "Last reminder, please send" : "Quick reminder, please send")}`;
          await db.from("outbox").insert({ contact_id: c.id, channel: "sms", author: "workflow", body, status: "pending" });
          await activity(c.id, "docs_reminder", { missing, attempt: r.reminders + 1 }, "system");
        }
      }
      if (age >= 72 * 60 * MIN && (await once(c.id, "docs_72h", r.token))) {
        await alert(c, "Documents still missing", `Link sent 3 days ago. Still missing: ${missing.join(", ")}. Give the driver a call, or send the link again from their profile.`, false);
        res.alerts++;
      }
    }
  }
  return res;
}
