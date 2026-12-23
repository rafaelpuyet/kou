import { useState } from "react";
import { useI18n } from "../../i18n";
import { formatClock } from "../../lib/format";
import { errorTitleKeyOf } from "../../lib/serverText";
import { useAppStore } from "../../store/app";
import type { AssistantMessageItem, ErrorItem } from "../../store/chat";
import { Icon } from "../Icon";
import { errorTitleKey } from "./helpers";

/** Every failure of a run in one quiet line; opened, it tells them one by one. */
export function FailureGroup({ items }: { items: (AssistantMessageItem | ErrorItem)[] }) {
  const { t, locale } = useI18n();
  const openSettings = useAppStore((state) => state.openSettings);
  const [open, setOpen] = useState(false);
  const last = items.at(-1);
  if (!last) return null;
  const textOf = (item: AssistantMessageItem | ErrorItem) =>
    item.kind === "error" ? t(errorTitleKey(item.error)) : item.text;
  const jobs = [...new Set(items.flatMap((item) => (item.kind === "assistant" && item.failure?.job ? [item.failure.job] : [])))];
  const [job] = jobs;
  const reasonCode = items.flatMap((item) => (item.kind === "assistant" && item.failure?.reason ? [item.failure.reason] : [])).at(-1);
  const label =
    job === undefined
      ? textOf(last)
      : jobs.length === 1
        ? t("chat.failedRoutine", { job, reason: t(reasonCode ? errorTitleKeyOf(reasonCode) : "chat.noModelReply") })
        : t("chat.failedRoutines", { count: jobs.length });
  return (
    <div className="tool-group failure-group">
      <button
        type="button"
        className="tool-group-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="alert" size={15} />
        <span className="tool-group-label">{label}</span>
        <time>{formatClock(last.at, locale)}</time>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={13} />
      </button>
      {open && (
        <div className="tool-group-list">
          {items.map((item) => (
            <div key={item.key} className="failure-entry">
              <time>{formatClock(item.at, locale)}</time>
              <span>{textOf(item)}</span>
            </div>
          ))}
          <button type="button" className="error-action" onClick={() => openSettings("agent")}>
            <Icon name="sliders" size={14} />
            <span>{t("chat.errorChangeModel")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
