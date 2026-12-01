import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { checkFile, customKey, fileKind, newCode, progress, requestedList, previewable, CODE_RE, ACCEPT_PHOTOS, ACCEPT_FILES } from "@/lib/crm/documents-shared";
import { checkReply } from "@/lib/agent/checks";
import { STAGES, BOARD } from "@/lib/crm/stages";
import { advance } from "@/lib/crm/ingest";

const catalog = [
  { key: "cdl_front", label: "CDL (front)", sort: 10 },
  { key: "cdl_back", label: "CDL (back)", sort: 20 },
  { key: "medical_card", label: "Medical card", sort: 30 },
  { key: "other", label: "Other document", sort: 900 },
];

describe("document file types (every kind a driver's phone or computer sends)", () => {
  it.each([
    ["photo.jpg", "image/jpeg", "image/jpeg"],
    ["photo.JPEG", "", "image/jpeg"],
    ["IMG_0042.HEIC", "", "image/heic"],
    ["IMG_0042.heic", "image/heic", "image/heic"],
    ["IMG_0042.heif", "application/octet-stream", "image/heif"],
    ["scan.png", "image/png", "image/png"],
    ["scan.pdf", "application/pdf", "application/pdf"],
    ["scan.pdf", "", "application/pdf"],
    ["scan.PDF", "application/x-pdf", "application/pdf"],
    ["card.webp", "image/webp", "image/webp"],
    ["fax.tif", "image/tiff", "image/tiff"],
    ["old.bmp", "image/bmp", "image/bmp"],
    ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["letter.doc", "application/msword", "application/msword"],
    ["photo.jpg", "image/jpg", "image/jpeg"],
    ["photo", "image/png", "image/png"],
  ])("accepts %s (%s)", (name, type, want) => {
    const k = fileKind(name, type);
    expect(k.ok).toBe(true);
    if (k.ok) expect(k.mime).toBe(want);
  });
  it.each([["virus.exe", "application/x-msdownload"], ["page.html", "text/html"], ["logo.svg", "image/svg+xml"], ["run.js", "text/javascript"], ["files.zip", "application/zip"], ["noext", ""]])("refuses %s", (name, type) => {
    expect(fileKind(name, type).ok).toBe(false);
  });
  it("gives a stored extension that matches the type", () => {
    const k = fileKind("IMG.jpeg", "image/png");
    expect(k.ok && k.ext).toBe("png");
  });
  it("checks size: empty and over 50 MB refused, 49 MB fine", () => {
    expect(checkFile({ name: "a.jpg", size: 0, type: "image/jpeg" }).ok).toBe(false);
    expect(checkFile({ name: "a.pdf", size: 51 * 1048576, type: "application/pdf" }).ok).toBe(false);
    expect(checkFile({ name: "a.pdf", size: 49 * 1048576, type: "application/pdf" }).ok).toBe(true);
  });
  it("HEIC and TIFF are offered as a download, not a preview", () => {
    expect(previewable("image/heic")).toBe(false);
    expect(previewable("image/tiff")).toBe(false);
    expect(previewable("image/jpeg")).toBe(true);
    expect(previewable("application/pdf")).toBe(true);
  });
  it("camera button never lists image/heic (Safari would turn JPEGs into HEIC)", () => {
    expect(ACCEPT_PHOTOS).not.toMatch(/heic/);
    expect(ACCEPT_FILES.startsWith("image/jpeg")).toBe(true);
  });
});

describe("what a link asks for and what's in", () => {
  const requested = requestedList(["medical_card", "cdl_front", "cdl_back", "other"], [{ key: customKey("TWIC card"), label: "TWIC card" }], catalog);
  it("orders the main documents and adds custom ones, without 'Other'", () => {
    expect(requested.map((r) => r.label)).toEqual(["CDL (front)", "CDL (back)", "Medical card", "TWIC card"]);
  });
  it("counts the newest non-rejected file per item", () => {
    const p = progress(requested, [
      { id: "1", type_key: "cdl_front", label: "", status: "received", created_at: "2026-12-01T10:00:00Z" },
      { id: "2", type_key: "cdl_back", label: "", status: "rejected", created_at: "2026-12-01T10:00:00Z" },
      { id: "3", type_key: "other", label: "", status: "received", created_at: "2026-12-01T10:00:00Z" },
    ]);
    expect(p.done).toBe(1);
    expect(p.total).toBe(4);
    expect(p.complete).toBe(false);
    expect(p.items.find((i) => i.key === "cdl_back")?.rejected).toBe(true);
  });
  it("complete when every item has a good file", () => {
    const files = requested.map((r, i) => ({ id: String(i), type_key: r.key, label: r.label, status: "received" as const, created_at: "2026-12-01T10:00:00Z" }));
    expect(progress(requested, files).complete).toBe(true);
    expect(progress(requested, files).approved).toBe(false);
  });
  it("a new upload after a rejection counts", () => {
    const p = progress(requested.slice(0, 1), [
      { id: "1", type_key: "cdl_front", label: "", status: "rejected", created_at: "2026-12-01T10:00:00Z" },
      { id: "2", type_key: "cdl_front", label: "", status: "received", created_at: "2026-12-01T11:00:00Z" },
    ]);
    expect(p.complete).toBe(true);
  });
  it("custom keys are stable and safe", () => {
    expect(customKey("TWIC card")).toBe("custom_twic_card");
    expect(customKey("  Social Security card!! ")).toMatch(/^custom_[a-z0-9_]+$/);
  });
});

describe("link codes", () => {
  it("10 characters, no look-alike letters, unique", () => {
    const codes = new Set(Array.from({ length: 2000 }, () => newCode((n) => randomBytes(n))));
    expect(codes.size).toBe(2000);
    for (const c of codes) {
      expect(CODE_RE.test(c)).toBe(true);
      expect(c).not.toMatch(/[01OIl]/);
    }
  });
});

describe("pipeline stage 'Collecting documents'", () => {
  it("exists, sits between Qualified and With the team, and is a board column", () => {
    const keys = STAGES.map((s) => s.key);
    expect(STAGES.find((s) => s.key === "documents")?.label).toBe("Collecting documents");
    expect(keys.indexOf("documents")).toBe(keys.indexOf("qualified") + 1);
    expect(BOARD).toContain("documents");
  });
  it("automatic moves go forward into it, never back out of it", () => {
    expect(advance("applied", "documents")).toBe("documents");
    expect(advance("qualified", "documents")).toBe("documents");
    expect(advance("documents", "interested")).toBe("documents");
    expect(advance("documents", "sent_to_ken")).toBe("sent_to_ken");
    expect(advance("hired", "documents")).toBe("hired");
  });
});

describe("assistant may share the driver's document link, nothing else", () => {
  const ctx = { channel: "sms" as const, formUrl: "https://globalrunnerslogistics.com/a/AbC123", extraUrls: ["https://globalrunnerslogistics.com/d/AbCdEfGhJk"] };
  it("allows the document link", () => expect(checkReply("here's the secure link for your CDL and med card: https://globalrunnerslogistics.com/d/AbCdEfGhJk", ctx).ok).toBe(true));
  it("blocks another document link", () => expect(checkReply("send it here https://globalrunnerslogistics.com/d/ZZZZZZZZZZ", ctx).ok).toBe(false));
  it("blocks it when no link exists", () => expect(checkReply("https://globalrunnerslogistics.com/d/AbCdEfGhJk", { channel: "sms", formUrl: ctx.formUrl }).ok).toBe(false));
});
