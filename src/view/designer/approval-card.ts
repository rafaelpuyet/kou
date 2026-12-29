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
/** What the person decides on: a card that leaves one of these out is discarded. */
const DECISIVE = /^(?:to|cc|bcc|recipients?|attendees|channel|chat|phone|command|cmd|code|script|sql|query|url|uri|path|paths|files?|file_path|filepath|destination|target|amount|total|price)$/i;
const LABEL_CHARS = 90;
/** A longer text shows its beginning and folds the rest. */
const FOLD_CHARS = 700;
const FOLD_AT = 420;

type Leaf = { path: string; value: string; decisive: boolean };

function leaves(value: unknown, path = "", decisive = false): Leaf[] {
  if (value === null || value === undefined || value === "") return [];
  if (typeof value !== "object") return [{ path, value: String(value), decisive }];
  return Object.entries(value).flatMap(([key, item]) =>
    leaves(item, path === "" ? key : `${path}.${key}`, decisive || DECISIVE.test(key)));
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
  const byPath = new Map(data.map((leaf) => [leaf.path, leaf.value]));
  const root = /^<div class="k"((?:\s+data-[a-z]+="[^"<>]*")+)\s*>/i.exec(source);
  if (root === null || !source.endsWith("</div>")) return null;
  const texts = attributes(root[1] ?? "");
  const label = (name: string): string => plain(texts.get(name) ?? "");
  const [go, ok, no, more, all] = [label("data-go"), label("data-ok"), label("data-no"), label("data-more"), label("data-all")];
  if ([go, ok, no].some((text) => text === "" || text.length > LABEL_CHARS || text.includes("{{"))) return null;

  // A path may name one value or a whole list.
  const valueAt = (path: string): string | undefined => {
    const exact = byPath.get(path);
    if (exact !== undefined) return exact;
    const inside = data.filter((leaf) => leaf.path.startsWith(`${path}.`)).map((leaf) => leaf.value);
    return inside.length > 0 ? inside.join(", ") : undefined;
  };
  let sound = true;
  const open: string[] = [];
  const images = new Set(data.map((leaf) => leaf.value).filter((value) => /^https:\/\//i.test(value)));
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
      const src = (given.get("src") ?? "").replace(/^\{\{\s*([^{}]+?)\s*\}\}$/, (_all, path: string) => valueAt(path) ?? "").replace(/&amp;/g, "&");
      if (!images.has(src)) return "";
      kept.push(["src", escapeHtml(src)]);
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
  let folds = 0;
  // Only text takes values: inside a tag a placeholder has no meaning left.
  const filled = markup.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      folds += part.startsWith("<details") ? 1 : part === "</details>" ? -1 : 0;
      return part;
    }
    return part.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_all, path: string) => {
    const value = valueAt(path);
    if (value === undefined) sound = false;
    // What decides is never folded by code.
      return text(value ?? "", folds > 0 || path.split(".").some((key) => DECISIVE.test(key)));
    });
  }).join("");
  if (!sound) return null;

  // The fold splits a text in two; its words stay in order.
  const shown = plain(filled.replace(/<details><summary>[^<]*<\/summary>/g, " "));
  const hidden = data.filter((leaf) => !shown.includes(leaf.value.replace(/\s+/g, " ").trim()) && !filled.includes(`src="${escapeHtml(leaf.value)}"`));
  if (hidden.some((leaf) => leaf.decisive)) return null;
  const rest = hidden.length === 0 ? "" :
    `<details><summary>${escapeHtml(more || "…")}</summary><div class="rows">${hidden.map(({ path, value }) =>
      `<div><small>${escapeHtml(path.replace(/[._]/g, " "))}</small>${escapeHtml(value)}</div>`).join("")}</div></details>`;
  return { html: `<style>${APPROVAL_KIT_CSS}</style><div class="k">${filled}${rest}</div>`, go, ok, no };
}
