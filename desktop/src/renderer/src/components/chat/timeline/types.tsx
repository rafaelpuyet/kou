import type { AssistantMessageItem, ErrorItem, InstanceChat, ToolItem } from "../../../store/chat";
import type { ReplyTarget, TimelineItemRow, TimelineRow } from "../helpers";
import type { OpenImageHandler } from "../media/types";

export type RenderRow =
  | Exclude<TimelineRow, TimelineItemRow>
  | TimelineItemRow
  | { type: "tools"; key: string; tools: ToolItem[] }
  | { type: "failures"; key: string; failures: (AssistantMessageItem | ErrorItem)[] };

export interface ChatTimelineHandle {
  scrollToBottom: () => void;
}

export interface ChatTimelineProps {
  activeId: string;
  sessionId: string;
  chat: InstanceChat;
  searchQuery: string;
  activeMatchKey: string | null;
  selectMode: boolean;
  selectedKeys: Set<string>;
  onToggleSelect: (key: string) => void;
  onStartCall: () => void;
  onSelectItem: (key: string) => void;
  onOpenImage: OpenImageHandler;
  onReply: (target: ReplyTarget) => void;
}
