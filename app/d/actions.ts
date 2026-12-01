"use server";

import { z } from "zod";
import { finishUpload, startUpload } from "@/lib/crm/documents";
import { CODE_RE } from "@/lib/crm/documents-shared";

/**
 * Driver upload page actions. No sign-in: the 10-character code in the link is the key,
 * and every call re-checks that the link is still live (not replaced, not expired).
 */
const file = z.object({ typeKey: z.string().min(1).max(60).regex(/^[a-z0-9_]+$/), name: z.string().min(1).max(300), size: z.number().int().positive(), type: z.string().max(120) });

export async function driverStartUpload(code: string, f: z.infer<typeof file>) {
  if (!CODE_RE.test(code)) return { ok: false as const, error: "This link isn't valid." };
  const p = file.safeParse(f);
  if (!p.success) return { ok: false as const, error: "Couldn't read this file. Try another one." };
  return startUpload({ kind: "driver", code }, p.data);
}

export async function driverFinishUpload(code: string, f: { path: string; typeKey: string; name: string; mime: string }) {
  if (!CODE_RE.test(code)) return { ok: false as const, error: "This link isn't valid." };
  const p = z.object({ path: z.string().min(10).max(300), typeKey: z.string().min(1).max(60), name: z.string().min(1).max(300), mime: z.string().max(120) }).safeParse(f);
  if (!p.success) return { ok: false as const, error: "Upload didn't match this link." };
  const r = await finishUpload({ kind: "driver", code }, p.data);
  return r.ok ? { ok: true as const, complete: r.complete, doc: r.doc ? { id: r.doc.id, type_key: r.doc.type_key, label: r.doc.label, status: r.doc.status, created_at: r.doc.created_at, file_name: r.doc.file_name, mime_type: r.doc.mime_type, size_bytes: r.doc.size_bytes } : null } : r;
}
