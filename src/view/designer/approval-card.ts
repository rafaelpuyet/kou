import { APPROVAL_KIT_CSS } from "./kit.js";

export interface ApprovalDesign {
  html: string;
  /** The accept button. */
  go: string;
  /** What stays in the chat once it is answered. */
  ok: string;
  no: string;
}

const TAGS = new Set("div span p h4 h5 b em small i ul li img br details summary".split(" "));
const TAG = /<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*\/?>/gi;
const ATTRIBUTE = /([a-z-]+)(?:="([^"<>]*)")?/gi;
/** What the person decides on: a card that does not put one of these in plain sight is discarded. */
const DECISIVE = new Set(("to cc bcc recipient recipients attendee attendees guest guests member members email emails channel chat phone " +
  "command commands cmd code script sql query url urls uri link links host domain path paths file files filename filepath folder dir directory cwd " +
  "destination target amount total price cost").split(" "));
/** Left out by the design, these are folded; anything else is shown. */
const TECHNICAL = new Set("id ids uuid format lang language locale timezone tz version encoding".split(" "));
const DATE = /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
/** A shorter list has no reason to be folded. */
const LIST_TO_FOLD = 4;
const LABEL_CHARS = 90;
/** A longer text shows its beginning and folds the rest. */
const FOLD_CHARS = 700;
const FOLD_AT = 420;

type Leaf = { path: string; value: string; decisive: boolean; technical: boolean };

const words = (key: string): string[] => key.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);

function leaves(value: unknown, path = "", decisive = false, key = ""): Leaf[] {
  if (value === null || value === undefined || value === "") return [];
  if (typeof value !== "object") {
    const technical = (typeof value === "string" && DATE.test(value)) || TECHNICAL.has(words(key).at(-1) ?? "");
    return [{ path, value: String(value), decisive, technical }];
  }
  return Object.entries(value).flatMap(([name, item]) =>
    leaves(item, path === "" ? name : `${path}.${name}`, decisive || words(name).some((word) => DECISIVE.has(word)), /^\d+$/.test(name) ? key : name));
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " ", "&amp;": "&" };
const plain = (html: string): string =>
  html.replace(TAG, " ").replace(/&(?:lt|gt|quot|#39|nbsp|amp);/g, (entity) => ENTITIES[entity] ?? entity).replace(/\s+/g, " ").trim();

const attributes = (source: string): Map<string, string> =>
  new Map([...source.matchAll(ATTRIBUTE)].map((match) => [(match[1] ?? "").toLowerCase(), match[2] ?? ""]));

/**
 * Turns the designer's answer into a card that can only show: known tags, no style, no script and no address
 * that did not come in the call. Values are put in by code, so the design cannot alter what will run.
 * Null when it cannot be trusted to show what the person is deciding on.
 */
export function approvalDesign(answer: string, args: unknown): ApprovalDesign | null {
  const source = answer.trim().replace(/^```\w*\s*|\s*```$/g, "").trim();
  const data = leaves(args);
  const root = /^<div class="k"((?:\s+data-[a-z]+="[^"<>]*")+)\s*>/i.exec(source);
  if (root === null || !source.endsWith("</div>")) return null;
  const texts = attributes(root[1] ?? "");
  const label = (name: string): string => plain(texts.get(name) ?? "");
  const [go, ok, no, more, all] = [label("data-go"), label("data-ok"), label("data-no"), label("data-more"), label("data-all")];
  if ([go, ok, no].some((text) => text === "" || text.length > LABEL_CHARS || text.includes("{{"))) return null;

  /** A path may name one value or a whole list. */
  const named = (path: string): Leaf[] => {
    const exact = data.filter((leaf) => leaf.path === path);
    return exact.length > 0 ? exact : data.filter((leaf) => leaf.path.startsWith(`${path}.`));
  };
  const placed = new Set<Leaf>();
  /** Used as a picture, which does not show the address itself. */
  const pictured = new Set<Leaf>();
  const valueAt = (path: string): string => named(path).map((leaf) => { placed.add(leaf); return leaf.value; }).join(", ");
  let sound = true;
  const open: string[] = [];
  const images = new Set(data.map((leaf) => leaf.value).filter((value) => /^https:\/\//i.test(value) && URL.canParse(value)));
  const markup = source.slice(root[0].length, -"</div>".length).replace(TAG, (_tag, slash: string, name: string, rest: string) => {
    const tag = name.toLowerCase();
    if (!TAGS.has(tag)) sound = false;
    if (slash !== "") {
      if (open.pop() !== tag) sound = false;
      return `</${tag}>`;
    }
    if (tag !== "img" && tag !== "br") open.push(tag);
    const given = attributes(rest);
    const kept = [["class", given.get("class")], ["alt", given.get("alt")]];
    if (tag === "img") {
      const src = (given.get("src") ?? "").replace(/^\{\{\s*([^{}]+?)\s*\}\}$/, (_all, path: string) => named(path).map((leaf) => leaf.value).join(", ")).replace(/&amp;/g, "&");
      if (!images.has(src)) return "";
      for (const leaf of data) if (leaf.value === src) pictured.add(leaf);
      // Loading it already tells its server something: the person loads it, the card does not.
      kept.push(["data-src", escapeHtml(src)]);
    }
    return `<${tag}${kept.map(([key, value]) => (value ? ` ${key}="${value}"` : "")).join("")}>`;
  });
  if (!sound || open.length > 0 || markup.replace(TAG, "").includes("<")) return null;

  const text = (value: string, folded: boolean): string => {
    if (folded || value.length <= FOLD_CHARS) return escapeHtml(value);
    const cut = Math.max(value.lastIndexOf("\n", FOLD_AT), value.lastIndexOf(" ", FOLD_AT));
    if (cut <= 0) return escapeHtml(value);
    return `${escapeHtml(value.slice(0, cut))}<details><summary>${escapeHtml(all || "…")}</summary>${escapeHtml(value.slice(cut).trimStart())}</details>`;
  };
  let fold: string | undefined;
  // Only text takes values: inside a tag a placeholder has no meaning left.
  const filled = markup.split(/(<details[^>]*><summary>[^<]*<\/summary>|<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (part.startsWith("<details")) {
        if (fold !== undefined) sound = false;
        fold = plain(part);
      }
      else if (part === "</details>") fold = undefined;
      if (part.includes("{{")) sound = false;
      return part;
    }
    return part.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_all, path: string) => {
      const found = named(path);
      if (found.length === 0) sound = false;
      const decides = found.some((leaf) => leaf.decisive);
      // Folded, what decides needs a heading with how much there is inside.
      if (decides && fold !== undefined && (found.length < LIST_TO_FOLD || !new RegExp(`\\b${found.length}\\b`).test(fold))) sound = false;
      return text(valueAt(path), decides || fold !== undefined);
    });
  }).join("");
  if (!sound) return null;

  const hidden = data.filter((leaf) => !placed.has(leaf));
  if (hidden.some((leaf) => leaf.decisive && !pictured.has(leaf))) return null;
  const rows = (list: Leaf[]): string => list.length === 0 ? "" : `<div class="rows">${list.map(({ path, value }) =>
    `<div><small>${escapeHtml(path.replace(/[._]/g, " "))}</small>${escapeHtml(value)}</div>`).join("")}</div>`;
  const folded = hidden.filter((leaf) => leaf.technical && !pictured.has(leaf));
  const rest = rows(hidden.filter((leaf) => !folded.includes(leaf))) + (folded.length === 0 ? "" :
    `<details><summary>${escapeHtml(more || "…")}</summary>${rows(folded)}</details>`);
  return { html: `<style>${APPROVAL_KIT_CSS}</style><div class="k">${filled}${rest}</div>`, go, ok, no };
}
