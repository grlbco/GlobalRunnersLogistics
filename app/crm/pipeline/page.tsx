import { Suspense } from "react";
import { requireStaff } from "@/lib/crm/auth";
import { BOARD, stageLabel } from "@/lib/crm/stages";
import { ago, fullName, phoneDisplay } from "@/lib/crm/format";
import { PageHead, Skeleton } from "@/components/crm/ui";
import { Board } from "@/components/crm/Board";
import { docBadges } from "@/lib/crm/documents";
import { PHONE_FIX_DAYS, phoneIsBad, primaryPhone } from "@/lib/crm/phone-numbers";

export const metadata = { title: "Pipeline" };

export default function PipelinePage() {
  return (
    <>
      <PageHead title="Pipeline" sub="Drag a card to move a driver to the next stage" />
      <Suspense fallback={<div className="flex gap-3 p-5 md:px-6 md:py-6">{BOARD.map((s) => <Skeleton key={s} className="h-96 w-[17.5rem] shrink-0" />)}</div>}>
        <Data />
      </Suspense>
    </>
  );
}

async function Data() {
  const { supabase } = await requireStaff("/crm/pipeline", "pipeline.view");
  const columns = await Promise.all(
    BOARD.map(async (stage) => {
      const { data, count } = await supabase
        .from("contacts")
        .select("id, first_name, last_name, company_name, city, state, email, phone, cell_phone, bad_phones, phone_fix_started_at, tier, last_inbound_at, stage_changed_at", { count: "exact" })
        .eq("stage", stage)
        .order("stage_changed_at", { ascending: false })
        .limit(50);
      const ids = (data ?? []).map((c) => c.id);
      const { data: apps } = ids.length
        ? await supabase.from("form_links").select("contact_id, code, completed_at").in("contact_id", ids).not("completed_at", "is", null).order("completed_at", { ascending: false })
        : { data: [] };
      const docs = await docBadges(supabase, ids);
      // "Wrong number": how many emails went out and when the next one goes
      const { data: asks } = stage === "bad_number" && ids.length
        ? await supabase.from("followups").select("contact_id, status, due_at, created_at").eq("kind", "phone_fix").in("status", ["done", "running", "pending"]).in("contact_id", ids)
        : { data: [] };
      const askOf = (c: { id: string; phone_fix_started_at: string | null }) => {
        const mine = (asks ?? []).filter((a) => a.contact_id === c.id && a.created_at >= (c.phone_fix_started_at ?? ""));
        const next = mine.find((a) => a.status === "pending");
        return { sent: mine.length - (next ? 1 : 0), total: PHONE_FIX_DAYS, next: next ? new Date(next.due_at).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" }) : null };
      };
      const appOf = new Map<string, string>();
      for (const a of apps ?? []) if (!appOf.has(a.contact_id)) appOf.set(a.contact_id, a.code);
      return {
        stage,
        label: stageLabel(stage),
        count: count ?? 0,
        items: (data ?? []).map((c) => ({
          id: c.id,
          name: fullName(c),
          company: c.company_name,
          place: [c.city, c.state].filter(Boolean).join(", "),
          when: ago(c.last_inbound_at ?? c.stage_changed_at),
          email: c.email,
          phone: phoneDisplay(primaryPhone(c)),
          phoneBad: phoneIsBad(c),
          ask: stage === "bad_number" ? askOf(c) : null,
          tier: c.tier,
          application: appOf.get(c.id) ?? null,
          docs: docs.get(c.id) ?? null,
        })),
      };
    }),
  );
  return <Board columns={columns} />;
}
