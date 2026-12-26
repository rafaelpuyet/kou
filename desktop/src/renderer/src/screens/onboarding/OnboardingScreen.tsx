import { Icon } from "../../components/Icon";
import { Relief } from "../../components/chat/Relief";
import { useOnboardingState } from "./useOnboardingState";
import { useOnboardingActionsA } from "./useOnboardingActionsA";
import { useOnboardingActionsB } from "./useOnboardingActionsB";
import { useOnboardingActionsC } from "./useOnboardingActionsC";
import { useOnboardingView } from "./useOnboardingView";
import { OnboardingEntrySteps } from "./OnboardingEntrySteps";
import { OnboardingSyncSteps } from "./OnboardingSyncSteps";
import { OnboardingManualStep } from "./OnboardingManualStep";
import { OnboardingFinishSteps } from "./OnboardingFinishSteps";
import { OnboardingDownloads, OnboardingStars } from "./OnboardingProgress";
import type { ProviderSetup } from "./types";

export function OnboardingScreen({ setup, onClose }: { setup?: ProviderSetup; onClose?: () => void } = {}) {
  const state = useOnboardingState({ setup });
  const a = useOnboardingActionsA(state);
  const b = useOnboardingActionsB({ ...state, ...a });
  const c = useOnboardingActionsC({ ...state, ...a, ...b });
  const view = useOnboardingView({ ...state, ...a });
  const close = setup ? () => setup.finish(false) : onClose;
  const all = { ...state, ...a, ...b, ...c, ...view, inDialog: close !== undefined };
  const { busy, page, pendingRef, remote, stage, stages, step, stepLabel, t } = all;
  return (
    <div className={`screen onboarding-screen${close ? "" : " is-welcome"}`} data-step={step}>
      {!close && (
        <>
          <Relief />
          <OnboardingStars labels={stages.map((name) => t(`welcome.${name}`))} current={stage} label={stepLabel} />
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
          <OnboardingFinishSteps state={all} />
        </div>
      </main>
      {step === "session" && !remote && pendingRef.current && (
        <OnboardingDownloads
          api={pendingRef.current.api}
          onRetry={() => void all.prepareLocalModels(pendingRef.current!.api)}
        />
      )}
    </div>
  );
}

export type OnboardingController = ReturnType<typeof useOnboardingState> &
  ReturnType<typeof useOnboardingActionsA> &
  ReturnType<typeof useOnboardingActionsB> &
  ReturnType<typeof useOnboardingActionsC> &
  ReturnType<typeof useOnboardingView> & { inDialog: boolean };
