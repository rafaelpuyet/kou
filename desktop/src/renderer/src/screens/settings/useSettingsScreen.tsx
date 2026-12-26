import { useEffect } from "react";
import { ApiError } from "../../api/client";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../api/models";
import type { IconName } from "../../components/Icon";
import { draftFromSettings, enginePatch, localSttModelId, validateEngine, validateSttDraft, validateTtsDraft, voiceDirty, voicePatchFromDraft, type VoiceDraft } from "../../components/screens/voice";
import { draftFromMemorySettings, memoryDirty, memoryPatchFromDraft, validateMemoryDraft, type MemoryDraft, type MemoryPrepareOptions } from "../../components/screens/memory";
import { getBridge } from "../../lib/bridge";
import { copyText } from "../../lib/media";
import { apiFor } from "../../session/manager";
import { useSettingsCore } from "./useSettingsCore";
import type { SectionId } from "./types";

export function useSettingsScreen() {
  const core = useSettingsCore();
  const { activeId, activeInstance, engineDraft, hostBusy, localModelsDownloading, memoryDraft, profilesDirty, decisionDirty, savedThreshold, savingAgent, savingEngine, savingMemory, savingVoice, selectSection, setAgentError, setCaptureShortcutError, setDictationShortcutError, setEngineDraft, setEngineError, setEngineOpen, setHostBusy, setHostError, setHostStatus, setMemoryDraft, setMemoryError, setPairingVisible, setPrefs, setSavedThreshold, setSavingAgent, setSavingEngine, setSavingMemory, setSavingVoice, setSettings, setThreshold, setTunnel, setTunnelBusy, setTunnelBusyText, setTunnelError, setVoiceDraft, setVoiceError, settings, t, threshold, toast, tunnelBusy, voiceDraft } = core;
  function goToSection(id: SectionId) {
    selectSection(id);
  }

  function copy(value: string) {
    void copyText(value);
    toast(t("common.copied"), "success");
  }

  async function saveAgent() {
    if (!activeId || savingAgent) return;
    setSavingAgent(true);
    setAgentError(null);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setSettings({ compactionThreshold: threshold });
      setSettings(updated);
      setThreshold(updated.compactionThreshold);
      setSavedThreshold(updated.compactionThreshold);
      toast(t("profile.saved"), "success");
    } catch (error) {
      setAgentError(error instanceof ApiError ? error.message : t("common.saveFailed"));
    } finally {
      setSavingAgent(false);
    }
  }

  async function refreshLocalModels() {
    if (!activeId) return;
    try {
      const api = await apiFor(activeId);
      const fresh = await api.settings();
      if (!fresh) return;
      setSettings((previous) =>
        previous
          ? {
              ...previous,
              voice: { ...previous.voice, models: fresh.voice.models },
              memory: { ...previous.memory, models: fresh.memory.models },
            }
          : previous,
      );
    } catch {
      // The next poll or action will refresh the status again.
    }
  }

  async function prepareVoice(options: { sttModel?: string; tts?: boolean }) {
    if (!activeId) return;
    try {
      const api = await apiFor(activeId);
      const models = await api.voicePrepare(options);
      setSettings((previous) =>
        previous ? { ...previous, voice: { ...previous.voice, models } } : previous,
      );
    } catch {
      // Status will show the concrete failure if the request itself fails.
    }
  }

  async function prepareMemory(options: MemoryPrepareOptions) {
    if (!activeId) return;
    try {
      const api = await apiFor(activeId);
      const models = await api.memoryPrepare(options);
      setSettings((previous) =>
        previous ? { ...previous, memory: { ...previous.memory, models } } : previous,
      );
    } catch {
      // Status will show the concrete failure if the request itself fails.
    }
  }

  useEffect(() => {
    if (!activeId || !localModelsDownloading) return;
    const timer = setInterval(() => {
      void refreshLocalModels();
    }, 1000);
    return () => clearInterval(timer);
  }, [activeId, localModelsDownloading]);

  function changeVoiceDraft(patch: Partial<VoiceDraft>) {
    setVoiceError(null);
    const next = { ...voiceDraft, ...patch };
    setVoiceDraft(next);
    if (next.sttProvider === "local" && (patch.sttProvider !== undefined || patch.sttModel !== undefined)) {
      void prepareVoice({ sttModel: localSttModelId(next) });
    } else if (next.engine === "phonon" && patch.engine !== undefined) {
      void prepareVoice({ tts: true });
    }
  }

  async function saveVoice() {
    if (!activeId || savingVoice) return;
    const invalid = validateTtsDraft(voiceDraft) ?? validateSttDraft(voiceDraft);
    if (invalid) {
      setVoiceError(t(invalid));
      return;
    }
    setSavingVoice(true);
    setVoiceError(null);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setSettings(voicePatchFromDraft(voiceDraft));
      setSettings(updated);
      setVoiceDraft(draftFromSettings(updated));
      toast(t("profile.saved"), "success");
    } catch (error) {
      setVoiceError(error instanceof ApiError ? error.message : t("common.saveFailed"));
    } finally {
      setSavingVoice(false);
    }
  }

  function changeMemoryDraft(patch: Partial<MemoryDraft>) {
    setMemoryError(null);
    const next = { ...memoryDraft, ...patch };
    setMemoryDraft(next);
    const options: MemoryPrepareOptions = {};
    if (patch.embedderProvider === "local") options.embedderModel = DEFAULT_EMBEDDING_MODEL;
    if (
      next.rerankerEnabled &&
      next.rerankerProvider === "local" &&
      (patch.rerankerEnabled !== undefined || patch.rerankerProvider !== undefined)
    ) {
      options.rerankerModel = DEFAULT_RERANKER_MODEL;
    }
    if (options.embedderModel !== undefined || options.rerankerModel !== undefined) {
      void prepareMemory(options);
    }
  }

  async function saveMemory() {
    if (!activeId || savingMemory) return;
    const invalid = validateMemoryDraft(memoryDraft);
    if (invalid) {
      setMemoryError(t(invalid));
      return;
    }
    setSavingMemory(true);
    setMemoryError(null);
    try {
      const api = await apiFor(activeId);
      const updated = await api.setSettings(memoryPatchFromDraft(memoryDraft));
      setSettings(updated);
      setMemoryDraft(draftFromMemorySettings(updated));
      toast(t("profile.saved"), "success");
    } catch (error) {
      setMemoryError(error instanceof ApiError ? error.message : t("common.saveFailed"));
    } finally {
      setSavingMemory(false);
    }
  }

  async function addEngine() {
    if (!activeId || savingEngine) return;
    const invalid = validateEngine(engineDraft);
    if (invalid) {
      setEngineError(t(invalid));
      return;
    }
    setSavingEngine(true);
    setEngineError(null);
    setVoiceError(null);
    try {
      const api = await apiFor(activeId);
      const patch = enginePatch(engineDraft);
      const updated = await api.setSettings({ voice: { provider: patch.name, engine: patch } });
      setSettings(updated);
      setVoiceDraft((current) => ({
        ...current,
        engine: updated.voice.provider,
        engines:
          updated.voice.engines.length > 0 ? updated.voice.engines : [updated.voice.provider],
      }));
      setEngineDraft({ name: "", command: "", args: "", format: "wav" });
      setEngineOpen(false);
      toast(t("settings.voiceEngineSaved"), "success");
    } catch (error) {
      setEngineError(error instanceof ApiError ? error.message : t("common.saveFailed"));
    } finally {
      setSavingEngine(false);
    }
  }

  async function toggleTunnel(next: boolean) {
    if (!activeId || tunnelBusy) return;
    setTunnelBusy(true);
    setTunnelBusyText(next ? "enabling" : "disabling");
    setTunnelError(null);
    try {
      const api = await apiFor(activeId);
      setTunnel(await api.setTunnel(next));
      if (!next) setPairingVisible(false);
    } catch {
      setTunnelError(t("settings.remoteFailed"));
    } finally {
      setTunnelBusy(false);
      setTunnelBusyText(null);
    }
  }

  async function changeCaptureShortcut(accelerator: string) {
    setCaptureShortcutError(false);
    await setPrefs({ captureShortcut: accelerator });
  }

  async function changeDictationShortcut(accelerator: string) {
    setDictationShortcutError(false);
    await setPrefs({ dictationShortcut: accelerator });
  }

  async function enableLocalHost() {
    const kou = getBridge();
    if (!kou || hostBusy) return;
    setHostBusy(true);
    setHostError(null);
    try {
      await setPrefs({ hostEnabled: true });
      setHostStatus(await kou.host.status());
    } catch {
      setHostError(t("settings.serverActionFailed"));
    } finally {
      setHostBusy(false);
    }
  }

  const agentDirty = Math.abs(threshold - savedThreshold) > 1e-9;
  const changedVoice = !!settings && voiceDirty(voiceDraft, settings);
  const changedMemory = !!settings && memoryDirty(memoryDraft, settings);
  const changedAgent = (!!settings && agentDirty) || profilesDirty || decisionDirty;
  const changedEngine = !!(engineDraft.name || engineDraft.command || engineDraft.args || engineDraft.format !== "wav");
  const pending = changedVoice || changedMemory || changedAgent || changedEngine;

  const profileScope = activeInstance ? (
    <p className="section-hint">{t("settings.profileScope", { name: activeInstance.name })}</p>
  ) : null;
  const navGroups: {
    key: string;
    label: string;
    context?: string | null;
    items: { id: SectionId; label: string; icon: IconName }[];
  }[] = [
    {
      key: "preferences",
      label: t("settings.groupPreferences"),
      items: [
        { id: "appearance", label: t("settings.sectionAppearance"), icon: "sliders" },
        { id: "desktop", label: t("settings.sectionDesktop"), icon: "bell" },
      ],
    },
    {
      key: "instance",
      label: t("settings.groupInstance"),
      context: activeInstance?.name ?? null,
      items: [
        { id: "agent", label: t("settings.sectionAgent"), icon: "cpu" },
        { id: "permissions", label: t("settings.sectionPermissions"), icon: "permission" },
        { id: "voice", label: t("settings.sectionVoice"), icon: "waveform" },
        { id: "memory", label: t("settings.sectionMemory"), icon: "layers" },
        { id: "usage", label: t("settings.sectionUsage"), icon: "gauge" },
        { id: "vault", label: t("settings.sectionVault"), icon: "key" },
        { id: "remote", label: t("settings.sectionRemote"), icon: "devices" },
      ],
    },
    {
      key: "server",
      label: t("settings.groupServer"),
      items: [{ id: "server", label: t("settings.sectionServer"), icon: "server" }],
    },
  ];

  return { ...core, addEngine, agentDirty, changeCaptureShortcut, changeDictationShortcut, changeMemoryDraft, changeVoiceDraft, changedAgent, changedEngine, changedMemory, changedVoice, copy, enableLocalHost, goToSection, navGroups, pending, prepareMemory, prepareVoice, profileScope, refreshLocalModels, saveAgent, saveMemory, saveVoice, toggleTunnel };
}

export type SettingsState = ReturnType<typeof useSettingsScreen>;
