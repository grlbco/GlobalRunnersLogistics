import "server-only";
import { adminDb } from "./admin";

/** The only stages where the assistant follows up about the form. Everywhere else the team (or nobody) is on it. */
export const FORM_CHASE_STAGES = ["replied", "interested", "form_sent", "chasing"];

/**
 * A person moved the card. Outside the form stages, the form follow-ups and unsent assistant messages stop;
 * in Nurture the monthly email takes over. ("Wrong number" has its own start, see phonefix.ts.)
 */
export async function cardMoved(contactId: string, stage: string) {
  if (stage === "bad_number" || FORM_CHASE_STAGES.includes(stage)) return;
  const db = adminDb();
  await db.from("followups").update({ status: "cancelled" }).eq("contact_id", contactId).eq("status", "pending");
  await db.from("outbox").update({ status: "cancelled", error: "card moved" }).eq("contact_id", contactId).eq("author", "agent").eq("is_reply", false).in("status", ["draft", "pending"]);
  if (stage !== "nurture") return;
  const { data: c } = await db.from("contacts").select("*").eq("id", contactId).maybeSingle();
  if (!c || c.do_not_contact || c.agent_mode !== "auto") return;
  const { scheduleNext, CHASE } = await import("@/lib/agent/engine");
  await scheduleNext(c, { linkOut: true, kind: "chase", attempt: CHASE.length, maxNudges: 0 });
}
