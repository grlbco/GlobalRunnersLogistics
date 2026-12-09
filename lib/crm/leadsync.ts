import "server-only";
import { adminDb } from "./admin";
import { stateTimezone } from "./timezones";
import { listLeads, type InstantlyLead } from "@/lib/integrations/instantly";

/**
 * Leads that live in Instantly but not (yet) in the CRM: fill the profile from the lead's own data
 * (name, company, USDOT, address, tier, phones), the same columns the TOSS import uses.
 */
const E164 = /^\+1\d{10}$/;
const str = (v: unknown) => (v == null ? null : String(v).trim() || null);
const phone = (v: unknown) => {
  const d = String(v ?? "").replace(/\D/g, "");
  const p = d.length === 10 ? `+1${d}` : d.length === 11 && d.startsWith("1") ? `+${d}` : null;
  return p && E164.test(p) ? p : null;
};

export function contactFromLead(l: InstantlyLead) {
  const p = (l.payload ?? {}) as Record<string, unknown>;
  const state = str(p.state)?.toUpperCase().slice(0, 2) ?? null;
  const tierLabel = str(p.tier);
  const tier = Number(tierLabel?.match(/^(\d)/)?.[1]) || null;
  const usdot = Number(str(p.usdot));
  return {
    email: l.email.toLowerCase(),
    usdot: Number.isFinite(usdot) && usdot > 0 ? usdot : null,
    first_name: str(l.first_name ?? p.firstName),
    last_name: str(l.last_name ?? p.lastName),
    company_name: str(l.company_name ?? p.companyName),
    street: str(p.Street),
    city: str(p.city),
    state: state && state.length === 2 ? state : null,
    timezone: stateTimezone(state),
    officer_2: str(p["Officer 2"]),
    phone: phone(l.phone ?? p.phoneNumber ?? p.phone),
    cell_phone: phone(p["Cell Phone"]),
    tier: tier && tier >= 1 && tier <= 5 ? tier : null,
    tier_label: tierLabel,
  };
}

type Fields = ReturnType<typeof contactFromLead>;

/** Fill only what the contact is missing (never overwrite what the team or the driver gave us). */
async function fillMissing(id: string, f: Fields) {
  const db = adminDb();
  const { data: c } = await db.from("contacts").select("*").eq("id", id).single();
  if (!c) return false;
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(f)) if (v != null && (c as Record<string, unknown>)[k] == null && k !== "email") patch[k] = v;
  if (patch.usdot != null) {
    const { data: other } = await db.from("contacts").select("id").eq("usdot", patch.usdot as number).neq("id", id).limit(1);
    if (other?.length) delete patch.usdot;
  }
  if (!Object.keys(patch).length) return false;
  await db.from("contacts").update(patch).eq("id", id);
  return true;
}

/** A driver replied who isn't in the CRM yet: complete the new profile from Instantly. */
export async function enrichFromInstantly(contactId: string, email: string) {
  try {
    const r = await listLeads({ contacts: [email.toLowerCase()], limit: 1 });
    const lead = r.items?.find((l) => l.email?.toLowerCase() === email.toLowerCase());
    if (lead) await fillMissing(contactId, contactFromLead(lead));
  } catch (e) {
    console.error("enrichFromInstantly", e);
  }
}

/**
 * Background import of a whole campaign into the CRM, a few pages per worker tick.
 * Started by app_settings key "lead_import" = { campaign, tag, cursor?, done? }.
 */
export async function importCampaignChunk(budgetMs = 25000) {
  const db = adminDb();
  const { data: row } = await db.from("app_settings").select("value").eq("key", "lead_import").maybeSingle();
  const job = (row?.value ?? null) as { campaign: string; tag?: string; cursor?: string | null; done?: boolean; added?: number; filled?: number; pages?: number } | null;
  if (!job?.campaign || job.done) return null;
  const started = Date.now();
  let { cursor = null, added = 0, filled = 0, pages = 0 } = job;
  let done = false;
  while (Date.now() - started < budgetMs) {
    const r = await listLeads({ campaign: job.campaign, startingAfter: cursor ?? undefined, limit: 100 });
    const leads = (r.items ?? []).filter((l) => l.email);
    pages++;
    if (leads.length) {
      const rows = leads.map(contactFromLead);
      const emails = rows.map((x) => x.email);
      const dots = rows.map((x) => x.usdot).filter((x): x is number => x != null);
      const [{ data: byEmail }, { data: byDot }] = await Promise.all([
        db.from("contacts").select("id, email").in("email", emails),
        dots.length ? db.from("contacts").select("id, usdot").in("usdot", dots) : Promise.resolve({ data: [] as { id: string; usdot: number }[] }),
      ]);
      const haveEmail = new Map((byEmail ?? []).map((c) => [String(c.email).toLowerCase(), c.id as string]));
      const haveDot = new Set((byDot ?? []).map((c) => Number(c.usdot)));
      const fresh = rows.filter((x) => !haveEmail.has(x.email) && !(x.usdot != null && haveDot.has(x.usdot)));
      if (fresh.length) {
        const { error } = await db.from("contacts").insert(fresh.map((x) => ({ ...x, source: "toss_import", stage: "new", tags: job.tag ? [job.tag] : [] })));
        if (error) {
          // a duplicate slipped in between: fall back to one by one
          for (const x of fresh) {
            const { error: e1 } = await db.from("contacts").insert({ ...x, source: "toss_import", stage: "new", tags: job.tag ? [job.tag] : [] });
            if (!e1) added++;
          }
        } else added += fresh.length;
      }
      for (const x of rows) {
        const id = haveEmail.get(x.email);
        if (id && (await fillMissing(id, x))) filled++;
      }
    }
    cursor = r.next_starting_after ?? null;
    if (!cursor || !leads.length) { done = true; break; }
  }
  const value = { ...job, cursor, added, filled, pages, done, updated_at: new Date().toISOString() };
  await db.from("app_settings").upsert({ key: "lead_import", value, updated_at: new Date().toISOString() });
  return value;
}
