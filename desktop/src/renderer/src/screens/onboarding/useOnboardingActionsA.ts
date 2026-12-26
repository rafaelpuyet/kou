import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingTalk } from "./useOnboardingTalk";
import { useEffect } from "react";
import { ApiError, KouApi, TimeoutError } from "../../api/client";
import type { ConnectorTest, PairResult } from "../../api/models";
import { draftFromSettings, prepareOptionsForDraft } from "../../components/screens/voice";
import { draftFromMemorySettings, prepareOptionsForMemoryDraft } from "../../components/screens/memory";
import { hostErrorText, normalizeHttpUrl } from "../../components/screens/helpers";
import { getBridge } from "../../lib/bridge";
import { normalizeSessionName, sessionErrorKey, validateSessionName } from "../../lib/sessions";
import { DEFAULT_HOST_CONFIG, waitForHostRunning } from "./types";

export function useOnboardingActionsA(ctx: OnboardingState & OnboardingTalk) {
  const { page, addInstance, address, busy, codeInput, enterSessions, firstRun, localRef, onboardingTarget, pendingRef, profileName, refreshSetup, sessionName, setBusy, setCodeInput, setError, setExpanded, setLocalPhase, setLooking, setPrefs, setProfileName, setReports, setSelected, setSessionFrom, setSources, setStep, setup, startedRef, t } = ctx;
  /** Local voice and memory models download on the server while setup goes on. */
  async function prepareLocalModels(api: KouApi) {
    try {
      const settings = await api.settings();
      if (!settings) return;
      const voice = prepareOptionsForDraft(draftFromSettings(settings));
      if (voice.sttModel || voice.tts) await api.voicePrepare(voice);
      const memory = prepareOptionsForMemoryDraft(draftFromMemorySettings(settings));
      if (memory.embedderModel || memory.rerankerModel) await api.memoryPrepare(memory);
    } catch {
      // Settings reports the state of each model and lets the person retry.
    }
  }

  async function openLocalSession(from: "providers" | "models" | "manual") {
    const context = localRef.current;
    if (!context || !("token" in context)) return;
    pendingRef.current = {
      api: context.api,
      token: context.token,
      baseUrl: context.localUrl,
      instanceName: context.instanceName,
      mode: "local",
    };
    void prepareLocalModels(context.api);
    setProfileName(context.instanceName);
    setSessionFrom(from);
    setExpanded(false);
    await enterSessions(from === "providers");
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
      const saved = await host.config();
      const configured = Boolean(saved?.model?.trim());
      if (saved == null) {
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
      setError(null);
      void loadConnectors(authed);
      if (configured) {
        setSources(saved?.sources ?? (saved?.source ? [saved.source] : []));
        await openLocalSession("providers");
        return;
      }
      void refreshSetup();
      setBusy(false);
      setStep("providers");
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
      setError(null);
      await enterSessions(true);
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
      if (firstRun && firstRun.step !== "done") {
        await pending.api.setupFinish([{ name: normalized }]);
      } else {
        const sessions = await pending.api.listSessions();
        const current = sessions.find((session) => session.default) ?? sessions[0];
        if (current && current.name !== normalized) {
          await pending.api.renameSession(current.id, normalized);
        }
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


  return { connectRemote, loadConnectors, openLocalSession, pairErrorText, pasteCode, prepareLocalModels, sessionErrorText, startLocal, submitSessionName, testReason, toggleReport };
}

export type OnboardingActionsA = ReturnType<typeof useOnboardingActionsA>;
