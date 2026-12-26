import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingTalk } from "./useOnboardingTalk";
import type { OnboardingActionsA } from "./useOnboardingActionsA";
import type { ProviderSummary, HostConfig } from "../../../../shared/types";
import { ApiError } from "../../api/client";
import { connectorOf, normalizeHttpUrl, PAY_PER_USE_PROVIDER } from "../../components/screens/helpers";
import { getBridge } from "../../lib/bridge";
import { updateDefaultModelProfile } from "../../lib/modelProfiles";
import { DEFAULT_HOST_CONFIG, HOSTED_BASE_URLS, type SyncResult, type ManualFrom } from "./types";

export function useOnboardingActionsB(ctx: OnboardingState & OnboardingTalk & OnboardingActionsA) {
  const { busy, fallbackReasoning, localRef, lookingModels, sessionFrom, manualApiKey, manualBaseUrl, manualModel, probing, reasoning, reports, selected, setBusy, setCatalog, setCatalogError, setConfirmRemove, setError, setExpanded, setFallback, setFallbackReasoning, setKeyOptional, setLookingModels, setManualApiKey, setManualBaseUrl, setManualFound, setManualFrom, setManualModel, setManualModelsError, setManualName, setManualProvider, setManualTest, setPrimary, setProbing, setReasoning, setResults, setSources, setStep, setup, t, testReason } = ctx;
  async function runSync() {
    const context = localRef.current;
    if (!context || busy) return;
    setStep("sync");
    setBusy(true);
    setError(null);
    setResults([]);
    setSources([]);
    const synced: SyncResult[] = [];
    const good: string[] = [];
    const chosen = (reports ?? []).filter((report) => selected.has(report.id));
    for (const report of chosen) {
      for (const source of report.sources.filter((entry) => entry.status === "ready")) {
        const connector = connectorOf(source.id, report.id);
        try {
          const imported = await context.api.importConnector(connector, source.id);
          const test = imported.test;
          const ok = test == null || test.ok;
          const reason = test && !test.ok ? testReason(test) : null;
          synced.push({
            sourceId: source.id,
            label: source.label,
            provider: imported.credential.provider || source.provider || report.id,
            ok,
            reason,
          });
          good.push(source.id);
        } catch (caught) {
          synced.push({
            sourceId: source.id,
            label: source.label,
            provider: source.provider || report.id,
            ok: false,
            reason:
              caught instanceof ApiError ? caught.message : t("onboarding.providerImportFailed"),
          });
        }
        setResults([...synced]);
      }
    }
    setSources(good);
    setBusy(false);
    if (good.length === 0) setError(t("onboarding.providerSyncFailed"));
    else if (synced.every((result) => result.ok)) await loadCatalog();
  }

  async function loadCatalog() {
    const context = localRef.current;
    if (!context) return;
    setExpanded(false);
    setStep("models");
    setBusy(true);
    setError(null);
    setCatalogError(null);
    setCatalog(null);
    try {
      const next = await context.api.models();
      setCatalog(next);
      const providers = next?.providers ?? [];
      const firstProvider = providers.find((provider) => provider.name !== PAY_PER_USE_PROVIDER) ?? providers[0];
      const firstModel = firstProvider?.models[0]?.id ?? "";
      const current = next?.currentModel ?? "";
      const hasCurrent =
        current !== "" &&
        providers.some((provider) => provider.models.some((entry) => entry.id === current));
      setPrimary(hasCurrent ? current : firstModel);
      if (!hasCurrent && !firstModel) setExpanded(true);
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
      setExpanded(true);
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
    setExpanded(Boolean(setup) || !optionalKey);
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

  async function activate(next: HostConfig | number) {
    const host = getBridge()?.host;
    if (!setup || !host) return false;
    setBusy(true);
    setError(null);
    setConfirmRemove(null);
    try {
      const { model, fallback } = setup.current;
      const chosen = await host.switchProvider(next, { model, fallback });
      const chosenFallback = chosen.fallback?.trim() ?? "";
      try {
        if (chosen.model.trim() !== "") await updateDefaultModelProfile(setup.api, {
          provider: chosen.provider.trim(),
          model: chosen.model,
          fallback: chosenFallback === chosen.model.trim() ? "" : chosenFallback,
          ...(typeof next !== "number" && reasoning.trim() ? { reasoning: reasoning.trim() } : {}),
          ...(typeof next !== "number" && fallbackReasoning.trim()
            ? { fallbackReasoning: fallbackReasoning.trim() }
            : {}),
        });
      } catch (error) {
        await host.switchProvider(0, { model: chosen.model, fallback: chosen.fallback });
        throw error;
      }
      setup.finish(true);
      return true;
    } catch (caught) {
      const detail = caught instanceof Error && caught.message ? ` ${caught.message}` : "";
      setError(`${t("settings.providerFailed")}${detail}`);
      setBusy(false);
      return false;
    }
  }

  async function removeProvider(item: ProviderSummary & { slot: number }) {
    if (!setup || busy) return;
    const provider = item.provider.trim();
    if (provider === "") return;
    const host = getBridge()?.host;
    if (!host) {
      setError(t("settings.providerRemoveFailed"));
      return;
    }
    setBusy(true);
    setError(null);
    setConfirmRemove(null);
    try {
      await setup.api.removeProvider(provider);
      if (item.slot < 0) await host.clearActiveProvider();
      else await host.removeProvider(item.slot);
      setup.finish(true);
    } catch (caught) {
      const detail = caught instanceof Error && caught.message ? ` ${caught.message}` : "";
      setError(`${t("settings.providerRemoveFailed")}${detail}`);
      setBusy(false);
    }
  }


  return { activate, changeManualProvider, changeModel, fetchManualModels, loadCatalog, openManual, pasteApiKey, probeManualModel, removeProvider, runSync };
}

export type OnboardingActionsB = ReturnType<typeof useOnboardingActionsB>;
