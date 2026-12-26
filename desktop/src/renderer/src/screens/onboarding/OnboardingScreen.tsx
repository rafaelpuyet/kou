import { Icon } from "../../components/Icon";
import { Relief } from "../../components/chat/Relief";
import { useOnboardingState } from "./useOnboardingState";
import { useOnboardingTalk } from "./useOnboardingTalk";
import { useKouVoice } from "./useKouVoice";
import { useOnboardingActionsA } from "./useOnboardingActionsA";
import { useOnboardingActionsB } from "./useOnboardingActionsB";
import { useOnboardingActionsC } from "./useOnboardingActionsC";
import { useOnboardingView } from "./useOnboardingView";
import { OnboardingEntrySteps } from "./OnboardingEntrySteps";
import { OnboardingSyncSteps } from "./OnboardingSyncSteps";
import { OnboardingManualStep } from "./OnboardingManualStep";
import { OnboardingFinishSteps } from "./OnboardingFinishSteps";
import { OnboardingComposer, OnboardingTalkSteps } from "./OnboardingTalkSteps";
import { OnboardingDownloads, OnboardingStars } from "./OnboardingProgress";
import type { ProviderSetup } from "./types";

export function OnboardingScreen({ setup, onClose }: { setup?: ProviderSetup; onClose?: () => void } = {}) {
  const state = useOnboardingState({ setup });
  const talk = useOnboardingTalk(state);
  const a = useOnboardingActionsA({ ...state, ...talk });
  const b = useOnboardingActionsB({ ...state, ...talk, ...a });
  const c = useOnboardingActionsC({ ...state, ...a, ...b });
  const view = useOnboardingView({ ...state, ...talk, ...a });
  const close = setup ? () => setup.finish(false) : onClose;
  const { firstRun, sent } = talk;
  const { busy, step, t } = state;
  const api = state.pendingRef.current?.api ?? state.localRef.current?.api;
  const speaks = !close && firstRun?.downloads.some((item) => item.id === "tts" && item.state === "ready") === true;
  const voice = useKouVoice(api, speaks, spokenLine());
  const all = { ...state, ...talk, ...a, ...b, ...c, ...view, ...voice, inDialog: close !== undefined };
  const { page, stage, stages, stepLabel } = all;

  function spokenLine(): string {
    if (busy || sent || firstRun?.busy) return "";
    switch (step) {
      case "providers":
        return `${t("welcome.hello")} ${t("onboarding.providerTitle")}`;
      case "models":
        return t("onboarding.providerModelsTitle");
      case "test":
        return talk.testError === null ? "" : t("welcome.testFailed");
      case "talk":
        return firstRun?.messages.filter((message) => message.role === "assistant").at(-1)?.text ?? t("welcome.firstQuestion");
      case "session":
        return view.remote ? "" : t("welcome.purpose");
      default:
        return "";
    }
  }

  return (
    <div className={`screen onboarding-screen${close ? "" : " is-welcome"}`} data-step={step}>
      {!close && (
        <>
          <Relief />
          <OnboardingStars labels={stages.map((name) => t(`welcome.${name}`))} current={stage} label={stepLabel} />
          {speaks && (
            <button type="button" className="btn btn-ghost btn-sm welcome-voice" onClick={voice.toggleMuted}>
              <Icon name={voice.muted ? "mute" : "volume"} size={17} />
              <span>{t(voice.muted ? "welcome.unmute" : "welcome.mute")}</span>
            </button>
          )}
        </>
      )}
      <main className="onboarding-center">
        <div className="onboarding-card" key={step} ref={page}>
          {close && (
            <button type="button" className="icon-btn provider-close" disabled={busy}
              aria-label={t("common.close")} onClick={close}>
              <Icon name="x" size={18} />
            </button>
          )}
          {!close && (step === "local" || step === "providers") && <p className="welcome-say">{t("welcome.hello")}</p>}
          <OnboardingEntrySteps state={all} />
          <OnboardingSyncSteps state={all} />
          <OnboardingManualStep state={all} />
          <OnboardingTalkSteps state={all} />
          <OnboardingFinishSteps state={all} />
        </div>
      </main>
      {step === "talk" && <OnboardingComposer state={all} />}
      {!close && !view.remote && api && firstRun && (
        <OnboardingDownloads downloads={firstRun.downloads} onRetry={() => void a.prepareLocalModels(api)} />
      )}
    </div>
  );
}

export type OnboardingController = ReturnType<typeof useOnboardingState> &
  ReturnType<typeof useOnboardingTalk> &
  ReturnType<typeof useKouVoice> &
  ReturnType<typeof useOnboardingActionsA> &
  ReturnType<typeof useOnboardingActionsB> &
  ReturnType<typeof useOnboardingActionsC> &
  ReturnType<typeof useOnboardingView> & { inDialog: boolean };
