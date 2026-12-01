import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Logo } from "@/components/brand/Logo";
import { DocUpload } from "@/components/forms/DocUpload";
import { markOpened, requestForCode } from "@/lib/crm/documents";
import { company } from "@/content/facts";

/**
 * Personal document link sent by the team: globalrunnerslogistics.com/d/<code>.
 * The driver photographs or uploads each document; files go straight to private storage.
 */
export default function DocLinkPage({ params }: PageProps<"/d/[code]">) {
  return (
    <div className="flex min-h-dvh flex-col pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <header className="sticky top-0 z-10 flex shrink-0 items-center justify-between border-b border-white/10 bg-ink/90 px-5 py-3 backdrop-blur">
        <Logo className="h-7 md:h-8" priority />
        <a href={`tel:${company.phone.e164}`} className="text-sm text-white/60 underline-offset-4 hover:text-white hover:underline">
          {company.phone.display}
        </a>
      </header>
      <main className="flex flex-1 justify-center px-5 py-6 md:py-10">
        <div className="w-full max-w-lg">
          <Suspense fallback={<div className="mx-auto mt-24 h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-signal" aria-label="Loading" />}>
            <Body params={params} />
          </Suspense>
        </div>
      </main>
    </div>
  );
}

async function Body({ params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const found = await requestForCode(code).catch(() => null);
  if (!found) notFound();
  if (found.state === "open" || found.state === "complete") await markOpened(found.req).catch(() => {});
  return (
    <DocUpload
      code={code}
      state={found.state}
      firstName={found.firstName}
      requested={found.requested}
      files={found.files.map((f) => ({ id: f.id, type_key: f.type_key, label: f.label, status: f.status, reject_reason: f.reject_reason, created_at: f.created_at, file_name: f.file_name, mime_type: f.mime_type, size_bytes: f.size_bytes }))}
      phone={{ display: company.phone.display, vanity: company.phone.vanity, e164: company.phone.e164 }}
    />
  );
}
