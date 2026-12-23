/**
 * Instantly's own auto-reply flag misses most of them (it's often set only later), so Claudia used to answer
 * out-of-office notes and closed mailboxes, call them interested and chase them. This reads the text itself.
 * "We're out of business" is NOT here: a driver who closed their authority is exactly who we're looking for.
 */
const AUTOMATIC = [
  /\b(automatic|automated|auto)[\s-]*(reply|response|message|email|e-mail|responder)\b/i,
  /自动回复|respuesta autom[aá]tica|resposta autom[aá]tica/i,
  /\b(currently |i'?m |i am )?out of (the )?office\b[\s\S]{0,120}\b(return|back|until|contact|assistance|urgent|limited)/i,
  /\b(e-?mails?|inbox|mailbox)( address| account)?\b[^.\n]{0,40}\b(not|no longer|isn'?t|aren'?t)( being| be)?( monitored| in use| active| used| checked| managed)\b/i,
  /\b(e-?mail|account)( address| account)?\b[^.\n]{0,20}\bwill be (deactivated|closed|deleted)\b/i,
  /\bupdate your address book\b/i,
  /\bthank(s| you) for (contacting|reaching out|your (email|message|inquiry))\b[\s\S]{0,300}\b(we|we'?ve|have|has been)\b[\s\S]{0,30}\breceived your\b/i,
  /\bdear (valued )?customer\b/i,
];

/** `own`: the driver's own words, without the quoted thread. */
export function looksAutomatic(own: string) {
  const t = own.replace(/[’‘]/g, "'").slice(0, 1500);
  return AUTOMATIC.some((re) => re.test(t));
}

/** A different email address in the note ("please use frank@…"), for the team to check. */
export function newAddressIn(own: string, current: string | null) {
  return (own.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []).map((e) => e.toLowerCase()).find((e) => e !== current?.toLowerCase()) ?? null;
}
