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
  const arrivedLater = (id: number) => page.epoch === previous.epoch && id > page.cursor;
  const keys = new Set(items.map((item) => item.key));
  for (const item of previous.items) {
    if (item.key.startsWith("local-") || keys.has(item.key)) continue;
    if (options.keepLive || arrivedLater(item.id)) items.push(item);
  }
  const received = new Set(items.map((item) => (item.kind === "user" ? item.uploadId : undefined)));
  const pendingLocal = previous.items.filter(
    (item): item is UserMessageItem =>
      item.kind === "user" && item.key.startsWith("local-") && !received.has(item.uploadId),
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
    approvals: [...approvals, ...previous.approvals.filter((item) => arrivedLater(item.event.id))],
    subagents: page.subagents?.items ?? previous.subagents,
    liveCall: page.call,
    liveCallFrom: page.call === previous.liveCall ? previous.liveCallFrom : 0,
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
