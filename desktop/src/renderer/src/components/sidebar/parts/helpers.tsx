import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { messageText, useChatStore } from "../../../store/chat";
import type { DeletedSession, Session } from "../../../api/models";
import type { InstanceRecord } from "../../../../../shared/types";

export interface ContextMenuState {
  instanceId: string;
  x: number;
  y: number;
}

export interface SessionMenuState {
  instanceId: string;
  sessionId: string;
  x: number;
  y: number;
}

export type SessionDialog =
  | { kind: "create"; instanceId: string }
  | { kind: "rename"; instanceId: string; session: Session }
  | { kind: "delete"; instanceId: string; session: Session }
  | { kind: "purge"; instanceId: string; session: DeletedSession }
  | { kind: "instance"; instance: InstanceRecord };

export function lastMessageOf(key: string | undefined): { text: string; at: number } | null {
  if (!key) return null;
  const chat = useChatStore.getState().chats[key];
  if (!chat) return null;
  for (let index = chat.items.length - 1; index >= 0; index -= 1) {
    const item = chat.items[index];
    if (!item) continue;
    if (item.kind === "user" || item.kind === "assistant") {
      return { text: messageText(item), at: item.at };
    }
  }
  return null;
}

export const MessagePreview = memo(function MessagePreview({ text }: { text: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      allowedElements={[]}
      unwrapDisallowed
    >
      {text}
    </ReactMarkdown>
  );
});
