import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingActionsA } from "./useOnboardingActionsA";
import type { OnboardingActionsB } from "./useOnboardingActionsB";
import type { HostConfig } from "../../../../shared/types";
import { connectorOf, hostErrorText, normalizeHttpUrl, providerOfModel } from "../../components/screens/helpers";
import { getBridge } from "../../lib/bridge";
import { updateDefaultModelProfile } from "../../lib/modelProfiles";
import { waitForHostRunning } from "./types";

export function useOnboardingActionsC(ctx: OnboardingState & OnboardingActionsA & OnboardingActionsB) {
  const { activate, busy, catalog, fallback, fallbackReasoning, fetchManualModels, keyOptional, localRef, manualApiKey, manualFound, manualBaseUrl, manualModel, manualName, manualProvider, openLocalSession, primary, reasoning, setBusy, setError, setup, sources, t } = ctx;
  async function applyHostConfig(
    config: HostConfig,
    from: "models" | "manual",
    options: { reasoning?: string; fallbackReasoning?: string } = {},
  ) {
    const context = localRef.current;
    const kou = getBridge();
    if (!context || !kou) {
      setError(t("onboarding.localFailed"));
      return false;
    }
    if (setup) return activate(config);
    try {
      await kou.host.saveConfig(config);
      let status = await kou.host.status();
      if (status.state === "stopped" && status.enabled) {
        status = await kou.host.start();
      }
      status = await waitForHostRunning(kou.host);
      if (status.state !== "running") {
        const detail = hostErrorText(status.error, t);
        setError(t("onboarding.providerError", { error: detail || t("onboarding.localFailed") }));
        return false;
      }
      if (config.provider.trim() !== "" && config.model.trim() !== "") {
        await updateDefaultModelProfile(context.api, {
          provider: config.provider.trim(),
          model: config.model.trim(),
          fallback: config.fallback?.trim() ?? "",
          ...(options.reasoning?.trim() ? { reasoning: options.reasoning.trim() } : {}),
          ...(options.fallbackReasoning?.trim()
            ? { fallbackReasoning: options.fallbackReasoning.trim() }
            : {}),
        });
      }
      await openLocalSession(from);
      return true;
    } catch (caught) {
      setError(
        t("onboarding.providerError", {
          error: caught instanceof Error ? caught.message : t("common.error"),
        }),
      );
      return false;
    }
  }

  async function saveModels() {
    const context = localRef.current;
    if (!context || busy) return;
    const modelValue = primary.trim();
    // Linked accounts whose list did not load can go on without a model and choose it later.
    const listed = catalog?.providers.some((entry) => entry.models.length > 0) ?? false;
    if (!modelValue && (listed || sources.length === 0)) {
      setError(t("onboarding.providerModelRequired"));
      return;
    }
    setBusy(true);
    setError(null);
    // A provider set up by hand before a restart keeps its address and key.
    const saved = !setup && sources.length === 0 ? await getBridge()?.host.config() : null;
    const provider = modelValue ? providerOfModel(modelValue, saved?.provider || "oc-go") : connectorOf(sources[0]!, "");
    const primarySource = sources.find((source) => connectorOf(source, "") === provider) ?? sources[0] ?? "";
    const config: HostConfig = {
      provider,
      baseUrl: "",
      model: modelValue,
      fallback: fallback.trim(),
      sources,
      apiKey: "",
      ...(saved && saved.provider === provider ? { ...saved, model: modelValue, fallback: fallback.trim() } : {}),
      ...(primarySource
        ? { connector: connectorOf(primarySource, provider), source: primarySource }
        : {}),
    };
    const ok = await applyHostConfig(config, "models", {
      reasoning: reasoning.trim(),
      fallbackReasoning: fallbackReasoning.trim(),
    });
    if (!ok) setBusy(false);
  }

  async function saveManual() {
    const context = localRef.current;
    if (!context || busy) return;
    const baseUrl = manualBaseUrl.trim();
    const modelValue = manualModel.trim();
    const apiKey = manualApiKey.trim();
    const name = manualName.trim();
    if (!baseUrl) {
      setError(t("onboarding.providerUrlRequired"));
      return;
    }
    if (!normalizeHttpUrl(baseUrl)) {
      setError(t("onboarding.urlInvalid"));
      return;
    }
    if (!apiKey && !keyOptional) {
      setError(t("onboarding.providerKeyRequired"));
      return;
    }
    if (!modelValue && apiKey) {
      const found = manualFound.length > 0 ? manualFound : await fetchManualModels();
      if (found.length > 0) {
        // The first time the list only appears; from then on, choosing from it is what is missing.
        setError(manualFound.length > 0 ? t("onboarding.providerModelRequired") : null);
        return;
      }
    }
    setBusy(true);
    setError(null);
    const ok = await applyHostConfig({
      provider: manualProvider || "oc-go",
      ...(name ? { name } : {}),
      baseUrl,
      model: modelValue,
      apiKey,
    }, "manual");
    if (!ok) setBusy(false);
  }

  return { applyHostConfig, saveManual, saveModels };
}

export type OnboardingActionsC = ReturnType<typeof useOnboardingActionsC>;
