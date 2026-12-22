import { Icon } from "../../components/Icon";
import { KouWordmark } from "../../components/KouAvatar";
import { WelcomeFace } from "../ShellScreen";
import { useOnboardingState } from "./useOnboardingState";
import { useOnboardingActionsA } from "./useOnboardingActionsA";
import { useOnboardingActionsB } from "./useOnboardingActionsB";
import { useOnboardingActionsC } from "./useOnboardingActionsC";
import { useOnboardingView } from "./useOnboardingView";
import { OnboardingEntrySteps } from "./OnboardingEntrySteps";
import { OnboardingSyncSteps } from "./OnboardingSyncSteps";
import { OnboardingManualStep } from "./OnboardingManualStep";
import { OnboardingVoiceStep } from "./OnboardingVoiceStep";
import { OnboardingFinishSteps } from "./OnboardingFinishSteps";
import type { ProviderSetup } from "./types";

export function OnboardingScreen({ setup }: { setup?: ProviderSetup } = {}) {
  const state = useOnboardingState({ setup });
  const a = useOnboardingActionsA(state);
  const b = useOnboardingActionsB({ ...state, ...a });
  const c = useOnboardingActionsC({ ...state, ...a, ...b });
  const view = useOnboardingView({ ...state, ...a });
  const all = { ...state, ...a, ...b, ...c, ...view };
  const { busy, looking, memorySaving, page, stage, stages, step, stepLabel, t, voiceSaving } = all;
  return (
    <div className="screen onboarding-screen" data-step={step}>
      {!setup && <aside className="welcome-guide" aria-label={t("welcome.progress")}>
        <div className="welcome-brand">
          <WelcomeFace key={stage} working={busy || looking || voiceSaving || memorySaving} />
          <KouWordmark size={36} />
        </div>
        <ol className="welcome-stages">
          {stages.map((name, index) => (
            <li
              key={name}
              aria-current={index === stage ? "step" : undefined}
              className={index < stage ? "is-done" : undefined}
            >
              <span aria-hidden="true">
                {index < stage ? <Icon name="check" size={16} /> : index + 1}
              </span>
              {t(`welcome.${name}`)}
            </li>
          ))}
        </ol>
      </aside>}
      <main className="onboarding-center">
        <div className="onboarding-card" key={step} ref={page}>
          {setup ? (
            <button type="button" className="icon-btn provider-close" disabled={busy}
              aria-label={t("common.close")} onClick={() => setup.finish(false)}>
              <Icon name="x" size={18} />
            </button>
          ) : <div
            className="welcome-position"
            role="progressbar"
            aria-label={stepLabel}
            aria-valuemin={1}
            aria-valuemax={stages.length}
            aria-valuenow={stage + 1}
          >
            {stepLabel}
          </div>}
          <OnboardingEntrySteps state={all} />
          <OnboardingSyncSteps state={all} />
          <OnboardingManualStep state={all} />
          <OnboardingVoiceStep state={all} />
          <OnboardingFinishSteps state={all} />
        </div>
      </main>
    </div>
  );
}

export type OnboardingController = ReturnType<typeof useOnboardingState> &
  ReturnType<typeof useOnboardingActionsA> &
  ReturnType<typeof useOnboardingActionsB> &
  ReturnType<typeof useOnboardingActionsC> &
  ReturnType<typeof useOnboardingView>;
