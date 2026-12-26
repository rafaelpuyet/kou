import { useEffect, useMemo, useRef, useState } from "react";
import { matchesQuery } from "../../chat/helpers";
import { type Mark, chosenEmblem, setEmblem, useEmblems } from "../../SessionEmblem";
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
import type { ContextMenuState, SessionMenuState } from "./helpers";
import { openSessionDialog as setDialog, useSessionDialog } from "./session-dialog";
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
  const moveInstance = useAppStore((state) => state.moveInstance);
  const [drag, setDrag] = useState<{ id: string; over: string | null } | null>(null);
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
  const [closed, setClosed] = useState<string[]>([]);
  const [disconnect, setDisconnect] = useState<InstanceRecord | null>(null);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [sessionMenu, setSessionMenu] = useState<SessionMenuState | null>(null);
  const dialog = useSessionDialog((state) => state.dialog);
  const [nameInput, setNameInput] = useState("");
  const [dialogError, setDialogError] = useState<MessageKey | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const { deleted, purgeDeleted, restoreDeleted, restoring } = useDeletedSessions();
  const searchRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  const [emblem, setEmblemInput] = useState<Mark | undefined>();
  const emblems = useEmblems();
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

  const sessionsOf = (instanceId: string) => sessionsByInstance[instanceId]?.list ?? [];
  const activeSessionId = activeId ? (sessionsByInstance[activeId]?.activeId ?? null) : null;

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
    setDialogError(null);
    setDialogBusy(false);
    if (!dialog || dialog.kind === "delete" || dialog.kind === "purge") return;
    const session = dialog.kind === "rename" ? dialog.session : null;
    setNameInput(session?.name ?? (dialog.kind === "instance" ? dialog.instance.name : ""));
    setEmblemInput(session && dialog.kind === "rename" ? chosenEmblem(chatKey(dialog.instanceId, session.id)) : undefined);
    nameRef.current?.focus();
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

  /** Each instance folds on its own; one without sessions to pick is selected by its heading. */
  const toggleInstance = (id: string) => {
    if (searching || compact || sessionsOf(id).length === 0) {
      setClosed(closed.filter((item) => item !== id));
      select(id);
      return;
    }
    setClosed(closed.includes(id) ? closed.filter((item) => item !== id) : [...closed, id]);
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

  const openCreate = (instanceId: string) => {
    setSessionMenu(null);
    setDialog({ kind: "create", instanceId });
  };

  const openRename = (instanceId: string, session: Session) => {
    setSessionMenu(null);
    setDialog({ kind: "rename", instanceId, session });
  };

  const openDelete = (instanceId: string, session: Session) => {
    setSessionMenu(null);
    setDialog({ kind: "delete", instanceId, session });
  };

  const openPurge = (instanceId: string, session: DeletedSession) => {
    setDialog({ kind: "purge", instanceId, session });
  };

  const openInstanceRename = (instance: InstanceRecord) => {
    setMenu(null);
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
        const created = await createSession(dialog.instanceId, name);
        if (emblem) setEmblem(chatKey(dialog.instanceId, created.id), emblem);
        if (dialog.instanceId !== activeId) await openSessionById(dialog.instanceId, created.id);
        setDialog(null);
        setView("chat");
        setSidebarOpen(false);
      } else {
        if (name !== dialog.session.name) await renameSession(dialog.instanceId, dialog.session.id, name);
        setEmblem(chatKey(dialog.instanceId, dialog.session.id), emblem);
        setDialog(null);
      }
    } catch (error) {
      setDialogError(sessionErrorKey(error));
      setDialogBusy(false);
    }
  };

  const confirmDelete = async () => {
    if ((dialog?.kind !== "delete" && dialog?.kind !== "purge") || dialogBusy) return;
    if (dialog.kind === "delete" && sessionsOf(dialog.instanceId).length <= 1) return;
    setDialogBusy(true);
    setDialogError(null);
    try {
      if (dialog.kind === "purge") await purgeDeleted(dialog.instanceId, dialog.session.id);
      else await deleteSession(dialog.instanceId, dialog.session.id);
      setDialog(null);
    } catch (error) {
      setDialogError(sessionErrorKey(error));
      setDialogBusy(false);
    }
  };


  return {
    activeChatOf,
    activeId,
    activeSessionId,
    chats,
    closed,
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
    menu,
    menuProfile,
    nameInput,
    emblem,
    setEmblemInput,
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
    query,
    removeInstance,
    searchRef,
    searching,
    select,
    sessionMenu,
    sessionUnread,
    sessionsByInstance,
    sessionsOf,
    setActive,
    moveInstance,
    drag,
    setDrag,
    setDialog,
    setDialogBusy,
    setDialogError,
    setDisconnect,
    setMenu,
    setNameInput,
    setQuery,
    setSessionMenu,
    setSidebarOpen,
    setView,
    submitName,
    t,
    toggleInstance,
    unread,
    view,
  };
}
