"use client";

import { useActionState, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { clsx } from "clsx";
import { getFormLink, markFormLinkSent, sendFormLink, type FormLinkState } from "@/app/crm/contacts/form-link-actions";
import { Badge, btnCls, btnGhostCls, inputCls } from "./ui";

export type FormLinkInfo = { url: string | null; sent_at: string | null; opened_at: string | null; completed_at: string | null; step: number };

const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });
const full = (bare: string) => (bare.startsWith("http") ? bare : `https://${bare}`);

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

function FormStatus({ f }: { f: FormLinkInfo }) {
  if (f.completed_at) return <Badge tone="good" dot>Completed</Badge>;
  if (f.step > 0) return <Badge tone="warn" dot>Stopped at step {f.step}</Badge>;
  if (f.opened_at) return <Badge tone="info" dot>Opened</Badge>;
  if (f.sent_at) return <Badge tone="info" dot>Sent</Badge>;
  return <Badge dot>Not sent</Badge>;
}

/**
 * Driver application form link on the lead profile: the same personal link the assistant sends,
 * ready for the recruiter to copy or send.
 */
export function FormLinkBox({ contactId, info, firstName, canMessage, smsOk, emailOk }: {
  contactId: string; info: FormLinkInfo; firstName: string | null; canMessage: boolean; smsOk: boolean; emailOk: boolean;
}) {
  const router = useRouter();
  const [url, setUrl] = useState(info.url);
  const [copied, setCopied] = useState<"link" | "msg" | null>(null);
  const [creating, startCreate] = useTransition();
  const [state, send, sending] = useActionState<FormLinkState, FormData>(sendFormLink, null);
  const [marking, startMark] = useTransition();

  const flash = (what: "link" | "msg") => { setCopied(what); setTimeout(() => setCopied(null), 1800); };
  const msg = (u: string) => `Hi${firstName ? ` ${firstName}` : ""}, it's Global Runners. Here's the 2-minute application, once it's in our team will give you a call: ${u}`;

  return (
    <div className="space-y-3 rounded-[14px] border border-line bg-subtle p-4" id="form-link">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-[0.84rem] font-medium">
          <svg viewBox="0 0 24 24" className="h-4 w-4 text-muted" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden><path d="M8 4h8l3 3v13H5V4h3" /><path d="M9 11h6M9 15h6" /></svg>
          Application form
        </p>
        <FormStatus f={info} />
      </div>

      {url ? (
        <>
          <div className="flex gap-2">
            <input readOnly value={url} onFocus={(e) => e.currentTarget.select()} aria-label="Application form link" className={clsx(inputCls, "font-mono text-[0.78rem]")} />
            <button type="button" onClick={async () => { await copyText(full(url)); flash("link"); }} className={clsx(btnCls, "shrink-0")}>{copied === "link" ? "Copied" : "Copy"}</button>
          </div>
          <button type="button" onClick={async () => { await copyText(msg(url)); flash("msg"); }} className="text-[0.78rem] text-muted underline-offset-2 hover:text-fg hover:underline">
            {copied === "msg" ? "Message copied" : "Copy with a ready-made message"}
          </button>
          {canMessage && !info.completed_at && (
            <form action={send} className="grid grid-cols-2 gap-2">
              <input type="hidden" name="contact_id" value={contactId} />
              <button name="channel" value="sms" disabled={sending || !smsOk} title={smsOk ? "" : "No text consent or no phone"} className={btnGhostCls}>Text it</button>
              <button name="channel" value="email" disabled={sending || !emailOk} title={emailOk ? "" : "Email is off or there's no email"} className={btnGhostCls}>Email it</button>
            </form>
          )}
          {state && <p className={clsx("text-[0.78rem]", state.ok ? "text-emerald-700" : "text-red-700")} role="status">{state.message}</p>}
          <dl className="space-y-1 text-[0.78rem]">
            {([["Sent", info.sent_at], ["Opened", info.opened_at], ["Completed", info.completed_at]] as const).map(([k, v]) => (
              <div key={k} className="flex justify-between"><dt className="text-faint">{k}</dt><dd className={v ? "text-fg-2" : "text-ghost"}>{v ? when(v) : "—"}</dd></div>
            ))}
          </dl>
          {canMessage && !info.sent_at && !info.completed_at && (
            <form action={(fd) => startMark(async () => { await markFormLinkSent(fd); router.refresh(); })} className="border-t border-line pt-2.5">
              <input type="hidden" name="contact_id" value={contactId} />
              <button disabled={marking} className="text-[0.75rem] text-muted underline-offset-2 hover:text-fg hover:underline">
                {marking ? "Saving…" : "Sent it from your own phone? Mark as sent"}
              </button>
              <p className="mt-0.5 text-[0.7rem] text-faint">Moves the card to Form sent and lets the assistant follow up until it&apos;s filled.</p>
            </form>
          )}
        </>
      ) : (
        <div className="space-y-2.5">
          <p className="text-[0.8rem] leading-relaxed text-muted">The 2-minute driver application. Same personal link the assistant sends, with the driver&apos;s answers saved to this profile.</p>
          {canMessage ? <button type="button" disabled={creating} onClick={() => startCreate(async () => { const u = await getFormLink(contactId); if (u) setUrl(u); router.refresh(); })} className={clsx(btnCls, "w-full")}>
            {creating ? "Getting link…" : "Get form link"}
          </button> : <p className="text-[0.78rem] text-faint">No form link yet.</p>}
        </div>
      )}
    </div>
  );
}
