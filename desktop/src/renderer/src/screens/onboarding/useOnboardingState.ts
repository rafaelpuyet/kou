import type { ConnectorReport, ModelCatalog, MemoryModelsStatus, VoiceModelsStatus } from "../../api/models";
import { DEFAULT_VOICE_DRAFT, type VoiceDraft } from "../../components/screens/voice";
import { DEFAULT_MEMORY_DRAFT, type MemoryDraft } from "../../components/screens/memory";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";
import { useEffect, useRef, useState } from "react";
import { DEFAULT_HOST_CONFIG, type PendingSession, type LocalContext, type SyncResult, type Step, type LocalPhase, type ManualFrom } from "./types";
import type { ProviderSetup } from "./types";

export function useOnboardingState({ setup }: { setup?: ProviderSetup } = {}) {
  const { t } = useI18n();
  const setPrefs = useAppStore((state) => state.setPrefs);
  const addInstance = useAppStore((state) => state.addInstance);
  const onboardingTarget = useAppStore((state) => state.onboardingTarget);
  const finishOnboarding = useAppStore((state) => state.finishOnboarding);
  const localRef = useRef<LocalContext | Pick<LocalContext, "api"> | null>(setup ?? null);
  const pendingRef = useRef<PendingSession | null>(null);
  const startedRef = useRef(false);

  const [step, setStep] = useState<Step>(() =>
    setup ? "providers" : onboardingTarget === "remote" ? "remote" : "local",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const [localPhase, setLocalPhase] = useState<LocalPhase>("starting");
  const [address, setAddress] = useState("");
  const [codeInput, setCodeInput] = useState("");

  const [looking, setLooking] = useState(false);
  const [reports, setReports] = useState<ConnectorReport[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<SyncResult[]>([]);
  const [sources, setSources] = useState<string[]>([]);

  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [primary, setPrimary] = useState("");
  const [fallback, setFallback] = useState("");
  const [fallbackReasoning, setFallbackReasoning] = useState("");
  const [reasoning, setReasoning] = useState("");

  const [expanded, setExpanded] = useState(false);
  const [manualFrom, setManualFrom] = useState<ManualFrom>("providers");
  const [keyOptional, setKeyOptional] = useState(false);
  const [manualProvider, setManualProvider] = useState("oc-go");
  const [manualName, setManualName] = useState("");
  const [manualBaseUrl, setManualBaseUrl] = useState(DEFAULT_HOST_CONFIG.baseUrl);
  const [manualModel, setManualModel] = useState(DEFAULT_HOST_CONFIG.model);
  const [manualApiKey, setManualApiKey] = useState("");
  const [manualFound, setManualFound] = useState<string[]>([]);
  const [manualModelsError, setManualModelsError] = useState<string | null>(null);
  const [manualTest, setManualTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [lookingModels, setLookingModels] = useState(false);
  const [probing, setProbing] = useState(false);

  const [voiceDraft, setVoiceDraft] = useState<VoiceDraft>(DEFAULT_VOICE_DRAFT);
  const [voiceSaving, setVoiceSaving] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceFrom, setVoiceFrom] = useState<"models" | "manual">("models");
  const [voiceModels, setVoiceModels] = useState<VoiceModelsStatus | undefined>(undefined);
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft>(DEFAULT_MEMORY_DRAFT);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryModels, setMemoryModels] = useState<MemoryModelsStatus | undefined>(undefined);
  const [profileName, setProfileName] = useState("");
  const [sessionName, setSessionName] = useState("Kou");
  const voiceDownloading =
    voiceModels?.stt.state === "downloading" || voiceModels?.tts.state === "downloading";
  const memoryDownloading =
    memoryModels?.embedder.state === "downloading" ||
    memoryModels?.reranker.state === "downloading";

  useEffect(() => {
    if (step !== "voice" || !voiceDownloading) return;
    const timer = setInterval(() => {
      const context = localRef.current;
      if (!context) return;
      void (async () => {
        try {
          const current = await context.api.settings();
          if (current) setVoiceModels(current.voice.models);
        } catch {
          // The next poll or the Finish action reports a concrete failure.
        }
      })();
    }, 1000);
    return () => clearInterval(timer);
  }, [step, voiceDownloading]);

  useEffect(() => {
    if (step !== "memory" || !memoryDownloading) return;
    const timer = setInterval(() => {
      const context = localRef.current;
      if (!context) return;
      void (async () => {
        try {
          const current = await context.api.settings();
          if (current) setMemoryModels(current.memory.models);
        } catch {
          // The next poll or the Finish action reports a concrete failure.
        }
      })();
    }, 1000);
    return () => clearInterval(timer);
  }, [step, memoryDownloading]);

  const page = useRef<HTMLDivElement>(null);

  return { addInstance, address, busy, catalog, catalogError, codeInput, confirmRemove, error, expanded, fallback, fallbackReasoning, finishOnboarding, keyOptional, localPhase, localRef, page, looking, lookingModels, manualApiKey, manualBaseUrl, manualFound, manualFrom, manualModel, manualModelsError, manualName, manualProvider, manualTest, memoryDownloading, memoryDraft, memoryError, memoryModels, memorySaving, onboardingTarget, pendingRef, primary, probing, profileName, reasoning, reports, results, selected, sessionName, setAddress, setBusy, setCatalog, setCatalogError, setCodeInput, setConfirmRemove, setError, setExpanded, setFallback, setFallbackReasoning, setKeyOptional, setLocalPhase, setLooking, setLookingModels, setManualApiKey, setManualBaseUrl, setManualFound, setManualFrom, setManualModel, setManualModelsError, setManualName, setManualProvider, setManualTest, setMemoryDraft, setMemoryError, setMemoryModels, setMemorySaving, setPrefs, setPrimary, setProbing, setProfileName, setReasoning, setReports, setResults, setSelected, setSessionName, setSources, setStep, setVoiceDraft, setVoiceError, setVoiceFrom, setVoiceModels, setVoiceSaving, setup, sources, startedRef, step, t, voiceDownloading, voiceDraft, voiceError, voiceFrom, voiceModels, voiceSaving };
}

export type OnboardingState = ReturnType<typeof useOnboardingState>;
