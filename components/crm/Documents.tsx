import { docCatalog, docLinkUrl, filesFor, latestRequest, linkState, signedFileUrls } from "@/lib/crm/documents";
import { progress, requestedList, previewable } from "@/lib/crm/documents-shared";
import { DocumentsClient } from "./DocumentsClient";

/** Documents card on a driver profile: checklist, files, upload link, staff upload. */
export async function DocumentsPanel({ contactId, canManage, canMessage, firstName, smsOk, emailOk, formBox }: { contactId: string; canManage: boolean; canMessage: boolean; firstName: string | null; smsOk: boolean; emailOk: boolean; formBox?: React.ReactNode }) {
  const [catalog, req, files] = await Promise.all([docCatalog(), latestRequest(contactId), filesFor(contactId)]);
  const fullCatalog = req ? await docCatalog(true) : catalog;
  const state = req ? linkState(req) : null;
  const requested = req && state !== "revoked" ? requestedList(req.types, req.custom, fullCatalog) : [];
  const p = progress(requested, files);
  const urls = await signedFileUrls(files.filter((f) => previewable(f.mime_type)));
  return (
    <DocumentsClient
      contactId={contactId}
      formBox={formBox}
      canManage={canManage}
      canMessage={canMessage}
      firstName={firstName}
      smsOk={smsOk}
      emailOk={emailOk}
      catalog={catalog.map((t) => ({ key: t.key, label: t.label, default_on: !!t.default_on, has_expiry: !!t.has_expiry }))}
      link={req ? { url: docLinkUrl(req.code), state: state!, created_at: req.created_at, sent_at: req.sent_at, opened_at: req.opened_at, completed_at: req.completed_at, expires_at: req.expires_at } : null}
      items={p.items.map((i) => ({ key: i.key, label: i.label, custom: !!i.custom, fileId: i.file?.id ?? null, rejected: i.rejected, count: i.count }))}
      done={p.done}
      total={p.total}
      files={files.map((f) => ({ id: f.id, type_key: f.type_key, label: f.label, file_name: f.file_name, mime_type: f.mime_type, size_bytes: f.size_bytes, status: f.status, reject_reason: f.reject_reason, uploaded_by: f.uploaded_by, expires_on: f.expires_on, created_at: f.created_at, thumb: urls[f.id] ?? null, has_expiry: !!fullCatalog.find((t) => t.key === f.type_key)?.has_expiry }))}
    />
  );
}
