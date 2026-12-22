import type { HistoryPage } from "../../api/models";
import { create } from "zustand";
import { historyItem, sortItems } from "./history";
import { emptyChat } from "./types";
import type { ApprovalItem, InstanceChat, TimelineItem, UserMessageItem } from "./types";

export function chatFromHistoryPage(
  page: HistoryPage,
  previous: InstanceChat,
  options: { keepLive?: boolean } = {},
): InstanceChat {
  const items: TimelineItem[] = [];
  for (const message of page.messages) {
    const item = historyItem(message);
    if (item) items.push(item);
  }
  if (options.keepLive) {
    const keys = new Set(items.map((item) => item.key));
    for (const item of previous.items) {
      if (!item.key.startsWith("local-") && !keys.has(item.key)) items.push(item);
    }
  }
  const pendingLocal = previous.items.filter(
    (item): item is UserMessageItem =>
      item.kind === "user" && item.key.startsWith("local-") && item.state !== "failed",
  );
  const approvals: ApprovalItem[] = page.approvals.map((event) => ({
    key: event.requestId,
    requestId: event.requestId,
    event,
  }));
  return {
    ...previous,
    epoch: page.epoch,
    cursor: page.cursor,
    before: page.before,
    items: sortItems([...items, ...pendingLocal]),
    approvals,
    subagents: page.subagents?.items ?? previous.subagents,
    status: "ready",
    error: null,
  };
}

export function prependHistoryPage(chat: InstanceChat, page: HistoryPage): InstanceChat {
  const existingKeys = new Set(chat.items.map((item) => item.key));
  const older: TimelineItem[] = [];
  for (const message of page.messages) {
    const item = historyItem(message);
    if (item && !existingKeys.has(item.key)) older.push(item);
  }
  return {
    ...chat,
    before: page.before,
    items: sortItems([...older, ...chat.items]),
    loadingEarlier: false,
  };
}
interface ChatStoreState {
  chats: Record<string, InstanceChat>;
  getChat: (instanceId: string) => InstanceChat;
  updateChat: (instanceId: string, updater: (chat: InstanceChat) => InstanceChat) => void;
  resetChat: (instanceId: string) => void;
  removeChat: (instanceId: string) => void;
}

export const useChatStore = create<ChatStoreState>((set, get) => ({
  chats: {},
  getChat(instanceId) {
    return get().chats[instanceId] ?? emptyChat();
  },
  updateChat(instanceId, updater) {
    set((state) => {
      const current = state.chats[instanceId] ?? emptyChat();
      return { chats: { ...state.chats, [instanceId]: updater(current) } };
    });
  },
  resetChat(instanceId) {
    set((state) => ({ chats: { ...state.chats, [instanceId]: emptyChat() } }));
  },
  removeChat(instanceId) {
    set((state) => {
      const chats = { ...state.chats };
      delete chats[instanceId];
      return { chats };
    });
  },
}));
