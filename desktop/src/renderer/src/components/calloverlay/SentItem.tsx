import type { TimelineItem } from "../../store/chat";
import type { OpenImageHandler } from "../chat/MediaAttachment";
import { TimelineItemView } from "../chat/TimelineItemView";

/** Something sent during a call, as the chat shows it. */
export function SentItem({
  item,
  instanceId,
  sessionId,
  onOpenImage,
}: {
  item: TimelineItem;
  instanceId: string;
  sessionId: string;
  onOpenImage: OpenImageHandler;
}) {
  return (
    <TimelineItemView
      // The voice says the text of a message: here only its files are missing.
      item={item.kind === "assistant" && item.attachments.length > 0 ? { ...item, text: "" } : item}
      activeId={instanceId}
      sessionId={sessionId}
      side={item.kind === "assistant" ? "other" : null}
      searchQuery=""
      onOpenImage={onOpenImage}
    />
  );
}
