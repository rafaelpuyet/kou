import { useCallback, useEffect, useRef, useState } from "react";
import type { GoogleIntegrationStatus } from "../api/models";
import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import { openExternal } from "../lib/media";
import { apiFor } from "../session/manager";
import { useAppStore } from "../store/app";
import "../styles/integrations.css";
import { McpPanel } from "./McpPanel";

const SERVICES = ["calendar", "drive", "gmail"] as const;
const POLL_MS = 2000;
const WAIT_TIMEOUT_MS = 5 * 60 * 1000;

type Phase = "idle" | "connecting" | "waiting" | "disconnecting";
type ActionError = "connect" | "disconnect" | "timeout" | null;

export function IntegrationsScreen() {
  const activeId = useAppStore((state) => state.activeId);
  return <Integrations key={activeId} activeId={activeId} />;
}

function Integrations({ activeId }: { activeId: string | null }) {
  const setView = useAppStore((state) => state.setView);
  const profile = useAppStore((state) => state.instances.find((item) => item.id === activeId));
  const { t } = useI18n();
  const [tab, setTab] = useState<"official" | "mcp">("official");

  return (
    <div className="screen integrations-screen">
      <div className="screen-header integrations-header">
        <button
          type="button"
          className="btn btn-ghost btn-sm integrations-back"
          aria-label={t("integrations.back")}
          title={t("integrations.back")}
          onClick={() => setView("chat")}
        >
          <Icon name="arrowLeft" size={16} />
          <span>{t("integrations.chat")}</span>
        </button>
        <span className="integrations-instance">{profile?.name}</span>
      </div>
      <div className="integrations-body">
        <h1 className="screen-title integrations-title">{t("integrations.title")}</h1>
        <div className="integrations-tabs">
          <button
            type="button"
            className="integrations-tab"
            aria-pressed={tab === "official"}
            onClick={() => setTab("official")}
          >
            {t("integrations.tabOfficial")}
          </button>
          <button
            type="button"
            className="integrations-tab"
            aria-pressed={tab === "mcp"}
            onClick={() => setTab("mcp")}
          >
            {t("integrations.tabMcp")}
          </button>
        </div>
        {tab === "official" ? (
          <OfficialTab activeId={activeId} onOpenMcp={() => setTab("mcp")} />
        ) : activeId ? (
          <div className="integrations-mcp">
            <McpPanel activeId={activeId} local={profile?.mode === "local"} />
          </div>
        ) : (
          <p className="integrations-empty">{t("integrations.noInstance")}</p>
        )}
      </div>
    </div>
  );
}

function OfficialTab({
  activeId,
  onOpenMcp,
}: {
  activeId: string | null;
  onOpenMcp: () => void;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [status, setStatus] = useState<GoogleIntegrationStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [actionError, setActionError] = useState<ActionError>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!activeId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(false);
    try {
      const api = await apiFor(activeId);
      const next = await api.googleStatus();
      if (!mounted.current) return;
      setStatus(next);
      setLoading(false);
    } catch {
      if (!mounted.current) return;
      setLoadError(true);
      setLoading(false);
    }
  }, [activeId]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (phase !== "waiting" || !activeId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + WAIT_TIMEOUT_MS;
    const poll = async (): Promise<void> => {
      if (cancelled) return;
      try {
        const api = await apiFor(activeId);
        const next = await api.googleStatus();
        if (cancelled) return;
        if (next.connected) {
          setStatus(next);
          setPhase("idle");
          setActionError(null);
          return;
        }
      } catch {
        // Transient network errors must not end the wait; the next poll retries.
      }
      if (cancelled) return;
      if (Date.now() >= deadline) {
        setPhase("idle");
        setActionError("timeout");
        return;
      }
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    timer = setTimeout(() => void poll(), POLL_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [phase, activeId]);

  const connect = async (): Promise<void> => {
    if (!activeId || phase !== "idle") return;
    setActionError(null);
    setPhase("connecting");
    try {
      const api = await apiFor(activeId);
      const url = await api.googleAuthUrl();
      await openExternal(url);
      if (!mounted.current) return;
      setPhase("waiting");
    } catch {
      if (!mounted.current) return;
      setPhase("idle");
      setActionError("connect");
    }
  };

  const disconnect = async (): Promise<void> => {
    if (!activeId || phase !== "idle") return;
    if (!window.confirm(t("integrations.google.disconnectConfirm"))) return;
    setActionError(null);
    setPhase("disconnecting");
    try {
      const api = await apiFor(activeId);
      const next = await api.googleDisconnect();
      if (!mounted.current) return;
      setStatus(next);
      setPhase("idle");
      toast(t("integrations.google.disconnectedToast"), "success");
    } catch {
      if (!mounted.current) return;
      setPhase("idle");
      setActionError("disconnect");
    }
  };

  if (!activeId) {
    return <p className="integrations-empty">{t("integrations.noInstance")}</p>;
  }

  const available = status?.available === true;
  const connected = available && status?.connected === true;
  const busy = phase !== "idle";

  return (
    <section className="integrations-preview" aria-labelledby="integrations-provider-name">
      <div className="integrations-provider">
        <div className="integrations-provider-head">
          <h2 id="integrations-provider-name" className="integrations-provider-name">
            {t("integrations.official.provider")}
          </h2>
          <p className="integrations-provider-note">{t("integrations.official.previewNote")}</p>
        </div>
        <div className="integrations-google" aria-live="polite">
          {loading && status === null && !loadError ? (
            <p className="integrations-account-note">{t("integrations.google.loading")}</p>
          ) : loadError ? (
            <div className="integrations-account-error integrations-account-error-row" role="alert">
              <span>{t("integrations.google.loadError")}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void loadStatus()}
                disabled={loading}
              >
                {t("integrations.google.retry")}
              </button>
            </div>
          ) : status !== null && !available ? (
            <div className="integrations-account-block">
              <p className="integrations-account-title">
                {t("integrations.google.notConfiguredTitle")}
              </p>
              <p className="integrations-account-note">
                {t("integrations.google.notConfigured")}
              </p>
              {status.redirectUri !== "" ? (
                <div className="integrations-redirect">
                  <span className="integrations-redirect-label">
                    {t("integrations.google.redirectUriLabel")}
                  </span>
                  <code>{status.redirectUri}</code>
                </div>
              ) : null}
            </div>
          ) : status !== null && connected ? (
            <div className="integrations-account-block">
              <div className="integrations-account-rows">
                <div className="integrations-account-row">
                  <span>{t("integrations.google.account")}</span>
                  <strong>{status.email || t("integrations.google.accountGeneric")}</strong>
                </div>
                <div className="integrations-account-row">
                  <span>{t("integrations.google.access")}</span>
                  <strong>{t("integrations.official.readOnly")}</strong>
                </div>
              </div>
              <p className="integrations-account-note">
                {t("integrations.google.readOnlyNote")}
              </p>
              <div className="integrations-account-actions">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void disconnect()}
                  disabled={busy}
                >
                  {phase === "disconnecting"
                    ? t("integrations.google.disconnecting")
                    : t("integrations.google.disconnect")}
                </button>
              </div>
              {actionError === "disconnect" ? (
                <p className="integrations-account-error" role="alert">
                  {t("integrations.google.disconnectError")}
                </p>
              ) : null}
            </div>
          ) : status !== null ? (
            <div className="integrations-account-block">
              <p className="integrations-account-note">{t("integrations.google.readOnlyNote")}</p>
              {phase === "waiting" ? (
                <div className="integrations-waiting" role="status">
                  <p className="integrations-account-title">
                    {t("integrations.google.waiting")}
                  </p>
                  <p className="integrations-account-note">
                    {t("integrations.google.waitingHint")}
                  </p>
                  <div className="integrations-account-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setPhase("idle");
                        setActionError(null);
                      }}
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="integrations-account-actions">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void connect()}
                    disabled={busy}
                  >
                    {phase === "connecting"
                      ? t("integrations.google.connecting")
                      : t("integrations.google.connect")}
                  </button>
                </div>
              )}
              {actionError === "connect" ? (
                <p className="integrations-account-error" role="alert">
                  {t("integrations.google.connectError")}
                </p>
              ) : null}
              {actionError === "timeout" ? (
                <p className="integrations-account-error" role="alert">
                  {t("integrations.google.waitTimeout")}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
        <ul className="integrations-list">
          {SERVICES.map((id) => {
            const serviceReady = id !== "drive" && connected;
            const badge =
              id === "drive"
                ? t("integrations.official.soon")
                : serviceReady
                  ? t("integrations.official.available")
                  : t("integrations.official.readOnly");
            return (
              <li className="integrations-service" key={id}>
                <span className="integrations-tile">
                  <img src={`./brands/${id}.svg`} alt="" width={24} height={24} />
                </span>
                <span className="integrations-service-text">
                  <span className="integrations-service-name">
                    {t(`integrations.official.${id}.name`)}
                  </span>
                  <span className="integrations-service-benefit">
                    {t(`integrations.official.${id}.benefit`)}
                  </span>
                </span>
                <span
                  className={`integrations-badge${serviceReady ? " integrations-badge-ready" : ""}`}
                >
                  {badge}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
      <p className="integrations-tools">
        {t("integrations.official.toolsNote")}{" "}
        <button type="button" className="integrations-link" onClick={onOpenMcp}>
          {t("integrations.official.toolsLink")}
        </button>
      </p>
    </section>
  );
}
