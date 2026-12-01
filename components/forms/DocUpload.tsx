"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import { driverFinishUpload, driverStartUpload } from "@/app/d/actions";
import { ACCEPT_FILES, ACCEPT_PHOTOS, checkFile, fmtBytes, progress, type Requested } from "@/lib/crm/documents-shared";
import { canPreview, prepareFile, putToSignedUrl } from "@/lib/crm/upload-client";

type File_ = { id: string; type_key: string; label: string; status: "received" | "approved" | "rejected"; reject_reason?: string | null; created_at: string; file_name: string; mime_type: string; size_bytes: number };
/** Spanish names for the main documents (custom ones show as the team typed them). */
const ES: Record<string, [string, string]> = {
  cdl_front: ["CDL (frente)", "El frente de tu licencia comercial. Las cuatro esquinas en la foto."],
  cdl_back: ["CDL (reverso)", "La parte de atrás de la misma licencia."],
  medical_card: ["Tarjeta médica", "Tu certificado médico del DOT (med card)."],
};

type Busy = { pct: number; name: string; stage: "prep" | "up" | "save" };

const T = {
  en: {
    hi: (n: string | null) => (n ? `Hi ${n}, send us your documents` : "Send us your documents"),
    intro: "Take a clear photo of each one with your phone, or upload a file you already have (photo, PDF or Word). It takes about 2 minutes.",
    progress: (d: number, t: number) => `${d} of ${t} done`,
    photo: "Take photo", file: "Upload file", replace: "Send a new one", needed: "Needed", got: "Received", approved: "Approved",
    rejected: "Please send a new one", why: "Reason", preparing: "Getting it ready…", uploading: "Uploading", saving: "Saving…",
    extraTitle: "Anything else?", extraSub: "Other documents the team asked for (more pages, TWIC, endorsements…). You can pick several files.",
    extraBtn: "Add other documents", sent: "Sent", allSet: (n: string | null) => `All set${n ? `, ${n}` : ""}. Thank you!`,
    allSetSub: "We have your documents. Our team will review them and reach out. You can still add more below.",
    tips: "Tips: lay the card on a dark surface, all four corners in the frame, no glare.",
    privacy: "Your files go straight to Global Runners Logistics over a secure connection. Only our hiring team can see them.",
    expired: "This link has expired", revoked: "This link was replaced", expiredSub: "Call or text us and we'll send you a new one.",
    revokedSub: "We sent you a newer link. Use the latest one, or call or text us.", call: "Call us", retry: "Try again", lang: "Español",
  },
  es: {
    hi: (n: string | null) => (n ? `Hola ${n}, envíanos tus documentos` : "Envíanos tus documentos"),
    intro: "Toma una foto clara de cada uno con tu teléfono, o sube un archivo que ya tengas (foto, PDF o Word). Toma unos 2 minutos.",
    progress: (d: number, t: number) => `${d} de ${t} listos`,
    photo: "Tomar foto", file: "Subir archivo", replace: "Enviar otro", needed: "Falta", got: "Recibido", approved: "Aprobado",
    rejected: "Envía uno nuevo, por favor", why: "Motivo", preparing: "Preparando…", uploading: "Subiendo", saving: "Guardando…",
    extraTitle: "¿Algo más?", extraSub: "Otros documentos que el equipo pidió (más páginas, TWIC, endosos…). Puedes elegir varios archivos.",
    extraBtn: "Agregar otros documentos", sent: "Enviado", allSet: (n: string | null) => `¡Listo${n ? `, ${n}` : ""}! Gracias.`,
    allSetSub: "Ya tenemos tus documentos. Nuestro equipo los revisará y te contactará. Todavía puedes agregar más abajo.",
    tips: "Consejos: pon la tarjeta sobre una superficie oscura, las cuatro esquinas dentro de la foto, sin reflejos.",
    privacy: "Tus archivos van directo a Global Runners Logistics por una conexión segura. Solo nuestro equipo de contratación puede verlos.",
    expired: "Este enlace venció", revoked: "Este enlace fue reemplazado", expiredSub: "Llámanos o escríbenos y te enviamos uno nuevo.",
    revokedSub: "Te enviamos un enlace más nuevo. Usa el último, o llámanos o escríbenos.", call: "Llámanos", retry: "Intentar de nuevo", lang: "English",
  },
};

export function DocUpload({ code, state, firstName, requested, files: initial, phone }: {
  code: string; state: "open" | "complete" | "expired" | "revoked"; firstName: string | null; requested: Requested[]; files: File_[];
  phone: { display: string; vanity: string; e164: string };
}) {
  const [lang, setLang] = useState<"en" | "es">("en");
  useEffect(() => { if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("es")) setLang("es"); }, []);
  const t = T[lang];
  const [files, setFiles] = useState<File_[]>(initial);
  const [busy, setBusy] = useState<Record<string, Busy | undefined>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [previews, setPreviews] = useState<Record<string, string>>({});
  const p = useMemo(() => progress(requested, files), [requested, files]);
  const others = files.filter((f) => !requested.some((r) => r.key === f.type_key));

  if (state === "expired" || state === "revoked") {
    return (
      <div className="mt-16 text-center">
        <h1 className="text-[1.6rem] font-semibold tracking-[-0.02em]">{state === "expired" ? t.expired : t.revoked}</h1>
        <p className="mx-auto mt-3 max-w-sm text-white/70">{state === "expired" ? t.expiredSub : t.revokedSub}</p>
        <a href={`tel:${phone.e164}`} className="mt-8 inline-flex h-14 items-center justify-center rounded bg-signal px-8 font-medium">{t.call} · {phone.vanity}</a>
      </div>
    );
  }

  async function send(typeKey: string, list: FileList | null) {
    if (!list?.length) return;
    setErrors((e) => ({ ...e, [typeKey]: undefined }));
    for (const original of Array.from(list)) {
      try {
        setBusy((b) => ({ ...b, [typeKey]: { pct: 0, name: original.name, stage: "prep" } }));
        const file = await prepareFile(original);
        const ok = checkFile(file);
        if (!ok.ok) throw new Error(ok.reason);
        const start = await driverStartUpload(code, { typeKey, name: file.name, size: file.size, type: file.type });
        if (!start.ok) throw new Error(start.error);
        setBusy((b) => ({ ...b, [typeKey]: { pct: 1, name: file.name, stage: "up" } }));
        await putToSignedUrl(start.signedUrl, file, start.mime, (pct) => setBusy((b) => ({ ...b, [typeKey]: { pct, name: file.name, stage: "up" } })));
        setBusy((b) => ({ ...b, [typeKey]: { pct: 100, name: file.name, stage: "save" } }));
        const done = await driverFinishUpload(code, { path: start.path, typeKey, name: file.name, mime: start.mime });
        if (!done.ok) throw new Error(done.error);
        if (done.doc) {
          const d = done.doc as File_;
          setFiles((f) => [...f, d]);
          if (canPreview(file)) {
            const url = URL.createObjectURL(file);
            setPreviews((pv) => ({ ...pv, [d.id]: url }));
          }
        }
      } catch (e) {
        setErrors((er) => ({ ...er, [typeKey]: e instanceof Error ? e.message : "Something went wrong. Try again." }));
        break;
      } finally {
        setBusy((b) => ({ ...b, [typeKey]: undefined }));
      }
    }
  }

  return (
    <div className="pb-16">
      <div className="flex items-start justify-between gap-4">
        <h1 className="text-[1.6rem] font-semibold leading-tight tracking-[-0.02em] md:text-[1.9rem]">{t.hi(firstName)}</h1>
        <button type="button" onClick={() => setLang(lang === "en" ? "es" : "en")} className="mt-1 shrink-0 rounded border border-white/15 px-2.5 py-1 text-xs text-white/70 hover:border-white/40 hover:text-white">{t.lang}</button>
      </div>
      {p.complete ? (
        <div className="mt-5 rounded-[8px] border border-emerald-400/30 bg-emerald-400/[0.07] p-4" role="status">
          <p className="font-medium text-emerald-200">{t.allSet(firstName)}</p>
          <p className="mt-1 text-sm text-white/70">{t.allSetSub}</p>
        </div>
      ) : (
        <p className="mt-3 text-white/70">{t.intro}</p>
      )}

      {p.total > 0 && (
        <div className="mt-6" aria-label={t.progress(p.done, p.total)}>
          <div className="flex items-center justify-between text-sm text-white/60"><span>{t.progress(p.done, p.total)}</span></div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-signal transition-[width] duration-500" style={{ width: `${(p.done / p.total) * 100}%` }} /></div>
        </div>
      )}

      <ul className="mt-6 space-y-3">
        {p.items.map((item) => (
          <DocCard key={item.key} t={t} title={lang === "es" && ES[item.key] ? ES[item.key][0] : item.label} hint={lang === "es" && ES[item.key] ? ES[item.key][1] : item.hint ?? null} file={item.file as File_ | null} rejected={item.rejected ? files.filter((f) => f.type_key === item.key && f.status === "rejected").at(-1) ?? null : null}
            busy={busy[item.key]} error={errors[item.key]} preview={item.file ? previews[item.file.id] : undefined} onPick={(l) => send(item.key, l)} />
        ))}
      </ul>

      <section className="mt-8 rounded-[8px] border border-white/10 p-4">
        <p className="font-medium">{t.extraTitle}</p>
        <p className="mt-1 text-sm text-white/60">{t.extraSub}</p>
        {others.length > 0 && (
          <ul className="mt-3 space-y-1.5 text-sm">{others.map((f) => <li key={f.id} className="flex items-center gap-2 text-white/80"><Check />{f.file_name}<span className="text-white/40">· {fmtBytes(f.size_bytes)}</span></li>)}</ul>
        )}
        <Picker id="other" accept={ACCEPT_FILES} multiple busy={busy.other} onPick={(l) => send("other", l)} className="mt-4 w-full border border-white/20 hover:border-white/50">
          {t.extraBtn}
        </Picker>
        {busy.other && <Bar t={t} b={busy.other} />}
        {errors.other && <Err msg={errors.other} />}
      </section>

      <p className="mt-6 text-xs text-white/45">{t.tips}</p>
      <p className="mt-2 flex items-start gap-2 text-xs text-white/45"><svg viewBox="0 0 24 24" className="mt-px h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>{t.privacy}</p>
    </div>
  );
}

function DocCard({ t, title, hint, file, rejected, busy, error, preview, onPick }: {
  t: (typeof T)["en"]; title: string; hint: string | null; file: File_ | null; rejected: File_ | null; busy?: Busy; error?: string; preview?: string; onPick: (l: FileList | null) => void;
}) {
  const key = title.replace(/\W+/g, "-").toLowerCase();
  return (
    <li className={clsx("rounded-[8px] border p-4 transition-colors", file ? "border-emerald-400/25 bg-emerald-400/[0.04]" : rejected ? "border-amber-400/40 bg-amber-400/[0.05]" : "border-white/12 bg-white/[0.02]")}>
      <div className="flex items-start gap-3">
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="" className="h-14 w-20 shrink-0 rounded object-cover" />
        ) : (
          <span className={clsx("flex h-14 w-14 shrink-0 items-center justify-center rounded", file ? "bg-emerald-400/15 text-emerald-300" : "bg-white/[0.06] text-white/50")}>
            {file ? <Check big /> : <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="9" cy="11" r="2" /><path d="M14 10h4M14 14h4M6 16h6" /></svg>}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="font-medium">{title}</p>
            <span className={clsx("rounded px-1.5 py-0.5 text-[0.7rem] font-medium", file ? "bg-emerald-400/15 text-emerald-200" : rejected ? "bg-amber-400/15 text-amber-200" : "bg-white/10 text-white/60")}>
              {file ? (file.status === "approved" ? t.approved : t.got) : rejected ? t.rejected : t.needed}
            </span>
          </div>
          {file ? <p className="mt-0.5 truncate text-sm text-white/55">{file.file_name} · {fmtBytes(file.size_bytes)}</p> : hint ? <p className="mt-0.5 text-sm text-white/55">{hint}</p> : null}
          {!file && rejected?.reject_reason && <p className="mt-1 text-sm text-amber-200/90">{t.why}: {rejected.reject_reason}</p>}
        </div>
      </div>
      {busy ? <Bar t={t} b={busy} /> : (
        <div className={clsx("mt-4 grid gap-2", file ? "grid-cols-1" : "grid-cols-2")}>
          {file ? (
            <Picker id={`${key}-again`} accept={ACCEPT_FILES} onPick={onPick} className="h-11 border border-white/15 text-sm text-white/75 hover:border-white/40">{t.replace}</Picker>
          ) : (
            <>
              <Picker id={`${key}-cam`} accept={ACCEPT_PHOTOS} capture onPick={onPick} className="bg-signal font-medium hover:bg-signal-ink">
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M4 8h3l2-3h6l2 3h3v11H4z" /><circle cx="12" cy="13" r="3.5" /></svg>{t.photo}
              </Picker>
              <Picker id={`${key}-file`} accept={ACCEPT_FILES} onPick={onPick} className="border border-white/20 hover:border-white/50">
                <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M12 16V4M7 9l5-5 5 5M5 20h14" /></svg>{t.file}
              </Picker>
            </>
          )}
        </div>
      )}
      {error && <Err msg={error} />}
    </li>
  );
}

/** A real <label> wrapping a hidden file input: works with VoiceOver, keyboards and every phone browser. */
function Picker({ id, accept, capture, multiple, busy, onPick, className, children }: { id: string; accept: string; capture?: boolean; multiple?: boolean; busy?: Busy; onPick: (l: FileList | null) => void; className?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLInputElement>(null);
  // On a slow connection a driver can pick a file before the page is ready: pick it up once it is.
  const pickEarly = useEffectEvent((files: FileList) => onPick(files));
  useEffect(() => {
    const el = ref.current;
    if (el?.files?.length) { pickEarly(el.files); el.value = ""; }
  }, []);
  return (
    <label htmlFor={id} className={clsx("relative flex h-12 cursor-pointer items-center justify-center gap-2 rounded px-3 text-[0.95rem] transition-colors focus-within:outline focus-within:outline-2 focus-within:outline-signal", busy && "pointer-events-none opacity-50", className)}>
      {children}
      <input
        ref={ref} id={id} type="file" accept={accept} multiple={multiple} {...(capture ? { capture: "environment" } : {})}
        className="sr-only" disabled={!!busy}
        onChange={(e) => { const l = e.currentTarget.files; onPick(l); if (ref.current) ref.current.value = ""; }}
      />
    </label>
  );
}

function Bar({ t, b }: { t: (typeof T)["en"]; b: Busy }) {
  return (
    <div className="mt-4" role="status">
      <div className="flex justify-between text-xs text-white/60"><span className="truncate pr-3">{b.stage === "prep" ? t.preparing : b.stage === "save" ? t.saving : `${t.uploading} ${b.name}`}</span><span className="tabular-nums">{b.stage === "up" ? `${b.pct}%` : ""}</span></div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/10"><div className={clsx("h-full rounded-full bg-white/80 transition-[width]", b.stage === "prep" && "w-1/5 animate-pulse")} style={b.stage === "prep" ? undefined : { width: `${b.stage === "save" ? 100 : b.pct}%` }} /></div>
    </div>
  );
}

const Err = ({ msg }: { msg: string }) => <p className="mt-3 text-sm text-red-300" role="alert">{msg}</p>;
const Check = ({ big }: { big?: boolean }) => <svg viewBox="0 0 24 24" className={big ? "h-6 w-6" : "h-4 w-4 text-emerald-300"} fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden><path d="m5 12.5 4.5 4.5L19 7.5" /></svg>;
