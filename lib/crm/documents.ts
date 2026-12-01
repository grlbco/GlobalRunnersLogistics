import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { adminDb } from "./admin";
import { activity, moveStage, type Contact } from "./ingest";
import { siteUrl } from "@/lib/site";
import { sendTelegram, esc } from "@/lib/integrations/telegram";
import {
  CODE_RE, DOCS_BUCKET, LINK_DAYS, MAX_FILES_PER_LINK, MAIN_DOCS,
  checkFile, customKey, newCode, progress, requestedList, slug,
  type DocFile, type DocType, type Requested,
} from "./documents-shared";

/**
 * Driver documents: personal upload links, signed uploads into the private bucket, completion alerts.
 * Everything here runs with the secret key, so every entry point checks the link (driver) or the caller's permission (staff action).
 */

export type DocRequest = {
  token: string; code: string; contact_id: string; types: string[]; custom: { key: string; label: string }[];
  created_at: string; expires_at: string; sent_at: string | null; opened_at: string | null; completed_at: string | null; revoked_at: string | null; reminders: number;
};
export type DocRow = DocFile & {
  contact_id: string; request_token: string | null; storage_path: string; file_name: string; mime_type: string; size_bytes: number;
  uploaded_by: "driver" | "staff"; uploader_id: string | null; reject_reason: string | null; reviewed_at: string | null; expires_on: string | null;
};

const REQ_COLS = "token, code, contact_id, types, custom, created_at, expires_at, sent_at, opened_at, completed_at, revoked_at, reminders";
export const DOC_COLS = "id, contact_id, request_token, type_key, label, storage_path, file_name, mime_type, size_bytes, uploaded_by, uploader_id, status, reject_reason, reviewed_at, expires_on, created_at";

export const docLinkUrl = (code: string) => `${siteUrl()}/d/${code}`;
export type LinkState = "open" | "complete" | "expired" | "revoked";
export const linkState = (r: Pick<DocRequest, "revoked_at" | "expires_at" | "completed_at">): LinkState =>
  r.revoked_at ? "revoked" : new Date(r.expires_at) < new Date() ? "expired" : r.completed_at ? "complete" : "open";

export async function docCatalog(includeArchived = false): Promise<DocType[]> {
  let q = adminDb().from("doc_types").select("key, label, hint, is_system, default_on, has_expiry, sort").order("sort").order("label");
  if (!includeArchived) q = q.is("archived_at", null);
  const { data } = await q;
  return (data ?? []) as DocType[];
}

/** Newest link for a driver (any state). */
export async function latestRequest(contactId: string): Promise<DocRequest | null> {
  const { data } = await adminDb().from("doc_requests").select(REQ_COLS).eq("contact_id", contactId).order("created_at", { ascending: false }).limit(1).maybeSingle();
  return (data as DocRequest | null) ?? null;
}

export async function filesFor(contactId: string): Promise<DocRow[]> {
  const { data } = await adminDb().from("documents").select(DOC_COLS).eq("contact_id", contactId).order("created_at", { ascending: false });
  return (data ?? []) as DocRow[];
}

/**
 * New upload link for a driver. Older open links stop working (one live link per driver).
 * The card moves forward to "Collecting documents" (never backwards, never out of Hired).
 */
export async function createRequest(p: { contactId: string; types: string[]; custom: string[]; staffId: string | null }) {
  const db = adminDb();
  const catalog = await docCatalog();
  const known = new Set(catalog.map((t) => t.key));
  const types = [...new Set(p.types.filter((k) => known.has(k)))];
  const custom = [...new Map(p.custom.map((l) => l.trim()).filter(Boolean).slice(0, 10).map((l) => [customKey(l), { key: customKey(l), label: l.slice(0, 80) }])).values()];
  if (!types.filter((k) => k !== "other").length && !custom.length) return { ok: false as const, error: "Pick at least one document to ask for." };

  await db.from("doc_requests").update({ revoked_at: new Date().toISOString() }).eq("contact_id", p.contactId).is("revoked_at", null).is("completed_at", null);
  let row: DocRequest | null = null;
  for (let i = 0; i < 4 && !row; i++) {
    const { data, error } = await db
      .from("doc_requests")
      .insert({ contact_id: p.contactId, code: newCode((n) => randomBytes(n)), types: [...types, ...(types.includes("other") ? [] : ["other"])], custom, created_by: p.staffId, expires_at: new Date(Date.now() + LINK_DAYS * 864e5).toISOString() })
      .select(REQ_COLS)
      .single();
    if (data) row = data as DocRequest;
    else if (error && !/duplicate|unique/i.test(error.message)) return { ok: false as const, error: error.message };
  }
  if (!row) return { ok: false as const, error: "Couldn't create the link, try again." };

  const { data: c } = await db.from("contacts").select("id, stage, email, phone, cell_phone, do_not_contact, sms_consent, agent_mode, first_name").eq("id", p.contactId).single();
  if (c) await moveStage(c as Contact, "documents", p.staffId ? `user:${p.staffId}` : "system");
  const asked = requestedList(row.types, row.custom, catalog).map((r) => r.label);
  await activity(p.contactId, "docs_requested", { items: asked }, p.staffId ? `user:${p.staffId}` : "system");
  return { ok: true as const, request: row, url: docLinkUrl(row.code) };
}

/** Link + what it asks for + what's already in, for the driver page. Null when the code is unknown. */
export async function requestForCode(code: string) {
  if (!CODE_RE.test(code)) return null;
  const db = adminDb();
  const { data } = await db.from("doc_requests").select(REQ_COLS).eq("code", code).maybeSingle();
  if (!data) return null;
  const req = data as DocRequest;
  const [catalog, { data: c }, files] = await Promise.all([
    docCatalog(true),
    db.from("contacts").select("first_name").eq("id", req.contact_id).single(),
    db.from("documents").select("id, type_key, label, status, reject_reason, created_at, file_name, mime_type, size_bytes").eq("contact_id", req.contact_id).order("created_at"),
  ]);
  const requested = requestedList(req.types, req.custom, catalog);
  return { req, state: linkState(req), firstName: (c?.first_name ?? "").trim().split(/\s+/)[0] || null, requested, files: (files.data ?? []) as (DocFile & { file_name: string; mime_type: string; size_bytes: number; reject_reason: string | null })[] };
}

export async function markOpened(req: DocRequest) {
  if (req.opened_at) return;
  await adminDb().from("doc_requests").update({ opened_at: new Date().toISOString() }).eq("token", req.token).is("opened_at", null);
  await activity(req.contact_id, "docs_link_opened", {}, "website");
}

/** Which label a file gets: a requested item, or "Other document". */
function labelFor(typeKey: string, requested: Requested[], catalog: DocType[]) {
  return requested.find((r) => r.key === typeKey)?.label ?? catalog.find((t) => t.key === typeKey)?.label ?? null;
}

type Who = { kind: "driver"; code: string } | { kind: "staff"; staffId: string; contactId: string };

/** Resolves who is uploading for which driver, and checks the link is usable. */
async function scope(who: Who) {
  if (who.kind === "staff") {
    const catalog = await docCatalog(true);
    const req = await latestRequest(who.contactId);
    const requested = req ? requestedList(req.types, req.custom, catalog) : [];
    return { ok: true as const, contactId: who.contactId, req: req && linkState(req) !== "revoked" ? req : null, requested, catalog };
  }
  const found = await requestForCode(who.code);
  if (!found) return { ok: false as const, error: "This link isn't valid." };
  if (found.state === "revoked") return { ok: false as const, error: "This link was replaced by a newer one. Use the latest link we sent you." };
  if (found.state === "expired") return { ok: false as const, error: "This link has expired. Call or text us for a new one." };
  return { ok: true as const, contactId: found.req.contact_id, req: found.req, requested: found.requested, catalog: await docCatalog(true), files: found.files };
}

/**
 * Step 1 of an upload: check the file and the link, then sign a one-time upload URL for a path we choose.
 * The browser sends the bytes straight to storage (no size limit from our server).
 */
export async function startUpload(who: Who, f: { typeKey: string; name: string; size: number; type: string; label?: string }) {
  const s = await scope(who);
  if (!s.ok) return s;
  const kind = checkFile(f);
  if (!kind.ok) return { ok: false as const, error: kind.reason };
  // The team can also file a one-off custom document (custom_*) that no link asks for.
  const label = labelFor(f.typeKey, s.requested, s.catalog) ?? (who.kind === "staff" && f.typeKey.startsWith("custom_") && f.label?.trim() ? f.label.trim().slice(0, 80) : null);
  if (!label) return { ok: false as const, error: "Pick which document this is." };
  if (who.kind === "driver" && s.req) {
    // Cap per link: finished files, and upload starts (so nobody can fill storage with unfinished uploads).
    const { count } = await adminDb().from("documents").select("*", { count: "exact", head: true }).eq("request_token", s.req.token);
    const { data: allowed } = await adminDb().rpc("doc_request_start", { p_token: s.req.token, p_cap: MAX_FILES_PER_LINK * 3 });
    if ((count ?? 0) >= MAX_FILES_PER_LINK || allowed === false) return { ok: false as const, error: "That's a lot of files for one link. Call us and we'll sort it out." };
  }
  const path = `${s.contactId}/${slug(f.typeKey)}/${Date.now()}-${randomUUID().slice(0, 8)}.${kind.ext}`;
  const { data, error } = await adminDb().storage.from(DOCS_BUCKET).createSignedUploadUrl(path);
  if (error || !data) return { ok: false as const, error: "Upload couldn't start. Try again in a moment." };
  return { ok: true as const, path, signedUrl: data.signedUrl, token: data.token, mime: kind.mime };
}

/**
 * Step 2: the browser says it's done. We read the stored object (real size and type), file it under the driver,
 * log it on the timeline and, when every requested document is in, close the link and alert the team.
 */
export async function finishUpload(who: Who, f: { path: string; typeKey: string; name: string; mime: string; label?: string }) {
  const s = await scope(who);
  if (!s.ok) return s;
  if (!f.path.startsWith(`${s.contactId}/${slug(f.typeKey)}/`) || f.path.includes("..")) return { ok: false as const, error: "Upload didn't match this link." };
  const label = labelFor(f.typeKey, s.requested, s.catalog) ?? (who.kind === "staff" && f.typeKey.startsWith("custom_") && f.label?.trim() ? f.label.trim().slice(0, 80) : null);
  if (!label) return { ok: false as const, error: "Pick which document this is." };
  const db = adminDb();
  const store = db.storage.from(DOCS_BUCKET);
  const { data: info, error } = await store.info(f.path);
  if (error || !info) return { ok: false as const, error: "We didn't receive the file. Try again." };
  const size = Number(info.size ?? (info.metadata as { size?: number } | undefined)?.size ?? 0);
  const kind = checkFile({ name: f.name, size, type: f.mime });
  if (!kind.ok) {
    await store.remove([f.path]);
    return { ok: false as const, error: kind.reason };
  }
  const { data: doc, error: insErr } = await db
    .from("documents")
    .insert({
      contact_id: s.contactId, request_token: s.req?.token ?? null, type_key: f.typeKey, label, storage_path: f.path,
      file_name: f.name.slice(0, 200) || `document.${kind.ext}`, mime_type: kind.mime, size_bytes: size,
      uploaded_by: who.kind, uploader_id: who.kind === "staff" ? who.staffId : null,
    })
    .select(DOC_COLS)
    .single();
  if (insErr || !doc) {
    if (insErr && /duplicate|unique/i.test(insErr.message)) return { ok: true as const, doc: null, complete: false };
    return { ok: false as const, error: "Saved the file but couldn't file it. Try again." };
  }
  await activity(s.contactId, "document_uploaded", { label, file: doc.file_name, by: who.kind }, who.kind === "staff" ? `user:${who.staffId}` : "driver");
  const complete = s.req ? await closeIfComplete(s.req, who.kind) : false;
  return { ok: true as const, doc: doc as DocRow, complete };
}

/** All requested documents in? Mark the link complete, task + Telegram for the team (once). */
export async function closeIfComplete(req: DocRequest, by: "driver" | "staff" = "driver") {
  const db = adminDb();
  const [catalog, { data: files }] = await Promise.all([docCatalog(true), db.from("documents").select("id, type_key, label, status, created_at").eq("contact_id", req.contact_id)]);
  const p = progress(requestedList(req.types, req.custom, catalog), (files ?? []) as DocFile[]);
  if (!p.complete) {
    if (req.completed_at) await db.from("doc_requests").update({ completed_at: null }).eq("token", req.token); // a file was rejected or deleted
    return false;
  }
  if (req.completed_at) return true;
  const { data: claimed } = await db.from("doc_requests").update({ completed_at: new Date().toISOString() }).eq("token", req.token).is("completed_at", null).select("token");
  if (!claimed?.length) return true;
  const { data: c } = await db.from("contacts").select("first_name, last_name, state").eq("id", req.contact_id).single();
  const who = [c?.first_name, c?.last_name].filter(Boolean).join(" ") || "Driver";
  await activity(req.contact_id, "documents_complete", { items: p.items.map((i) => i.label) }, by === "staff" ? "system" : "driver");
  // one open review task per driver (a resent document after a rejection doesn't add another)
  const { data: openTask } = await db.from("tasks").select("id").eq("contact_id", req.contact_id).is("done_at", null).ilike("title", "📄 Review documents%").limit(1);
  if (!openTask?.length) await db.from("tasks").insert({ contact_id: req.contact_id, title: `📄 Review documents: ${who}`, due_at: new Date().toISOString(), created_by: "workflow" });
  const link = `${siteUrl()}/crm/contacts/${req.contact_id}`;
  if (by === "driver") await sendTelegram(`📄 <b>Documents in: ${esc(who)}</b>${c?.state ? ` (${esc(c.state)})` : ""}\n${p.items.map((i) => `✓ ${esc(i.label)}`).join("\n")}\n\n<a href="${link}">Review in GRL Command</a>`, [[{ text: "Review documents", url: link }]]);
  return true;
}

/** Short-lived link to look at or download one file (staff only: callers check documents.view). */
export async function signedFileUrl(doc: Pick<DocRow, "storage_path" | "file_name">, download = false) {
  const { data } = await adminDb().storage.from(DOCS_BUCKET).createSignedUrl(doc.storage_path, 300, download ? { download: doc.file_name } : undefined);
  return data?.signedUrl ?? null;
}

export async function signedFileUrls(docs: Pick<DocRow, "id" | "storage_path">[]) {
  if (!docs.length) return {} as Record<string, string>;
  const { data } = await adminDb().storage.from(DOCS_BUCKET).createSignedUrls(docs.map((d) => d.storage_path), 600);
  const byPath = new Map((data ?? []).map((d) => [d.path, d.signedUrl]));
  return Object.fromEntries(docs.map((d) => [d.id, byPath.get(d.storage_path) ?? ""]).filter(([, u]) => u)) as Record<string, string>;
}

/** Removes the file from storage and the CRM, then re-checks the driver's link. */
export async function deleteDocument(id: string, staffId: string) {
  const db = adminDb();
  const { data: doc } = await db.from("documents").select(DOC_COLS).eq("id", id).maybeSingle();
  if (!doc) return { ok: false as const, error: "Already gone." };
  await db.storage.from(DOCS_BUCKET).remove([doc.storage_path]);
  await db.from("documents").delete().eq("id", id);
  await activity(doc.contact_id, "document_deleted", { label: doc.label, file: doc.file_name }, `user:${staffId}`);
  const req = await latestRequest(doc.contact_id);
  if (req && linkState(req) !== "revoked") await closeIfComplete(req, "staff");
  return { ok: true as const, contactId: doc.contact_id as string };
}

export async function reviewDocument(id: string, staffId: string, status: "approved" | "rejected" | "received", reason?: string | null) {
  const db = adminDb();
  const { data: doc } = await db
    .from("documents")
    .update({ status, reject_reason: status === "rejected" ? (reason || null) : null, reviewed_by: status === "received" ? null : staffId, reviewed_at: status === "received" ? null : new Date().toISOString() })
    .eq("id", id)
    .select("contact_id, label")
    .single();
  if (!doc) return { ok: false as const };
  await activity(doc.contact_id, status === "approved" ? "document_approved" : status === "rejected" ? "document_rejected" : "document_reopened", { label: doc.label, reason: reason || undefined }, `user:${staffId}`);
  const req = await latestRequest(doc.contact_id);
  if (req && linkState(req) !== "revoked") {
    // a rejected file reopens the link so the driver can send a new one
    if (status === "rejected") await db.from("doc_requests").update({ completed_at: null, expires_at: new Date(Math.max(new Date(req.expires_at).getTime(), Date.now() + 7 * 864e5)).toISOString() }).eq("token", req.token);
    else await closeIfComplete(req, "staff");
  }
  return { ok: true as const, contactId: doc.contact_id as string };
}

/** Text / email body that goes with the link. */
export function linkMessage(firstName: string | null, url: string, items: string[], channel: "sms" | "email") {
  const hi = firstName ? `Hi ${firstName}` : "Hi";
  const list = items.length <= 3 ? items.join(", ").replace(/, ([^,]*)$/, " and $1") : `${items.slice(0, 3).join(", ")} and ${items.length - 3} more`;
  return channel === "sms"
    ? `${hi}, it's Global Runners. Please send your ${list} here, you can take photos with your phone: ${url}`
    : `${hi},\n\nThanks for talking with us. To keep things moving, please send your ${list} using this secure link. You can take photos with your phone or upload PDFs:\n\n${url}\n\nIt only takes a couple of minutes. Questions? Call or text us anytime.\n\nGlobal Runners Logistics team`;
}

export { MAIN_DOCS, progress, requestedList };

/** "Docs 2/3" for pipeline cards: drivers with a live link or any files. Uses the caller's client (RLS hides it from people without documents.view). */
export async function docBadges(supabase: SupabaseClient, ids: string[]) {
  const out = new Map<string, { done: number; total: number }>();
  if (!ids.length) return out;
  const [{ data: reqs }, { data: files }, catalog] = await Promise.all([
    supabase.from("doc_requests").select("contact_id, types, custom, created_at, revoked_at").in("contact_id", ids).order("created_at", { ascending: false }),
    supabase.from("documents").select("id, contact_id, type_key, label, status, created_at").in("contact_id", ids),
    docCatalog(true),
  ]);
  const seen = new Set<string>();
  for (const r of reqs ?? []) {
    if (seen.has(r.contact_id)) continue;
    seen.add(r.contact_id);
    if (r.revoked_at) continue;
    const p = progress(requestedList(r.types, r.custom as { key: string; label: string }[], catalog), ((files ?? []) as (DocFile & { contact_id: string })[]).filter((f) => f.contact_id === r.contact_id));
    if (p.total) out.set(r.contact_id, { done: p.done, total: p.total });
  }
  return out;
}
