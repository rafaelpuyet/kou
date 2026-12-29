import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import type { OfficialClient } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { ProviderLogo } from "../../ProviderLogo";
import type { Translate } from "../helpers";

const APPS = { claude: "Claude Code", chatgpt: "Codex", antigravity: "Antigravity", grok: "Grok Build" } as const;
const PLANS = { claude: "settings.planClaude", chatgpt: "settings.planChatgpt", antigravity: "settings.planAntigravity", grok: "settings.planGrok" } as const;
/** What the person should know before Kou uses the plan. */
const NOTICES = { claude: "settings.planClaudeNotice", chatgpt: null, antigravity: "settings.planAntigravityNotice", grok: null } as const;

export function planName(id: OfficialClient["id"], t: Translate): string {
  return t(PLANS[id]);
}

/** What stops the plan from being used, or `null` when nothing does. */
export function planProblem(client: OfficialClient, t: Translate): string | null {
  if (client.installed && client.signedIn) return null;
  return t(client.installed ? "settings.planSignedOut" : "settings.planMissing", { app: APPS[client.id] });
}

function failure(caught: unknown, client: OfficialClient, t: Translate): string {
  const reason = caught instanceof ApiError ? caught.message : "";
  if (reason === "not_installed") return t("settings.planMissing", { app: APPS[client.id] });
  if (reason === "signed_out") return t("settings.planSignedOut", { app: APPS[client.id] });
  return t(reason === "name_taken" ? "settings.planNameTaken" : "settings.planFailed");
}

/** The plans the person already pays for, used through the official apps of this computer. */
export function PlanList({
  clients,
  disabled,
  onUse,
}: {
  clients: OfficialClient[];
  disabled: boolean;
  onUse: (id: OfficialClient["id"]) => Promise<void>;
}) {
  const { t } = useI18n();
  const [asking, setAsking] = useState<OfficialClient["id"] | null>(null);
  const [busy, setBusy] = useState<OfficialClient["id"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const blocked = disabled || busy !== null;

  useEffect(() => {
    if (asking) cancel.current?.focus();
  }, [asking]);

  function closeConfirm() {
    const id = asking;
    setAsking(null);
    requestAnimationFrame(() => document.getElementById(`plan-use-${id}`)?.focus());
  }

  async function use(client: OfficialClient) {
    if (blocked) return;
    setBusy(client.id);
    setError(null);
    try {
      await onUse(client.id);
    } catch (caught) {
      setError(failure(caught, client, t));
      if (asking) closeConfirm();
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="provider-section" aria-labelledby="provider-plans">
      <h4 id="provider-plans">{t("settings.plans")}</h4>
      <div className="option-list">
        {clients.map((client) => {
          const name = planName(client.id, t);
          const problem = planProblem(client, t);
          const notice = NOTICES[client.id];
          const confirming = notice !== null && asking === client.id;
          return (
            <div key={client.id} className="option-row plan-row">
              <ProviderLogo provider={client.id} />
              <span className="option-text">
                <strong id={`plan-${client.id}`}>{name}</strong>
                <small>{problem ?? t(client.enabled ? "settings.planInUse" : "settings.planReady")}</small>
              </span>
              {!problem && !client.enabled && !confirming && (
                <button
                  type="button"
                  id={`plan-use-${client.id}`}
                  className="btn btn-soft btn-sm"
                  aria-labelledby={`plan-use-${client.id} plan-${client.id}`}
                  disabled={blocked}
                  onClick={() => (notice === null ? void use(client) : setAsking(client.id))}
                >
                  {busy === client.id && <span className="spinner" aria-hidden="true" />}
                  {t("settings.planUse")}
                </button>
              )}
              {confirming && (
                <fieldset
                  className="device-confirm"
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !blocked) closeConfirm();
                  }}
                >
                  <legend className="sr-only">{name}</legend>
                  <span>{t(notice)}</span>
                  <div className="profile-row">
                    <button type="button" ref={cancel} className="btn btn-ghost btn-sm" disabled={blocked} onClick={closeConfirm}>
                      {t("common.cancel")}
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" disabled={blocked} onClick={() => void use(client)}>
                      {busy === client.id && <span className="spinner" aria-hidden="true" />}
                      {t("settings.planUse")}
                    </button>
                  </div>
                </fieldset>
              )}
            </div>
          );
        })}
      </div>
      {error && <p className="error-text" role="alert">{error}</p>}
    </section>
  );
}
