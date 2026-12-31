import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import type { TodoSummary } from "../api/models";
import { ChatHeader } from "../components/chat/ChatHeader";
import { ChatTimeline, type ChatTimelineHandle } from "../components/chat/ChatTimeline";
import { Composer } from "../components/chat/Composer";
import { ImageViewer } from "../components/chat/ImageViewer";
import { SearchBar } from "../components/chat/SearchBar";
import { SessionMenu } from "../components/chat/SessionMenu";
import { SelectionBar } from "../components/chat/SelectionBar";
import { TaskPicker } from "../components/chat/TaskPicker";
import { mimeForName, searchMatchKeys, type ReplyTarget } from "../components/chat/helpers";
import type { OpenImage } from "../components/chat/MediaAttachment";
import { useSealStyle } from "../components/calloverlay/CallFrame";
import { Icon } from "../components/Icon";
import { KouAvatar } from "../components/KouAvatar";
import { useI18n } from "../i18n";
import { pendingActionKinds } from "../lib/attention";
import { copyText } from "../lib/media";
import { ensureSessionLoaded } from "../session/manager";
import { useAppStore } from "../store/app";
import { useCallStore } from "../store/call";
import {
  chatKey,
  emptyChat,
  messageText,
  useChatStore,
  type OutboxUpload,
} from "../store/chat";
import { useSessionsStore } from "../store/sessions";

const EMPTY_CHAT = emptyChat();

function hasFiles(event: DragEvent<HTMLDivElement>): boolean {
  const types = event.dataTransfer?.types;
  return types ? Array.from(types).includes("Files") : false;
}

export function ChatScreen() {
  const { t } = useI18n();
  const activeId = useAppStore((state) => state.activeId);
  const instances = useAppStore((state) => state.instances);
  const setView = useAppStore((state) => state.setView);
  const toast = useAppStore((state) => state.toast);
  const sessions = useSessionsStore((state) => activeId ? state.byInstance[activeId] : undefined);
  const sessionId = sessions?.activeId;
  function openCall() {
    if (activeId && sessionId) useCallStore.getState().startOutgoing(activeId, sessionId);
  }

  const activeSession = sessions?.list.find((session) => session.id === sessionId);
  const sessionName = activeSession?.name;
  const activeKey = activeId && sessionId ? chatKey(activeId, sessionId) : "";
  const chat = useChatStore((state) => (activeKey ? (state.chats[activeKey] ?? EMPTY_CHAT) : EMPTY_CHAT));
  const instance = useMemo(
    () => instances.find((item) => item.id === activeId) ?? null,
    [instances, activeId],
  );

  useEffect(() => {
    if (!activeId || !sessionId) return;
    void ensureSessionLoaded(activeId, sessionId);
  }, [activeId, sessionId]);

  const searchOpen = useAppStore((state) => state.chatSearch);
  const setSearchOpen = (chatSearch: boolean) => useAppStore.setState({ chatSearch });
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [viewer, setViewer] = useState<OpenImage | null>(null);
  const view = useAppStore((state) => state.view);
  const [pendingUpload, setPendingUpload] = useState<OutboxUpload | null>(null);
  const [pendingTask, setPendingTask] = useState<TodoSummary | null>(null);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const timelineRef = useRef<ChatTimelineHandle | null>(null);
  const dragDepthRef = useRef(0);

  const shownKey = useRef(activeKey);
  useEffect(() => {
    if (shownKey.current === activeKey) return;
    shownKey.current = activeKey;
    setSearchOpen(false);
    setQuery("");
    setMatchIndex(0);
    setSelectMode(false);
    setSelectedKeys(new Set());
    setViewer(null);
    setPendingUpload(null);
    setPendingTask(null);
    setReplyTo(null);
    setDragOver(false);
    dragDepthRef.current = 0;
  }, [activeKey]);

  const sealStyle = useSealStyle(activeKey);
  const callingHere = useCallStore(
    (state) =>
      (state.status === "connecting" || state.status === "live") &&
      state.instanceId === activeId &&
      state.sessionId === sessionId,
  );
  const elsewhere = chat.liveCall !== null && !callingHere;

  const matchKeys = useMemo(() => searchMatchKeys(chat.items, query), [chat.items, query]);
  const attention = useMemo(() => pendingActionKinds(chat)[0] ?? null, [chat]);
  const activeIndex = matchKeys.length > 0 ? Math.min(matchIndex, matchKeys.length - 1) : 0;
  const activeMatchKey =
    searchOpen && matchKeys.length > 0 ? (matchKeys[activeIndex] ?? null) : null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (viewer || view !== "chat" || document.querySelector(".call-page, .record-page, dialog[open]") || document.querySelector('[aria-modal="true"]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSearchOpen(true);
        document.querySelector<HTMLInputElement>(".search-input")?.select();
        return;
      }
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (searchOpen) {
        setSearchOpen(false);
        setQuery("");
        setMatchIndex(0);
      } else if (selectMode) {
        setSelectMode(false);
        setSelectedKeys(new Set());
      } else if (replyTo) {
        setReplyTo(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [viewer, view, searchOpen, selectMode, replyTo]);

  const applyFile = useCallback(
    (file: File) => {
      void file
        .arrayBuffer()
        .then((buffer) => {
          const bytes = new Uint8Array(buffer);
          const mime = file.type || mimeForName(file.name) || "application/octet-stream";
              const isImage = mime.startsWith("image/");
              const isAudio = mime.startsWith("audio/");
              const isPdf = mime === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
              const previewUrl =
                (isImage || isAudio || isPdf) && typeof URL.createObjectURL === "function"
                  ? URL.createObjectURL(
                      isPdf && mime !== "application/pdf"
                        ? new Blob([file], { type: "application/pdf" })
                        : file,
                    )
                  : undefined;
          setPendingUpload({ name: file.name, mime, bytes, isImage, isAudio, previewUrl });
        })
        .catch(() => toast(t("common.error"), "error"));
    },
    [toast, t],
  );

  const toggleSelect = useCallback((key: string) => {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const selectItem = useCallback((key: string) => {
    setSelectedKeys(new Set([key]));
    setSelectMode(true);
  }, []);

  const exitSelect = () => {
    setSelectMode(false);
    setSelectedKeys(new Set());
  };

  const copySelected = () => {
    const texts = chat.items
      .filter((item) => selectedKeys.has(item.key))
      .map((item) => messageText(item).trim())
      .filter(Boolean);
    if (texts.length === 0) return;
    void copyText(texts.join("\n\n"));
    toast(t("common.copied"), "success");
  };

  const goNext = () => {
    if (matchKeys.length === 0) return;
    setMatchIndex((current) => {
      const safe = Math.min(current, matchKeys.length - 1);
      return (safe + 1) % matchKeys.length;
    });
  };

  const goPrev = () => {
    if (matchKeys.length === 0) return;
    setMatchIndex((current) => {
      const safe = Math.min(current, matchKeys.length - 1);
      return (safe - 1 + matchKeys.length) % matchKeys.length;
    });
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
    setMatchIndex(0);
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file) applyFile(file);
  };

  const picker = view !== "chat" && activeId && instance && (
    <TaskPicker
      key={`${activeKey} ${view}`}
      activeId={activeId}
      sessionId={view === "chat-tasks" ? sessionId : null}
      onClose={() => setView("chat")}
      onPick={setPendingTask}
    />
  );

  if (picker) return picker;

  if (!activeId || !instance || !sessionId) {
    return (
      <div className="chat-screen">
        <div className="chat-empty-shell">
          <div className="shell-avatar">
            <KouAvatar identity="kou" size={64} />
          </div>
          <h1 className="shell-title">{t("chat.emptyTitle")}</h1>
          <p className="shell-subtitle">{t("chat.emptySubtitle")}</p>
        </div>
      </div>
    );
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the chat pane is the file drop zone
    <div
      className="chat-screen"
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {!searchOpen && <ChatHeader
        sessionKey={activeKey}
        sessionName={sessionName}
        instanceName={instance.name}
        status={chat.status}
        working={chat.working}
        attention={attention}
        onOpenProfile={() => setView("session")}
        onStartCall={openCall}
        onOpenSearch={() => setSearchOpen(true)}
        menu={activeSession && <SessionMenu instanceId={activeId} session={activeSession} only={sessions?.list.length === 1} />}
      />}
      {elsewhere && (
        <div className="call-elsewhere" role="status" style={sealStyle}>
          <Icon name="phone" size={16} />
          {t("call.elsewhere")}
        </div>
      )}
      {searchOpen && (
        <SearchBar
          query={query}
          onQueryChange={(value) => {
            setQuery(value);
            setMatchIndex(0);
          }}
          matchKeys={matchKeys}
          items={chat.items}
          onPick={setMatchIndex}
          activeIndex={activeIndex}
          onPrev={goPrev}
          onNext={goNext}
          onClose={closeSearch}
        />
      )}
      {selectMode && (
        <SelectionBar count={selectedKeys.size} onCopy={copySelected} onClear={exitSelect} />
      )}
      <ChatTimeline
        ref={timelineRef}
        activeId={activeId}
        sessionId={sessionId}
        chat={chat}
        sessionName={sessionName}
        searchQuery={searchOpen ? query : ""}
        activeMatchKey={activeMatchKey}
        selectMode={selectMode}
        selectedKeys={selectedKeys}
        onToggleSelect={toggleSelect}
        onSelectItem={selectItem}
        onOpenImage={setViewer}
        onReply={setReplyTo}
      />
      <Composer
        activeId={activeId}
        sessionId={sessionId}
        draftText={chat.draftText}
        pendingUpload={pendingUpload}
        pendingTask={pendingTask}
        replyTo={replyTo}
        inCall={chat.liveCall !== null}
        onAttachFile={applyFile}
        onOpenTaskPicker={() => setView("chat-tasks")}
        onClearUpload={() => setPendingUpload(null)}
        onClearTask={() => setPendingTask(null)}
        onCancelReply={() => setReplyTo(null)}
        onSent={() => {
          setReplyTo(null);
          timelineRef.current?.scrollToBottom();
        }}
      />
      {dragOver && (
        <div className="chat-drop-overlay" aria-hidden="true">
          <div className="chat-drop-hint">
            <Icon name="paperclip" size={22} />
            <span>{t("chat.dropHint")}</span>
          </div>
        </div>
      )}
      {viewer && <ImageViewer image={viewer} onClose={() => setViewer(null)} />}
    </div>
  );
}
