import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { useSessionsStore } from "../../store/sessions";

export function useInstanceProfile() {
  const { t } = useI18n();
  const activeInstance = useAppStore(
    (state) => state.instances.find((item) => item.id === state.activeId) ?? null,
  );
  const updateInstance = useAppStore((state) => state.updateInstance);
  const removeInstance = useAppStore((state) => state.removeInstance);
  const setView = useAppStore((state) => state.setView);
  const toast = useAppStore((state) => state.toast);
  const activeId = activeInstance?.id ?? null;

  const [nameDraft, setNameDraft] = useState(activeInstance?.name ?? "");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const sessions = useSessionsStore((state) => (activeId ? state.byInstance[activeId] : undefined));
  const status = sessions?.status;
  const [editing, setEditing] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const unlinkButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [unlinkId, setUnlinkId] = useState<string | null>(null);
  const confirmUnlink = !!activeId && unlinkId === activeId;
  const [unlinking, setUnlinking] = useState(false);

  useEffect(() => {
    if (editing) nameInput.current?.select();
  }, [editing]);

  useEffect(() => {
    setNameDraft(activeInstance?.name ?? "");
  }, [activeInstance?.id, activeInstance?.name]);

  useEffect(() => {
    if (!confirmUnlink) return;
    cancelButton.current?.focus();
    const trigger = unlinkButton.current;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !unlinking) setUnlinkId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      trigger?.focus();
    };
  }, [confirmUnlink, unlinking]);

  async function saveName() {
    if (!activeId || renaming) return;
    const name = nameDraft.trim();
    if (!name) return;
    setRenaming(true);
    setRenameError(null);
    try {
      const api = await apiFor(activeId);
      const returned = await api.renameInstance(name);
      const finalName = returned.trim() || name;
      await updateInstance(activeId, { name: finalName });
      setNameDraft(finalName);
      setEditing(false);
      toast(t("profile.saved"), "success");
    } catch {
      setRenameError(t("profile.renameFailed"));
    } finally {
      setRenaming(false);
    }
  }

  async function unlink() {
    if (!activeId || activeInstance?.mode !== "remote" || unlinking) return;
    setUnlinking(true);
    try {
      await removeInstance(activeId);
      setUnlinkId(null);
      if (useAppStore.getState().instances.length > 0) setView("chat");
    } catch {
      toast(t("common.error"), "error");
    } finally {
      setUnlinking(false);
    }
  }

  const offline = status === "offline" || status === "unpaired";

  function cancelRename() {
    setNameDraft(activeInstance?.name ?? "");
    setRenameError(null);
    setEditing(false);
  }

  return {
    activeId,
    activeInstance,
    cancelButton,
    cancelRename,
    confirmUnlink,
    editing,
    nameDraft,
    nameInput,
    offline,
    renameError,
    renaming,
    saveName,
    setEditing,
    setNameDraft,
    setRenameError,
    setUnlinkId,
    status,
    t,
    unlink,
    unlinkButton,
    unlinking,
  };
}
