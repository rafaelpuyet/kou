import type { Element } from "hast";
import type { Root } from "mdast";
import { isValidElement, memo, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { Icon } from "../components/Icon";
import { useI18n, type MessageKey } from "../i18n";
import { copyText, openExternal } from "./media";

type CalloutKind = "note" | "tip" | "warn";

const ALERT_PATTERN = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+|\n|$)/i;
const ALERT_KINDS: Record<string, CalloutKind> = {
  NOTE: "note",
  IMPORTANT: "note",
  TIP: "tip",
  WARNING: "warn",
  CAUTION: "warn",
};
const CALLOUTS: Record<CalloutKind, { className: string; label: MessageKey }> = {
  note: { className: "md-callout-note", label: "chat.calloutNote" },
  tip: { className: "md-callout-tip", label: "chat.calloutTip" },
  warn: { className: "md-callout-warn", label: "chat.calloutWarning" },
};

const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    blockquote: [...(defaultSchema.attributes?.blockquote ?? []), "data-callout"],
  },
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), "data"],
  },
};

/** Turns legacy inline or line-start bullets into markdown list items, leaving fenced code untouched. */
export function normalizeMarkdown(text: string): string {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      return line
        .replace(/^([ \t]*)[•·][ \t]+/, "$1- ")
        .replace(/([.!?:;])[ \t]+[•·][ \t]+/g, "$1\n- ");
    })
    .join("\n");
}

function remarkCallouts() {
  return (tree: Root) => {
    const visit = (node: Root | Root["children"][number]) => {
      if (node.type === "blockquote") {
        const first = node.children[0];
        if (first?.type === "paragraph") {
          const text = first.children[0];
          if (text?.type === "text") {
            const match = ALERT_PATTERN.exec(text.value);
            const kind = match ? ALERT_KINDS[match[1]!.toUpperCase()] : undefined;
            if (match && kind) {
              text.value = text.value.slice(match[0].length);
              if (!text.value && first.children.length === 1) node.children.shift();
              node.data = { ...node.data, hProperties: { "data-callout": kind } };
            }
          }
        }
      }
      if ("children" in node) {
        for (const child of node.children) visit(child);
      }
    };
    visit(tree);
  };
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return "";
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const code = isValidElement<{ className?: string; children?: ReactNode }>(children)
    ? children
    : null;
  const language = /(?:^|\s)language-([\w+-]+)/.exec(code?.props.className ?? "")?.[1] ?? "";
  const raw = textOf(code?.props.children ?? "").replace(/\n$/, "");

  function copy() {
    void copyText(raw);
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1400);
  }

  return (
    <div className="md-code">
      <div className="md-code-head">
        {language && <span>{language}</span>}
        <button
          type="button"
          className={`md-code-copy${copied ? " is-copied" : ""}`}
          onClick={copy}
        >
          <Icon name={copied ? "check" : "copy"} size={12} />
          <span>{copied ? t("common.copied") : t("common.copy")}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function Callout({ kind, children }: { kind: string; children?: ReactNode }) {
  const { t } = useI18n();
  const callout = CALLOUTS[kind as CalloutKind] ?? CALLOUTS.note;
  return (
    <aside className={`md-callout ${callout.className}`}>
      <div className="md-callout-label">{t(callout.label)}</div>
      {children}
    </aside>
  );
}

function Blockquote({ node, children }: { node?: Element; children?: ReactNode }) {
  const kind = node?.properties?.["data-callout"];
  if (typeof kind === "string") return <Callout kind={kind}>{children}</Callout>;
  return <blockquote>{children}</blockquote>;
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  return (
    <a
      href={href}
      onClick={(event: MouseEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        if (href && /^https?:\/\//i.test(href)) void openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

/** Addresses the person opened, so scrolling a virtualized chat does not hide them again. */
const openedImages = new Set<string>();

function MarkdownImage({ src = "", alt = "" }: { src?: string; alt?: string }) {
  const { t } = useI18n();
  const [, setOpened] = useState(0);
  if (/^data:image\//i.test(src) || openedImages.has(src)) return <img src={src} alt={alt} />;
  const label = alt || t("chat.image");
  if (!/^https?:/i.test(src) || !URL.canParse(src)) {
    return <span className="markdown-image-blocked">{label}</span>;
  }
  const { host } = new URL(src);
  return (
    <button
      type="button"
      className="markdown-image-remote"
      aria-label={t("chat.loadImage", { image: label, host })}
      title={t("chat.loadImage", { image: label, host })}
      onClick={(event) => {
        // The image can be inside a link, which must not open as well.
        event.preventDefault();
        event.stopPropagation();
        openedImages.add(src);
        setOpened((count) => count + 1);
      }}
    >
      <Icon name="image" size={16} />
      <span>{label}</span>
      <span className="markdown-image-host">{host}</span>
    </button>
  );
}

const urlTransform = (url: string, key: string) =>
  key === "src" && /^data:image\//i.test(url) ? url : defaultUrlTransform(url);

const markdownComponents: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  pre: CodeBlock,
  table: ({ node: _node, ...props }) => (
    <div className="md-table">
      <table {...props} />
    </div>
  ),
  blockquote: Blockquote,
};

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCallouts]}
        rehypePlugins={[[rehypeSanitize, sanitizeSchema]]}
        components={markdownComponents}
        urlTransform={urlTransform}
      >
        {normalizeMarkdown(text)}
      </ReactMarkdown>
    </div>
  );
});
