import Link from "next/link";
import { Suspense } from "react";
import { clsx } from "clsx";
import { requireStaff } from "@/lib/crm/auth";
import { adminDb } from "@/lib/crm/admin";
import { fullName, phoneDisplay, ago } from "@/lib/crm/format";
import { MAIN_DOCS, daysUntil, progress, requestedList, type DocFile, type DocType } from "@/lib/crm/documents-shared";
import { linkState } from "@/lib/crm/documents";
import { addDocType, archiveDocType, toggleDocTypeDefault } from "@/app/crm/documents/actions";
import { Avatar, Badge, Empty, LinkTabs, PageHead, Panel, Skeleton, StageBadge, Stat, btnCls, btnGhostCls, inputCls } from "@/components/crm/ui";
import { Stagger, StaggerItem } from "@/components/crm/motion";

export const metadata = { title: "Storage" };

type SP = Promise<{ q?: string; view?: string }>;
const VIEWS = [
  { key: "all", label: "All" },
  { key: "review", label: "To review" },
  { key: "waiting", label: "Waiting on driver" },
  { key: "complete", label: "Complete" },
  { key: "expiring", label: "Expiring" },
] as const;

export default function StoragePage({ searchParams }: { searchParams: SP }) {
  return (
    <>
      <PageHead title="Storage" sub="Every driver's documents: CDL, medical card and anything else the team asked for" />
      <Suspense fallback={<div className="space-y-3 px-5 md:px-6"><Skeleton className="h-28" /><Skeleton className="h-[50vh]" /></div>}>
        <Body searchParams={searchParams} />
      </Suspense>
    </>
  );
}

type Row = {
  id: string; name: string; phone: string | null; stage: string; files: (DocFile & { mime_type: string; expires_on: string | null })[];
  slots: Record<string, "approved" | "received" | "rejected" | "missing" | "none">; done: number; total: number; link: ReturnType<typeof linkState> | null;
  last: string | null; extra: number; toReview: number; expiring: { label: string; on: string }[];
};

async function Body({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const { supabase, staff } = await requireStaff("/crm/storage", "documents.view");
  const view = VIEWS.some((v) => v.key === sp.view) ? sp.view! : "all";
  const q = (sp.q ?? "").trim().toLowerCase();

  const [{ data: docs }, { data: reqs }, { data: types }] = await Promise.all([
    supabase.from("documents").select("id, contact_id, type_key, label, status, created_at, mime_type, expires_on").order("created_at", { ascending: false }).limit(5000),
    supabase.from("doc_requests").select("token, contact_id, types, custom, created_at, expires_at, completed_at, revoked_at").order("created_at", { ascending: false }).limit(5000),
    supabase.from("doc_types").select("key, label, hint, is_system, default_on, has_expiry, sort, archived_at").order("sort").order("label"),
  ]);
  const catalog = (types ?? []) as (DocType & { archived_at: string | null })[];
  const latestReq = new Map<string, NonNullable<typeof reqs>[number]>();
  for (const r of reqs ?? []) if (!latestReq.has(r.contact_id)) latestReq.set(r.contact_id, r);
  const ids = [...new Set([...(docs ?? []).map((d) => d.contact_id), ...[...latestReq.values()].filter((r) => !r.revoked_at).map((r) => r.contact_id)])];
  const { data: contacts } = ids.length
    ? await adminDb().from("contacts").select("id, first_name, last_name, email, phone, cell_phone, stage").in("id", ids.slice(0, 1000))
    : { data: [] as { id: string; first_name: string | null; last_name: string | null; email: string | null; phone: string | null; cell_phone: string | null; stage: string }[] };

  const rows: Row[] = (contacts ?? []).map((c) => {
    const files = (docs ?? []).filter((d) => d.contact_id === c.id) as Row["files"];
    const r = latestReq.get(c.id);
    const live = r && !r.revoked_at ? r : null;
    const requested = live ? requestedList(live.types, live.custom as { key: string; label: string }[], catalog) : MAIN_DOCS.map((k) => ({ key: k, label: catalog.find((t) => t.key === k)?.label ?? k }));
    const p = progress(requested, files);
    const slots: Row["slots"] = {};
    for (const k of MAIN_DOCS) {
      const it = p.items.find((i) => i.key === k);
      slots[k] = !it ? "none" : it.file ? it.file.status : it.rejected ? "rejected" : "missing";
    }
    return {
      id: c.id, name: fullName(c), phone: c.cell_phone ?? c.phone, stage: c.stage, files, slots,
      done: p.done, total: p.total, link: live ? linkState(live) : null, last: files[0]?.created_at ?? null,
      extra: files.filter((f) => !MAIN_DOCS.includes(f.type_key as (typeof MAIN_DOCS)[number])).length,
      toReview: files.filter((f) => f.status === "received").length,
      expiring: files.filter((f) => f.expires_on && daysUntil(f.expires_on) <= 30 && f.status !== "rejected").map((f) => ({ label: f.label, on: f.expires_on! })),
    };
  });
  rows.sort((a, b) => (b.last ?? "").localeCompare(a.last ?? ""));

  const counts = {
    all: rows.length,
    review: rows.filter((r) => r.toReview > 0).length,
    waiting: rows.filter((r) => r.link === "open" && r.done < r.total).length,
    complete: rows.filter((r) => r.total > 0 && r.done === r.total).length,
    expiring: rows.filter((r) => r.expiring.length).length,
  };
  const shown = rows
    .filter((r) => view === "all" || (view === "review" && r.toReview > 0) || (view === "waiting" && r.link === "open" && r.done < r.total) || (view === "complete" && r.total > 0 && r.done === r.total) || (view === "expiring" && r.expiring.length))
    .filter((r) => !q || r.name.toLowerCase().includes(q) || (r.phone ?? "").replace(/\D/g, "").includes(q.replace(/\D/g, "") || "~"));
  const href = (patch: Record<string, string>) => `/crm/storage?${new URLSearchParams(Object.entries({ q: sp.q ?? "", view, ...patch }).filter(([, v]) => v && v !== "all"))}`;

  return (
    <div className="space-y-4 px-5 md:px-6">
      <Stagger className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <StaggerItem><Stat label="Drivers with documents" value={rows.filter((r) => r.files.length).length} hint={`${(docs ?? []).length} files stored`} /></StaggerItem>
        <StaggerItem><Stat label="Waiting on driver" value={counts.waiting} hint="Link sent, documents still missing" /></StaggerItem>
        <StaggerItem><Stat label="To review" value={(docs ?? []).filter((d) => d.status === "received").length} hint={`${counts.review} driver${counts.review === 1 ? "" : "s"}`} /></StaggerItem>
        <StaggerItem><Stat label="Expiring in 30 days" value={rows.reduce((s, r) => s + r.expiring.length, 0)} hint="CDL or medical card" /></StaggerItem>
      </Stagger>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <LinkTabs active={view} items={VIEWS.map((v) => ({ key: v.key, href: href({ view: v.key }), label: <>{v.label} <span className="tabular-nums opacity-60">{counts[v.key]}</span></> }))} />
        <form action="/crm/storage" className="relative w-full sm:w-72">
          {view !== "all" && <input type="hidden" name="view" value={view} />}
          <svg viewBox="0 0 24 24" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></svg>
          <input name="q" defaultValue={sp.q} placeholder="Search driver name or phone" className={`${inputCls} pl-9`} />
        </form>
      </div>

      {shown.length ? (
        <div className="overflow-x-auto rounded-[14px] border border-line bg-surface shadow-card">
          <table className="w-full min-w-[920px] text-left text-[0.84rem]">
            <thead className="text-[0.75rem] text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Driver</th>
                <th className="px-4 py-3 font-medium">Stage</th>
                {MAIN_DOCS.map((k) => <th key={k} className="px-3 py-3 text-center font-medium">{catalog.find((t) => t.key === k)?.label ?? k}</th>)}
                <th className="px-3 py-3 text-center font-medium">Other</th>
                <th className="px-4 py-3 font-medium">Progress</th>
                <th className="px-4 py-3 font-medium">Link</th>
                <th className="px-4 py-3 text-right font-medium">Last upload</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {shown.map((r) => (
                <tr key={r.id} className="group transition-colors hover:bg-hover/60">
                  <td className="px-4 py-3">
                    <Link href={`/crm/contacts/${r.id}#documents`} className="flex items-center gap-3">
                      <Avatar name={r.name} />
                      <span className="min-w-0"><span className="block truncate font-medium text-fg group-hover:underline">{r.name}</span><span className="block truncate text-[0.75rem] text-faint">{phoneDisplay(r.phone) ?? "No phone"}</span></span>
                    </Link>
                  </td>
                  <td className="px-4 py-3"><StageBadge stage={r.stage} /></td>
                  {MAIN_DOCS.map((k) => <td key={k} className="px-3 py-3 text-center"><SlotMark s={r.slots[k]} /></td>)}
                  <td className="px-3 py-3 text-center tabular-nums text-muted">{r.extra || "—"}</td>
                  <td className="px-4 py-3">
                    {r.total ? (
                      <span className="flex items-center gap-2"><span className="h-1.5 w-16 overflow-hidden rounded-full bg-hover"><span className={clsx("block h-full rounded-full", r.done === r.total ? "bg-emerald-500" : "bg-fg")} style={{ width: `${(r.done / r.total) * 100}%` }} /></span><span className="tabular-nums text-muted">{r.done}/{r.total}</span></span>
                    ) : <span className="text-faint">—</span>}
                    {r.expiring.length > 0 && <span className="mt-1 block text-[0.72rem] text-amber-800">{r.expiring.map((e) => `${e.label} ${daysUntil(e.on) < 0 ? "expired" : "expires"} ${new Date(`${e.on}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`).join(" · ")}</span>}
                  </td>
                  <td className="px-4 py-3">{r.link === "open" ? <Badge tone="info" dot>Waiting</Badge> : r.link === "complete" ? <Badge tone="good" dot>Complete</Badge> : r.link === "expired" ? <Badge tone="warn" dot>Expired</Badge> : <span className="text-faint">—</span>}</td>
                  <td className="px-4 py-3 text-right text-muted">{r.last ? ago(r.last) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title={rows.length ? "No drivers match" : "No documents yet"}>
          {rows.length ? "Try another filter or search." : "Open a driver's profile after the call, create an upload link and text it to them. Their CDL and medical card show up here as soon as they send them."}
        </Empty>
      )}

      <Panel title="Document types" sub="What the team can ask drivers for. CDL front, CDL back and Medical card are always available." className="mt-2">
        <ul className="divide-y divide-line text-[0.84rem]">
          {catalog.filter((t) => !t.archived_at).map((t) => (
            <li key={t.key} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
              <span className="min-w-0">
                <span className="font-medium">{t.label}</span>
                {t.hint && <span className="block truncate text-[0.75rem] text-faint">{t.hint}</span>}
              </span>
              <span className="flex items-center gap-2">
                {t.is_system && <Badge>Built in</Badge>}
                {t.key !== "other" && (staff.can("documents.manage") ? (
                  <form action={toggleDocTypeDefault}><input type="hidden" name="key" value={t.key} /><button className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>{t.default_on ? "Asked by default" : "Not asked by default"}</button></form>
                ) : <Badge tone={t.default_on ? "good" : "neutral"}>{t.default_on ? "Asked by default" : "Optional"}</Badge>)}
                {!t.is_system && staff.can("documents.manage") && <form action={archiveDocType}><input type="hidden" name="key" value={t.key} /><button className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>Remove</button></form>}
              </span>
            </li>
          ))}
        </ul>
        {staff.can("documents.manage") && (
          <form action={addDocType} className="mt-4 grid gap-2 border-t border-line pt-4 md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto_auto_auto] md:items-center">
            <input name="label" required minLength={2} maxLength={80} placeholder="New type (e.g. TWIC card)" className={inputCls} />
            <input name="hint" maxLength={200} placeholder="Short instruction for the driver (optional)" className={inputCls} />
            <label className="flex items-center gap-2 text-[0.8rem] text-muted"><input type="checkbox" name="default_on" className="h-4 w-4 accent-[var(--color-fg)]" />Ask by default</label>
            <label className="flex items-center gap-2 text-[0.8rem] text-muted"><input type="checkbox" name="has_expiry" className="h-4 w-4 accent-[var(--color-fg)]" />Has expiry</label>
            <button className={btnCls}>Add type</button>
          </form>
        )}
      </Panel>
    </div>
  );
}

function SlotMark({ s }: { s: Row["slots"][string] }) {
  const map = {
    approved: ["bg-emerald-500 text-white", "Approved", "M5 12.5 9.5 17 19 7.5"],
    received: ["bg-fg text-surface", "Received, to review", "M5 12.5 9.5 17 19 7.5"],
    rejected: ["bg-red-100 text-red-700", "Rejected, waiting for a new one", "M12 7v6M12 17h.01"],
    missing: ["border border-dashed border-line-strong text-faint", "Missing", ""],
    none: ["text-ghost", "Not requested", ""],
  } as const;
  const [cls, label, d] = map[s];
  if (s === "none") return <span className="text-ghost" title={label}>—</span>;
  return (
    <span title={label} aria-label={label} className={clsx("inline-flex h-6 w-6 items-center justify-center rounded-full", cls)}>
      {d && <svg viewBox="0 0 24 24" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden><path d={d} /></svg>}
    </span>
  );
}
