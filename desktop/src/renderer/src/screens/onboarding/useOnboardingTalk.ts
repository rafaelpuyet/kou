import { useEffect, useRef, useState } from "react";
import { ApiError, type KouApi } from "../../api/client";
import type { SetupSession, SetupState } from "../../api/models";
import { openSessionById } from "../../session/manager";
import type { OnboardingState } from "./useOnboardingState";

const POLL_MS = 2000;
export const MAX_MESSAGE = 4000;

interface SentMessage {
  text: string;
  /** How many messages there were before it. */
  from: number;
  error: string | null;
}

function arrived(state: SetupState | null, sent: SentMessage): boolean {
  return state?.messages.slice(sent.from).some(({ role, text }) => role === "user" && text.trim() === sent.text) ?? false;
}

/** After a cut connection the server may still be writing the reply. */
async function lateReply(api: KouApi, sent: SentMessage): Promise<SetupState | null> {
  for (;;) {
    const state = await api.setupState().catch(() => null);
    if (state === null || arrived(state, sent)) return state;
    if (!state.busy) return null;
    await new Promise((done) => setTimeout(done, POLL_MS));
  }
}

/** The part of the first run that the server keeps: the model test and the conversation about sessions. */
export function useOnboardingTalk(ctx: OnboardingState) {
  const { addInstance, busy, error, localRef, pendingRef, setBusy, setError, setSessionName, setStep, setup, step, t } = ctx;
  const [firstRun, setFirstRun] = useState<SetupState | null>(null);
  const [resumed, setResumed] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [lastSent, setLastSent] = useState<SentMessage | null>(null);
  const sent = lastSent && !arrived(firstRun, lastSent) ? lastSent : null;
  const accepted = useRef(0);
  const unsupported = useRef<KouApi | null>(null);
  const joining = useRef(false);

  function accept(state: SetupState | null) {
    accepted.current += 1;
    setFirstRun(state);
  }

  async function refreshSetup() {
    const api = pendingRef.current?.api ?? localRef.current?.api;
    if (!api || joining.current || unsupported.current === api) return;
    const at = accepted.current;
    const state = await api.setupState().catch(() => undefined);
    if (state === undefined || at !== accepted.current) return;
    if (state === null) unsupported.current = api;
    accept(state);
  }

  useEffect(() => {
    if (setup) return;
    const timer = setInterval(() => void refreshSetup(), POLL_MS);
    return () => clearInterval(timer);
  }, [setup]);

  /** Decides what comes after the model or the pairing; a model chosen just now is always tested. */
  async function enterSessions(goesOn = false) {
    const pending = pendingRef.current;
    if (!pending) return;
    const state = await pending.api.setupState().catch(() => null);
    accept(state);
    const talked = goesOn && (state?.messages.length ?? 0) > 0;
    setResumed(talked);
    if (state?.step === "sessions") {
      if (!talked) return testModel(state);
      setBusy(false);
      setStep("talk");
      return;
    }
    if (state?.step === "done") {
      if (pending.mode === "local") return join();
      const sessions = await pending.api.listSessions().catch(() => []);
      const current = sessions.find((session) => session.default) ?? sessions[0];
      if (current) setSessionName(current.name);
    }
    setBusy(false);
    setStep("session");
  }

  async function testModel(state = firstRun) {
    const api = pendingRef.current?.api;
    if (!api || !state?.model) return;
    setStep("test");
    setTestError(null);
    setError(null);
    setBusy(true);
    const { provider, model } = state.model;
    const result = await api.probeModel(provider, model).catch((caught: unknown) => ({
      ok: false,
      error: caught instanceof ApiError ? caught.message : "",
    }));
    setBusy(false);
    if (result.ok) setStep("talk");
    else setTestError(result.error || t("onboarding.providerProbeFailed"));
  }

  async function say(raw: string) {
    const api = pendingRef.current?.api;
    const text = raw.trim();
    if (!api || !firstRun || text === "" || sent?.error === null) return;
    const again = sent?.text === text;
    const message: SentMessage = { text, from: again ? sent.from : firstRun.messages.length, error: null };
    setLastSent(message);
    setError(null);
    try {
      const known = again ? await api.setupState() : null;
      accept(arrived(known, message) ? known : await api.setupMessage(text));
      setLastSent(null);
    } catch (caught) {
      const failed = caught instanceof ApiError && caught.status !== 409;
      const late = failed ? null : await lateReply(api, message);
      if (late) accept(late);
      setLastSent(late ? null : { ...message, error: failed ? caught.message : t("welcome.notSent") });
    }
  }

  /** Opens the app; the accepted sessions are created first and the first one is shown. */
  async function join(sessions: SetupSession[] = []) {
    const pending = pendingRef.current;
    if (!pending) return;
    // The finished state is empty: what was agreed stays on screen in case opening fails.
    joining.current = true;
    setBusy(true);
    setError(null);
    try {
      const opened = sessions.length > 0 ? await pending.api.setupFinish(sessions) : [];
      const { instanceName: name, baseUrl, mode, token } = pending;
      const record = await addInstance({ name, baseUrl, mode, token });
      if (opened[0]) await openSessionById(record.id, opened[0].id);
    } catch (caught) {
      setError(t("onboarding.sessionFailed", { error: caught instanceof ApiError ? caught.message : t("error.network") }));
      setBusy(false);
    }
  }

  useEffect(() => {
    // Another app finished it meanwhile.
    if (firstRun?.step === "done" && (step === "test" || step === "talk") && !busy && error === null) void join();
  }, [firstRun?.step, step, busy, error]);

  return { enterSessions, firstRun, join, refreshSetup, resumed, say, sent, testError, testModel };
}

export type OnboardingTalk = ReturnType<typeof useOnboardingTalk>;
