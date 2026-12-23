/** Our own site, with or without https://: "globalrunnerslogistics.com/a/x7Kq2p". Trailing punctuation stays outside. */
const OUR_LINK = /(?<![\w@.\/-])(?:https?:\/\/)?((?:www\.)?globalrunnerslogistics\.com(?:\/[\w\-\/]*[\w\-])?)/gi;

/**
 * Plain text to simple HTML for an email. The form link must be a real link: Gmail makes a bare
 * "globalrunnerslogistics.com/a/..." clickable by itself, but several mail apps don't.
 */
export function emailHtml(text: string) {
  return text
    .split(/\n{2,}/)
    .map((para) => para.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(OUR_LINK, '<a href="https://$1">$1</a>').replace(/\n/g, "<br/>"))
    .join("<br/><br/>");
}

/** A text can't hide a link behind words, but with https:// every phone shows it as a blue link you can tap. */
export const textWithLinks = (text: string) => text.replace(OUR_LINK, (m, link: string) => (link.includes("/") ? `https://${link}` : m));
