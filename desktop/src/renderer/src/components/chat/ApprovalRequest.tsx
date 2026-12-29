import type { PushEvent } from "../../api/models";
import { type MessageKey, useI18n } from "../../i18n";
import { toolDisplayName } from "../../lib/tools";
import { Icon } from "../Icon";

const RECIPIENTS: Record<string, MessageKey> = {
  to: "approval.to",
  recipient: "approval.to",
  recipients: "approval.to",
  cc: "approval.cc",
  bcc: "approval.bcc",
};
const CONTENT: Record<string, MessageKey> = {
  subject: "approval.subject",
  message: "approval.message",
  body: "approval.message",
  text: "approval.message",
  content: "approval.message",
  attachments: "approval.attachments",
};
const LABELS = { ...RECIPIENTS, ...CONTENT };
const ORDER = Object.keys(LABELS);

const place = (key: string) => (ORDER.includes(key) ? ORDER.indexOf(key) : ORDER.length);
const plain = (value: unknown): string =>
  Array.isArray(value) ? value.map(plain).join(", ") : typeof value === "string" ? value : JSON.stringify(value);

/** The arguments as named lines when they say who receives what; null keeps them as they came. */
function requestLines(json: string): Array<[string, string]> | null {
  try {
    const args: unknown = JSON.parse(json);
    if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
    const entries = Object.entries(args).sort(([a], [b]) => place(a) - place(b));
    const has = (keys: object) => entries.some(([key, value]) => Object.hasOwn(keys, key) && plain(value).trim() !== "");
    if (!has(RECIPIENTS) || !has(CONTENT)) return null;
    return entries.map(([key, value]) => [key, plain(value)]);
  } catch {
    return null;
  }
}

/** The call as it came, one argument per line; null when it is not whole. */
function asLines(json: string): string | null {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return null;
  }
}

/** What the call carries: who it goes to apart from what it says, and always every argument. */
export function ApprovalRequest({ event }: { event: PushEvent }) {
  const { t } = useI18n();
  // A server without `details` cuts `preview` with an ellipsis.
  const cut = event.detailsShortened || (!event.details && event.preview.endsWith("…"));
  const notice = cut ? (
    <p className="approval-cut">
      <Icon name="alert" size={15} />
      {t(event.recipientsShortened ? "approval.recipientsShortened" : "approval.shortened")}
    </p>
  ) : null;
  const tool = event.tool ? toolDisplayName(event.tool, t) : "";
  const lines = requestLines(event.details || event.preview);
  if (lines) {
    return (
      <>
        <dl className="approval-request">
          {lines.map(([key, value]) => (
            <div key={key}>
              <dt>{Object.hasOwn(LABELS, key) ? t(LABELS[key as keyof typeof LABELS] as MessageKey) : key.replaceAll("_", " ")}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {notice}
      </>
    );
  }
  const said = event.details || event.preview || event.reasonCode ? event.details || event.preview : event.reason !== event.text ? event.reason : "";
  const raw = asLines(said);
  const detail = raw ? "" : [tool, said].filter(Boolean).join(" · ");
  return (
    <>
      {raw && <pre className="approval-raw">{raw}</pre>}
      {detail && <div className="approval-detail">{detail}</div>}
      {notice}
    </>
  );
}
