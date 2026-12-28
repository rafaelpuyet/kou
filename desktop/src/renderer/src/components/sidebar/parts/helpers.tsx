import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { messageText, useChatStore } from "../../../store/chat";
import type { DeletedSession, Session } from "../../../api/models";
import type { Translate } from "../../screens/helpers";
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

/** What the open chat holds, or what the server last told when that is newer or the chat is not loaded. */
export function lastMessageOf(key: string, session: Session): Session["lastMessage"] {
  const listed = session.lastMessage;
  const items = useChatStore.getState().chats[key]?.items ?? [];
  let index = items.length - 1;
  while (index >= 0 && items[index]?.kind !== "user" && items[index]?.kind !== "assistant") index -= 1;
  const item = items[index];
  if (item?.kind !== "user" && item?.kind !== "assistant") return listed;
  if (listed && listed.at > item.at) return listed;
  const file = item.attachments[0];
  return { text: messageText(item), at: item.at, ...(file ? { mime: file.mime, name: file.name } : {}) };
}

export function previewOf(message: Session["lastMessage"], t: Translate): string {
  if (!message) return "";
  if (message.text.trim() || !message.mime) return message.text.trim();
  if (message.mime.startsWith("audio/")) return t("chat.voiceNote");
  return message.mime.startsWith("image/") ? t("chat.attachImage") : message.name || t("chat.attachmentFile");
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
