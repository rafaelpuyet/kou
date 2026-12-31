import { forwardRef } from "react";
import { formatClock, formatDayLabel } from "../../../lib/format";
import { eventKey, type AssistantMessageItem, type UserMessageItem } from "../../../store/chat";
import { Icon } from "../../Icon";
import { SessionSeal } from "../../SessionEmblem";
import { ApprovalCard } from "../ApprovalCard";
import { FailureGroup } from "../FailureGroup";
import { bubbleSide, isSelectableItem, matchesQuery, replyPreview, searchableText, waitsForCall } from "../helpers";
import { TimelineItemView, ToolGroup } from "../TimelineItemView";
import type { ChatTimelineHandle, ChatTimelineProps } from "./types";
import { useChatTimeline } from "./useChatTimeline";

export const ChatTimeline = forwardRef<ChatTimelineHandle, ChatTimelineProps>(function ChatTimeline(
  props,
  ref,
) {
  const {
    activeId,
    sessionId,
    chat,
    sessionName,
    searchQuery,
    activeMatchKey,
    selectMode,
    selectedKeys,
    onToggleSelect,
    onSelectItem,
    onOpenImage,
    onReply,
  } = props;
  const {
    t,
    locale,
    emblem,
    scrollRef,
    away,
    showNew,
    highlightKey,
    leavingKey,
    jumpTo,
    beginLoadEarlier,
    handleScroll,
    rows,
    itemByKey,
    isEmpty,
    waitingForPerson,
    loadingEmpty,
    hasQuery,
    banner,
    scrollToBottom,
  } = useChatTimeline(props, ref);
  const subagentLabel =
    chat.subagents.length === 0
      ? null
      : chat.subagents.length === 1
        ? t("chat.subagentActive")
        : t("chat.subagentsActive", { count: chat.subagents.length });
  const subagentNames = chat.subagents.map((item) => item.name).join(", ");
  const showWorking = (chat.working && !waitingForPerson) || chat.subagents.length > 0;
  const workingLabel = subagentLabel ?? chat.activity ?? t("chat.thinking");

  return (
    <>
      {!loadingEmpty && banner}
      <div
        className={`chat-timeline${isEmpty ? " is-empty" : ""}`}
        ref={scrollRef}
        onScroll={handleScroll}
      >
        {loadingEmpty ? (
          <div className="chat-loading">
            <span className="spinner" />
            <span role="status">{t(chat.status === "offline" ? "chat.unreachable" : "chat.connecting")}</span>
          </div>
        ) : (
          <div className={`chat-reading${isEmpty ? " is-empty" : ""}`}>
            {isEmpty ? (
              <div className="chat-empty">
                <div className="shell-avatar">
                  <SessionSeal mark={emblem} size={170} />
                </div>
                <h1 className="shell-title">{sessionName ? t("chat.emptySession", { name: sessionName }) : t("chat.emptyTitle")}</h1>
                <p className="shell-subtitle">{t("chat.emptySubtitle")}</p>
              </div>
            ) : (
              <>
                {chat.before !== null && (
                  <div className="chat-earlier">
                    {chat.loadingEarlier ? (
                      <span className="spinner" />
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={beginLoadEarlier}
                      >
                        {t("chat.loadEarlier")}
                      </button>
                    )}
                  </div>
                )}
                {rows.map((row) => {
                  if (row.type === "day" || row.type === "new") {
                    const day = row.at > 0 ? formatDayLabel(row.at, locale, { today: t("chat.today"), yesterday: t("chat.yesterday") }) : "";
                    return row.type === "day" ? (
                      <div key={row.key} className="chat-day">{day}</div>
                    ) : (
                      <div key={row.key} className="chat-new">
                        <span><b>{t("chat.new")}</b>{" "}{[day, formatClock(row.at, locale)].filter(Boolean).join(" ")}</span>
                      </div>
                    );
                  }
                  if (row.type === "approval") {
                    return (
                      <div key={row.key} className="chat-item card-row">
                        <ApprovalCard approval={row.approval} activeId={activeId} sessionId={sessionId} />
                      </div>
                    );
                  }
                  if (row.type === "tools") {
                    return (
                      <div key={row.key} className="chat-item tool-item">
                        <ToolGroup items={row.tools} />
                      </div>
                    );
                  }
                  if (row.type === "failures") {
                    return (
                      <div key={row.key} className="chat-item tool-item">
                        <FailureGroup items={row.failures} />
                      </div>
                    );
                  }
                  const item = row.item;
                  const side = bubbleSide(item);
                  const waits = waitsForCall(chat, item);
                  const isNotice = item.kind === "assistant" && item.notice;
                  const isTool = item.kind === "tool";
                  const isCard =
                    item.kind === "error" ||
                    item.kind === "question" ||
                    item.kind === "view" ||
                    item.kind === "call" ||
                    item.kind === "handoff";
                  const selectable = isSelectableItem(item);
                  const selected = selectedKeys.has(item.key);
                  const hit = hasQuery && matchesQuery(searchableText(item), searchQuery);
                  const active = activeMatchKey === item.key;
                  const replyId =
                    item.kind === "user" ||
                    (item.kind === "assistant" && !item.notice)
                      ? (item.replyTo ?? null)
                      : null;
                  const original = replyId !== null ? itemByKey.get(eventKey(replyId)) : undefined;
                  const quoted =
                    original && (original.kind === "user" || original.kind === "assistant")
                      ? {
                          key: original.key,
                          author: original.kind === "user" ? ("user" as const) : ("other" as const),
                          preview: replyPreview(original),
                        }
                      : null;
                  const replyMissing = replyId !== null && !quoted;
                  const handleReply =
                    selectable && item.id > 0
                      ? (target: UserMessageItem | AssistantMessageItem) =>
                          onReply({
                            id: target.id,
                            author: target.kind === "user" ? "user" : "other",
                            preview: replyPreview(target),
                          })
                      : undefined;
                  const className = [
                    "chat-item",
                    side ? "bubble-row" : null,
                    side ?? null,
                    side && row.joinedTop ? "join-top" : null,
                    side && row.joinedBottom ? "join-bottom" : null,
                    isNotice ? "notice-row" : null,
                    isTool ? "tool-item" : null,
                    isCard ? "card-row" : null,
                    selectable && selectMode ? "is-selectable" : null,
                    selected ? "is-selected" : null,
                    hit ? "is-search-hit" : null,
                    active ? "is-search-active" : null,
                    highlightKey === item.key ? "is-jump-target" : null,
                    waits ? "is-waiting" : null,
                    leavingKey === item.key ? "is-leaving" : null,
                  ]
                    .filter(Boolean)
                    .join(" ");
                  return (
                    // biome-ignore lint/a11y/noStaticElementInteractions: double-clicking a message enters selection mode
                    <div
                      key={row.key}
                      className={className}
                      data-item-key={item.key}
                      inert={leavingKey === item.key}
                      onDoubleClick={
                        selectable && !selectMode
                          ? (event) => {
                              if ((event.target as HTMLElement).closest("button")) return;
                              event.preventDefault();
                              window.getSelection()?.removeAllRanges();
                              onSelectItem(item.key);
                            }
                          : undefined
                      }
                    >
                      {selectMode && selectable && (
                        <>
                          <span
                            className={`select-dot${selected ? " is-on" : ""}`}
                            aria-hidden="true"
                          >
                            {selected && <Icon name="check" size={13} />}
                          </span>
                          <button
                            type="button"
                            className="select-overlay"
                            aria-label={t("chat.menuSelect")}
                            aria-pressed={selected}
                            onClick={() => onToggleSelect(item.key)}
                          />
                        </>
                      )}
                      <TimelineItemView
                        item={item}
                        activeId={activeId}
                        sessionId={sessionId}
                        side={side}
                        searchQuery={hasQuery ? searchQuery : ""}
                        onOpenImage={onOpenImage}
                        quoted={quoted}
                        replyMissing={replyMissing}
                        onReply={handleReply}
                        onJumpTo={jumpTo}
                      />
                      {waits && !row.joinedBottom && <small className="call-waiting">{t("call.waiting")}</small>}
                    </div>
                  );
                })}
                {showWorking && (
                  <div className="chat-working" role="status" aria-live="polite">
                    <span className="thinking-dots" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="chat-working-label" title={subagentNames || undefined}>
                      {workingLabel}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {(showNew || away) && (
        <button
          type="button"
          className={showNew ? "new-messages-pill" : "new-messages-pill jump-end"}
          aria-label={showNew ? t("chat.newMessages") : t("chat.returnEnd")}
          onClick={() => scrollToBottom(true)}
        >
          <Icon name="arrowDown" size={15} />
          {showNew && <span>{t("chat.newMessages")}</span>}
        </button>
      )}
    </>
  );
});
