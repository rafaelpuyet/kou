import { useEffect, useRef, useState } from "react";
import type { ModelProfile } from "../../api/models";
import { useI18n } from "../../i18n";
import { getBridge } from "../../lib/bridge";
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
  const openSettings = useAppStore((state) => state.openSettings);
  const toast = useAppStore((state) => state.toast);
  const activeId = activeInstance?.id ?? null;

  const [defaultProfile, setDefaultProfile] = useState<ModelProfile | null | undefined>(undefined);
  const [profiles, setProfiles] = useState<ModelProfile[] | null>(null);
  const [providerName, setProviderName] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const [nameDraft, setNameDraft] = useState(activeInstance?.name ?? "");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  const sessions = useSessionsStore((state) => (activeId ? state.byInstance[activeId] : undefined));
  const activeSession = sessions?.list.find((session) => session.id === sessions.activeId) ?? null;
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
    let cancelled = false;
    if (!activeId) {
      setDefaultProfile(null);
      setProfiles(null);
      setProviderName(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(false);
    setDefaultProfile(undefined);
    setProfiles(null);
    setProviderName(null);
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const bridge = getBridge();
        const hostConfigPromise =
          activeInstance?.mode === "local" && bridge && typeof bridge.host.config === "function"
            ? bridge.host.config().catch(() => null)
            : Promise.resolve(null);
        const [profilesResult, hostConfigResult] = await Promise.allSettled([
          typeof api.modelProfiles === "function" ? api.modelProfiles() : Promise.resolve(null),
          hostConfigPromise,
        ]);
        if (cancelled) return;
        const nextProfiles = profilesResult.status === "fulfilled" ? profilesResult.value : null;
        const hostConfig = hostConfigResult.status === "fulfilled" ? hostConfigResult.value : null;
        const profile = nextProfiles?.find((item) => item.id === "default") ?? nextProfiles?.[0] ?? null;
        setProfiles(nextProfiles ?? null);
        setDefaultProfile(profile);
        setProviderName(
          hostConfig && profile && hostConfig.provider === profile.primary.provider
            ? hostConfig.name?.trim() || null
            : null,
        );
        if (profilesResult.status === "rejected") setLoadError(true);
      } catch {
        if (cancelled) return;
        setDefaultProfile(null);
        setProfiles(null);
        setProviderName(null);
        setLoadError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, reloadKey]);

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

  async function changeModelProfile(profileId: string) {
    if (!activeId || !activeSession || savingProfile) return;
    setSavingProfile(true);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setSessionProfile(activeSession.id, profileId);
      useSessionsStore.getState().updateSession(activeId, updated);
    } catch {
      toast(t("chat.modelProfileFailed"), "error");
    } finally {
      setSavingProfile(false);
    }
  }

  function editModelProfiles() {
    openSettings("agent", "settings-model-profiles");
  }

  return {
    activeId,
    activeInstance,
    activeSession,
    cancelButton,
    cancelRename,
    changeModelProfile,
    confirmUnlink,
    defaultProfile,
    editModelProfiles,
    editing,
    loadError,
    loading,
    nameDraft,
    nameInput,
    offline,
    profiles,
    providerName,
    renameError,
    renaming,
    saveName,
    savingProfile,
    setEditing,
    setNameDraft,
    setReloadKey,
    setRenameError,
    setUnlinkId,
    setView,
    status,
    t,
    unlink,
    unlinkButton,
    unlinking,
  };
}
