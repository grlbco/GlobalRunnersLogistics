"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requirePerm } from "@/lib/crm/auth";
import { adminDb } from "@/lib/crm/admin";
import {
  createRequest, deleteDocument, docCatalog, docLinkUrl, finishUpload, latestRequest, linkMessage, linkState,
  requestedList, reviewDocument, signedFileUrl, startUpload, DOC_COLS, type DocRow,
} from "@/lib/crm/documents";
import { customKey, slug } from "@/lib/crm/documents-shared";

const uuid = z.string().uuid();
const refresh = (contactId: string) => {
  revalidatePath(`/crm/contacts/${contactId}`);
  revalidatePath("/crm/storage");
  revalidatePath("/crm/pipeline");
};

export type DocActionState = { ok: boolean; message: string; url?: string } | null;

/** New upload link for a driver (replaces the old one). */
export async function createDocLink(_prev: DocActionState, formData: FormData): Promise<DocActionState> {
  const { staff } = await requirePerm("documents.manage");
  const contactId = String(formData.get("contact_id") ?? "");
  if (!uuid.safeParse(contactId).success) return { ok: false, message: "Unknown driver." };
  const types = formData.getAll("types").map(String);
  const custom = String(formData.get("custom") ?? "").split(/\n|,/).map((s) => s.trim()).filter(Boolean);
  const r = await createRequest({ contactId, types, custom, staffId: staff.id });
  if (!r.ok) return { ok: false, message: r.error };
  refresh(contactId);
  return { ok: true, message: "Link ready. Copy it or send it by text or email.", url: r.url };
}

/** Sends the current link by text or email through the outbox (all sending checks apply). */
export async function sendDocLink(_prev: DocActionState, formData: FormData): Promise<DocActionState> {
  const { staff } = await requirePerm("documents.manage");
  const p = z.object({ contact_id: uuid, channel: z.enum(["sms", "email"]) }).safeParse(Object.fromEntries(formData));
  if (!p.success) return { ok: false, message: "Unknown driver." };
  // messaging needs its own permission
  if (!staff.can("contacts.message")) return { ok: false, message: "You don't have permission to send messages. Copy the link instead." };
  const req = await latestRequest(p.data.contact_id);
  if (!req || linkState(req) === "revoked" || linkState(req) === "expired") return { ok: false, message: "Create a link first." };
  const db = adminDb();
  const [{ data: c }, catalog] = await Promise.all([db.from("contacts").select("first_name").eq("id", p.data.contact_id).single(), docCatalog(true)]);
  const items = requestedList(req.types, req.custom, catalog).map((i) => i.label);
  const first = (c?.first_name ?? "").trim().split(/\s+/)[0] || null;
  const body = linkMessage(first, docLinkUrl(req.code), items, p.data.channel);
  const { data: row, error } = await db
    .from("outbox")
    .insert({ contact_id: p.data.contact_id, channel: p.data.channel, author: "human", author_id: staff.id, subject: p.data.channel === "email" ? "Your documents for Global Runners" : null, body })
    .select("id")
    .single();
  if (error || !row) return { ok: false, message: "Couldn't queue the message." };
  const { processRow } = await import("@/lib/crm/outbox");
  const out = await processRow(row.id);
  if (!out.ok) return { ok: false, message: out.reason };
  await db.from("doc_requests").update({ sent_at: new Date().toISOString() }).eq("token", req.token);
  refresh(p.data.contact_id);
  return { ok: true, message: p.data.channel === "sms" ? "Link texted." : "Link emailed." };
}

/** Turns the current link off. */
export async function disableDocLink(formData: FormData) {
  await requirePerm("documents.manage");
  const contactId = String(formData.get("contact_id") ?? "");
  if (!uuid.safeParse(contactId).success) return;
  await adminDb().from("doc_requests").update({ revoked_at: new Date().toISOString() }).eq("contact_id", contactId).is("revoked_at", null);
  refresh(contactId);
}

/** Staff upload, step 1: sign an upload for a file the team adds to a driver's profile. */
export async function staffStartUpload(contactId: string, f: { typeKey: string; label?: string; name: string; size: number; type: string }) {
  const { staff } = await requirePerm("documents.manage");
  if (!uuid.safeParse(contactId).success) return { ok: false as const, error: "Unknown driver." };
  const t = await ensureStaffType(contactId, f.typeKey, f.label);
  if (!t) return { ok: false as const, error: "Pick which document this is, or name the custom document." };
  const r = await startUpload({ kind: "staff", staffId: staff.id, contactId }, { ...f, typeKey: t.key, label: t.label });
  return r.ok ? { ...r, typeKey: t.key, label: t.label } : r;
}

/** Staff upload, step 2. */
export async function staffFinishUpload(contactId: string, f: { path: string; typeKey: string; name: string; mime: string; label?: string }) {
  const { staff } = await requirePerm("documents.manage");
  if (!uuid.safeParse(contactId).success) return { ok: false as const, error: "Unknown driver." };
  const r = await finishUpload({ kind: "staff", staffId: staff.id, contactId }, f);
  if (r.ok) refresh(contactId);
  return r.ok ? { ok: true as const } : r;
}

/**
 * The team can file a document under any type, or under a new custom name for this driver.
 * With a live link, the custom name is added to it so it shows on the driver's checklist; otherwise it's just filed.
 */
async function ensureStaffType(contactId: string, typeKey: string, label?: string) {
  const catalog = await docCatalog(true);
  if (catalog.some((t) => t.key === typeKey)) return { key: typeKey, label: undefined };
  const req = await latestRequest(contactId);
  const live = req && ["open", "complete"].includes(linkState(req)) ? req : null;
  if (typeKey !== "custom_new") {
    const known = live?.custom.find((c) => c.key === typeKey);
    return known ? { key: typeKey, label: known.label } : null;
  }
  const name = (label ?? "").trim().slice(0, 80);
  if (name.length < 2) return null;
  const key = customKey(name);
  if (live && !live.custom.some((c) => c.key === key)) {
    await adminDb().from("doc_requests").update({ custom: [...live.custom, { key, label: name }], completed_at: null }).eq("token", live.token);
  }
  return { key, label: name };
}

/** Signed link to view (or download) a file. */
export async function openDocument(id: string, download = false) {
  await requirePerm("documents.view");
  if (!uuid.safeParse(id).success) return null;
  const { data } = await adminDb().from("documents").select("storage_path, file_name").eq("id", id).maybeSingle();
  return data ? signedFileUrl(data, download) : null;
}

export async function setDocStatus(formData: FormData) {
  const { staff } = await requirePerm("documents.manage");
  const p = z.object({ id: uuid, status: z.enum(["approved", "rejected", "received"]), reason: z.string().trim().max(300).optional() }).safeParse(Object.fromEntries(formData));
  if (!p.success) return;
  const r = await reviewDocument(p.data.id, staff.id, p.data.status, p.data.reason);
  if (r.ok) refresh(r.contactId);
}

export async function setDocExpiry(formData: FormData) {
  await requirePerm("documents.manage");
  const p = z.object({ id: uuid, expires_on: z.union([z.literal(""), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]) }).safeParse(Object.fromEntries(formData));
  if (!p.success) return;
  const { data } = await adminDb().from("documents").update({ expires_on: p.data.expires_on || null }).eq("id", p.data.id).select("contact_id").single();
  if (data) refresh(data.contact_id);
}

export async function removeDocument(formData: FormData) {
  const { staff } = await requirePerm("documents.manage");
  const id = String(formData.get("id") ?? "");
  if (!uuid.safeParse(id).success) return;
  const r = await deleteDocument(id, staff.id);
  if (r.ok) refresh(r.contactId);
}

/** Document types (Storage → Document types). The three main ones and "Other" can't be removed. */
export async function addDocType(formData: FormData) {
  await requirePerm("documents.manage");
  const p = z.object({ label: z.string().trim().min(2).max(80), hint: z.string().trim().max(200).optional(), default_on: z.string().optional(), has_expiry: z.string().optional() }).safeParse(Object.fromEntries(formData));
  if (!p.success) return;
  const key = `t_${slug(p.data.label).replace(/-/g, "_").slice(0, 36)}`;
  await adminDb().from("doc_types").upsert({ key, label: p.data.label, hint: p.data.hint || null, default_on: !!p.data.default_on, has_expiry: !!p.data.has_expiry, sort: 500, archived_at: null }, { onConflict: "key" });
  revalidatePath("/crm/storage");
}

export async function toggleDocTypeDefault(formData: FormData) {
  await requirePerm("documents.manage");
  const key = String(formData.get("key") ?? "");
  const { data } = await adminDb().from("doc_types").select("default_on").eq("key", key).maybeSingle();
  if (!data) return;
  await adminDb().from("doc_types").update({ default_on: !data.default_on }).eq("key", key);
  revalidatePath("/crm/storage");
}

export async function archiveDocType(formData: FormData) {
  await requirePerm("documents.manage");
  const key = String(formData.get("key") ?? "");
  await adminDb().from("doc_types").update({ archived_at: new Date().toISOString() }).eq("key", key).eq("is_system", false);
  revalidatePath("/crm/storage");
}

/** Files for one driver with fresh view links (used by the client card after an upload). */
export async function listDocuments(contactId: string) {
  await requirePerm("documents.view");
  if (!uuid.safeParse(contactId).success) return [];
  const { data } = await adminDb().from("documents").select(DOC_COLS).eq("contact_id", contactId).order("created_at", { ascending: false });
  return (data ?? []) as DocRow[];
}
