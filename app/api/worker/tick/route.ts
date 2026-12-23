import { syncAll } from "@/lib/crm/sync";
import { processDue } from "@/lib/crm/outbox";
import { processAgentQueue } from "@/lib/agent/engine";
import { queueAbandonedNudges } from "@/lib/crm/forms";
import { processWorkflows } from "@/lib/automations/engine";
import { maybeSendDigest } from "@/lib/automations/digest";
import { syncCampaignStats } from "@/lib/crm/campaigns";
import { watchdog } from "@/lib/agent/watchdog";

export const maxDuration = 60;

/**
 * Background tick: pull new emails/texts, then send what's due in the outbox.
 * Production: pg_cron → POST with header `x-worker-secret`. Local dev: the CRM pings it while open.
 */
async function run(req: Request) {
  const devLocal = process.env.NODE_ENV !== "production";
  const ok = req.headers.get("x-worker-secret") === process.env.WORKER_SECRET && !!process.env.WORKER_SECRET;
  if (!ok && !devLocal) return new Response("Unauthorized", { status: 401 });
  const started = Date.now();
  const sync = await syncAll();
  // one-off: pulling a campaign's leads into the CRM, a chunk per tick
  const leadImport = await import("@/lib/crm/leadsync").then((m) => m.importCampaignChunk(15000)).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  const nudges = await queueAbandonedNudges();
  const workflows = await processWorkflows();
  const agent = await processAgentQueue(10, started + 30_000); // the rest waits for the next minute: a tick that's cut off loses work
  const sent = await processDue();
  const digest = await maybeSendDigest().catch(() => false);
  const campaigns = await syncCampaignStats().catch(() => 0);
  // safety net: nobody who wrote to us is left unanswered, every yes gets the form
  const guard = await watchdog().catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  // heartbeat for the go-live checklist (production worker only)
  if (!devLocal) {
    const { adminDb } = await import("@/lib/crm/admin");
    await adminDb().from("app_settings").upsert({ key: "worker", value: { last_tick: new Date().toISOString(), ms: Date.now() - started }, updated_at: new Date().toISOString() }).then(() => {}, () => {});
  }
  return Response.json({ ok: true, ms: Date.now() - started, sync, nudges, workflows, agent, sent, digest, campaigns, guard }, { headers: { "Cache-Control": "no-store" } });
}

export const GET = run;
export const POST = run;
