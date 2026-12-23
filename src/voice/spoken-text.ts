/** What a voice can pronounce of `text`, or "" when it holds no word or number. The local engine
 *  exits on such a text instead of answering, and reads list and code marks aloud. */
export function spokenText(text: string): string {
  const clean = text
    .replace(/MEDIA:\S+/gi, "")
    .replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1")
    .replace(/^[ \t]*(?:#{1,6}|[-*•>])[ \t]+/gm, "")
    .replace(/[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Cf}\p{Cs}\uFE0F\u20E3]/gu, "")
    .replace(/[^\P{Cc}\n]|[`|]/gu, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(clean) ? clean : "";
}
