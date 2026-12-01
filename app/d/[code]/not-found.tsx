import { company } from "@/content/facts";

/** Unknown or mistyped document link. */
export default function DocLinkNotFound() {
  return (
    <div className="mx-auto mt-16 max-w-sm text-center">
      <h1 className="text-[1.6rem] font-semibold tracking-[-0.02em]">This link isn&apos;t valid</h1>
      <p className="mt-3 text-white/70">Check that you opened the whole link from our text or email, or call or text us and we&apos;ll send a new one.</p>
      <a href={`tel:${company.phone.e164}`} className="mt-8 inline-flex h-14 items-center justify-center rounded bg-signal px-8 font-medium text-white">Call us · {company.phone.vanity}</a>
    </div>
  );
}
