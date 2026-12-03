"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePerm } from "@/lib/crm/auth";
import { adminDb } from "@/lib/crm/admin";
import { activity, moveStage, type Contact } from "@/lib/crm/ingest";

const uuid = z.string().uuid();
export type FormLinkState = { ok: boolean; message: string } | null;

/** Message that goes with the application link (same tone as the assistant). */
export async function formLinkMessage(firstName: string | null, url: string, channel: "sms" | "email") {
  const hi = firstName ? `Hi ${firstName}` : "Hi";
  return channel === "sms"
    ? `${hi}, it's Global Runners. Here's the 2-minute application, once it's in our team will give you a call: ${url}`
    : `${hi},\n\nThanks for your interest in driving with Global Runners Logistics. Here's the short application, it takes about 2 minutes:\n\n${url}\n\nOnce it's in, our team will give you a call to go over everything.\n\nGlobal Runners Logistics team`;
}

/** The driver's application link (the same one the assistant sends). Created only when the team asks for it. */
export async function getFormLink(contactId: string) {
  await requirePerm("contacts.message");
  if (!uuid.safeParse(contactId).success) return null;
  const { formLinkFor } = await import("@/lib/agent/engine");
  const link = await formLinkFor(contactId);
  revalidatePath(`/crm/contacts/${contactId}`);
  return link.url;
}

/**
 * After the team shares the link themselves: mark it sent, move the card to Form sent (never backwards)
 * and, when the assistant is on for this driver, start the usual follow-ups until the form is filled.
 */
async function markShared(contactId: string, staffId: string, how: "sms" | "email" | "manual") {
  const db = adminDb();
  const { formLinkFor, scheduleNext } = await import("@/lib/agent/engine");
  const link = await formLinkFor(contactId);
  const { data: c } = await db.from("contacts").select("*").eq("id", contactId).single();
  if (!c) return;
  if (!link.form.sent) await db.from("form_links").update({ sent_at: new Date().toISOString() }).eq("token", link.token);
  await activity(contactId, "form_link_shared", { how }, `user:${staffId}`);
  if (link.form.completed) return;
  await moveStage(c as Contact, "form_sent", `user:${staffId}`);
  if (c.agent_mode === "auto" && !c.do_not_contact) {
    const { getAssistantSettings } = await import("@/lib/crm/settings");
    const settings = await getAssistantSettings();
    await db.from("followups").update({ status: "cancelled" }).eq("contact_id", contactId).eq("status", "pending");
    await scheduleNext(c, { linkOut: true, kind: null, attempt: 0, maxNudges: settings.max_followups });
  }
}

/** Text it / Email it: goes through the outbox, so every sending rule (consent, quiet hours, sending switch) applies. */
export async function sendFormLink(_prev: FormLinkState, formData: FormData): Promise<FormLinkState> {
  const { staff } = await requirePerm("contacts.message");
  const p = z.object({ contact_id: uuid, channel: z.enum(["sms", "email"]) }).safeParse(Object.fromEntries(formData));
  if (!p.success) return { ok: false, message: "Unknown driver." };
  const db = adminDb();
  const { formLinkFor } = await import("@/lib/agent/engine");
  const [link, { data: c }] = await Promise.all([formLinkFor(p.data.contact_id), db.from("contacts").select("first_name").eq("id", p.data.contact_id).single()]);
  const first = (c?.first_name ?? "").trim().split(/\s+/)[0] || null;
  const url = p.data.channel === "email" ? `https://${link.url}` : link.url;
  const { data: row, error } = await db
    .from("outbox")
    .insert({ contact_id: p.data.contact_id, channel: p.data.channel, author: "human", author_id: staff.id, subject: p.data.channel === "email" ? "Your Global Runners application" : null, body: await formLinkMessage(first, url, p.data.channel) })
    .select("id")
    .single();
  if (error || !row) return { ok: false, message: "Couldn't queue the message." };
  const { processRow } = await import("@/lib/crm/outbox");
  const out = await processRow(row.id);
  if (!out.ok) return { ok: false, message: out.reason };
  await markShared(p.data.contact_id, staff.id, p.data.channel);
  revalidatePath(`/crm/contacts/${p.data.contact_id}`);
  revalidatePath("/crm/pipeline");
  return { ok: true, message: p.data.channel === "sms" ? "Form link texted." : "Form link emailed." };
}

/** The recruiter pasted the link from their own phone or email: record it like a send. */
export async function markFormLinkSent(formData: FormData) {
  const { staff } = await requirePerm("contacts.message");
  const contactId = String(formData.get("contact_id") ?? "");
  if (!uuid.safeParse(contactId).success) return;
  await markShared(contactId, staff.id, "manual");
  revalidatePath(`/crm/contacts/${contactId}`);
  revalidatePath("/crm/pipeline");
}
