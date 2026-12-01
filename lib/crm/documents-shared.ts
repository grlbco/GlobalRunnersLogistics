/**
 * Driver documents: rules shared by the server, the CRM and the driver upload page.
 * Pure module (no server imports): safe in client components and tests.
 */

export const DOCS_BUCKET = "driver-docs";
export const MAX_FILE_BYTES = 50 * 1024 * 1024; // matches the bucket limit
export const MAX_FILES_PER_LINK = 60;
export const LINK_DAYS = 30;
export const MAIN_DOCS = ["cdl_front", "cdl_back", "medical_card"] as const;

export type DocType = { key: string; label: string; hint?: string | null; is_system?: boolean; default_on?: boolean; has_expiry?: boolean; sort?: number };
export type DocFile = { id: string; type_key: string; label: string; status: "received" | "approved" | "rejected"; created_at: string };
export type Requested = { key: string; label: string; hint?: string | null; custom?: boolean };

/** Every file type a driver's phone or computer is likely to produce, by extension. Scripts, web pages, SVG and archives are refused. */
const TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", jfif: "image/jpeg", pjpeg: "image/jpeg", pjp: "image/jpeg",
  png: "image/png", heic: "image/heic", heif: "image/heif", hif: "image/heif", webp: "image/webp", gif: "image/gif",
  tif: "image/tiff", tiff: "image/tiff", bmp: "image/bmp", avif: "image/avif",
  pdf: "application/pdf",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text", rtf: "application/rtf", txt: "text/plain",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};
const MIME_OK = new Set(Object.values(TYPES));
const MIME_EXT: Record<string, string> = Object.fromEntries(Object.entries(TYPES).reverse().map(([e, m]) => [m, e]));
MIME_EXT["image/jpeg"] = "jpg";
MIME_EXT["image/heif"] = "heif";
MIME_EXT["image/tiff"] = "tiff";
// What phones and browsers send for the same files
const MIME_ALIAS: Record<string, string> = {
  "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/x-png": "image/png",
  "image/heic-sequence": "image/heic", "image/heif-sequence": "image/heif", "image/x-ms-bmp": "image/bmp",
  "application/x-pdf": "application/pdf", "text/rtf": "application/rtf",
};

/** File picker filter: lists JPEG first so iPhones hand over a JPEG instead of HEIC when they can. */
export const ACCEPT_FILES = ["image/jpeg", "image/png", "image/*", "application/pdf", ...Object.keys(TYPES).map((e) => `.${e}`),
  "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].join(",");
/** Camera / photo library button. No image/heic here: Safari would then convert JPEGs to HEIC. */
export const ACCEPT_PHOTOS = "image/jpeg,image/png,image/*";

export const extOf = (name: string) => (name.toLowerCase().match(/\.([a-z0-9]{1,5})$/)?.[1] ?? "");

/**
 * Decides what we store a file as. The browser's type wins when it's one we accept; otherwise the extension decides
 * (phones often send HEIC or PDFs with an empty or generic type).
 */
export function fileKind(name: string, mime: string | null | undefined): { ok: true; mime: string; ext: string } | { ok: false; reason: string } {
  const m = MIME_ALIAS[(mime ?? "").toLowerCase()] ?? (mime ?? "").toLowerCase();
  const ext = extOf(name);
  if (m && MIME_OK.has(m)) return { ok: true, mime: m, ext: TYPES[ext] === m ? ext : MIME_EXT[m] };
  if (ext && TYPES[ext]) return { ok: true, mime: TYPES[ext], ext };
  return { ok: false, reason: "This file type isn't supported. Send a photo (JPG, PNG, HEIC), a PDF or a Word file." };
}

export function checkFile(f: { name: string; size: number; type?: string | null }) {
  if (!f.size) return { ok: false as const, reason: "This file is empty." };
  if (f.size > MAX_FILE_BYTES) return { ok: false as const, reason: `This file is ${(f.size / 1048576).toFixed(0)} MB. The limit is 50 MB.` };
  return fileKind(f.name, f.type);
}

export const isImage = (mime: string) => mime.startsWith("image/");
/** Browsers can't draw HEIC/HEIF or TIFF: show a file tile and offer the download instead. */
export const previewable = (mime: string) => (isImage(mime) && !/heic|heif|tiff/.test(mime)) || mime === "application/pdf";

/** Safe storage file name: letters, digits, dash. */
export const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "file";

/** A custom document asked only from this driver → stable key. */
export const customKey = (label: string) => `custom_${slug(label).replace(/-/g, "_").slice(0, 30)}`;

/** What a link asks for, in display order: chosen types (minus "other") + this driver's custom documents. */
export function requestedList(types: string[], custom: { key: string; label: string }[], catalog: DocType[]): Requested[] {
  const byKey = new Map(catalog.map((t) => [t.key, t]));
  const main = types
    .filter((k) => k !== "other" && byKey.has(k))
    .map((k) => byKey.get(k)!)
    .sort((a, b) => (a.sort ?? 100) - (b.sort ?? 100))
    .map((t) => ({ key: t.key, label: t.label, hint: t.hint ?? null }));
  return [...main, ...custom.filter((c) => !main.some((m) => m.key === c.key)).map((c) => ({ key: c.key, label: c.label, custom: true }))];
}

/** Per requested item: the newest file that isn't rejected (null = still missing). */
export function progress(requested: Requested[], files: DocFile[]) {
  const items = requested.map((r) => {
    const mine = files.filter((f) => f.type_key === r.key).sort((a, b) => b.created_at.localeCompare(a.created_at));
    const good = mine.find((f) => f.status !== "rejected") ?? null;
    return { ...r, file: good, rejected: !good && mine.some((f) => f.status === "rejected"), count: mine.filter((f) => f.status !== "rejected").length };
  });
  const done = items.filter((i) => i.file).length;
  return { items, done, total: items.length, complete: items.length > 0 && done === items.length, approved: items.length > 0 && items.every((i) => i.file?.status === "approved") };
}

/** Whole days from now until a YYYY-MM-DD date (negative = past). */
export const daysUntil = (date: string, now = Date.now()) => Math.round((new Date(`${date}T12:00:00`).getTime() - now) / 864e5);

export const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
/** Short public code for /d/<code>: 10 chars from a 56-letter alphabet (≈58 bits). */
export function newCode(rand: (n: number) => Uint8Array) {
  const out: string[] = [];
  while (out.length < 10) for (const b of rand(16)) if (b < 224 && out.length < 10) out.push(ALPHA[b % 56]);
  return out.join("");
}
export const CODE_RE = /^[A-Za-z0-9]{10}$/;
