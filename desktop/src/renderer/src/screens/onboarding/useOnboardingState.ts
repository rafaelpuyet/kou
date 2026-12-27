import type { ConnectorReport, ModelCatalog } from "../../api/models";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";
import { useRef, useState } from "react";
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
  const [address, setAddress] = useState(() => useAppStore.getState().linkAddress);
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

  const [sessionFrom, setSessionFrom] = useState<"providers" | "models" | "manual">("models");
  const [profileName, setProfileName] = useState("");
  const [sessionName, setSessionName] = useState("Kou");
  const page = useRef<HTMLDivElement>(null);

  return { addInstance, address, busy, catalog, catalogError, codeInput, confirmRemove, error, expanded, fallback, fallbackReasoning, finishOnboarding, keyOptional, localPhase, localRef, page, looking, lookingModels, manualApiKey, manualBaseUrl, manualFound, manualFrom, manualModel, manualModelsError, manualName, manualProvider, manualTest, onboardingTarget, pendingRef, primary, probing, profileName, reasoning, reports, results, selected, sessionFrom, sessionName, setAddress, setBusy, setCatalog, setCatalogError, setCodeInput, setConfirmRemove, setError, setExpanded, setFallback, setFallbackReasoning, setKeyOptional, setLocalPhase, setLooking, setLookingModels, setManualApiKey, setManualBaseUrl, setManualFound, setManualFrom, setManualModel, setManualModelsError, setManualName, setManualProvider, setManualTest, setPrefs, setPrimary, setProbing, setProfileName, setReasoning, setReports, setResults, setSelected, setSessionFrom, setSessionName, setSources, setStep, setup, sources, startedRef, step, t };
}

export type OnboardingState = ReturnType<typeof useOnboardingState>;
