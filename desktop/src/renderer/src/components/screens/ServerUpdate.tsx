import { useEffect, useRef, useState } from "react";
import type { UpdateState, UpdateStatus } from "../../api/models";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";

const POLL_MS = 3000;

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function stateKey(state: UpdateState) {
  switch (state) {
    case "downloading":
      return "settings.serverUpdateStateDownloading" as const;
    case "ready":
      return "settings.serverUpdateStateReady" as const;
    case "applying":
      return "settings.serverUpdateStateApplying" as const;
    case "failed":
      return "settings.serverUpdateStateFailed" as const;
    default:
      return "settings.serverUpdateStateIdle" as const;
  }
}

export function ServerUpdate({ activeId }: { activeId: string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<UpdateStatus | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [posting, setPosting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    setStatus(undefined);
    setApplying(false);
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const next = await api.serverUpdate();
        if (cancelled) return;
        setStatus(next);
        if (next.state === "applying") setApplying(true);
      } catch (error) {
        if (cancelled) return;
        setLoadError(errorText(error, t("common.error")));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
      aliveRef.current = false;
    };
  }, [activeId]);

  const waiting = applying || status?.state === "applying";

  useEffect(() => {
    if (!waiting) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const api = await apiFor(activeId);
          const next = await api.serverUpdate();
          if (cancelled) return;
          setStatus(next);
          if (next.state !== "applying") setApplying(false);
        } catch {
          // The server restarts while updating; keep polling until it answers again.
        }
      })();
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeId, waiting]);

  async function refresh(force: boolean) {
    if (!aliveRef.current) return;
    setChecking(true);
    setLoadError(null);
    setActionError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.serverUpdate(force);
      if (!aliveRef.current) return;
      setStatus(next);
      if (next.state !== "applying") setApplying(false);
    } catch (error) {
      if (!aliveRef.current) return;
      setLoadError(errorText(error, t("common.error")));
    } finally {
      if (aliveRef.current) setChecking(false);
    }
  }

  async function applyUpdate() {
    if (!aliveRef.current || posting || waiting || !status?.available || !status.canUpdate) return;
    setPosting(true);
    setActionError(null);
    setLoadError(null);
    try {
      const api = await apiFor(activeId);
      const next = await api.applyServerUpdate();
      if (!aliveRef.current) return;
      setStatus(next);
      setApplying(next.state === "applying");
    } catch (error) {
      if (!aliveRef.current) return;
      setActionError(errorText(error, t("common.error")));
      setApplying(false);
    } finally {
      if (aliveRef.current) setPosting(false);
    }
  }

  const busy = loading || checking || posting || waiting;

  return (
    <div className="server-update">
      <span className="field-label voice-heading">{t("settings.serverUpdateTitle")}</span>
      <p className="section-hint">{t("settings.serverUpdateScope")}</p>
      {loading ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : (
        <>
          {loadError ? (
            <div className="notice-error" role="alert">
              <span>{t("settings.serverUpdateLoadFailed", { error: loadError })}</span>
              <button
                type="button"
                className="btn btn-soft btn-sm"
                onClick={() => void refresh(true)}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {status ? (
            <>
              <div className="settings-readonly-row">
                <span className="settings-readonly-label">
                  {t("settings.serverUpdateCurrent")}
                </span>
                <span className="settings-readonly-value">{status.current}</span>
              </div>
              {status.latest ? (
                <div className="settings-readonly-row">
                  <span className="settings-readonly-label">
                    {t("settings.serverUpdateLatest")}
                  </span>
                  <span className="settings-readonly-value">{status.latest}</span>
                </div>
              ) : null}
              <div className="settings-readonly-row">
                <span className="settings-readonly-label">{t("settings.serverUpdateState")}</span>
                <span className="settings-readonly-value">
                  {t(status.state === "idle" && !status.available ? "settings.upToDate" : stateKey(status.state))}
                </span>
              </div>
              {status.notes ? <p className="section-hint">{status.notes}</p> : null}
              {status.available && status.canUpdate ? (
                <div className="server-update-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                    onClick={() => void applyUpdate()}
                  >
                    {waiting || posting ? t("update.applying") : t("settings.serverUpdateApply")}
                  </button>
                </div>
              ) : status.available ? (
                <p className="section-hint">{t("settings.serverUpdateUnavailable")}</p>
              ) : null}
              {status.state === "failed" ? (
                <div className="notice-error" role="alert">
                  <span>
                    {t("settings.serverUpdateFailed", {
                      error: status.error ?? t("update.failed"),
                    })}
                  </span>
                  <button
                    type="button"
                    className="btn btn-soft btn-sm"
                    disabled={busy}
                    onClick={() => void refresh(true)}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : null}
              {actionError ? (
                <div className="notice-error" role="alert">
                  <span>{t("settings.serverUpdateFailed", { error: actionError })}</span>
                  <button
                    type="button"
                    className="btn btn-soft btn-sm"
                    disabled={busy}
                    onClick={() => void refresh(true)}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : null}
            </>
          ) : null}
          {!loadError || status ? (
            <div className="server-update-actions">
              <button
                type="button"
                className="btn btn-soft btn-sm"
                disabled={busy}
                onClick={() => void refresh(true)}
              >
                {checking ? <span className="spinner" aria-hidden="true" /> : null}
                {t("settings.serverUpdateCheck")}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
