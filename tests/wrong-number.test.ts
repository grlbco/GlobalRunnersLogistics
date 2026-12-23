import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Tables } from "./stubs/fake-db";

const state = vi.hoisted(() => ({ db: null as unknown, telegram: [] as string[] }));
vi.mock("@/lib/crm/admin", () => ({ adminDb: () => state.db }));
vi.mock("@/lib/integrations/telegram", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/telegram")>()), sendTelegram: async (h: string) => (state.telegram.push(h), true) }));
vi.mock("@/lib/integrations/resend", () => ({ resendConfigured: () => true, sendDirectEmail: async () => ({}) }));
const chatJson = vi.hoisted(() => vi.fn());
vi.mock("@/lib/integrations/deepseek", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/deepseek")>()), chatJson, chatText: chatJson }));

import { numberGiven, partialNumber, phoneFixFallback, phonesIn, PHONE_FIX_STEPS, saysNumberIsRight } from "@/lib/crm/phone-numbers";
import { leavePhoneFix, phoneFixWatch, receiveNumber, repeatsOnPurpose, startPhoneFix } from "@/lib/crm/phonefix";
import { ingestInstantlyEmail, ingestQuoMessage } from "@/lib/crm/sync";
import { processAgentQueue } from "@/lib/agent/engine";
import { ingestQuoCall } from "@/lib/crm/calls";
import { requestCall } from "@/lib/crm/callme";
import { completeForm } from "@/lib/crm/forms";
import { checkReply } from "@/lib/agent/checks";
import { advance } from "@/lib/crm/ingest";
import { BOARD } from "@/lib/crm/stages";

const OLD = "+17025550100", NEW = "+17255550199";
let t: Tables;
const lead = () => t.contacts[0];
const kinds = (s: string) => t.followups.filter((f) => f.kind === "phone_fix" && f.status === s);
const model = (o: object) => chatJson.mockResolvedValue({ content: JSON.stringify(o), finish: "stop", model: "x", tokensIn: 1, tokensOut: 1, costUsd: 0, latencyMs: 1 });
const mail = (text: string, id = "m1") => ingestInstantlyEmail({ id, timestamp_created: new Date().toISOString(), lead: "dan@example.com", from_address_email: "dan@example.com", ue_type: 2, eaccount: "us@example.com", thread_id: "t1", subject: "Re: job", body: { text } });
const drag = async () => { lead().stage = "bad_number"; await startPhoneFix("c1", "user:1"); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-28T17:00:00Z")); // Monday 9am in Las Vegas
  const f = fakeDb({
    contacts: [{ id: "c1", stage: "to_call", email: "dan@example.com", phone: OLD, cell_phone: null, bad_phones: [], phone_fix_started_at: null, do_not_contact: false, email_consent: true, sms_consent: true, agent_mode: "manual", agent_paused_until: null, first_name: "Dan", last_name: "Test", city: "Reno", state: "NV", timezone: "America/Los_Angeles", tags: [] }],
    app_settings: [{ key: "assistant", value: { enabled: true, draft_mode: false } }],
    form_links: [{ contact_id: "c1", token: "a".repeat(24), code: "PezbZ5", sent_at: "2026-12-01", opened_at: null, step_reached: 0, completed_at: "2026-12-02" }],
  });
  state.db = f.db; t = f.tables; state.telegram.length = 0; chatJson.mockReset();
});

describe("reading a number", () => {
  it("finds numbers however drivers write them", () => {
    for (const s of ["725-555-0199", "(725) 555-0199", "7255550199", "+1 725.555.0199", "my new cell is 725 555 0199 thanks", "seven two five five five five zero one nine nine", "7 2 5 5 5 5 0 1 9 9"]) expect(phonesIn(s), s).toEqual([NEW]);
  });
  it("skips fax, MC and our own number, and partial numbers", () => {
    expect(phonesIn("Fax: 725-555-0199\nMC# 7255550199\ncall 844-456-7861\n555-0199")).toEqual([]);
  });
  it("prefers the labelled cell and never the dead one", () => {
    expect(numberGiven("old one was 702-555-0100, office 775-555-0111, my cell is 725-555-0199", [OLD])).toEqual({ phone: NEW, same: false, others: ["+17755550111"] });
    expect(numberGiven("it's 702-555-0100", [OLD])?.same).toBe(true);
  });
  it("ignores out-of-office numbers", () => expect(numberGiven("I am out of the office, call 725-555-0199")).toBeNull());
  it("knows when they really say the number is right", () => {
    for (const s of ["thats the right number, i was driving. try again", "thats the correct one", "number is correct", "yes thats my number", "sorry missed your call", "call me again", "it's still the same number", "es correcto, llama otra vez"]) expect(saysNumberIsRight(s), s).toBe(true);
    for (const s of ["si me interesa pero hablo poco ingles", "yes im interested", "wrong number sorry, i got a new phone", "555-019 is my number", "how much is the pay", "can someone call me today"]) expect(saysNumberIsRight(s), s).toBe(false);
  });
  it("tells repeating a number from a signature", () => {
    expect(repeatsOnPurpose("702-555-0100")).toBe(true);
    expect(repeatsOnPurpose("that number is right, try again")).toBe(true);
    expect(repeatsOnPurpose("what does it pay a week and is it weekly\n\nDan Test\n702-555-0100")).toBe(false);
  });
});

describe("the 7 emails", () => {
  it("every fixed wording passes the reply checks", () => {
    expect(PHONE_FIX_STEPS).toHaveLength(7);
    PHONE_FIX_STEPS.forEach((_, i) => expect(checkReply(phoneFixFallback(i + 1, "Dan", "(702) 555-0100"), { channel: "email", formUrl: "x.com/a/b", extraAllowed: ["(702) 555-0100"] }).problems, `day ${i + 1}`).toEqual([]));
  });
  it("stages sit after To call and move forward", () => {
    expect(BOARD.slice(BOARD.indexOf("to_call"), BOARD.indexOf("to_call") + 3)).toEqual(["to_call", "bad_number", "new_number"]);
    expect(advance("bad_number", "interested")).toBe("bad_number");
    expect(advance("bad_number", "new_number")).toBe("new_number");
  });
});

describe("the flow", () => {
  it("reads a number the driver edited inside a Gmail phone link", async () => {
    // real case, 2026-12-23: they changed the last digit of the linked number, the old one stays in the link target
    await drag();
    await mail("(702) 555-010 <(702)%20555-0100>9\n\nOn Wed, 23 Dec 2026 at 05:57, William Jones <william@example.com>\nwrote:\n\n> Our team tried calling you at (702) 555-0100 and it isn't going through.");
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: "+17025550109", bad_phones: [OLD] });
    expect(state.telegram[0]).toContain("NEW NUMBER");
    expect(state.telegram[0]).not.toContain("%20");
  });

  it("reads a normal linked number, and leaves web links and addresses alone", async () => {
    await drag();
    await mail("call me at 725-555-0199 <tel:+17255550199> or see mysite.com <https://mysite.com/a%201> <dan@example.com>");
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: NEW });
    const saved = String(t.messages.at(-1)!.body);
    expect(saved).toContain("<https://mysite.com/a%201>");
    expect(saved).not.toContain("tel:");
  });

  it("dragging the card starts it: chase stops, first email right away, number marked dead", async () => {
    t.followups.push({ id: "old", contact_id: "c1", kind: "chase", status: "pending", due_at: "2026-12-29T00:00:00Z", created_at: "2026-12-27T00:00:00Z" });
    await drag();
    expect(t.followups.find((f) => f.id === "old")!.status).toBe("cancelled");
    expect(lead()).toMatchObject({ agent_mode: "auto", bad_phones: [OLD] });
    expect(kinds("pending")).toHaveLength(1);
    expect(kinds("pending")[0]).toMatchObject({ attempt: 1, channel: "email", due_at: "2026-12-28T17:00:00.000Z" });
  });

  it("the first email is ready to send at once, even on a Sunday at 3am, and the next one waits for daytime", async () => {
    vi.setSystemTime(new Date("2026-12-27T11:00:00Z")); // Sunday 3am in Las Vegas
    model({ intent: "other", replies: ["What's the best number to reach you?\n\nClaudia"] });
    await drag();
    await processAgentQueue();
    const mails = t.outbox.filter((o) => o.author === "agent");
    expect(mails).toHaveLength(1);
    expect(new Date(String(mails[0].send_after)).getTime()).toBeLessThanOrEqual(Date.now());
    const next = kinds("pending")[0];
    expect(next.attempt).toBe(2);
    const hour = Number(new Date(String(next.due_at)).toLocaleString("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hour12: false }));
    expect(hour).toBeGreaterThanOrEqual(8);
    expect(hour).toBeLessThan(20);
  });

  it("runs 7 days with no answer even if the form is done, one email a day, then Nurture and one alert", async () => {
    model({ intent: "other", replies: ["Hi Dan,\n\nWhat's the best number to reach you?\n\nClaudia\nGlobal Runners Logistics"] });
    await drag();
    for (let h = 0; h < 24 * 11 * 4; h++) {
      vi.setSystemTime(Date.now() + 15 * 60_000);
      await processAgentQueue();
      for (const o of t.outbox) if (o.status === "pending") o.status = "sent";
      await phoneFixWatch();
    }
    const emails = t.outbox.filter((o) => o.author === "agent");
    expect(emails).toHaveLength(7);
    expect(emails.every((o) => o.channel === "email")).toBe(true);
    const days = emails.map((o) => String(o.created_at).slice(0, 10));
    expect(new Set(days).size).toBe(7);
    expect(lead().stage).toBe("nurture");
    expect(state.telegram.filter((x) => x.includes("No number after 7"))).toHaveLength(1);
  });

  it("still sends the day's email when the AI is down", async () => {
    chatJson.mockRejectedValue(new Error("402 insufficient balance"));
    await drag();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await processAgentQueue();
    expect(t.outbox[0].body).toContain("(702) 555-0100");
    expect(t.agent_runs.at(-1)!.action).toBe("replied");
    expect(kinds("pending")[0].attempt).toBe(2);
  });

  it("carries on the next day if the worker was cut off in the middle of an email", async () => {
    await drag();
    kinds("pending")[0].status = "running";
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await phoneFixWatch();
    expect(kinds("pending")).toHaveLength(0);
    vi.setSystemTime(Date.now() + 20 * 60_000);
    await phoneFixWatch();
    expect(kinds("pending")[0].attempt).toBe(2);
    expect(new Date(String(kinds("pending")[0].due_at)).getTime()).toBeGreaterThan(Date.now() + 20 * 3600_000);
  });

  it("a new number by email: card moves, team alerted, emails stop, Claudia thanks them", async () => {
    await drag();
    await mail("Sorry about that, its 725-555-0199. what does it pay?");
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: NEW, phone: OLD });
    expect(kinds("pending")).toHaveLength(0);
    expect(state.telegram).toHaveLength(1);
    expect(state.telegram[0]).toContain("NEW NUMBER");
    expect(state.telegram[0]).toContain(`tel:${NEW}`);
    expect(t.tasks.filter((x) => !x.done_at && String(x.title).startsWith("📞"))).toHaveLength(1);
    model({ intent: "question", replies: ["Thanks Dan, got (725) 555-0199. Someone from our team will call you there soon.\n\nClaudia\nGlobal Runners Logistics"], sms_replies: [] });
    vi.setSystemTime(Date.now() + 60_000);
    await processAgentQueue();
    expect(t.outbox.at(-1)).toMatchObject({ channel: "email", is_reply: true });
    expect(t.followups.filter((f) => f.status === "pending")).toHaveLength(0);
    await mail("ok thank you so much\n\nDan Test\nOffice 775-555-0111", "m2"); // a signature number never replaces it
    expect(lead().cell_phone).toBe(NEW);
    await mail("actually use my wifes phone, 775-555-0122", "m3"); // a new one on purpose does
    expect(lead().cell_phone).toBe("+17755550122");
  });

  it("an office number already seen in the signature doesn't replace the cell", async () => {
    await drag();
    await mail("my cell is 725-555-0199\n\nDan Test\nOffice 775-555-0111");
    await mail("ok thanks a lot\n\nDan Test\nOffice 775-555-0111", "m2");
    expect(lead().cell_phone).toBe(NEW);
    expect(state.telegram).toHaveLength(1);
  });

  it("a question instead of a number: answered, still asked for the number, next email tomorrow", async () => {
    await drag();
    await mail("how much is the pay?\n\nDan Test\n702-555-0100");
    expect(lead().stage).toBe("bad_number");
    model({ intent: "question", replies: ["Paid every Friday with a weekly minimum.\n\nWhat's the best number to reach you?\n\nClaudia\nGlobal Runners Logistics"] });
    vi.setSystemTime(Date.now() + 60_000);
    await processAgentQueue();
    expect(t.outbox.at(-1)).toMatchObject({ channel: "email", is_reply: true, status: "pending" });
    expect(t.outbox.some((o) => o.channel === "sms")).toBe(false);
    expect(kinds("pending")).toHaveLength(1);
    expect(new Date(String(kinds("pending")[0].due_at)).getTime()).toBeGreaterThan(Date.now() + 20 * 3600_000);
  });

  it("'that number is right' in words goes back to the team", async () => {
    await drag();
    await mail("thats the correct one, i was just driving");
    model({ intent: "number_ok", replies: ["Got it, thanks. Our team will try that number again.\n\nClaudia\nGlobal Runners Logistics"] });
    vi.setSystemTime(Date.now() + 60_000);
    await processAgentQueue();
    expect(lead()).toMatchObject({ stage: "new_number", bad_phones: [] });
    expect(state.telegram[0]).toContain("TRY AGAIN");
    expect(kinds("pending")).toHaveLength(0);
  });

  it("half a number isn't a confirmation, even if the AI says so", async () => {
    expect(partialNumber("725-555-0199")).toBe(false);
    expect(partialNumber("i have 10 years")).toBe(false);
    await drag();
    await mail("555-019 is my number");
    model({ intent: "number_ok", replies: ["That number is missing a few digits, can you send all 10?\n\nClaudia\nGlobal Runners Logistics"] });
    vi.setSystemTime(Date.now() + 60_000);
    await processAgentQueue();
    expect(lead().stage).toBe("bad_number");
    expect(kinds("pending")).toHaveLength(1);
  });

  it("a text from the dead number means it works", async () => {
    await drag();
    await ingestQuoMessage({ id: "q1", from: OLD, to: ["+17250000000"], text: "hey you called?", direction: "incoming", createdAt: new Date().toISOString() });
    expect(lead()).toMatchObject({ stage: "new_number", bad_phones: [] });
  });

  it("stop ends it for good", async () => {
    await drag();
    await mail("STOP");
    vi.setSystemTime(Date.now() + 48 * 3600_000);
    await phoneFixWatch();
    expect(lead().stage).toBe("unsubscribed");
    expect(kinds("pending")).toHaveLength(0);
  });

  it("dragging it back out stops the emails and clears the mark", async () => {
    await drag();
    lead().stage = "to_call";
    await leavePhoneFix("c1", "to_call");
    expect(kinds("pending")).toHaveLength(0);
    expect(lead().bad_phones).toEqual([]);
  });

  it("the recruiter typing the right number in the profile moves the card without a Telegram alert", async () => {
    await drag();
    await receiveNumber("c1", { phone: NEW, same: false, others: [] }, { via: "profile", actor: "user:1" });
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: NEW });
    expect(state.telegram).toHaveLength(0);
  });

  it("a second dead number starts a fresh round of 7", async () => {
    await drag();
    await mail("725-555-0199");
    vi.setSystemTime(Date.now() + 3600_000);
    await drag();
    expect(lead().bad_phones).toEqual([OLD, NEW]);
    expect(kinds("pending")[0].attempt).toBe(1);
  });
});

describe("bugs found in review", () => {
  const call = (at: string) => ({ id: "call1", direction: "incoming", status: "completed", participants: [{ phoneNumber: OLD }], createdAt: at, answeredAt: at, duration: 30, aiHandled: null, voicemail: null, summary: null }) as unknown as Parameters<typeof ingestQuoCall>[0];

  it("a call from before the drag, synced again, doesn't bring the number back", async () => {
    const at = new Date(Date.now() - 3600_000).toISOString();
    await ingestQuoCall(call(at));
    await drag();
    await ingestQuoCall(call(at));
    expect(lead().stage).toBe("bad_number");
    await ingestQuoCall({ ...call(new Date(Date.now() + 60_000).toISOString()), id: "call2" });
    expect(lead().stage).toBe("new_number");
  });

  it("naming the dead number to say it's dead isn't a confirmation", () => {
    for (const s of ["702-555-0100 is my old number", "702-555-0100 doesnt work", "yeah 702-555-0100 is dead", "not 702-555-0100 anymore", "no longer have 702-555-0100"]) expect(repeatsOnPurpose(s), s).toBe(false);
    for (const s of ["my number changed, will send it later", "my phone is broken", "that number is not working", "thats not the right number", "my phone got shut off", "that one is my old one"]) expect(saysNumberIsRight(s), s).toBe(false);
  });

  it("only the recruiter starts it: a card that lands here any other way sends nothing", async () => {
    lead().stage = "bad_number"; lead().agent_mode = "auto"; lead().stage_changed_at = new Date(Date.now() - 3600_000).toISOString();
    t.activities.push({ id: "a", contact_id: "c1", type: "stage_changed", data: { from: "to_call", to: "bad_number" }, actor: "workflow", created_at: new Date(Date.now() - 3600_000).toISOString() });
    await phoneFixWatch();
    expect(kinds("pending")).toHaveLength(0);
  });

  it("if the start was cut off after the recruiter's drag, it still starts, but not while the drag is being saved", async () => {
    lead().stage = "bad_number"; lead().agent_mode = "auto"; lead().stage_changed_at = new Date().toISOString();
    t.activities.push({ id: "a", contact_id: "c1", type: "stage_changed", data: { from: "to_call", to: "bad_number" }, actor: "user:1", created_at: new Date().toISOString() });
    await phoneFixWatch();
    expect(kinds("pending")).toHaveLength(0);
    vi.setSystemTime(Date.now() + 3 * 60_000);
    await phoneFixWatch();
    expect(kinds("pending")).toHaveLength(1);
  });

  it("the cut-off start works even for a driver the team was handling by hand", async () => {
    lead().stage = "bad_number"; lead().stage_changed_at = new Date(Date.now() - 3600_000).toISOString();
    t.activities.push({ id: "a", contact_id: "c1", type: "stage_changed", data: { from: "to_call", to: "bad_number" }, actor: "user:1", created_at: new Date(Date.now() - 3600_000).toISOString() });
    await phoneFixWatch();
    expect(kinds("pending")).toHaveLength(1);
  });

  it("'call me' on the website with a new number counts as the new number", async () => {
    await drag();
    await requestCall({ contactId: "c1", phone: NEW, source: "call_me_now:form" });
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: NEW });
    expect(kinds("pending")).toHaveLength(0);
    expect(state.telegram.join()).toContain(NEW);
  });

  it("'call me' without a number keeps the emails and warns that the number is dead", async () => {
    await drag();
    await requestCall({ contactId: "c1", source: "call_me_now:form" });
    expect(kinds("pending")).toHaveLength(1);
    expect(state.telegram.join()).toContain("not working");
  });

  it("typing the same number in the driver form clears the dead mark", async () => {
    await drag();
    t.form_links[0].completed_at = null;
    await completeForm({ token: "a".repeat(24), first_name: "Dan", last_name: "Test", phone: OLD, email: null, sms_consent: true, summary: "x", flags: [] } as unknown as Parameters<typeof completeForm>[0]);
    expect(lead()).toMatchObject({ stage: "applied", bad_phones: [] });
  });

  it("the AI can't park the card before the 7 emails are out", async () => {
    model({ intent: "other", stage: "nurture", replies: ["What's the best number to reach you?\n\nClaudia"] });
    await drag();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await processAgentQueue();
    expect(lead().stage).toBe("bad_number");
    expect(kinds("pending")).toHaveLength(1);
  });

  it("the number arrives while the day's email is being written: that email isn't sent", async () => {
    await drag();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    chatJson.mockImplementation(async () => {
      if (lead().stage === "bad_number") await receiveNumber("c1", { phone: NEW, same: false, others: [] }, { via: "email" });
      return { content: JSON.stringify({ intent: "other", replies: ["What's the best number to reach you?\n\nClaudia"] }), finish: "stop", model: "x", tokensIn: 1, tokensOut: 1, costUsd: 0, latencyMs: 1 };
    });
    await processAgentQueue();
    expect(t.outbox.filter((o) => o.status === "pending" && o.author === "agent")).toHaveLength(0);
  });

  it("a driver who said no earlier and now sends a number: the card really moves", async () => {
    await drag();
    lead().stage = "not_interested";
    await mail("changed my mind, call me at 725-555-0199");
    expect(lead()).toMatchObject({ stage: "new_number", cell_phone: NEW });
  });
});
