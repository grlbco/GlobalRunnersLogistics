import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Tables } from "./stubs/fake-db";

const state = vi.hoisted(() => ({ db: null as unknown }));
const reply = vi.hoisted(() => vi.fn());
const direct = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crm/admin", () => ({ adminDb: () => state.db }));
vi.mock("@/lib/crm/sending", () => ({ isSendingOn: async () => true }));
vi.mock("@/lib/integrations/instantly", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/instantly")>()), replyToEmail: reply }));
vi.mock("@/lib/integrations/resend", () => ({ resendConfigured: () => true, sendDirectEmail: direct }));
import { processRow } from "@/lib/crm/outbox";

const OURS = "william@ours.example.com", DRIVER = "dan@example.com";
let t: Tables;
const msg = (id: string, direction: string, at: string) => ({ id: `m-${id}`, contact_id: "c1", channel: "email", direction, author: direction === "inbound" ? "lead" : "agent", external_id: id, subject: "Re: job", meta: { eaccount: OURS }, created_at: at });
const setup = (messages: object[]) => {
  const f = fakeDb({
    contacts: [{ id: "c1", email: DRIVER, phone: null, cell_phone: null, bad_phones: [], do_not_contact: false, email_consent: true, sms_consent: false, source: "toss_import" }],
    messages: messages as never[],
    outbox: [{ id: "o1", contact_id: "c1", channel: "email", author: "agent", body: "What's the best number?", status: "pending", attempts: 0, is_reply: false }],
  });
  state.db = f.db; t = f.tables;
};
beforeEach(() => { reply.mockReset(); direct.mockReset(); reply.mockResolvedValue({ id: "new", to_address_email_list: DRIVER }); direct.mockResolvedValue({ id: "r1" }); });

describe("emails go to the driver, not to ourselves", () => {
  it("answers the driver's last email, even when we wrote after it", async () => {
    setup([msg("camp", "outbound", "2026-12-01"), msg("in1", "inbound", "2026-12-02"), msg("out1", "outbound", "2026-12-03"), msg("out2", "outbound", "2026-12-04")]);
    await processRow("o1");
    expect(reply.mock.calls[0][0]).toMatchObject({ replyToUuid: "in1", eaccount: OURS });
    expect(t.outbox[0].status).toBe("sent");
  });
  it("never answers our own campaign email when the driver hasn't written", async () => {
    setup([msg("camp", "outbound", "2026-12-01")]);
    await processRow("o1");
    expect(reply).not.toHaveBeenCalled();
    expect(t.outbox[0].status).toBe("failed");
  });
  it("doesn't call it sent if Instantly addressed it to our own inbox", async () => {
    setup([msg("in1", "inbound", "2026-12-02")]);
    reply.mockResolvedValue({ id: "new", to_address_email_list: OURS });
    await processRow("o1");
    expect(t.outbox[0].status).toBe("failed");
  });
});
