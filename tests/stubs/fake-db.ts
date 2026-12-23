/** A tiny in-memory stand-in for the Supabase client: just the calls the CRM uses, so whole flows can be tested. */
export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

const get = (r: Row, path: string): unknown => path.split(/->>?/).reduce<unknown>((v, k) => (v as Row | null | undefined)?.[k], r);
const contains = (a: unknown, b: Row) => Object.entries(b).every(([k, v]) => (a as Row | undefined)?.[k] === v);
const like = (v: unknown, p: string) => new RegExp(`^${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, "[\\s\\S]*")}$`, "i").test(String(v ?? ""));

export function fakeDb(seed: Tables) {
  let n = 0;
  const tables: Tables = new Proxy({ ...seed }, { get: (t, k: string) => (t[k] ??= []) }) as Tables;
  const from = (name: string) => {
    const tests: ((r: Row) => boolean)[] = [];
    let op: "select" | "insert" | "update" = "select", payload: Row | Row[] = {}, one = false, head = false, order: [string, boolean] | null = null, max = Infinity;
    const run = () => {
      let rows: Row[];
      if (op === "insert") {
        rows = (Array.isArray(payload) ? payload : [payload]).map((p) => ({ id: `${name}-${++n}`, created_at: new Date().toISOString(), ...(name === "outbox" ? { status: "pending", is_reply: false } : name === "followups" ? { status: "pending" } : {}), ...p }));
        tables[name].push(...rows);
      } else {
        rows = tables[name].filter((r) => tests.every((t) => t(r)));
        if (op === "update") rows.forEach((r) => Object.assign(r, payload));
      }
      if (order) rows = [...rows].sort((a, b) => String(a[order![0]] ?? "").localeCompare(String(b[order![0]] ?? "")) * (order![1] ? 1 : -1));
      const count = rows.length;
      rows = rows.slice(0, max).map((r) => ({ ...r }));
      return { data: head ? null : one ? rows[0] ?? null : rows, count, error: null };
    };
    const where = (f: (r: Row) => boolean) => (tests.push(f), q);
    const cmp = (a: unknown, b: unknown) => String(a ?? "").localeCompare(String(b));
    const q: Record<string, unknown> = {
      select: (_c?: string, o?: { head?: boolean }) => ((head = !!o?.head), q),
      insert: (p: Row) => ((op = "insert"), (payload = p), q),
      upsert: (p: Row) => ((op = "insert"), (payload = p), q),
      update: (p: Row) => ((op = "update"), (payload = p), q),
      eq: (k: string, v: unknown) => where((r) => get(r, k) === v),
      neq: (k: string, v: unknown) => where((r) => get(r, k) !== v),
      in: (k: string, v: unknown[]) => where((r) => v.includes(get(r, k))),
      is: (k: string, v: unknown) => where((r) => (get(r, k) ?? null) === v),
      not: (k: string, _o: string, v: unknown) => where((r) => (get(r, k) ?? null) !== v),
      gt: (k: string, v: unknown) => where((r) => cmp(get(r, k), v) > 0),
      gte: (k: string, v: unknown) => where((r) => cmp(get(r, k), v) >= 0),
      lt: (k: string, v: unknown) => where((r) => cmp(get(r, k), v) < 0),
      lte: (k: string, v: unknown) => where((r) => cmp(get(r, k), v) <= 0),
      ilike: (k: string, v: string) => where((r) => like(get(r, k), v)),
      contains: (k: string, v: Row) => where((r) => contains(get(r, k), v)),
      or: (s: string) => where((r) => s.split(",").some((x) => { const [k, , ...v] = x.split("."); return get(r, k) === v.join("."); })),
      order: (k: string, o?: { ascending?: boolean }) => ((order ??= [k, o?.ascending !== false]), q),
      limit: (x: number) => ((max = x), q),
      single: () => ((one = true), q),
      maybeSingle: () => ((one = true), q),
      then: (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => { try { return Promise.resolve(run()).then(ok, bad); } catch (e) { return Promise.reject(e).then(ok, bad); } },
    };
    return q;
  };
  return { db: { from }, tables };
}
