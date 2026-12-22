import type { OnboardingState } from "./useOnboardingState";
import { useEffect } from "react";
import { ApiError, KouApi, TimeoutError } from "../../api/client";
import type { ConnectorTest, PairResult } from "../../api/models";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../api/models";
import { localSttModelId, type VoiceDraft } from "../../components/screens/voice";
import type { MemoryDraft, MemoryPrepareOptions } from "../../components/screens/memory";
import { hostErrorText, normalizeHttpUrl } from "../../components/screens/helpers";
import { getBridge } from "../../lib/bridge";
import { normalizeSessionName, sessionErrorKey, validateSessionName } from "../../lib/sessions";
import { DEFAULT_HOST_CONFIG, waitForHostRunning } from "./types";

export function useOnboardingActionsA(ctx: OnboardingState) {
  const { page, addInstance, address, busy, codeInput, localRef, memoryDraft, onboardingTarget, pendingRef, profileName, sessionName, setBusy, setCodeInput, setError, setLocalPhase, setLooking, setMemoryDraft, setMemoryError, setMemoryModels, setPrefs, setProfileName, setReports, setSelected, setStep, setVoiceDraft, setVoiceError, setVoiceModels, setup, startedRef, t, voiceDraft } = ctx;
  async function prepareOnboardingVoice(options: { sttModel?: string; tts?: boolean }) {
    const context = localRef.current;
    if (!context) return;
    setVoiceError(null);
    try {
      setVoiceModels(await context.api.voicePrepare(options));
    } catch {
      // The status chips and Finish action surface any provisioning failure.
    }
  }

  function changeVoiceDraft(patch: Partial<VoiceDraft>) {
    const next = { ...voiceDraft, ...patch };
    setVoiceDraft(next);
    setVoiceError(null);
    if (
      next.sttProvider === "local" &&
      (patch.sttProvider !== undefined || patch.sttModel !== undefined)
    ) {
      void prepareOnboardingVoice({ sttModel: localSttModelId(next) });
    } else if (next.engine === "phonon" && patch.engine !== undefined) {
      void prepareOnboardingVoice({ tts: true });
    }
  }

  async function prepareOnboardingMemory(options: MemoryPrepareOptions) {
    const context = localRef.current;
    if (!context) return;
    setMemoryError(null);
    try {
      setMemoryModels(await context.api.memoryPrepare(options));
    } catch {
      // The status chips and Finish action surface any provisioning failure.
    }
  }

  function changeMemoryDraft(patch: Partial<MemoryDraft>) {
    const next = { ...memoryDraft, ...patch };
    setMemoryDraft(next);
    setMemoryError(null);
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
      void prepareOnboardingMemory(options);
    }
  }

  function pairErrorText(caught: unknown): string {
    if (caught instanceof ApiError) {
      if (caught.status === 401) return t("onboarding.codeExpired");
      if (caught.status === 409) return caught.message || t("common.error");
      return t("onboarding.pairFailed", { error: caught.message });
    }
    if (caught instanceof TimeoutError) {
      return t("onboarding.pairFailed", { error: t("error.timeout") });
    }
    return t("onboarding.pairFailed", { error: t("error.network") });
  }

  async function startLocal() {
    if (busy) return;
    setStep("local");
    setBusy(true);
    setError(null);
    setLocalPhase("starting");
    const kou = getBridge();
    if (!kou) {
      setError(t("onboarding.localFailed"));
      setBusy(false);
      return;
    }
    try {
      await setPrefs({ hostEnabled: true });
      const host = kou.host;
      if ((await host.config()) == null) {
        await host.saveConfig({ ...DEFAULT_HOST_CONFIG });
      }
      await host.start();
      const status = await waitForHostRunning(host);
      if (status.state !== "running") {
        const detail = hostErrorText(status.error, t);
        setError(detail ? `${t("onboarding.localFailed")} ${detail}` : t("onboarding.localFailed"));
        setBusy(false);
        return;
      }
      setLocalPhase("waitingCode");
      const code = await host.waitForPairCode(25000);
      if (!code) {
        setError(`${t("onboarding.localFailed")} ${t("settings.serverPairCodeNone")}`);
        setBusy(false);
        return;
      }
      setLocalPhase("pairing");
      const publicKey = await kou.deviceKey.publicKey();
      const baseUrl = status.localUrl;
      const anonymous = new KouApi({ baseUrl, token: "" });
      let paired: PairResult;
      try {
        paired = await anonymous.pair(code, "Kou desktop", publicKey);
      } catch (caught) {
        setError(pairErrorText(caught));
        setBusy(false);
        return;
      }
      const authed = new KouApi({ baseUrl, token: paired.token });
      await authed.registerDeviceKey(publicKey).catch(() => undefined);
      localRef.current = {
        api: authed,
        token: paired.token,
        localUrl: baseUrl,
        instanceName: paired.instanceName.trim() || "Kou",
      };
      setBusy(false);
      setError(null);
      setStep("providers");
      void loadConnectors(authed);
    } catch {
      setError(t("onboarding.localFailed"));
      setBusy(false);
    }
  }

  useEffect(() => {
    if (startedRef.current) return;
    if (setup) {
      startedRef.current = true;
      void loadConnectors(setup.api);
      return;
    }
    if (onboardingTarget === "remote") return;
    startedRef.current = true;
    void startLocal();
  }, [onboardingTarget, setup]);

  async function pasteCode() {
    if (busy) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        setError(t("onboarding.pasteFailed"));
        return;
      }
      setCodeInput(text.toUpperCase());
      setError(null);
    } catch {
      setError(t("onboarding.pasteFailed"));
    }
  }

  async function connectRemote() {
    if (busy) return;
    setError(null);
    if (!address.trim()) {
      page.current?.querySelector<HTMLInputElement>("#onboarding-address")?.focus();
      setError(t("onboarding.addressRequired"));
      return;
    }
    const baseUrl = normalizeHttpUrl(address);
    if (!baseUrl) {
      page.current?.querySelector<HTMLInputElement>("#onboarding-address")?.select();
      setError(t("onboarding.urlInvalid"));
      return;
    }
    const code = codeInput.trim().toUpperCase();
    if (!code) {
      page.current?.querySelector<HTMLInputElement>("#onboarding-code")?.focus();
      setError(t("onboarding.codeRequired"));
      return;
    }
    setBusy(true);
    try {
      const kou = getBridge();
      const anonymous = new KouApi({ baseUrl, token: "" });
      if (!(await anonymous.health())) {
        setError(t("onboarding.pairFailed", { error: t("error.network") }));
        setBusy(false);
        return;
      }
      let publicKey: string | undefined;
      try {
        publicKey = kou ? await kou.deviceKey.publicKey() : undefined;
      } catch {
        publicKey = undefined;
      }
      const paired = await anonymous.pair(code, "Kou desktop", publicKey);
      const instanceName = paired.instanceName.trim() || "Kou";
      pendingRef.current = {
        api: new KouApi({ baseUrl, token: paired.token }),
        token: paired.token,
        baseUrl,
        instanceName,
        mode: "remote",
      };
      setProfileName(instanceName);
      setBusy(false);
      setError(null);
      setStep("session");
    } catch (caught) {
      setError(pairErrorText(caught));
      setBusy(false);
      if (caught instanceof ApiError && caught.status === 401) {
        requestAnimationFrame(() =>
          page.current?.querySelector<HTMLInputElement>("#onboarding-code")?.select(),
        );
      }
    }
  }

  function sessionErrorText(caught: unknown): string {
    if (caught instanceof ApiError) {
      const key = sessionErrorKey(caught);
      if (key !== "common.error") return t(key);
      return t("onboarding.sessionFailed", { error: caught.message });
    }
    if (caught instanceof TimeoutError) {
      return t("onboarding.sessionFailed", { error: t("error.timeout") });
    }
    return t("onboarding.sessionFailed", { error: t("error.network") });
  }

  async function submitSessionName() {
    const pending = pendingRef.current;
    if (!pending || busy) return;
    const profile = profileName.trim();
    if (!profile) {
      setError(t("onboarding.profileRequired"));
      return;
    }
    const normalized = normalizeSessionName(sessionName);
    const invalid = validateSessionName(normalized);
    if (invalid) {
      setError(t(invalid));
      return;
    }
    setBusy(true);
    setError(null);
    let instanceName = pending.instanceName;
    if (profile !== instanceName) {
      try {
        instanceName = (await pending.api.renameInstance(profile)).trim() || profile;
      } catch (caught) {
        const detail =
          caught instanceof ApiError
            ? caught.message
            : caught instanceof TimeoutError
              ? t("error.timeout")
              : t("error.network");
        setError(t("onboarding.profileFailed", { error: detail }));
        setBusy(false);
        return;
      }
      pending.instanceName = instanceName;
    }
    try {
      const sessions = await pending.api.listSessions();
      const current = sessions.find((session) => session.default) ?? sessions[0];
      if (current && current.name !== normalized) {
        await pending.api.renameSession(current.id, normalized);
      }
      await addInstance({
        name: instanceName,
        baseUrl: pending.baseUrl,
        mode: pending.mode,
        token: pending.token,
      });
    } catch (caught) {
      setError(sessionErrorText(caught));
      setBusy(false);
    }
  }

  async function loadConnectors(api: KouApi) {
    setLooking(true);
    setError(null);
    setReports(null);
    try {
      const list = await api.connectors(true);
      setReports(list);
      const next = new Set<string>();
      for (const report of list) {
        if (report.sources.some((source) => source.status === "ready")) next.add(report.id);
      }
      setSelected(setup ? new Set<string>() : next);
    } catch {
      setReports([]);
      setError(t("onboarding.connectorsFailed"));
    } finally {
      setLooking(false);
    }
  }

  function toggleReport(id: string) {
    if (busy) return;
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function testReason(test: ConnectorTest): string {
    const model = test.model ? ` · ${test.model}` : "";
    return `${test.error && test.error !== "test_failed" ? test.error : t("onboarding.providerTestUnknown")}${model}`;
  }


  return { changeMemoryDraft, changeVoiceDraft, connectRemote, loadConnectors, pairErrorText, pasteCode, prepareOnboardingMemory, prepareOnboardingVoice, sessionErrorText, startLocal, submitSessionName, testReason, toggleReport };
}

export type OnboardingActionsA = ReturnType<typeof useOnboardingActionsA>;
