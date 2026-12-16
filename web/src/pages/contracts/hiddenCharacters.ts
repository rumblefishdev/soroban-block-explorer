/**
 * Characters that show nothing, or change how the text around them looks:
 * control characters, zero-width and other format characters, bidirectional
 * controls (the "Trojan Source" family, CVE-2021-42574), line separators
 * other than a newline, private-use characters and a byte-order mark past
 * the start. Text from a third party is shown with each of them made
 * visible, never silently applied or lost: HTML drops a NUL. The copied
 * original stays untouched by the callers.
 *
 * Not among them: tab and line ends, and U+FE0F after an emoji, which only
 * asks for its colour form.
 */
const HIDDEN =
  /(?![\t\n\r])(?!(?<=\p{Extended_Pictographic})\uFE0F)[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

const codePoint = (c: string) =>
  `⟨U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`;

/** How many hidden characters the text holds (a leading byte-order mark
 *  is the file's encoding marker, not content, and is not counted). */
export function countHidden(text: string): number {
  const body = text.startsWith('\uFEFF') ? text.slice(1) : text;
  return body.match(HIDDEN)?.length ?? 0;
}

/** The text with every hidden character written out as `⟨U+XXXX⟩`. */
export function revealHidden(text: string): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  return bom + text.slice(bom.length).replace(HIDDEN, codePoint);
}

/** Code as drawn: hidden characters written out, and a lone carriage
 *  return (old Mac line ends) marked and broken — CSS would draw it as a
 *  space and join the lines. Copy keeps the original. */
export function displayText(source: string): string {
  return revealHidden(source).replace(/\r(?!\n)/g, '␍\n');
}
