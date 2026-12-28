import type { ConnectorReport } from "../../api/models";
import { Icon } from "../../components/Icon";
import { ProviderLogo } from "../../components/ProviderLogo";
import { connectorStateText, normalizeHttpUrl } from "../../components/screens/helpers";
import { useEffect } from "react";
import type { OnboardingState } from "./useOnboardingState";
import type { OnboardingTalk } from "./useOnboardingTalk";
import type { OnboardingActionsA } from "./useOnboardingActionsA";

export function useOnboardingView(ctx: OnboardingState & OnboardingTalk & OnboardingActionsA) {
  const { page, busy, catalog, catalogError, error, expanded, finishOnboarding, firstRun, keyOptional, manualBaseUrl, manualFrom, manualModel, manualProvider, onboardingTarget, pendingRef, primary, reports, selected, sessionFrom, setError, setExpanded, setStep, setup, startLocal, step, t, testError, toggleReport } = ctx;
  function goBack() {
    if (busy) return;
    setError(null);
    setExpanded(false);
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
        setExpanded(sessionFrom === "manual" && !keyOptional);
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
    const mark = (
      <ProviderLogo provider={report.id} label={report.label} className="provider-mark" />
    );
    const body = (
      <span className="provider-body">
        <span className="provider-name">{report.label}</span>
        <span className="provider-state">
          {available && report.id === "opencode" ? `${stateText} · ${t("onboarding.opencodeAccount")}` : stateText}
        </span>
      </span>
    );
    if (!available) {
      return (
        <div className="provider-card is-disabled" key={report.id}>
          {mark}
          {body}
        </div>
      );
    }
    return (
      <label
        className={`provider-card is-available${selected.has(report.id) ? " is-selected" : ""}`}
        key={report.id}
      >
        <input
          type="checkbox"
          className="sr-only provider-checkbox"
          checked={selected.has(report.id)}
          onChange={() => toggleReport(report.id)}
          disabled={busy}
        />
        {mark}
        {body}
        <span className="provider-tick" aria-hidden="true">
          {selected.has(report.id) && <Icon name="check" size={13} />}
        </span>
      </label>
    );
  }

  const providers = catalog?.providers ?? [];
  const isCustomProvider = manualProvider === "openai-compatible";

  const canSummarizeModel = Boolean(primary.trim() && providers.length > 0 && !catalogError);
  const canSummarizeManual = Boolean(normalizeHttpUrl(manualBaseUrl) && manualModel.trim());

  function changeOptions(label: string) {
    return (
      <button
        type="button"
        className="welcome-change"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        disabled={busy}
      >
        <Icon name={expanded ? "check" : "sliders"} size={16} />
        {expanded ? t("welcome.done") : label}
      </button>
    );
  }

  function modelSummary(model: string, provider: string) {
    return (
      <div className="welcome-model">
        <ProviderLogo provider={provider} label={provider} size={32} />
        <div>
          <strong>{model}</strong>
          {step === "manual" && (
            <span>{new URL(normalizeHttpUrl(manualBaseUrl)!).host}</span>
          )}
        </div>
        {changeOptions(t("welcome.change"))}
      </div>
    );
  }

  function notice(message: string) {
    return (
      <p className={setup ? "error-text" : "welcome-say is-error"} role="alert">
        {!setup && <Icon name="alert" size={18} />}
        <span>{message}</span>
      </p>
    );
  }

  return { canSummarizeManual, canSummarizeModel, changeOptions, goBack, isCustomProvider, modelSummary, notice, page, providerRow, providers, ready, remote, stage, stages, stepLabel, unavailable };
}

export type OnboardingView = ReturnType<typeof useOnboardingView>;
