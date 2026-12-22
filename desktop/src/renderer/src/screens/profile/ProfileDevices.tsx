import { useEffect, useState } from "react";
import type { ServerDevice } from "../../api/models";
import { Icon } from "../../components/Icon";
import { translateNow, useI18n } from "../../i18n";
import { getBridge } from "../../lib/bridge";
import { formatDueDate } from "../../lib/format";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";

export function ProfileDevices({
  activeId,
  local,
  offline,
}: {
  activeId: string;
  local: boolean;
  offline: boolean;
}) {
  const { t, locale } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const [data, setData] = useState<{
    devices: ServerDevice[];
    selfId: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    let stopped = false;
    setLoading(true);
    setFailed(false);
    setConfirmId(null);
    void (async () => {
      try {
        const next = await (await apiFor(activeId)).devices();
        if (stopped) return;
        setData(next);
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        if (!stopped) setLoading(false);
      }
    })();
    return () => {
      stopped = true;
    };
  }, [activeId, refresh]);

  const devices = (data?.devices ?? []).filter((device) => !device.revoked);
  const selfId = data?.selfId ?? null;

  async function revoke(device: ServerDevice) {
    if (revokingId) return;
    setRevokingId(device.id);
    try {
      const bridge = getBridge();
      if (!bridge) throw new Error(translateNow("error.bridgeUnavailable"));
      await bridge.devices.revoke(device.id);
      setConfirmId(null);
      toast(t("profile.deviceRevoked"), "success");
      setRefresh((value) => value + 1);
    } catch {
      toast(t("profile.deviceRevokeFailed"), "error");
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <section className="profile-section identity-devices">
      <h3 className="section-title">
        {t("profile.devices")}
        <button
          type="button"
          className="icon-btn icon-btn-sm agenda-refresh"
          disabled={loading}
          aria-label={t("profile.devicesRefresh")}
          title={t("profile.devicesRefresh")}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <Icon name="refresh" size={16} />
        </button>
      </h3>
      {loading ? (
        <div className="profile-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : failed ? (
        <div className="notice-error" role="alert">
          <span>{offline ? t("profile.devicesOffline") : t("profile.devicesLoadFailed")}</span>
          <button
            type="button"
            className="link-btn"
            onClick={() => setRefresh((value) => value + 1)}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : (
        <>
          {offline ? (
            <p className="section-hint" role="status">
              {t("profile.devicesOffline")}
            </p>
          ) : null}
          {devices.length === 0 ? (
            <p className="section-hint">{t("profile.devicesEmpty")}</p>
          ) : (
            <ul className="device-list">
              {devices.map((device) => {
                const current = device.id === selfId;
                const confirming = confirmId === device.id;
                const revoking = revokingId === device.id;
                return (
                  <li key={device.id} className="device-item">
                    <div className="device-main">
                      <div className="device-name">
                        <strong>{device.name}</strong>
                        {current ? (
                          <span className="device-current">{t("profile.deviceCurrent")}</span>
                        ) : null}
                      </div>
                      <small className="device-meta">
                        <span>
                          {t("profile.deviceCreated", {
                            date:
                              formatDueDate(device.createdAt, locale) ||
                              t("profile.deviceDateUnknown"),
                          })}
                        </span>
                        <span>
                          {device.lastSeen
                            ? t("profile.deviceLastSeen", {
                                date: formatDueDate(device.lastSeen, locale) || device.lastSeen,
                              })
                            : t("profile.deviceNeverSeen")}
                        </span>
                      </small>
                    </div>
                    {local && !current ? (
                      confirming ? (
                        <fieldset className="device-confirm">
                          <legend>{t("profile.deviceRevokeTitle", { name: device.name })}</legend>
                          <span>{t("profile.deviceRevokeBody")}</span>
                          <div className="profile-row">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              disabled={revoking}
                              onClick={() => setConfirmId(null)}
                            >
                              {t("common.cancel")}
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              disabled={revoking}
                              onClick={() => void revoke(device)}
                            >
                              {revoking ? <span className="spinner" aria-hidden="true" /> : null}
                              {t("profile.deviceRevoke")}
                            </button>
                          </div>
                        </fieldset>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm device-revoke"
                          onClick={() => setConfirmId(device.id)}
                        >
                          {t("profile.deviceRevoke")}
                        </button>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
