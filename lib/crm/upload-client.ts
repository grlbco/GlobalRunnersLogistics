/**
 * Browser side of a document upload: tidy the file (iPhone HEIC → JPEG, huge photos shrunk),
 * then send the bytes straight to the signed storage URL with progress. Browser-only module.
 */
import { SUPABASE_PUBLISHABLE_KEY } from "@/lib/supabase/config";
import { extOf } from "./documents-shared";

const HEIC = /^image\/hei[cf]/;
const BIG_PHOTO = 12 * 1024 * 1024;

const rename = (name: string, ext: string) => (name.replace(/\.[a-z0-9]{1,5}$/i, "") || "photo") + `.${ext}`;

/**
 * HEIC/HEIF (iPhone default) can't be opened by most browsers or by the team on Windows,
 * so we convert it to JPEG here. If conversion fails we upload the original; the CRM offers it as a download.
 */
export async function prepareFile(file: File): Promise<File> {
  const ext = extOf(file.name);
  const heic = HEIC.test(file.type) || ext === "heic" || ext === "heif" || ext === "hif";
  if (heic) {
    try {
      const { heicTo } = await import("heic-to/next");
      const jpeg = await heicTo({ blob: file, type: "image/jpeg", quality: 0.9 });
      if (jpeg.size > 0) return new File([jpeg], rename(file.name, "jpg"), { type: "image/jpeg", lastModified: file.lastModified });
    } catch {
      // keep the original
    }
    return file;
  }
  // Very large camera photos: shrink to 3200 px on the long side (still sharp enough to read a license).
  if ((file.type === "image/jpeg" || file.type === "image/png" || file.type === "image/webp") && file.size > BIG_PHOTO) {
    try {
      const bmp = await createImageBitmap(file);
      const scale = Math.min(1, 3200 / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(bmp.width * scale);
      canvas.height = Math.round(bmp.height * scale);
      canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.88));
      if (blob && blob.size < file.size) return new File([blob], rename(file.name, "jpg"), { type: "image/jpeg", lastModified: file.lastModified });
    } catch {
      // keep the original
    }
  }
  return file;
}

/** PUT the file to a signed upload URL. Resolves when storage has it; rejects with a friendly message. */
export function putToSignedUrl(signedUrl: string, file: File, mime: string, onProgress?: (pct: number) => void): Promise<void> {
  const once = () =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", signedUrl);
      xhr.setRequestHeader("content-type", mime || "application/octet-stream");
      xhr.setRequestHeader("cache-control", "max-age=3600");
      xhr.setRequestHeader("x-upsert", "false");
      xhr.setRequestHeader("apikey", SUPABASE_PUBLISHABLE_KEY);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(xhr.status === 413 ? "This file is too big (50 MB max)." : `Upload failed (${xhr.status}). Try again.`)));
      xhr.onerror = () => reject(new Error("Connection lost. Check your signal and try again."));
      xhr.ontimeout = () => reject(new Error("The upload took too long. Try again on Wi-Fi or a stronger signal."));
      xhr.timeout = 10 * 60_000;
      xhr.send(file);
    });
  return once().catch((e: Error) => (/Connection lost/.test(e.message) ? new Promise((r) => setTimeout(r, 1500)).then(once) : Promise.reject(e)));
}

/** Small preview for images the browser can draw (object URL; caller revokes). */
export const canPreview = (f: File) => /^image\/(jpeg|png|webp|gif|avif|bmp)$/.test(f.type);
