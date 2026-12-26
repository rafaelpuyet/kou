import type { HostStatus } from "../../../../shared/types";
import type { ServerSettings, TunnelStatus } from "../../api/models";
import { useSystemDark } from "../../theme";
import { useNow } from "../../components/screens/useNow";
import { DEFAULT_VOICE_DRAFT, draftFromSettings, type EngineDraft, type VoiceDraft } from "../../components/screens/voice";
import { DEFAULT_MEMORY_DRAFT, draftFromMemorySettings, type MemoryDraft } from "../../components/screens/memory";
import { useI18n } from "../../i18n";
import { getBridge } from "../../lib/bridge";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { useUpdateStore } from "../../store/update";
import { useEffect, useRef, useState } from "react";
import { SECTIONS, type SectionId } from "./types";

const isSectionId = (value: string | null): value is SectionId =>
  value !== null && (SECTIONS as readonly string[]).includes(value);

export function useSettingsCore() {
  const systemTheme = useSystemDark() ? "dark" : "light";
  const { t, locale } = useI18n();
  const prefs = useAppStore((state) => state.prefs);
  const info = useAppStore((state) => state.info);
  const activeId = useAppStore((state) => state.activeId);
  const activeInstance = useAppStore(
    (state) => state.instances.find((item) => item.id === state.activeId) ?? null,
  );
  const settingsSection = useAppStore((state) => state.settingsSection);
  const settingsSectionRequest = useAppStore((state) => state.settingsSectionRequest);
  const settingsFocus = useAppStore((state) => state.settingsFocus);
  const setPrefs = useAppStore((state) => state.setPrefs);
  const closeSettings = useAppStore((state) => state.closeSettings);
  const toast = useAppStore((state) => state.toast);
  const updateStatus = useUpdateStore((state) => state.status);
  const updateStorm = useUpdateStore((state) => state.storm);
  const checkUpdates = useUpdateStore((state) => state.check);
  const applyUpdate = useUpdateStore((state) => state.apply);
  const now = useNow(1000);

  const [settings, setSettings] = useState<ServerSettings | null | undefined>(undefined);
  const [providerRevision, setProviderRevision] = useState(0);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentUnavailable, setAgentUnavailable] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [savingAgent, setSavingAgent] = useState(false);
  const [profilesDirty, setProfilesDirty] = useState(false);
  const [decisionDirty, setDecisionDirty] = useState(false);
  const [threshold, setThreshold] = useState(0.8);
  const [savedThreshold, setSavedThreshold] = useState(0.8);

  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft>(DEFAULT_VOICE_DRAFT);
  const [savingVoice, setSavingVoice] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft>(DEFAULT_MEMORY_DRAFT);
  const [savingMemory, setSavingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const localModelsDownloading =
    settings?.voice.models.stt.state === "downloading" ||
    settings?.voice.models.tts.state === "downloading" ||
    settings?.memory.models.embedder.state === "downloading" ||
    settings?.memory.models.reranker.state === "downloading";
  const [engineOpen, setEngineOpen] = useState(false);
  const [savingEngine, setSavingEngine] = useState(false);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [engineDraft, setEngineDraft] = useState<EngineDraft>({
    name: "",
    command: "",
    args: "",
    format: "wav",
  });

  const [activeSection, setActiveSection] = useState<SectionId>(() =>
    isSectionId(settingsSection) ? settingsSection : "appearance",
  );
  const [tunnel, setTunnel] = useState<TunnelStatus | null | undefined>(undefined);
  const [tunnelLoading, setTunnelLoading] = useState(false);
  const [tunnelLoadFailed, setTunnelLoadFailed] = useState(false);
  const [tunnelBusy, setTunnelBusy] = useState(false);
  const [tunnelBusyText, setTunnelBusyText] = useState<"enabling" | "disabling" | null>(null);
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [pairingVisible, setPairingVisible] = useState(false);

  const [hostStatus, setHostStatus] = useState<HostStatus | null>(null);
  const [hostBusy, setHostBusy] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [captureShortcutError, setCaptureShortcutError] = useState(false);
  const [dictationShortcutError, setDictationShortcutError] = useState(false);
  const leaveRef = useRef<HTMLDialogElement>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const serverRef = useRef<HTMLElement | null>(null);
  const focusRequestRef = useRef<number | null>(null);

  function selectSection(id: SectionId) {
    setActiveSection(id);
    useAppStore.setState({ settingsSection: id });
    screenRef.current?.scrollTo({ top: 0 });
  }

  useEffect(() => {
    let cancelled = false;
    if (!activeId) {
      setSettings(null);
      setAgentUnavailable(true);
      setAgentLoading(false);
      setProfilesDirty(false);
      setDecisionDirty(false);
      setThreshold(0.8);
      setSavedThreshold(0.8);
      setVoiceDraft(DEFAULT_VOICE_DRAFT);
      setMemoryDraft(DEFAULT_MEMORY_DRAFT);
      return;
    }
    setAgentLoading(true);
    setAgentUnavailable(false);
    setAgentError(null);
    setProfilesDirty(false);
    setDecisionDirty(false);
    setSettings(undefined);
    setVoiceError(null);
    setMemoryError(null);
    setEngineError(null);
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const settingsValue = await api.settings();
        if (cancelled) return;
        setSettings(settingsValue);
        setAgentUnavailable(settingsValue === null);
        if (settingsValue) {
          setThreshold(settingsValue.compactionThreshold);
          setSavedThreshold(settingsValue.compactionThreshold);
          setVoiceDraft(draftFromSettings(settingsValue));
          setMemoryDraft(draftFromMemorySettings(settingsValue));
        }
      } catch {
        if (cancelled) return;
        setSettings(null);
        setAgentUnavailable(true);
      } finally {
        if (!cancelled) setAgentLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, providerRevision]);

  async function refreshTunnel() {
    if (!activeId) {
      setTunnel(null);
      setTunnelLoadFailed(false);
      return;
    }
    setTunnelLoading(true);
    setTunnelLoadFailed(false);
    try {
      const api = await apiFor(activeId);
      setTunnel(await api.tunnel());
    } catch {
      setTunnel(null);
      setTunnelLoadFailed(true);
    } finally {
      setTunnelLoading(false);
    }
  }

  useEffect(() => {
    setTunnel(undefined);
    setTunnelError(null);
    setPairingVisible(false);
    void refreshTunnel();
  }, [activeId]);

  const needsTunnelPoll =
    activeId !== null &&
    tunnel?.enabled === true &&
    tunnel.available &&
    (!tunnel.url || activeSection === "remote");
  useEffect(() => {
    if (!needsTunnelPoll || !activeId) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void apiFor(activeId)
        .then((api) => api.tunnel())
        .then((next) => {
          if (!cancelled && next) setTunnel(next);
        })
        .catch(() => undefined);
    }, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [needsTunnelPoll, activeId]);

  useEffect(() => {
    const kou = getBridge();
    if (!kou) return;
    let cancelled = false;
    kou.host
      .status()
      .then((status) => {
        if (!cancelled) setHostStatus(status);
      })
      .catch(() => undefined);
    const unsubscribe = kou.onEvent((event) => {
      if (event.type === "host-status") setHostStatus(event.status);
      else if (event.type === "capture-shortcut-error") {
        setCaptureShortcutError(true);
      } else if (event.type === "dictation-shortcut-error") {
        setDictationShortcutError(true);
      } else if (event.type === "prefs") {
        void kou.host
          .status()
          .then((status) => {
            if (!cancelled) setHostStatus(status);
          })
          .catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!isSectionId(settingsSection)) return;
    setActiveSection(settingsSection);
    screenRef.current?.scrollTo({ top: 0 });
  }, [settingsSection, settingsSectionRequest]);

  useEffect(() => {
    if (!settingsFocus) return;
    if (isSectionId(settingsSection) && activeSection !== settingsSection) return;
    if (focusRequestRef.current === settingsSectionRequest) return;
    if (typeof requestAnimationFrame !== "function") return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(settingsFocus);
      if (!target) return;
      focusRequestRef.current = settingsSectionRequest;
      target.scrollIntoView({ block: "start" });
      target.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [settingsFocus, settingsSection, settingsSectionRequest, activeSection, activeId]);

  useEffect(() => {
    const reveal = () => {
      const nav = screenRef.current?.querySelector<HTMLElement>(".settings-nav");
      const selected = nav?.querySelector<HTMLElement>(".is-active");
      if (!nav || !selected) return;
      if (nav.scrollHeight > nav.clientHeight) {
        const item = selected.getBoundingClientRect();
        const bounds = nav.getBoundingClientRect();
        if (item.top < bounds.top) nav.scrollTop += item.top - bounds.top;
        else if (item.bottom > bounds.bottom) nav.scrollTop += item.bottom - bounds.bottom;
      }
      if (nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft = selected.offsetLeft - (nav.clientWidth - selected.offsetWidth) / 2;
      }
    };
    reveal();
    const nav = screenRef.current?.querySelector<HTMLElement>(".settings-nav");
    const observer =
      typeof ResizeObserver !== "undefined" && nav ? new ResizeObserver(reveal) : null;
    if (nav) observer?.observe(nav);
    window.addEventListener("resize", reveal);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reveal);
    };
  }, [activeSection, settingsSectionRequest]);

  return { activeId, activeInstance, activeSection, agentError, agentLoading, agentUnavailable, applyUpdate, captureShortcutError, checkUpdates, closeSettings, decisionDirty, dictationShortcutError, engineDraft, engineError, engineOpen, hostBusy, hostError, hostStatus, info, leaveRef, localModelsDownloading, locale, memoryDraft, memoryError, needsTunnelPoll, now, pairingVisible, prefs, profilesDirty, providerRevision, refreshTunnel, savedThreshold, savingAgent, savingEngine, savingMemory, savingVoice, screenRef, serverRef, selectSection, setAgentError, setAgentLoading, setAgentUnavailable, setCaptureShortcutError, setDecisionDirty, setDictationShortcutError, setEngineDraft, setEngineError, setEngineOpen, setHostBusy, setHostError, setHostStatus, setMemoryDraft, setMemoryError, setPairingVisible, setPrefs, setProfilesDirty, setProviderRevision, setSavedThreshold, setSavingAgent, setSavingEngine, setSavingMemory, setSavingVoice, setSettings, setThreshold, setTunnel, setTunnelBusy, setTunnelBusyText, setTunnelError, setTunnelLoadFailed, setTunnelLoading, setVoiceDraft, setVoiceError, settings, settingsSection, settingsSectionRequest, systemTheme, t, threshold, toast, tunnel, tunnelBusy, tunnelBusyText, tunnelError, tunnelLoadFailed, tunnelLoading, updateStatus, updateStorm, voiceDraft, voiceError };
}
