import { useState } from "react";
import { useI18n, type MessageKey } from "../../i18n";
import { toolDisplayName } from "../../lib/tools";
import type {
  TimelineItem,
  ToolItem,
  AssistantMessageItem,
  UserMessageItem,
} from "../../store/chat";
import { Icon, type IconName } from "../Icon";
import { CallBlock } from "./CallBlock";
import { ErrorCard } from "./ErrorCard";
import { HandoffCard } from "./HandoffCard";
import { HighlightedText } from "./HighlightedText";
import { MessageBubble } from "./MessageBubble";
import type { OpenImageHandler } from "./MediaAttachment";
import { QuestionCard } from "./QuestionCard";
import { ViewCard } from "./ViewCard";

const TOOL_ICONS: Record<string, IconName> = {
  read: "file",
  write: "edit",
  edit: "edit",
  bash: "terminal",
  web_fetch: "globe",
  web_search: "search",
  search_files: "search",
  search_history: "search",
  vision_analyze: "image",
  clarify: "chat",
  routine: "clock",
  transcribe: "mic",
  process_manage: "cpu",
  browser: "globe",
  skill: "layers",
  delegate_task: "branch",
  todo: "task",
  send_message: "reply",
  widget: "widget",
};

const TOOL_LABELS: Record<string, MessageKey> = {
  read: "chat.tool.read",
  write: "chat.tool.write",
  edit: "chat.tool.edit",
  bash: "chat.tool.bash",
  web_fetch: "chat.tool.webFetch",
  web_search: "chat.tool.webSearch",
  search_files: "chat.tool.searchFiles",
  search_history: "chat.tool.searchHistory",
  vision_analyze: "chat.tool.visionAnalyze",
  clarify: "chat.tool.clarify",
  routine: "chat.tool.routine",
  transcribe: "chat.tool.transcribe",
  process_manage: "chat.tool.processManage",
  browser: "chat.tool.browser",
  skill: "chat.tool.skill",
  delegate_task: "chat.tool.delegateTask",
  todo: "chat.tool.todo",
  send_message: "chat.tool.sendMessage",
  widget: "chat.tool.widget",
};

const OUTCOME_LABELS: Record<NonNullable<ToolItem["outcome"]>, MessageKey> = {
  "task-created": "chat.taskCreated",
  "task-closed": "chat.taskClosed",
  "routine-created": "chat.routineCreated",
  "routine-edited": "chat.routineEdited",
  "routine-paused": "chat.routinePaused",
  "routine-resumed": "chat.routineResumed",
  "routine-deleted": "chat.routineDeleted",
};

export function ToolRow({ item, nested = false }: { item: ToolItem; nested?: boolean }) {
  const { t } = useI18n();
  if (item.outcome) {
    return (
      <div className="chat-outcome">
        <Icon name={item.outcome.startsWith("routine-") ? "clock" : "task"} size={15} />
        <span>{t(OUTCOME_LABELS[item.outcome], { title: item.detail })}</span>
      </div>
    );
  }
  const tool = item.tool || item.detail;
  if (!tool) return null;
  const labelKey = TOOL_LABELS[tool];
  const label = labelKey ? t(labelKey) : tool;
  const detail = item.detail && item.detail !== tool ? item.detail : "";
  const name = toolDisplayName(tool, t);
  const title = detail ? `${name} · ${detail}` : name;
  return (
    <div className={`tool-row${nested ? " is-nested" : ""}`} title={title}>
      <span className="tool-icon" aria-hidden="true">
        <Icon name={TOOL_ICONS[tool] ?? "terminal"} size={13} />
      </span>
      <span className="tool-label">{label}</span>
      {detail && <span className="tool-detail">{detail}</span>}
      <span className="tool-check" aria-hidden="true">
        <Icon name="check" size={11} />
      </span>
    </div>
  );
}

/** Consecutive tool calls collapse into one loose row that expands inline without boxes. */
export function ToolGroup({ items }: { items: ToolItem[] }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const count = items.length;
  const label = count === 1 ? t("chat.stepOne") : t("chat.steps", { count });
  return (
    <div className={`tool-group${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="tool-group-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name={open ? "chevronDown" : "chevronRight"} size={13} />
        <span className="tool-group-label">{label}</span>
      </button>
      {open && (
        <div className="tool-group-list">
          {items.map((item) => (
            <ToolRow key={item.key} item={item} nested />
          ))}
        </div>
      )}
    </div>
  );
}

function NoticeLine({ item, searchQuery }: { item: AssistantMessageItem; searchQuery: string }) {
  return (
    <div className="chat-notice">
      <HighlightedText text={item.text} query={searchQuery} />
    </div>
  );
}

interface TimelineItemViewProps {
  item: TimelineItem;
  activeId: string;
  sessionId: string;
  side: "own" | "other" | null;
  searchQuery: string;
  onOpenImage: OpenImageHandler;
  quoted?: { key: string; author: "user" | "other"; preview: string } | null;
  replyMissing?: boolean;
  onReply?: (item: UserMessageItem | AssistantMessageItem) => void;
  onJumpTo?: (key: string) => void;
}

export function TimelineItemView({
  item,
  activeId,
  sessionId,
  side,
  searchQuery,
  onOpenImage,
  quoted = null,
  replyMissing = false,
  onReply,
  onJumpTo,
}: TimelineItemViewProps) {
  const replyAction =
    onReply && item.kind === "user" && item.id > 0
      ? () => onReply(item)
      : onReply && item.kind === "assistant" && item.id > 0 && !item.notice
        ? () => onReply(item)
        : undefined;
  switch (item.kind) {
    case "user":
      return (
        <MessageBubble
          item={item}
          activeId={activeId}
          sessionId={sessionId}
          side="own"
          searchQuery={searchQuery}
          onOpenImage={onOpenImage}
          quoted={quoted}
          replyMissing={replyMissing}
          onReply={replyAction}
          onJumpTo={onJumpTo}
        />
      );
    case "assistant":
      if (item.notice) return <NoticeLine item={item} searchQuery={searchQuery} />;
      return (
        <MessageBubble
          item={item}
          activeId={activeId}
          sessionId={sessionId}
          side={side ?? "other"}
          searchQuery={searchQuery}
          onOpenImage={onOpenImage}
          quoted={quoted}
          replyMissing={replyMissing}
          onReply={replyAction}
          onJumpTo={onJumpTo}
        />
      );
    case "tool":
      return <ToolRow item={item} />;
    case "error":
      return <ErrorCard item={item} activeId={activeId} sessionId={sessionId} />;
    case "question":
      return <QuestionCard item={item} activeId={activeId} sessionId={sessionId} />;
    case "view":
      return <ViewCard item={item} activeId={activeId} sessionId={sessionId} />;
    case "call":
      return <CallBlock item={item} activeId={activeId} onJumpTo={onJumpTo} />;
    case "handoff":
      return <HandoffCard item={item} activeId={activeId} sessionId={sessionId} />;
    default:
      return null;
  }
}
