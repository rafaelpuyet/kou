import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { matchesQuery } from "../../chat/helpers";
import { useEmblems } from "../../SessionEmblem";
import { useI18n, type MessageKey } from "../../../i18n";
import { normalizeSessionName, sessionErrorKey, validateSessionName } from "../../../lib/sessions";
import {
  apiFor,
  createSession,
  deleteSession,
  openSessionById,
  renameSession,
  selectSession,
} from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import { chatKey, useChatStore } from "../../../store/chat";
import { pendingActionCount } from "../../../lib/attention";
import { MessagePreview, lastMessageOf, type ContextMenuState, type SessionDialog, type SessionMenuState } from "./helpers";
import { useSessionsStore } from "../../../store/sessions";
import type { InstanceRecord } from "../../../../../shared/types";
import type { DeletedSession, Session } from "../../../api/models";
import { useDeletedSessions } from "./useDeletedSessions";

export function useSidebar({
  compact = false,
  onCompact,
}: {
  compact?: boolean;
  onCompact?: (value: boolean) => void;
} = {}) {
  const { t, locale } = useI18n();
  const view = useAppStore((state) => state.view);
  const instances = useAppStore((state) => state.instances);
  const activeId = useAppStore((state) => state.activeId);
  const unread = useAppStore((state) => state.unread);
  const setActive = useAppStore((state) => state.setActive);
  const updateInstance = useAppStore((state) => state.updateInstance);
  const clearUnread = useAppStore((state) => state.clearUnread);
  const removeInstance = useAppStore((state) => state.removeInstance);
  const openSettings = useAppStore((state) => state.openSettings);
  const openProfile = useAppStore((state) => state.openProfile);
  const setView = useAppStore((state) => state.setView);
  const setSidebarOpen = useAppStore((state) => state.setSidebarOpen);
  const goToOnboarding = useAppStore((state) => state.goToOnboarding);
  const chats = useChatStore((state) => state.chats);
  const sessionsByInstance = useSessionsStore((state) => state.byInstance);
  const sessionUnread = useSessionsStore((state) => state.unread);
  const [query, setQuery] = useState("");
  const [collapsedId, setCollapsedId] = useState<string | null>(null);
  const [disconnect, setDisconnect] = useState<InstanceRecord | null>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
  const [dialog, setDialog] = useState<SessionDialog | null>(null);
  const [nameInput, setNameInput] = useState("");
  const [dialogError, setDialogError] = useState<MessageKey | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const { deleted, purgeDeleted, restoreDeleted, restoring } = useDeletedSessions(activeId);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const emblems = useEmblems();
  const [picker, setPicker] = useState<{key:string; name:string} | null>(null);
  const menuProfile = instances.find((item) => item.id === menu?.instanceId);
  const searching = Boolean(query.trim());
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return instances;
    return instances.filter(
      (item) =>
        matchesQuery(item.name, needle) ||
        matchesQuery(item.baseUrl, needle) ||
        sessionsByInstance[item.id]?.list.some((session) => matchesQuery(session.name, needle)),
    );
  }, [instances, query, sessionsByInstance]);

  const activeProfile = instances.find((item) => item.id === activeId);
  const activeSessions = activeId ? (sessionsByInstance[activeId]?.list ?? []) : [];
  const activeSessionId = activeId ? (sessionsByInstance[activeId]?.activeId ?? null) : null;
  const sessionsStatus = activeId ? sessionsByInstance[activeId]?.status : undefined;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() === "k" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (dialog || document.querySelector(".call-page") || document.querySelector('[aria-modal="true"],dialog[open]')) return;
        onCompact?.(false);
        if (window.innerWidth < 900) setSidebarOpen(true);
        requestAnimationFrame(() => {
          searchRef.current?.focus();
          searchRef.current?.select();
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dialog, onCompact, setSidebarOpen]);

  useEffect(() => {
    if (!menu && !sessionMenu) return;
    const close = () => {
      setMenu(null);
      setSessionMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
    };
  }, [menu, sessionMenu]);

  useEffect(() => {
    if (!dialog) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !dialogBusy) setDialog(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, dialogBusy]);

  useEffect(() => {
    if (dialog && dialog.kind !== "delete" && dialog.kind !== "purge") nameRef.current?.focus();
  }, [dialog]);

  const select = (id: string) => {
    setQuery("");
    void setActive(id);
    clearUnread(id);
    const state = useSessionsStore.getState().byInstance[id];
    if (state?.activeId) useSessionsStore.getState().clearUnread(chatKey(id, state.activeId));
    setView("chat");
    setSidebarOpen(false);
  };

  /** Clicking the active profile folds its sessions away; clicking it again (or another one) opens it. */
  const toggleInstance = (id: string) => {
    setQuery("");
    if (searching || id !== activeId || collapsedId === id || view !== "chat") {
      setCollapsedId(null);
      select(id);
      return;
    }
    setCollapsedId(id);
  };

  const pickSession = (instanceId: string, sessionId: string) => {
    setQuery("");
    if (instanceId !== activeId) {
      void openSessionById(instanceId, sessionId);
      return;
    }
    selectSession(instanceId, sessionId);
    setView("chat");
    setSidebarOpen(false);
  };

  const activeChatOf = (instanceId: string) => {
    const sessionId = sessionsByInstance[instanceId]?.activeId;
    return sessionId ? chats[chatKey(instanceId, sessionId)] : undefined;
  };

  const statusLine = (instance: InstanceRecord): ReactNode => {
    const needsAction = Object.entries(chats).some(
      ([key, chat]) =>
        (key === instance.id || key.startsWith(`${instance.id}:`)) && pendingActionCount(chat) > 0,
    );
    if (needsAction) return t("action.needed");
    const working = Object.entries(chats).some(
      ([key, chat]) => (key === instance.id || key.startsWith(`${instance.id}:`)) && chat.working,
    );
    if (working) return t("sidebar.working");
    const chat = activeChatOf(instance.id);
    const sessions = sessionsByInstance[instance.id];
    if (
      chat?.status === "offline" ||
      chat?.status === "unpaired" ||
      sessions?.status === "offline" ||
      sessions?.status === "unpaired"
    ) {
      return t("sidebar.disconnected");
    }
    const sessionId = sessions?.activeId;
    const last = lastMessageOf(sessionId ? chatKey(instance.id, sessionId) : undefined);
    if (last?.text.trim()) return <MessagePreview text={last.text.trim()} />;
    return instance.baseUrl.replace(/^https?:\/\//, "");
  };

  const rowTime = (instance: InstanceRecord): number => {
    const chat = activeChatOf(instance.id);
    const last = chat?.items[chat.items.length - 1];
    return last?.at || instance.lastUsedAt || instance.createdAt;
  };

  const openCreate = () => {
    setSessionMenu(null);
    setNameInput("");
    setDialogError(null);
    setDialogBusy(false);
    setDialog({ kind: "create" });
  };

  const openRename = (session: Session) => {
    setSessionMenu(null);
    setNameInput(session.name);
    setDialogError(null);
    setDialogBusy(false);
    setDialog({ kind: "rename", session });
  };

  const openDelete = (session: Session) => {
    setSessionMenu(null);
    setDialogError(null);
    setDialogBusy(false);
    setDialog({ kind: "delete", session });
  };

  const openPurge = (session: DeletedSession) => {
    setDialogError(null);
    setDialogBusy(false);
    setDialog({ kind: "purge", session });
  };

  const openInstanceRename = (instance: InstanceRecord) => {
    setMenu(null);
    setNameInput(instance.name);
    setDialogError(null);
    setDialogBusy(false);
    setDialog({ kind: "instance", instance });
  };

  const submitName = async () => {
    if (!dialog || dialog.kind === "delete" || dialog.kind === "purge" || dialogBusy) return;
    if (dialog.kind === "instance") {
      const name = nameInput.trim();
      if (!name) return;
      setDialogBusy(true);
      setDialogError(null);
      try {
        const api = await apiFor(dialog.instance.id);
        const returned = await api.renameInstance(name);
        const finalName = returned.trim() || name;
        await updateInstance(dialog.instance.id, { name: finalName });
        setDialog(null);
        useAppStore.getState().toast(t("profile.saved"), "success");
      } catch {
        setDialogError("profile.renameFailed");
        setDialogBusy(false);
      }
      return;
    }
    if (!activeId) return;
    const invalid = validateSessionName(nameInput);
    if (invalid) {
      setDialogError(invalid);
      return;
    }
    const name = normalizeSessionName(nameInput);
    setDialogBusy(true);
    setDialogError(null);
    try {
      if (dialog.kind === "create") {
        await createSession(activeId, name);
        setDialog(null);
        setView("chat");
        setSidebarOpen(false);
      } else {
        await renameSession(activeId, dialog.session.id, name);
        setDialog(null);
      }
    } catch (error) {
      setDialogError(sessionErrorKey(error));
      setDialogBusy(false);
    }
  };

  const confirmDelete = async () => {
    if ((dialog?.kind !== "delete" && dialog?.kind !== "purge") || dialogBusy || !activeId) return;
    if (dialog.kind === "delete" && activeSessions.length <= 1) return;
    setDialogBusy(true);
    setDialogError(null);
    try {
      if (dialog.kind === "purge") await purgeDeleted(dialog.session.id);
      else await deleteSession(activeId, dialog.session.id);
      setDialog(null);
    } catch (error) {
      setDialogError(sessionErrorKey(error));
      setDialogBusy(false);
    }
  };


  return {
    activeChatOf,
    activeId,
    activeProfile,
    activeSessionId,
    activeSessions,
    chats,
    collapsedId,
    compact,
    deleted,
    locale,
    confirmDelete,
    confirmRef,
    dialog,
    dialogBusy,
    dialogError,
    disconnect,
    emblems,
    filtered,
    goToOnboarding,
    instances,
    menu,
    menuProfile,
    nameInput,
    nameRef,
    onCompact,
    openCreate,
    openDelete,
    openInstanceRename,
    openPurge,
    restoreDeleted,
    restoring,
    openProfile,
    openRename,
    openSettings,
    pickSession,
    picker,
    query,
    removeInstance,
    rowTime,
    searchRef,
    searching,
    select,
    sessionMenu,
    sessionUnread,
    sessionsByInstance,
    sessionsStatus,
    setActive,
    setDialog,
    setDialogBusy,
    setDialogError,
    setDisconnect,
    setMenu,
    setNameInput,
    setPicker,
    setQuery,
    setSessionMenu,
    setSidebarOpen,
    setView,
    statusLine,
    submitName,
    t,
    toggleInstance,
    unread,
    view,
  };
}
