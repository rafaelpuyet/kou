/** Opens a widget that brings its own background and corners: clients draw no card around it. */
export const OWN_CARD = "<!--own-card-->";

export interface ViewInput {
  title: string;
  code: string;
}

/** Returns the reason for rejection, or undefined when the widget can be shown. */
export function validateView(input: ViewInput): string | undefined {
  if (input.title.trim() === "") return "title is empty";
  const code = input.code.trim();
  if (code === "") return "code is empty";
  if (code.length > 200_000) return `code exceeds 200000 characters (${code.length})`;
  if (/file:\/\//i.test(code)) return "local file references are not available in widgets";
  return undefined;
}

export function viewFormat(code: string): "html" | "svg" {
  return code.trimStart().startsWith("<svg") ? "svg" : "html";
}
