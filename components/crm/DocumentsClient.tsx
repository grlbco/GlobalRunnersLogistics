"use client";

import { useActionState, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { clsx } from "clsx";
import {
  createDocLink, disableDocLink, openDocument, removeDocument, sendDocLink, setDocExpiry, setDocStatus,
  staffFinishUpload, staffStartUpload, type DocActionState,
} from "@/app/crm/documents/actions";
import { ACCEPT_FILES, checkFile, daysUntil, fmtBytes, previewable } from "@/lib/crm/documents-shared";
import { prepareFile, putToSignedUrl } from "@/lib/crm/upload-client";
import { Badge, Card, btnCls, btnDangerCls, btnGhostCls, inputCls, selectCls, textareaCls } from "./ui";

type Link_ = { url: string; state: "open" | "complete" | "expired" | "revoked"; created_at: string; sent_at: string | null; opened_at: string | null; completed_at: string | null; expires_at: string };
type Item = { key: string; label: string; custom: boolean; fileId: string | null; rejected: boolean; count: number };
type F = { id: string; type_key: string; label: string; file_name: string; mime_type: string; size_bytes: number; status: "received" | "approved" | "rejected"; reject_reason: string | null; uploaded_by: "driver" | "staff"; expires_on: string | null; created_at: string; thumb: string | null; has_expiry: boolean };

/** Opens the tab right away (inside the click, so Safari doesn't block it), then points it at the signed link. */
function openSigned(get: () => Promise<string | null>) {
  const w = window.open("", "_blank");
  if (w) { w.opener = null; w.document.title = "Opening…"; }
  return get().then((url) => {
    if (url && w) w.location.href = url;
    else if (url) window.location.href = url;
    else w?.close();
  });
}

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });

export function DocumentsClient({ contactId, canManage, canMessage, firstName, smsOk, emailOk, catalog, link, items, done, total, files, formBox }: {
  formBox?: React.ReactNode;
  contactId: string; canManage: boolean; canMessage: boolean; firstName: string | null; smsOk: boolean; emailOk: boolean;
  catalog: { key: string; label: string; default_on: boolean; has_expiry: boolean }[]; link: Link_ | null; items: Item[]; done: number; total: number; files: F[];
}) {
  const live = link && (link.state === "open" || link.state === "complete");
  const [editing, setEditing] = useState(false);
  const inChecklist = new Set(items.map((i) => i.key));
  const extras = files.filter((f) => !inChecklist.has(f.type_key));
  const byId = new Map(files.map((f) => [f.id, f]));

  return (
    <Card className="p-4 md:p-5" >
      <div id="documents" className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[0.95rem] font-medium tracking-[-0.01em]">Documents</h2>
          {total > 0 && <Badge tone={done === total ? "good" : done ? "warn" : "neutral"} dot>{done}/{total} in</Badge>}
          {link?.state === "complete" && <Badge tone="good">All received</Badge>}
        </div>
        <p className="text-[0.78rem] text-faint">{files.length ? `${files.length} file${files.length === 1 ? "" : "s"}` : "No files yet"}</p>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        {/* Checklist + files */}
        <div className="min-w-0 space-y-3">
          {items.length ? (
            <ul className="grid gap-2.5 sm:grid-cols-2 2xl:grid-cols-3">
              {items.map((i) => {
                const f = i.fileId ? byId.get(i.fileId) ?? null : null;
                return <Slot key={i.key} item={i} file={f} canManage={canManage} />;
              })}
            </ul>
          ) : (
            <div className="rounded-[14px] border border-dashed border-line-strong px-5 py-8 text-center">
              <p className="text-sm font-medium">Nothing requested yet</p>
              <p className="mx-auto mt-1 max-w-sm text-[0.84rem] text-muted">After the call, create a link and text it to the driver. They take photos of their CDL (front and back) and medical card; the files land here.</p>
            </div>
          )}
          {extras.length > 0 && (
            <div>
              <p className="mb-2 text-[0.78rem] font-medium text-muted">Other files</p>
              <ul className="grid gap-2.5 sm:grid-cols-2 2xl:grid-cols-3">{extras.map((f) => <Slot key={f.id} item={{ key: f.type_key, label: f.label, custom: false, fileId: f.id, rejected: false, count: 1 }} file={f} canManage={canManage} />)}</ul>
            </div>
          )}
          {canManage && <StaffUpload contactId={contactId} items={items} catalog={catalog} />}
          {files.length > 0 && <History files={files} />}
        </div>

        {/* Links for the driver: application form + document upload */}
        <div className="space-y-3">
        {formBox}
        <div className="space-y-3 rounded-[14px] border border-line bg-subtle p-4">
          <div className="flex items-center justify-between">
            <p className="flex items-center gap-2 text-[0.84rem] font-medium">
              <svg viewBox="0 0 24 24" className="h-4 w-4 text-muted" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M12 15V4M7 9l5-5 5 5M5 20h14" /></svg>
              Driver upload link
            </p>
            {link && <LinkBadge state={link.state} />}
          </div>
          {live && !editing ? (
            <LiveLink contactId={contactId} link={link!} canManage={canManage} canMessage={canMessage} smsOk={smsOk} emailOk={emailOk} firstName={firstName} onNew={() => setEditing(true)} />
          ) : canManage ? (
            <NewLink contactId={contactId} catalog={catalog} hadLink={!!live} onDone={() => setEditing(false)} onCancel={live ? () => setEditing(false) : undefined} />
          ) : (
            <p className="text-[0.84rem] text-muted">No active link.</p>
          )}
        </div>
        </div>
      </div>
    </Card>
  );
}

function LinkBadge({ state }: { state: Link_["state"] }) {
  return state === "open" ? <Badge tone="info" dot>Waiting on driver</Badge> : state === "complete" ? <Badge tone="good" dot>Complete</Badge> : state === "expired" ? <Badge tone="warn" dot>Expired</Badge> : <Badge>Off</Badge>;
}

function LiveLink({ contactId, link, canManage, canMessage, smsOk, emailOk, firstName, onNew }: { contactId: string; link: Link_; canManage: boolean; canMessage: boolean; smsOk: boolean; emailOk: boolean; firstName: string | null; onNew: () => void }) {
  const [copied, setCopied] = useState<"link" | "msg" | null>(null);
  const [state, send, sending] = useActionState<DocActionState, FormData>(sendDocLink, null);
  const copy = async (text: string, what: "link" | "msg") => {
    try { await navigator.clipboard.writeText(text); } catch { const ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    setCopied(what);
    setTimeout(() => setCopied(null), 1800);
  };
  const msg = `Hi${firstName ? ` ${firstName}` : ""}, it's Global Runners. Please send your documents here, you can take photos with your phone: ${link.url}`;
  return (
    <div className="space-y-3">
      <div className="flex gap-2">
        <input readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} aria-label="Upload link" className={clsx(inputCls, "font-mono text-[0.78rem]")} />
        <button type="button" onClick={() => copy(link.url, "link")} className={clsx(btnCls, "shrink-0")}>{copied === "link" ? "Copied" : "Copy"}</button>
      </div>
      <button type="button" onClick={() => copy(msg, "msg")} className="text-[0.78rem] text-muted underline-offset-2 hover:text-fg hover:underline">{copied === "msg" ? "Message copied" : "Copy with a ready-made message"}</button>
      {canMessage && (
        <form action={send} className="grid grid-cols-2 gap-2">
          <input type="hidden" name="contact_id" value={contactId} />
          <button name="channel" value="sms" disabled={sending || !smsOk} title={smsOk ? "" : "No text consent or no phone"} className={btnGhostCls}>Text it</button>
          <button name="channel" value="email" disabled={sending || !emailOk} title={emailOk ? "" : "Email is off or there's no email"} className={btnGhostCls}>Email it</button>
        </form>
      )}
      {state && <p className={clsx("text-[0.78rem]", state.ok ? "text-emerald-700" : "text-red-700")} role="status">{state.message}</p>}
      <dl className="space-y-1 text-[0.78rem]">
        {[["Created", link.created_at], ["Sent", link.sent_at], ["Opened", link.opened_at], ["Completed", link.completed_at]].map(([k, v]) => (
          <div key={k} className="flex justify-between"><dt className="text-faint">{k}</dt><dd className={v ? "text-fg-2" : "text-ghost"}>{v ? when(v) : "—"}</dd></div>
        ))}
        <div className="flex justify-between"><dt className="text-faint">Works until</dt><dd className="text-fg-2">{new Date(link.expires_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</dd></div>
      </dl>
      {canManage && (
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={onNew} className={clsx(btnGhostCls, "flex-1")}>Change / new link</button>
          <form action={disableDocLink}>
            <input type="hidden" name="contact_id" value={contactId} />
            <button className={btnDangerCls} onClick={(e) => { if (!confirm("Turn this link off? The driver won't be able to upload with it.")) e.preventDefault(); }}>Turn off</button>
          </form>
        </div>
      )}
    </div>
  );
}

function NewLink({ contactId, catalog, hadLink, onDone, onCancel }: { contactId: string; catalog: { key: string; label: string; default_on: boolean }[]; hadLink: boolean; onDone: () => void; onCancel?: () => void }) {
  const router = useRouter();
  const [state, create, pending] = useActionState<DocActionState, FormData>(async (prev, fd) => {
    const r = await createDocLink(prev, fd);
    if (r?.ok) { onDone(); router.refresh(); }
    return r;
  }, null);
  return (
    <form action={create} className="space-y-3">
      <input type="hidden" name="contact_id" value={contactId} />
      <fieldset className="space-y-1.5">
        <legend className="mb-1.5 text-[0.78rem] text-muted">Ask the driver for</legend>
        {catalog.filter((t) => t.key !== "other").map((t) => (
          <label key={t.key} className="flex items-center gap-2 text-[0.84rem]">
            <input type="checkbox" name="types" value={t.key} defaultChecked={t.default_on} className="h-4 w-4 accent-[var(--color-fg)]" />{t.label}
          </label>
        ))}
      </fieldset>
      <label className="block">
        <span className="text-[0.78rem] text-muted">Custom documents (one per line)</span>
        <textarea name="custom" rows={2} placeholder={"TWIC card\nSocial Security card"} className={clsx(textareaCls, "mt-1 min-h-16")} />
      </label>
      {hadLink && <p className="text-[0.72rem] text-faint">The current link stops working. Files already sent stay on the profile.</p>}
      <div className="flex gap-2">
        <button disabled={pending} className={clsx(btnCls, "flex-1")}>{pending ? "Creating…" : "Create link"}</button>
        {onCancel && <button type="button" onClick={onCancel} className={btnGhostCls}>Cancel</button>}
      </div>
      {state && !state.ok && <p className="text-[0.78rem] text-red-700" role="alert">{state.message}</p>}
      <p className="text-[0.72rem] text-faint">Creating a link moves the card to Collecting documents. Works for 30 days.</p>
    </form>
  );
}

function Slot({ item, file, canManage }: { item: Item; file: F | null; canManage: boolean }) {
  const [open, setOpen] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [pending, start] = useTransition();
  const view = (download = false) => file && start(() => openSigned(() => openDocument(file.id, download)));
  return (
    <li className={clsx("flex flex-col overflow-hidden rounded-[14px] border bg-surface", file ? (file.status === "approved" ? "border-emerald-200" : file.status === "rejected" ? "border-red-200" : "border-line-strong") : item.rejected ? "border-amber-200" : "border-dashed border-line-strong")}>
      <button type="button" disabled={!file || pending} onClick={() => view()} className="group relative flex h-32 items-center justify-center overflow-hidden bg-hover disabled:cursor-default" aria-label={file ? `Open ${item.label}` : `${item.label}: missing`}>
        {file?.thumb && file.mime_type.startsWith("image/") ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={file.thumb} alt="" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
        ) : file ? (
          <span className="flex flex-col items-center gap-1 text-muted"><FileIcon /><span className="text-[0.7rem] font-semibold uppercase tracking-wide">{file.mime_type === "application/pdf" ? "PDF" : file.file_name.split(".").pop()}</span></span>
        ) : (
          <span className="text-[0.78rem] text-faint">{item.rejected ? "Waiting for a new one" : "Missing"}</span>
        )}
      </button>
      <div className="flex flex-1 flex-col gap-2 p-3">
        <div className="flex items-start justify-between gap-2">
          <p className="min-w-0 truncate text-[0.875rem] font-medium">{item.label}</p>
          {file ? <Badge tone={file.status === "approved" ? "good" : file.status === "rejected" ? "bad" : "info"}>{file.status === "approved" ? "Approved" : file.status === "rejected" ? "Rejected" : "To review"}</Badge> : <Badge tone={item.rejected ? "warn" : "neutral"}>{item.rejected ? "Resend" : "Missing"}</Badge>}
        </div>
        {file && <p className="truncate text-[0.72rem] text-faint">{file.file_name} · {fmtBytes(file.size_bytes)} · {file.uploaded_by === "driver" ? "driver" : "team"} · {when(file.created_at)}</p>}
        {file?.status === "rejected" && file.reject_reason && <p className="text-[0.72rem] text-red-700">{file.reject_reason}</p>}
        {item.count > 1 && <p className="text-[0.72rem] text-faint">{item.count} files sent for this, newest shown</p>}
        {file && (
          <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
            <button type="button" onClick={() => view()} disabled={pending} className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>{previewable(file.mime_type) ? "Open" : "Open file"}</button>
            <button type="button" onClick={() => view(true)} disabled={pending} className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>Download</button>
            {canManage && <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>More</button>}
          </div>
        )}
        {file && canManage && open && (
          <div className="space-y-2 border-t border-line pt-2">
            <div className="flex flex-wrap gap-1.5">
              {file.status !== "approved" && <StatusBtn id={file.id} status="approved" label="Approve" />}
              {file.status !== "received" && <StatusBtn id={file.id} status="received" label="Back to review" />}
              {file.status !== "rejected" && <button type="button" onClick={() => setRejecting((r) => !r)} className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>Reject</button>}
              <form action={removeDocument}><input type="hidden" name="id" value={file.id} /><button onClick={(e) => { if (!confirm(`Delete ${file.file_name}? This can't be undone.`)) e.preventDefault(); }} className={clsx(btnDangerCls, "h-8 px-2.5 text-[0.78rem]")}>Delete</button></form>
            </div>
            {rejecting && (
              <form action={setDocStatus} onSubmit={() => setRejecting(false)} className="flex gap-1.5">
                <input type="hidden" name="id" value={file.id} /><input type="hidden" name="status" value="rejected" />
                <input name="reason" maxLength={300} placeholder="Why? (driver sees this)" className={clsx(inputCls, "h-8 text-[0.78rem]")} />
                <button className={clsx(btnCls, "h-8 px-2.5 text-[0.78rem]")}>Reject</button>
              </form>
            )}
            {file.has_expiry && (
              <form action={setDocExpiry} className="flex items-center gap-1.5">
                <input type="hidden" name="id" value={file.id} />
                <label className="text-[0.72rem] text-faint" htmlFor={`exp-${file.id}`}>Expires</label>
                <input id={`exp-${file.id}`} type="date" name="expires_on" defaultValue={file.expires_on ?? ""} className={clsx(inputCls, "h-8 text-[0.78rem]")} />
                <button className={clsx(btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>Save</button>
              </form>
            )}
          </div>
        )}
        {file?.expires_on && !open && <ExpiryNote date={file.expires_on} />}
      </div>
    </li>
  );
}

function ExpiryNote({ date }: { date: string }) {
  const days = daysUntil(date);
  return <p className={clsx("text-[0.72rem]", days < 0 ? "text-red-700" : days <= 30 ? "text-amber-800" : "text-faint")}>{days < 0 ? "Expired" : "Expires"} {new Date(`${date}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</p>;
}

function StatusBtn({ id, status, label }: { id: string; status: string; label: string }) {
  return (
    <form action={setDocStatus}>
      <input type="hidden" name="id" value={id} /><input type="hidden" name="status" value={status} />
      <button className={clsx(status === "approved" ? btnCls : btnGhostCls, "h-8 px-2.5 text-[0.78rem]")}>{label}</button>
    </form>
  );
}

/** The team adds files themselves (driver emailed them, came to the yard…). */
function StaffUpload({ contactId, items, catalog }: { contactId: string; items: Item[]; catalog: { key: string; label: string }[] }) {
  const router = useRouter();
  const [type, setType] = useState(items.find((i) => !i.fileId)?.key ?? items[0]?.key ?? "cdl_front");
  const [customName, setCustomName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const options = [
    ...items.map((i) => ({ key: i.key, label: i.label })),
    ...catalog.filter((t) => !items.some((i) => i.key === t.key)).map((t) => ({ key: t.key, label: t.label })),
  ];
  async function upload(list: FileList | null) {
    if (!list?.length) return;
    if (type === "custom_new" && !customName.trim()) { setMsg({ ok: false, text: "Name the custom document first." }); return; }
    setMsg(null);
    let n = 0;
    for (const original of Array.from(list)) {
      try {
        setBusy(`Preparing ${original.name}…`);
        const file = await prepareFile(original);
        const ok = checkFile(file);
        if (!ok.ok) throw new Error(`${original.name}: ${ok.reason}`);
        const s = await staffStartUpload(contactId, { typeKey: type, label: customName, name: file.name, size: file.size, type: file.type });
        if (!s.ok) throw new Error(s.error);
        await putToSignedUrl(s.signedUrl, file, s.mime, (p) => setBusy(`Uploading ${file.name} · ${p}%`));
        setBusy(`Saving ${file.name}…`);
        const f = await staffFinishUpload(contactId, { path: s.path, typeKey: s.typeKey, name: file.name, mime: s.mime, label: s.label });
        if (!f.ok) throw new Error(f.error);
        n++;
      } catch (e) {
        setMsg({ ok: false, text: e instanceof Error ? e.message : "Upload failed." });
        break;
      }
    }
    setBusy(null);
    if (input.current) input.current.value = "";
    if (n) { setMsg({ ok: true, text: `${n} file${n === 1 ? "" : "s"} added.` }); setCustomName(""); router.refresh(); }
  }
  return (
    <details className="group rounded-[14px] border border-line">
      <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-[0.84rem] font-medium text-fg-2 hover:text-fg">Upload for the driver<span className="text-faint transition-transform group-open:rotate-180">⌄</span></summary>
      <div className="space-y-2 border-t border-line p-3">
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Document type" className={selectCls}>
            {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            <option value="custom_new">New custom document…</option>
          </select>
          {type === "custom_new" && <input value={customName} onChange={(e) => setCustomName(e.target.value)} maxLength={80} placeholder="Document name (e.g. TWIC card)" className={inputCls} />}
        </div>
        <label
          onDragOver={(e) => { e.preventDefault(); e.currentTarget.dataset.drag = "1"; }}
          onDragLeave={(e) => { delete e.currentTarget.dataset.drag; }}
          onDrop={(e) => { e.preventDefault(); delete e.currentTarget.dataset.drag; upload(e.dataTransfer.files); }}
          className={clsx(btnCls, "h-14 w-full cursor-pointer data-[drag]:ring-2 data-[drag]:ring-signal", busy && "pointer-events-none opacity-60")}
        >
          {busy ?? "Choose files (photo, PDF, Word…)"}
          <input ref={input} type="file" multiple accept={ACCEPT_FILES} className="sr-only" disabled={!!busy} onChange={(e) => upload(e.currentTarget.files)} />
        </label>
        <p className="text-[0.72rem] text-faint">Drag a file onto the button or pick several at once. Up to 50 MB each. iPhone photos are converted to JPG.</p>
        {msg && <p className={clsx("text-[0.78rem]", msg.ok ? "text-emerald-700" : "text-red-700")} role="status">{msg.text}</p>}
      </div>
    </details>
  );
}

function History({ files }: { files: F[] }) {
  const [pending, start] = useTransition();
  return (
    <details className="group rounded-[14px] border border-line">
      <summary className="flex cursor-pointer list-none items-center justify-between px-3 py-2.5 text-[0.84rem] font-medium text-fg-2 hover:text-fg">All files ({files.length})<span className="text-faint transition-transform group-open:rotate-180">⌄</span></summary>
      <ul className="divide-y divide-line border-t border-line text-[0.8rem]">
        {files.map((f) => (
          <li key={f.id} className="flex items-center gap-3 px-3 py-2">
            <span className="w-28 shrink-0 truncate text-muted">{f.label}</span>
            <button type="button" disabled={pending} onClick={() => start(() => openSigned(() => openDocument(f.id)))} className="min-w-0 flex-1 truncate text-left text-fg hover:underline">{f.file_name}</button>
            <span className="hidden text-faint sm:inline">{fmtBytes(f.size_bytes)}</span>
            <Badge tone={f.status === "approved" ? "good" : f.status === "rejected" ? "bad" : "neutral"}>{f.status === "received" ? "To review" : f.status === "approved" ? "Approved" : "Rejected"}</Badge>
            <span className="hidden w-28 text-right text-faint md:inline">{when(f.created_at)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

const FileIcon = () => <svg viewBox="0 0 24 24" className="h-7 w-7" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><path d="M7 3h7l4 4v14H7zM14 3v4h4" /></svg>;
