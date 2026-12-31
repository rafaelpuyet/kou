import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingTalk } from "./useOnboardingTalk";
import type { OnboardingActionsA } from "./useOnboardingActionsA";
import { ApiError } from "../../api/client";
import { normalizeHttpUrl, PAY_PER_USE_PROVIDER } from "../../components/screens/helpers";
import { HOSTED_BASE_URLS } from "../../../../shared/providers";
import { planFailure, planName } from "../../components/screens/providers/plans";
import { linkAccounts, type SyncResult } from "../../lib/accounts";
import { DEFAULT_HOST_CONFIG, type ManualFrom } from "./types";

export function useOnboardingActionsB(ctx: OnboardingState & OnboardingTalk & OnboardingActionsA) {
  const { busy, localRef, lookingModels, sessionFrom, manualApiKey, manualBaseUrl, manualModel, plans, probing, reports, selected, selectedPlans, setBusy, setCatalog, setCatalogError, setError, setFallback, setFallbackReasoning, setKeyOptional, setLookingModels, setManualApiKey, setManualBaseUrl, setManualFound, setManualFrom, setManualModel, setManualModelsError, setManualName, setManualProvider, setManualTest, setPrimary, setProbing, setReasoning, setResults, setSources, setStep, t } = ctx;
  async function runSync() {
    const context = localRef.current;
    if (!context || busy) return;
    setStep("sync");
    setBusy(true);
    setError(null);
    setResults([]);
    setSources([]);
    const started: SyncResult[] = [];
    for (const { id, enabled } of plans.filter((plan) => selectedPlans.has(plan.id))) {
      const failure = enabled ? null : await context.api.setClient(id, { enabled: true }).then(() => null, (caught) => planFailure(caught, id, t));
      started.push({ sourceId: `plan:${id}`, label: planName(id, t), provider: id, linked: failure === null, ok: failure === null, reason: failure });
      setResults([...started]);
    }
    const chosen = (reports ?? []).filter((report) => selected.has(report.id));
    const linked = await linkAccounts(context.api, chosen, t, (results) => setResults([...started, ...results]));
    const synced = [...started, ...linked];
    setSources(linked.filter((result) => result.linked).map((result) => result.sourceId));
    setBusy(false);
    if (!synced.some((result) => result.linked)) setError(t("onboarding.providerSyncFailed"));
    else if (synced.every((result) => result.ok)) await loadCatalog();
  }

  async function loadCatalog() {
    const context = localRef.current;
    if (!context) return;
    setStep("models");
    setBusy(true);
    setError(null);
    setCatalogError(null);
    setCatalog(null);
    try {
      const next = await context.api.models();
      const providers = (next?.providers ?? []).filter((provider) => provider.models.length > 0);
      setCatalog(next && { ...next, providers });
      const firstProvider = providers.find((provider) => provider.name !== PAY_PER_USE_PROVIDER) ?? providers[0];
      const firstModel = firstProvider?.models[0]?.id ?? "";
      const current = next?.currentModel ?? "";
      const hasCurrent =
        current !== "" &&
        providers.some((provider) => provider.models.some((entry) => entry.id === current));
      setPrimary(hasCurrent ? current : firstModel);
      setFallback("");
      setFallbackReasoning("");
      setReasoning("");
    } catch {
      setCatalogError(t("onboarding.providerCatalogFailed"));
    } finally {
      setBusy(false);
    }
  }

  function changeModel() {
    if (sessionFrom === "manual") {
      setStep("manual");
    } else void loadCatalog();
  }

  function openManual(optionalKey: boolean, from: ManualFrom) {
    if (busy) return;
    setKeyOptional(optionalKey);
    setManualFrom(from);
    setManualProvider("oc-go");
    setManualName("");
    setManualBaseUrl(DEFAULT_HOST_CONFIG.baseUrl);
    setManualModel("");
    setManualApiKey("");
    setManualFound([]);
    setManualModelsError(null);
    setManualTest(null);
    setError(null);
    setStep("manual");
  }

  function changeManualProvider(next: string) {
    setManualProvider(next);
    setManualBaseUrl(HOSTED_BASE_URLS[next] ?? "");
    setManualModel("");
    setManualApiKey("");
    setManualFound([]);
    setManualModelsError(null);
    setManualTest(null);
    setError(null);
  }

  async function pasteApiKey() {
    if (busy) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setError(t("onboarding.pasteFailed"));
        return;
      }
      setManualApiKey(text);
      setManualTest(null);
      setError(null);
    } catch {
      setError(t("onboarding.pasteFailed"));
    }
  }

  async function fetchManualModels(): Promise<string[]> {
    const context = localRef.current;
    if (!context || lookingModels) return [];
    if (!manualBaseUrl.trim()) {
      setManualModelsError(t("onboarding.providerUrlRequired"));
      return [];
    }
    const base = normalizeHttpUrl(manualBaseUrl);
    if (!base) {
      setManualModelsError(t("onboarding.urlInvalid"));
      return [];
    }
    setLookingModels(true);
    setManualModelsError(null);
    setManualFound([]);
    try {
      const models = await context.api.providerModels(base, manualApiKey.trim());
      setManualFound(models);
      if (models.length === 0) setManualModelsError(t("onboarding.providerNoModels"));
      return models;
    } catch (caught) {
      setManualModelsError(
        caught instanceof ApiError ? caught.message : t("onboarding.providerModelsFailed"),
      );
      return [];
    } finally {
      setLookingModels(false);
    }
  }

  async function probeManualModel() {
    const context = localRef.current;
    if (!context || probing) return;
    const base = normalizeHttpUrl(manualBaseUrl);
    if (!base) {
      const reason = manualBaseUrl.trim()
        ? t("onboarding.urlInvalid")
        : t("onboarding.providerUrlRequired");
      setManualTest({ ok: false, text: t("onboarding.providerTestFail", { error: reason }) });
      return;
    }
    const modelValue = manualModel.trim();
    if (!modelValue) {
      setManualTest({
        ok: false,
        text: t("onboarding.providerTestFail", { error: t("onboarding.providerModelRequired") }),
      });
      return;
    }
    setProbing(true);
    setManualTest(null);
    try {
      const result = await context.api.probeProvider(base, modelValue, manualApiKey.trim());
      setManualTest(
        result.ok
          ? { ok: true, text: t("onboarding.providerTestOk", { ms: result.ms }) }
          : {
              ok: false,
              text: t("onboarding.providerTestFail", {
                error: result.error ?? t("onboarding.providerProbeFailed"),
              }),
            },
      );
    } catch (caught) {
      setManualTest({
        ok: false,
        text: t("onboarding.providerTestFail", {
          error: caught instanceof ApiError ? caught.message : t("onboarding.providerProbeFailed"),
        }),
      });
    } finally {
      setProbing(false);
    }
  }


  return { changeManualProvider, changeModel, fetchManualModels, loadCatalog, openManual, pasteApiKey, probeManualModel, runSync };
}

export type OnboardingActionsB = ReturnType<typeof useOnboardingActionsB>;
