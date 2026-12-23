import { company } from "@/content/facts";

/** Reading phone numbers out of what a driver wrote. Pure functions, no database. */

type HasPhones = { phone?: string | null; cell_phone?: string | null; bad_phones?: string[] | null; stage?: string };

/** The number we call and text: the driver's own cell first, then the one from the lead list. */
export const primaryPhone = (c: HasPhones) => c.cell_phone ?? c.phone ?? null;

/** The number we have was marked as not working. Never text it, never prefill it. */
export const phoneIsBad = (c: HasPhones) => {
  const p = primaryPhone(c);
  return !!p && (c.bad_phones ?? []).includes(p);
};

/** We're waiting for (or just got) a number from this driver, so a number in their message is the news. */
export const awaitingNumber = (c: HasPhones) => c.stage === "bad_number" || c.stage === "new_number" || phoneIsBad(c);

/**
 * Mail apps turn phone numbers into links, and the plain text shows the link's target after the number:
 * "(702) 555-0100 <(702)%20555-0100>". Edit the last digit and the OLD number lands in the middle: "(702) 555-010 <(702)%20555-0100>9".
 * Only phone targets are dropped; web links and email addresses stay.
 */
export const dropPhoneLinks = (text: string) => text.replace(/\s*<(?:tel:)?[+(]?\d(?:[\d().+\-\s]|%20|%28|%29|%2B)*>/gi, "");

const AUTOMATED = /\b(out of (the )?office|automat(ed|ic) (message|reply|response)|auto-?reply|no longer (with|employed|monitored|in use|works?)|not monitored|(mailbox|inbox|email address) is (no longer|not))\b/i;
/** An out-of-office or "this inbox is closed" message: any number in it belongs to someone else. */
export const looksAutomated = (text: string) => AUTOMATED.test(text);

const PHONE = /(?<![\d$#])(?:\+?1[ \t.\-]*)?\(?([2-9]\d{2})\)?[ \t.\-/]*([2-9]\d{2})[ \t.\-]*(\d{4})(?!\d)/g;
const NOT_A_PHONE = /\b(fax|fx|f|us ?dot|dot|mc|ein|zip|order|load)\b[^a-z0-9]{0,8}$/i;
const GOOD_LABEL = /\b(cell|mobile|new|correct|right|direct|personal|best|my number|number is|call|text|reach)\b[^\d\n]{0,25}$/i;
const WORDS: Record<string, string> = { zero: "0", oh: "0", o: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9" };

const ours = () => new Set([company.phone.display, process.env.QUO_FROM_NUMBER ?? ""].map((x) => x.replace(/\D/g, "").slice(-10)).filter(Boolean).map((x) => `+1${x}`));

/** US numbers in the text, best guess first (one labelled cell / new / "call me at" wins). Skips fax, DOT and MC numbers. */
export function phonesIn(text: string): string[] {
  const found: { n: string; good: boolean }[] = [];
  const skip = ours();
  for (const m of text.matchAll(PHONE)) {
    const before = text.slice(Math.max(0, m.index - 40), m.index).split("\n").pop() ?? "";
    const n = `+1${m[1]}${m[2]}${m[3]}`;
    if (skip.has(n) || NOT_A_PHONE.test(before) || found.some((f) => f.n === n)) continue;
    found.push({ n, good: GOOD_LABEL.test(before) });
  }
  if (!found.length) {
    // "seven oh two 555 one two three four", or digits spaced out one by one
    for (const line of text.toLowerCase().split("\n")) {
      const digits = line.replace(/\b(zero|oh|o|one|two|three|four|five|six|seven|eight|nine)\b/g, (w) => WORDS[w]);
      const m = digits.match(/(?<![\d$#])(?:1[ .,\-]*)?((?:\d[ .,\-]*){9}\d)(?!\d)/);
      if (!m || NOT_A_PHONE.test(digits.slice(0, m.index))) continue;
      const d = m[1].replace(/\D/g, "");
      if (/^[2-9]\d{2}[2-9]\d{6}$/.test(d) && !skip.has(`+1${d}`)) found.push({ n: `+1${d}`, good: true });
    }
  }
  return [...found.filter((f) => f.good), ...found.filter((f) => !f.good)].map((f) => f.n);
}

export type NumberGiven = { phone: string; same: boolean; others: string[] };

/**
 * The number a driver gave us in their own words (quoted thread already removed).
 * `same`: the only number in there is one we already tried (they repeat it, or it's in their signature).
 */
export function numberGiven(text: string, bad: string[] = []): NumberGiven | null {
  if (looksAutomated(text)) return null;
  const all = phonesIn(text);
  const fresh = all.filter((p) => !bad.includes(p));
  if (fresh.length) return { phone: fresh[0], same: false, others: fresh.slice(1) };
  return all.length ? { phone: all[0], same: true, others: [] } : null;
}

/** A number that isn't a full one ("555-019 is my number"): it can't mean "the one you have is right". */
export const partialNumber = (text: string) => !phonesIn(text).length && /\d(?:[ .\-()]*\d){4,}/.test(text);

/** "702-555-0100 is my OLD number", "it DOESN'T work": they name the number to say it's dead. */
export const saysNumberIsDead = (text: string) => /\b(old|dead|died|disconnected|not|no longer|any ?more|does ?n['’]?t|do ?n['’]?t|is ?n['’]?t|wrong|changed|broken|shut off|turned off|cut off|cancell?ed|lost|stolen|never|used to)\b/i.test(text);
/** Some part of the message says `re`, without saying the opposite in the same breath. */
export const anyClause = (text: string, re: RegExp) => text.split(/[,!?;\n]|\.\s|\bbut\b/i).some((x) => re.test(x) && !saysNumberIsDead(x));

/**
 * "That's the right number, try again", in the driver's own words. The AI's label alone isn't enough to put
 * a dead number back on the call list: it has read "yes, I'm interested" that way.
 */
const RIGHT = /\b(right|correct|same|good|still|works?|working|my|that'?s) (one|number|phone|cell|it)\b|\b(number|phone|cell|that|it|one)('?s| is| was) (still )?(right|correct|good|fine|the same|working|on|mine)\b|\b(try|call|ring)( me| it| that| again| back)* again\b|\b(was|were|am|i'?m) (driving|sleeping|asleep|busy|at work|working)\b|\bmissed (your|the|ur) call\b|\b(es correcto|es el correcto|mismo n[uú]mero|es ese|llam[ae](me)? (otra vez|de nuevo))/i;
export const saysNumberIsRight = (text: string) => !partialNumber(text) && anyClause(text, RIGHT);

export const PHONE_FIX_DAYS = 7;

/** One angle per day. `fallback` goes out word for word if the AI can't write a clean one, so a day is never skipped. */
export const PHONE_FIX_STEPS: { angle: string; fallback: (tried: string | null) => string }[] = [
  {
    angle: "First one. Our team tried to call them and the number we have isn't going through. Say which number we tried, and ask for the best number to reach them.",
    fallback: (t) => `Our team tried to call you${t ? ` at ${t}` : ""} but it isn't going through.\n\nWhat's the best number to reach you?`,
  },
  {
    angle: "Very short bump, two lines at most. Still can't get through on the phone, ask them to reply with a good number.",
    fallback: () => `Still can't get through to you by phone.\n\nCan you reply with a good number? Just the number is fine.`,
  },
  {
    angle: "Maybe a digit is off or they changed phones. Show the number we have and ask them to check it and send the right one with the area code.",
    fallback: (t) => `${t ? `The number we have for you is ${t}. Maybe a digit is off or you changed phones.` : "We don't have a working number for you."}\n\nCan you send me the right one with the area code?`,
  },
  {
    angle: "Why the call matters to them: our team goes over their pay and truck on the phone, and it only takes a few minutes. One real detail from the facts. Then ask for the number.",
    fallback: () => `Our team goes over the pay and the truck with you on the phone, it only takes a few minutes.\n\nWhat number should they call?`,
  },
  {
    angle: "Give them the other way around: they can call us if that's easier (our number), or just reply with their number and a good time to call.",
    fallback: () => `If it's easier, you can call us at ${company.phone.vanity} ${company.phone.display}.\n\nOr reply with your number and a good time, and our team will call you.`,
  },
  {
    angle: "One line. As short as a text to a friend. Just ask for a good number.",
    fallback: () => `What's a good number for you?`,
  },
  {
    angle: "Last one. Say this is the last note about it, their file stays open, and whenever they reply with a number our team will call. Warm, no guilt.",
    fallback: () => `Last note from me on this. We never got a working number for you, so our team couldn't call.\n\nYour file stays open. Reply with a number whenever you're ready and they'll call you.`,
  },
];

export const phoneFixFallback = (attempt: number, first: string | null, tried: string | null) =>
  `Hi${first ? ` ${first}` : ""},\n\n${PHONE_FIX_STEPS[Math.min(Math.max(attempt, 1), PHONE_FIX_STEPS.length) - 1].fallback(tried)}\n\nClaudia\nGlobal Runners Logistics`;
