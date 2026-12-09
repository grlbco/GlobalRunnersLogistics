import { it, expect, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { ownWords } from "@/lib/integrations/telegram";
import { contactFromLead } from "@/lib/crm/leadsync";

it("a reply that is only a signature reads as empty", () => {
  const body = "[https://ci3.googleusercontent.com/mail-sig/AIorK4y0]\n\n\n\n--\n\nThank you\nPhone:-702-882-6946\n\n[https://ci3.googleusercontent.com/mail-sig/AIorK4y0]\n5420 Cameron Street";
  expect(ownWords(body)).toBe("");
  expect(ownWords("Yes I'm interested\n\n--\nJohn\n555-1212")).toBe("Yes I'm interested");
  expect(ownWords("Interested [https://x.com/img.png] thanks")).toBe("Interested thanks");
});

it("fills a contact from the Instantly lead", () => {
  const c = contactFromLead({ id: "x", email: "EmpireLasVegasTransport@gmail.com", first_name: "Edgard", last_name: "F Canales Ruiz", company_name: "EMPIRE LAS VEGAS TRANSPORT LLC", phone: "+17028826946",
    payload: { usdot: "4136053", state: "NV", city: "LAS VEGAS", Street: "7913 ARDEN POINT ST", tier: "1 West core", "Cell Phone": "", "Officer 2": "" } });
  expect(c).toMatchObject({ email: "empirelasvegastransport@gmail.com", usdot: 4136053, first_name: "Edgard", state: "NV", tier: 1, tier_label: "1 West core", phone: "+17028826946", cell_phone: null, timezone: "America/Los_Angeles" });
});
