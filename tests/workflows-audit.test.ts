import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeDb, type Tables } from "./stubs/fake-db";

/** Bugs found in the 2026-12-23 audit of everything Claudia does, each reproduced from a real conversation. */
const state = vi.hoisted(() => ({ db: null as unknown, telegram: [] as string[] }));
const chatJson = vi.hoisted(() => vi.fn());
const reply = vi.hoisted(() => vi.fn());
vi.mock("@/lib/crm/admin", () => ({ adminDb: () => state.db }));
vi.mock("@/lib/crm/sending", () => ({ isSendingOn: async () => true }));
vi.mock("@/lib/integrations/telegram", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/telegram")>()), sendTelegram: async (h: string) => (state.telegram.push(h), true) }));
vi.mock("@/lib/integrations/resend", () => ({ resendConfigured: () => true, sendDirectEmail: async () => ({}) }));
vi.mock("@/lib/integrations/deepseek", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/deepseek")>()), chatJson, chatText: chatJson }));
vi.mock("@/lib/integrations/instantly", async (orig) => ({ ...(await orig<typeof import("@/lib/integrations/instantly")>()), replyToEmail: reply, setInterest: async () => ({}) }));

import { asksCall, countTouches, looksLikeYes, ownReply, processAgentQueue, HUMAN_WORDS } from "@/lib/agent/engine";
import { emailHtml, textWithLinks } from "@/lib/email-html";
import { watchdog } from "@/lib/agent/watchdog";
import { looksAutomatic } from "@/lib/crm/auto-reply";
import { cardMoved } from "@/lib/crm/card-moves";
import { isOptOut, moveStage, type Contact } from "@/lib/crm/ingest";
import { processRow } from "@/lib/crm/outbox";
import { handleInstantlyStatus, ingestInstantlyEmail } from "@/lib/crm/sync";

const URL = "globalrunnerslogistics.com/a/PezbZ5";
const NOW = new Date("2026-12-29T18:00:00Z"); // Tuesday 10am in Las Vegas
const ago = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();
let t: Tables;
const card = () => t.contacts[0];
const pending = () => t.followups.filter((f) => f.status === "pending");
const model = (o: object) => chatJson.mockResolvedValue({ content: JSON.stringify(o), finish: "stop", model: "x", tokensIn: 1, tokensOut: 1, costUsd: 0, latencyMs: 1 });
const mail = (text: string, id = "m1") => ingestInstantlyEmail({ id, timestamp_created: new Date().toISOString(), lead: "dan@example.com", from_address_email: "dan@example.com", ue_type: 2, eaccount: "us@example.com", thread_id: "t1", subject: "Re: job", body: { text } });
const setup = (contact: object = {}, more: object = {}) => {
  const f = fakeDb({
    contacts: [{ id: "c1", stage: "chasing", stage_changed_at: ago(22), email: "dan@example.com", phone: "+17025550100", cell_phone: null, bad_phones: [], do_not_contact: false, email_consent: true, sms_consent: true, agent_mode: "auto", agent_paused_until: null, first_name: "Dan", last_name: "Test", state: "NV", timezone: "America/Los_Angeles", tags: [], last_inbound_at: ago(24), last_outbound_at: ago(22), ...contact }],
    app_settings: [{ key: "assistant", value: { enabled: true, draft_mode: false } }],
    form_links: [{ contact_id: "c1", token: "a".repeat(24), code: "PezbZ5", sent_at: ago(24), opened_at: null, step_reached: 0, completed_at: null }],
    messages: [{ id: "in0", contact_id: "c1", channel: "email", direction: "inbound", author: "lead", body: "Yes", external_id: "e0", meta: { eaccount: "us@example.com" }, created_at: ago(24), contacts: { id: "c1", agent_mode: "auto", do_not_contact: false, stage: "chasing", ...contact } },
      { id: "out0", contact_id: "c1", channel: "email", direction: "outbound", author: "agent", body: "Hi Dan", meta: {}, created_at: ago(22) }],
    ...more,
  } as Tables);
  state.db = f.db; t = f.tables;
};
const followup = (o: object) => ({ id: "f1", contact_id: "c1", kind: "chase", channel: "sms", attempt: 2, status: "pending", tries: 0, due_at: ago(0.01), created_at: ago(20), ...o });
const sent = (h: number, channel = "sms") => ({ id: `o${h}${channel}`, contact_id: "c1", author: "agent", channel, status: "sent", is_reply: false, body: "x", created_at: ago(h) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.telegram.length = 0; chatJson.mockReset(); reply.mockReset();
  model({ intent: "interested", replies: [`still have a seat for you, about 2 min: ${URL}`] });
  setup();
});

describe("the follow-ups never stop by accident", () => {
  it("counts a text sent in three bubbles as one touch", () => {
    expect(countTouches([sent(5), sent(5), sent(5), sent(5, "email"), sent(2)])).toBe(3);
  });
  it("waits when the daily limit is reached, instead of dropping the driver", async () => {
    setup({}, { followups: [followup({})], outbox: [sent(10), sent(8), sent(6), sent(4)] });
    await processAgentQueue();
    expect(chatJson).not.toHaveBeenCalled();
    expect(pending()).toHaveLength(1);
    expect(new Date(String(pending()[0].due_at)).getTime()).toBeGreaterThan(NOW.getTime() + 12 * 3600_000);
  });
  it("waits when someone on the team just wrote", async () => {
    setup({ agent_paused_until: new Date(NOW.getTime() + 3600_000).toISOString() }, { followups: [followup({})] });
    await processAgentQueue();
    expect(pending()).toHaveLength(1);
    expect(String(pending()[0].due_at) > NOW.toISOString()).toBe(true);
  });
  it("the first follow-up is a text AND an email: the text doesn't cancel the email", async () => {
    setup({}, { followups: [followup({ attempt: 1 }), followup({ id: "f2", kind: "chase_extra", channel: "email", attempt: 1, due_at: new Date(NOW.getTime() + 240_000).toISOString() })] });
    await processAgentQueue();
    expect(t.followups.find((f) => f.id === "f2")?.status).toBe("pending");
    expect(pending().some((f) => f.kind === "chase" && f.attempt === 2)).toBe(true);
    vi.setSystemTime(new Date(NOW.getTime() + 300_000));
    model({ intent: "interested", replies: [`Hi Dan,\n\nHere's the form again: ${URL}\n\nClaudia`] });
    await processAgentQueue();
    expect(t.outbox.some((o) => o.channel === "email")).toBe(true);
  });
  it("picks a driver up again when their follow-ups got lost, once, from the next step", async () => {
    setup({}, { followups: [followup({ status: "done", due_at: ago(21) })] });
    await watchdog();
    await watchdog();
    expect(pending()).toHaveLength(1);
    expect(pending()[0]).toMatchObject({ kind: "chase", attempt: 3, channel: "email" });
  });
  it("leaves old, finished, manual and owner-operator cards alone", async () => {
    for (const [c, more] of [
      [{ last_inbound_at: ago(300), last_outbound_at: ago(290) }, {}],
      [{ agent_mode: "manual" }, {}],
      [{ do_not_contact: true }, {}],
      [{}, { form_links: [{ contact_id: "c1", token: "a".repeat(24), code: "PezbZ5", sent_at: ago(24), completed_at: ago(3) }] }],
      [{}, { agent_runs: [{ id: "r1", contact_id: "c1", action: "replied", decision: { intent: "owner_operator" }, created_at: ago(22) }] }],
    ] as [object, object][]) {
      setup(c, more);
      await watchdog();
      expect(pending(), JSON.stringify([c, more])).toHaveLength(0);
    }
  });
  it("two worker ticks at once never run the same follow-up twice", async () => {
    setup({}, { followups: [followup({})] });
    await Promise.all([processAgentQueue(), processAgentQueue()]);
    expect(chatJson).toHaveBeenCalledTimes(1);
  });
});

describe("the recruiter moves the card", () => {
  it("stops the form follow-ups when the card leaves the form stages", async () => {
    for (const stage of ["contacted", "qualified", "documents", "sent_to_ken", "hired", "not_fit"]) {
      setup({ stage }, { followups: [followup({})] });
      await cardMoved("c1", stage);
      expect(pending(), stage).toHaveLength(0);
    }
  });
  it("never chases the form from a stage the team works on, even if a follow-up is left over", async () => {
    setup({ stage: "documents" }, { followups: [followup({})] });
    await processAgentQueue();
    expect(chatJson).not.toHaveBeenCalled();
    expect(t.outbox).toHaveLength(0);
  });
  it("keeps chasing inside the form stages, and plans the monthly email in Nurture", async () => {
    setup({ stage: "form_sent" }, { followups: [followup({})] });
    await cardMoved("c1", "form_sent");
    expect(pending()).toHaveLength(1);
    setup({ stage: "nurture" }, { followups: [followup({})] });
    await cardMoved("c1", "nurture");
    expect(pending().map((f) => f.kind)).toEqual(["nurture"]);
  });
  it("answers a driver who wrote while the team was handling them and got no answer", async () => {
    setup({ agent_paused_until: ago(0.5), last_inbound_at: ago(2) }, {
      messages: [{ id: "q1", contact_id: "c1", channel: "email", direction: "inbound", body: "How far do the runs go?", created_at: ago(2), contacts: { id: "c1", agent_mode: "auto", do_not_contact: false, stage: "form_sent", agent_paused_until: ago(0.5) } }],
      agent_runs: [{ id: "r1", contact_id: "c1", action: "ignored", decision: { reason: "a person replied recently (paused)" }, created_at: ago(2) }],
    });
    await watchdog();
    expect(t.agent_runs.some((r) => r.action === "queued" && r.input_message_id === "q1")).toBe(true);
  });
  it("a slow answer never pulls an applicant back to Form sent", async () => {
    const stale = { ...card(), stage: "replied" } as unknown as Contact;
    card().stage = "applied";
    await moveStage(stale, "form_sent", "agent");
    expect(card().stage).toBe("applied");
  });
});

describe("reading the driver's email", () => {
  const auto = [
    "Hello,\n\nThank you for contacting HTG Transport, LLC. We've successfully received your transportation request. One of our transportation specialists will",
    "这是来自QQ邮箱的假期自动回复邮件。\n您好，我最近正在休假中",
    "Dear Valued Customer, Thank you for reaching out to EmCyte. This is an automated message",
    "I am currently out of the office, returning December 2nd after 9:30am.",
    "Emails are not monitored. Thank you.",
    "I apologize for this automatic reply to your email. To control spam",
    "This email account will be deactivated soon. Please, update your address book with my new email: f@new.example.com",
    "HI, This email address is no longer monitored. Please contact us at our new address: a@new.example.com",
    "this email will no longer be used. please use j@new.example.com",
  ];
  it("knows an auto-reply when Instantly doesn't", () => { for (const s of auto) expect(looksAutomatic(s), s).toBe(true); });
  it("doesn't mistake a driver for one", () => {
    for (const s of ["Yes", "Thank you for reaching out, yes I'm interested", "Thank you for your interest. I enjoy entrepreneurial", "Hi, we're out of business.", "I'm no longer an owner operator, how much does it pay?", "Yes, I got your message", "I don't have a CDL", "Sorry, no longer driving."]) expect(looksAutomatic(s), s).toBe(false);
  });
  it("doesn't answer one, doesn't call it a reply, and hands the new address to the team", async () => {
    setup({ stage: "contacted" }, { followups: [] });
    await mail(auto[6]);
    expect(card().stage).toBe("contacted");
    expect(t.agent_runs).toHaveLength(0);
    expect(t.tasks[0].title).toContain("f@new.example.com");
  });
  it("stops a loop with the same text coming back again and again", async () => {
    setup({ stage: "contacted" });
    const same = "Hola, gracias por su mensaje, le contestamos lo antes posible en horario laboral.";
    for (let i = 0; i < 4; i++) await mail(same, `x${i}`);
    expect(t.agent_runs).toHaveLength(2);
  });
  it("takes people off the list when they ask, also with an iPhone apostrophe", () => {
    for (const s of ["Don’t text me", "Please don't email", "Please remove this email from your list. We are retired", "No longer a driver. Please don't send anything else. Thanks!", "Please remove from your contacts", "stop,please", "Stop unsuscribe", "take my number off your list"]) expect(isOptOut(s), s).toBe(true);
    for (const s of ["Please don't email, text me instead", "I don't email much, call me", "can I take my dog?", "they removed my violation", "I stop at 5pm", "stop by the yard?", "Please send the form"]) expect(isOptOut(s), s).toBe(false);
  });
  it("understands yes and no with an iPhone apostrophe, and a Portuguese quote", () => {
    expect(looksLikeYes("I’m interested")).toBe(true);
    expect(looksLikeYes("yes but I don’t want it")).toBe(false);
    expect(ownReply("Quanto pagam?\n\nEm ter., 15 de dez. de 2026 às 10:06, Emma <e@x.com> escreveu:\n> Hey")).toBe("Quanto pagam?");
    expect(ownReply("Si\n\nEl mar, 24 de nov de 2026, 11:51 a.m., Adrian <\na@x.com> escribió:\n> Hey")).toBe("Si");
  });
  it("a signature with a law degree isn't a legal threat", () => {
    expect(HUMAN_WORDS.test("Sounds wonderful.\nKelly\nAttorney at Law")).toBe(false);
    expect(HUMAN_WORDS.test("my attorney will contact you")).toBe(true);
  });
  it("wrong person: no answer that can't be sent, no Form sent stage", async () => {
    setup({ stage: "contacted" });
    model({ intent: "wrong_person", stage: "replied", replies: [`Sorry about that. ${URL}`] });
    await mail("You have the wrong guy");
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await processAgentQueue();
    expect(card()).toMatchObject({ stage: "not_interested", do_not_contact: true });
    expect(t.outbox).toHaveLength(0);
  });
  it("'Yes' signed Owner Operator is a yes: link by email and text, follow-ups planned", async () => {
    setup({ stage: "contacted" });
    model({ intent: "owner_operator", stage: "nurture", replies: ["Hi Dan, thanks for getting back to me.\n\nClaudia"], sms_replies: [] });
    await mail("Yes\n\nDan Test\nOwner Operator\nTest Transport LLC");
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await processAgentQueue();
    for (const ch of ["email", "sms"]) expect(t.outbox.some((o) => o.channel === ch && String(o.body).includes(URL)), ch).toBe(true);
    expect(pending().some((f) => f.kind === "chase")).toBe(true);
  });
  it("an owner-operator who didn't say yes gets no form link and no chase, one email a month", async () => {
    setup({ stage: "contacted" }, { form_links: [{ contact_id: "c1", token: "a".repeat(24), code: "PezbZ5", sent_at: null, completed_at: null }] });
    model({ intent: "owner_operator", replies: ["Hi Dan, right now we hire company drivers only.\n\nClaudia"] });
    await mail("I am driving as owner operator");
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await processAgentQueue();
    expect(t.outbox.some((o) => String(o.body).includes(URL))).toBe(false);
    expect(card().stage).toBe("nurture");
    expect(pending().map((f) => f.kind)).toEqual(["nurture"]);
  });
  it("a driver who said no and later says yes gets the form and the follow-ups; 'ok thanks' doesn't", async () => {
    setup({ stage: "not_interested" });
    await mail("Actually yes, I'm interested now");
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    model({ intent: "interested", replies: [`Hi Dan, glad to hear it: ${URL}\n\nClaudia`], sms_replies: [`here's the form: ${URL}`] });
    await processAgentQueue();
    expect(card().stage).toBe("interested");
    expect(pending().some((f) => f.kind === "chase")).toBe(true);

    setup({ stage: "not_interested" });
    model({ intent: "small_talk", replies: ["Take care Dan."] });
    await mail("Ok thanks", "m2");
    vi.setSystemTime(new Date(NOW.getTime() + 180_000));
    await processAgentQueue();
    expect(card().stage).toBe("not_interested");
    expect(t.outbox.every((o) => !String(o.body).includes(URL))).toBe(true);
    expect(pending()).toHaveLength(0);
  });
});

describe("who is a lead", () => {
  const answer = async (said: string, intent: string) => {
    setup({ stage: "contacted", sms_consent: false }, { form_links: [{ contact_id: "c1", token: "a".repeat(24), code: "PezbZ5", sent_at: null, completed_at: null }] });
    model({ intent, replies: ["Hi Dan, thanks for getting back to me.\n\nClaudia"], sms_replies: [] });
    await mail(said);
    vi.setSystemTime(new Date(Date.now() + 60_000));
    await processAgentQueue();
    return { email: t.outbox.some((o) => o.channel === "email" && String(o.body).includes(URL)), sms: t.outbox.some((o) => o.channel === "sms" && String(o.body).includes(URL)), chase: pending().some((f) => f.kind === "chase") };
  };
  it("any real reply that isn't a no gets the link by email and text, and the follow-ups", async () => {
    for (const [said, intent] of [["What's the pay?", "question"], ["Where do you run?", "question"], ["Pay seems low", "objection"], ["Im on the road now", "other"], ["I own my truck. What can you offer us?", "owner_operator"]])
      expect(await answer(said, intent), said).toEqual({ email: true, sms: true, chase: true });
  });
  it("a no gets nothing more, and 'where did you get my email' gets no link and no text", async () => {
    expect(await answer("No thanks", "not_interested")).toEqual({ email: false, sms: false, chase: false });
    expect(await answer("Where did you get my email from?", "question")).toMatchObject({ email: false, sms: false });
  });
  it("no reply at all: Claudia never writes or plans anything", async () => {
    setup({ stage: "contacted", last_inbound_at: null }, { messages: [], form_links: [] });
    await processAgentQueue(); await watchdog();
    expect([t.outbox.length, t.followups.length, chatJson.mock.calls.length]).toEqual([0, 0, 0]);
  });
  it("interested in Instantly: into the CRM as Interested, then the link and the follow-ups", async () => {
    setup({ stage: "contacted" }, { messages: [], form_links: [] });
    await handleInstantlyStatus({ event_type: "lead_interested", lead_email: "new@example.com" });
    expect(t.contacts.find((c) => c.email === "new@example.com")?.stage).toBe("interested");
    await handleInstantlyStatus({ event_type: "lead_interested", lead_email: "dan@example.com" });
    expect(card().stage).toBe("interested");
    card().stage_changed_at = ago(1);
    await watchdog();
    for (const ch of ["email", "sms"]) expect(t.outbox.some((o) => o.channel === ch && String(o.body).includes("/a/")), ch).toBe(true);
    expect(pending().some((f) => f.kind === "chase")).toBe(true);
  });
  it("an auto-reply Instantly calls interested stays out", async () => {
    setup({ stage: "contacted" }, { messages: [{ id: "a", contact_id: "c1", direction: "inbound", channel: "email", body: "I am currently out of the office, returning Monday", created_at: ago(1) }] });
    await handleInstantlyStatus({ event_type: "lead_interested", lead_email: "dan@example.com" });
    expect(card().stage).toBe("contacted");
  });
});

describe("the form link in emails", () => {
  it("is a real link, with or without https, and nothing else changes", () => {
    expect(emailHtml("Here it is: globalrunnerslogistics.com/a/PezbZ5.\n\nClaudia\nGRL")).toBe('Here it is: <a href="https://globalrunnerslogistics.com/a/PezbZ5">globalrunnerslogistics.com/a/PezbZ5</a>.<br/><br/>Claudia<br/>GRL');
    expect(emailHtml("https://globalrunnerslogistics.com/a/PezbZ5")).toBe('<a href="https://globalrunnerslogistics.com/a/PezbZ5">globalrunnerslogistics.com/a/PezbZ5</a>');
    expect(emailHtml("write info@globalrunnerslogistics.com <b>")).toBe("write info@globalrunnerslogistics.com &lt;b>");
  });
});

describe("drivers who won't fill out a form", () => {
  it("links in texts are https, once", () => {
    expect(textWithLinks("here: globalrunnerslogistics.com/a/PezbZ5 Reply STOP")).toBe("here: https://globalrunnerslogistics.com/a/PezbZ5 Reply STOP");
    expect(textWithLinks("https://globalrunnerslogistics.com/a/PezbZ5")).toBe("https://globalrunnerslogistics.com/a/PezbZ5");
  });
  it("follow-ups from the second one offer a call instead, above the signature", async () => {
    setup({}, { followups: [followup({})] });
    await processAgentQueue();
    expect(String(t.outbox[0].body)).toContain("reply CALL");
    setup({}, { followups: [followup({ attempt: 3, channel: "email" })] });
    model({ intent: "interested", replies: [`Hi Dan,\n\nThe form: ${URL}\n\nClaudia\nGlobal Runners Logistics`] });
    await processAgentQueue();
    expect(String(t.outbox[0].body)).toMatch(/reply CALL[\s\S]*\n\nClaudia\nGlobal/);
  });
  it("replying CALL always puts them on the call list and ends the form follow-ups", async () => {
    for (const s of ["CALL", "call me", "Yes, call me please", "Just call me."]) expect(asksCall(s), s).toBe(true);
    for (const s of ["don't call me", "I'll call you", "call my wife", "who do I call"]) expect(asksCall(s), s).toBe(false);
    model({ intent: "question", replies: ["ok, one of our team members will call you soon, or call us at 844-GLORUN1 ((844) 456-7861)"] });
    await mail("CALL");
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    await processAgentQueue();
    expect(card().stage).toBe("to_call");
    expect(pending()).toHaveLength(0);
    expect(t.tasks.some((x) => String(x.title).includes("CALL NOW"))).toBe(true);
  });
});

describe("messages that don't go out", () => {
  const row = (o: object = {}) => ({ id: "o1", contact_id: "c1", channel: "email", author: "agent", body: "Hi Dan,\n\nHere's the short form, it takes about 2 minutes", status: "pending", attempts: 0, is_reply: true, created_at: ago(0.1), ...o });
  it("tries again after a timeout", async () => {
    setup({}, { outbox: [row()] });
    reply.mockRejectedValue(new Error("The operation was aborted due to timeout"));
    await processRow("o1");
    expect(t.outbox[0]).toMatchObject({ status: "pending", attempts: 1 });
    reply.mockResolvedValue({ id: "new", to_address_email_list: "dan@example.com" });
    await processRow("o1");
    expect(t.outbox[0].status).toBe("sent");
  });
  it("never sends twice when the first try went through after all", async () => {
    setup({}, { outbox: [row({ attempts: 1 })] });
    t.messages.push({ id: "m9", contact_id: "c1", channel: "email", direction: "outbound", body: "Hi Dan,\n\nHere's the short form, it takes about 2 minutes\n\nClaudia", created_at: ago(0.05) });
    await processRow("o1");
    expect(reply).not.toHaveBeenCalled();
    expect(t.outbox[0].status).toBe("sent");
  });
  it("gives up after 4 tries, and on errors that won't fix themselves", async () => {
    setup({}, { outbox: [row({ attempts: 3 })] });
    reply.mockRejectedValue(new Error("The operation was aborted due to timeout"));
    await processRow("o1");
    expect(t.outbox[0].status).toBe("failed");
    setup({}, { outbox: [row()] });
    reply.mockRejectedValue(new Error("instantly 400: Bad Request"));
    await processRow("o1");
    expect(t.outbox[0].status).toBe("failed");
  });
  it("tells the team once, and once a day when Quo is out of credits", async () => {
    const contacts = { id: "c1", first_name: "Dan", last_name: "Test" };
    setup({ stage: "applied" }, { outbox: [
      row({ status: "failed", error: "instantly 400: Bad Request", contacts }),
      row({ id: "o2", channel: "sms", status: "failed", error: "quo 402: prepaid credits", contacts }),
      row({ id: "o3", channel: "sms", status: "failed", error: "quo 402: prepaid credits", contacts }),
      row({ id: "o4", status: "failed", error: "Contact is do-not-contact", contacts }),
    ] });
    await watchdog();
    await watchdog();
    expect(state.telegram).toHaveLength(2);
  });
});
