import type { ConnectorReport } from "../../api/models";
import { Icon } from "../../components/Icon";
import { ProviderLogo } from "../../components/ProviderLogo";
import { OptionRow } from "../../components/screens/OptionRow";
import { connectorStateText } from "../../components/screens/helpers";
import { useEffect } from "react";
import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingTalk } from "./useOnboardingTalk";
import type { OnboardingActionsA } from "./useOnboardingActionsA";

export function useOnboardingView(ctx: OnboardingState & OnboardingTalk & OnboardingActionsA) {
  const { page, busy, catalog, error, finishOnboarding, firstRun, manualFrom, manualProvider, onboardingTarget, pendingRef, reports, selected, sessionFrom, setError, setStep, setup, startLocal, step, t, testError, toggleReport } = ctx;
  function goBack() {
    if (busy) return;
    setError(null);
    switch (step) {
      case "remote":
        if (onboardingTarget === "remote") {
          finishOnboarding();
        } else {
          void startLocal();
        }
        break;
      case "sync":
      case "models":
        setStep("providers");
        break;
      case "manual":
        setStep(manualFrom);
        break;
      case "session":
        if (firstRun?.step === "sessions") {
          setStep(testError === null ? "talk" : "test");
          break;
        }
        setStep(sessionFrom);
        break;
      default:
        break;
    }
  }

  const remote = step === "remote" || pendingRef.current?.mode === "remote";
  const stages = remote
    ? (["pair", "sessions"] as const)
    : (["provider", "model", "test", "sessions"] as const);
  const stage = {
    local: 0,
    remote: 0,
    providers: 0,
    sync: 0,
    manual: 0,
    models: 1,
    test: remote ? 1 : 2,
    talk: remote ? 1 : 3,
    session: remote ? 1 : 3,
  }[step];
  const stepLabel = t("onboarding.step", { current: stage + 1, total: stages.length });

  useEffect(() => {
    const card = page.current;
    if (!card) return;
    card.parentElement?.scrollTo?.(0, 0);
    const target =
      card.querySelector<HTMLInputElement>(
        "#onboarding-address, #onboarding-profile-name, #onboarding-session-name",
      ) ?? card.querySelector("h1");
    target?.focus({ preventScroll: true });
    if (target instanceof HTMLInputElement) target.select();
  }, [step]);

  useEffect(() => {
    if (error)
      page.current?.querySelector("[role=alert]")?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  const ready: ConnectorReport[] = [];
  const unavailable: ConnectorReport[] = [];
  for (const report of reports ?? []) {
    (report.sources.some((source) => source.status === "ready") ? ready : unavailable).push(report);
  }

  function providerRow(report: ConnectorReport) {
    const available = ready.includes(report);
    const stateText = connectorStateText(report, t);
    return (
      <OptionRow
        key={report.id}
        type={available ? "checkbox" : undefined}
        checked={selected.has(report.id)}
        disabled={busy}
        logo={<ProviderLogo provider={report.id} label={report.label} />}
        title={report.label}
        hint={available && report.id === "opencode" ? `${stateText} · ${t("onboarding.opencodeAccount")}` : stateText}
        onChange={() => toggleReport(report.id)}
      />
    );
  }

  const providers = catalog?.providers ?? [];
  const isCustomProvider = manualProvider === "openai-compatible";

  function notice(message: string) {
    return (
      <p className={setup ? "error-text" : "welcome-say is-error"} role="alert">
        {!setup && <Icon name="alert" size={18} />}
        <span>{message}</span>
      </p>
    );
  }

  return { goBack, isCustomProvider, notice, page, providerRow, providers, ready, remote, stage, stages, stepLabel, unavailable };
}

export type OnboardingView = ReturnType<typeof useOnboardingView>;
