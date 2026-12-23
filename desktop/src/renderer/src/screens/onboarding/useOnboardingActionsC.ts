import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingActionsA } from "./useOnboardingActionsA";
import type { OnboardingActionsB } from "./useOnboardingActionsB";
import type { HostConfig } from "../../../../shared/types";
import { ApiError } from "../../api/client";
import { draftFromSettings, localSttModelId, needsLocalReadiness, validateSttDraft, validateTtsDraft, voicePatchFromDraft } from "../../components/screens/voice";
import { draftFromMemorySettings, memoryNeedsLocal, memoryPatchFromDraft, prepareOptionsForMemoryDraft, validateMemoryDraft } from "../../components/screens/memory";
import { connectorOf, hostErrorText, normalizeHttpUrl, providerOfModel } from "../../components/screens/helpers";
import { getBridge } from "../../lib/bridge";
import { updateDefaultModelProfile } from "../../lib/modelProfiles";
import { waitForHostRunning } from "./types";

export function useOnboardingActionsC(ctx: OnboardingState & OnboardingActionsA & OnboardingActionsB) {
  const { activate, busy, catalog, fallback, fallbackReasoning, fetchManualModels, keyOptional, localRef, manualApiKey, manualFound, manualBaseUrl, manualModel, manualName, manualProvider, memoryDraft, memorySaving, pendingRef, primary, reasoning, setBusy, setError, setExpanded, setMemoryDraft, setMemoryError, setMemoryModels, setMemorySaving, setProfileName, setStep, setVoiceDraft, setVoiceError, setVoiceFrom, setVoiceModels, setVoiceSaving, setup, sources, t, voiceDraft, voiceSaving } = ctx;
  async function applyHostConfig(
    config: HostConfig,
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
      try {
        const current = await context.api.settings();
        if (current) {
          const draft = draftFromSettings(current);
          setVoiceDraft(draft);
          setVoiceModels(current.voice.models);
          const readiness = needsLocalReadiness(draft);
          if (readiness.stt || readiness.tts) {
            const options: { sttModel?: string; tts?: boolean } = {};
            if (readiness.stt) options.sttModel = localSttModelId(draft);
            if (readiness.tts) options.tts = true;
            setVoiceModels(await context.api.voicePrepare(options));
          }
          const memoryDraftNext = draftFromMemorySettings(current);
          setMemoryDraft(memoryDraftNext);
          setMemoryModels(current.memory.models);
          const memoryOptions = prepareOptionsForMemoryDraft(memoryDraftNext);
          if (
            memoryOptions.embedderModel !== undefined ||
            memoryOptions.rerankerModel !== undefined
          ) {
            setMemoryModels(await context.api.memoryPrepare(memoryOptions));
          }
        }
      } catch {
        // Defaults are fine; the voice and memory steps still work with local defaults.
      }
      setVoiceError(null);
      setMemoryError(null);
      setBusy(false);
      setExpanded(false);
      setStep("voice");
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
    setVoiceError(null);
    setVoiceFrom("models");
    const provider = modelValue ? providerOfModel(modelValue, "oc-go") : connectorOf(sources[0]!, "");
    const primarySource = sources.find((source) => connectorOf(source, "") === provider) ?? sources[0] ?? "";
    const config: HostConfig = {
      provider,
      baseUrl: "",
      model: modelValue,
      fallback: fallback.trim(),
      sources,
      apiKey: "",
      ...(primarySource
        ? { connector: connectorOf(primarySource, provider), source: primarySource }
        : {}),
    };
    const ok = await applyHostConfig(config, {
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
        setExpanded(true);
        setError(t("onboarding.providerModelRequired"));
        return;
      }
    }
    setBusy(true);
    setError(null);
    setVoiceError(null);
    setVoiceFrom("manual");
    const ok = await applyHostConfig({
      provider: manualProvider || "oc-go",
      ...(name ? { name } : {}),
      baseUrl,
      model: modelValue,
      apiKey,
    });
    if (!ok) setBusy(false);
  }

  async function finishVoice() {
    const context = localRef.current;
    if (!context || !("token" in context) || voiceSaving) return;
    const invalid = validateTtsDraft(voiceDraft) ?? validateSttDraft(voiceDraft);
    if (invalid) {
      setVoiceError(t(invalid));
      return;
    }
    setVoiceSaving(true);
    setVoiceError(null);
    try {
      const updated = await context.api.setSettings(voicePatchFromDraft(voiceDraft));
      setVoiceDraft(draftFromSettings(updated));
      setVoiceModels(updated.voice.models);
      const readiness = needsLocalReadiness(voiceDraft);
      if (readiness.stt || readiness.tts) {
        const options: { sttModel?: string; tts?: boolean } = {};
        if (readiness.stt) options.sttModel = localSttModelId(voiceDraft);
        if (readiness.tts) options.tts = true;
        setVoiceModels(await context.api.voicePrepare(options));
        for (;;) {
          const current = await context.api.settings();
          if (!current) throw new Error(t("onboarding.voiceFailed"));
          const models = current.voice.models;
          setVoiceModels(models);
          const sttError =
            readiness.stt && models.stt.state === "error"
              ? models.stt.error || t("onboarding.voiceFailed")
              : null;
          const ttsError =
            readiness.tts && models.tts.state === "error"
              ? models.tts.error || t("onboarding.voiceFailed")
              : null;
          const failure = sttError ?? ttsError;
          if (failure) {
            throw new Error(t("onboarding.voiceLocalFailed", { error: failure }));
          }
          const sttDone = !readiness.stt || models.stt.state === "ready";
          const ttsDone = !readiness.tts || models.tts.state === "ready";
          if (sttDone && ttsDone) break;
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      setExpanded(false);
      setVoiceSaving(false);
      setStep("memory");
    } catch (caught) {
      setVoiceError(
        caught instanceof ApiError
          ? caught.message
          : caught instanceof Error
            ? caught.message
            : t("onboarding.voiceFailed"),
      );
      setVoiceSaving(false);
    }
  }

  async function finishMemory() {
    const context = localRef.current;
    if (!context || !("token" in context) || memorySaving) return;
    const invalid = validateMemoryDraft(memoryDraft);
    if (invalid) {
      setMemoryError(t(invalid));
      return;
    }
    setMemorySaving(true);
    setMemoryError(null);
    try {
      const updated = await context.api.setSettings(memoryPatchFromDraft(memoryDraft));
      const saved = draftFromMemorySettings(updated);
      setMemoryDraft(saved);
      setMemoryModels(updated.memory.models);
      const readiness = memoryNeedsLocal(saved);
      if (readiness.embedder || readiness.reranker) {
        const options = prepareOptionsForMemoryDraft(saved);
        setMemoryModels(await context.api.memoryPrepare(options));
        for (;;) {
          const current = await context.api.settings();
          if (!current) throw new Error(t("onboarding.memoryFailed"));
          const models = current.memory.models;
          setMemoryModels(models);
          const embedderError =
            readiness.embedder && models.embedder.state === "error"
              ? models.embedder.error || t("onboarding.memoryFailed")
              : null;
          const rerankerError =
            readiness.reranker && models.reranker.state === "error"
              ? models.reranker.error || t("onboarding.memoryFailed")
              : null;
          const failure = embedderError ?? rerankerError;
          if (failure) {
            throw new Error(t("onboarding.memoryLocalFailed", { error: failure }));
          }
          const embedderDone = !readiness.embedder || models.embedder.state === "ready";
          const rerankerDone = !readiness.reranker || models.reranker.state === "ready";
          if (embedderDone && rerankerDone) break;
          await new Promise((resolve) => setTimeout(resolve, 800));
        }
      }
      pendingRef.current = {
        api: context.api,
        token: context.token,
        baseUrl: context.localUrl,
        instanceName: context.instanceName,
        mode: "local",
      };
      setProfileName(context.instanceName);
      setMemorySaving(false);
      setStep("session");
    } catch (caught) {
      setMemoryError(
        caught instanceof ApiError
          ? caught.message
          : caught instanceof Error
            ? caught.message
            : t("onboarding.memoryFailed"),
      );
      setMemorySaving(false);
    }
  }


  return { applyHostConfig, finishMemory, finishVoice, saveManual, saveModels };
}

export type OnboardingActionsC = ReturnType<typeof useOnboardingActionsC>;
