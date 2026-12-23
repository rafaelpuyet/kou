import { Icon } from "../../components/Icon";
import { VaultSettings } from "../../components/screens/VaultSettings";
import { ServerUpdate } from "../../components/screens/ServerUpdate";
import { UsageSettings } from "../../components/screens/UsageSettings";
import { QrCode } from "../../components/screens/QrCode";
import { hostErrorText, pairTargetUrl, serverStateKey } from "../../components/screens/helpers";
import { formatCountdown } from "../../lib/format";
import { updateErrorText } from "../../lib/serverText";
import { SwitchRow } from "./SwitchRow";
import type { SettingsState } from "./useSettingsScreen";

export function SettingsRemoteSections({ state }: { state: SettingsState }) {
  const { activeId, activeInstance, activeSection, applyUpdate, checkUpdates, copy, enableLocalHost, hostBusy, hostError, hostStatus, info, now, pairingVisible, profileScope, refreshTunnel, serverRef, setPairingVisible, setSettings, settings, t, toggleTunnel, tunnel, tunnelBusy, tunnelBusyText, tunnelError, tunnelLoadFailed, tunnelLoading, updateStatus, updateStorm } = state;
  return (
    <>
          <section id="settings-usage" className="card settings-card" hidden={activeSection !== "usage"}>
            <h2 className="settings-section-title">{t("settings.sectionUsage")}</h2>
            {profileScope}
            <UsageSettings
              activeId={activeId}
              telemetryEnabled={settings ? settings.telemetry.enabled : null}
              onTelemetryUpdated={setSettings}
            />
          </section>

          <section id="settings-vault" className="card settings-card" hidden={activeSection !== "vault"}>
            <h2 className="settings-section-title">{t("settings.sectionVault")}</h2>
            {profileScope}
            <VaultSettings />
          </section>

          <section id="settings-remote" className="card settings-card" hidden={activeSection !== "remote"}>
            <h2 className="settings-section-title">{t("settings.sectionRemote")}</h2>
            {profileScope}
            {tunnelLoading && tunnel === undefined ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : tunnelLoadFailed ? (
              <div className="notice-error" role="alert">
                <span>{t("settings.remoteLoadFailed")}</span>
                <button type="button" className="link-btn" onClick={() => void refreshTunnel()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : tunnel === null ? (
              <p className="empty-note">{t("settings.remoteUnavailable")}</p>
            ) : tunnel ? (
              <>
                <SwitchRow
                  id="settings-remote-label"
                  label={t("settings.remoteEnable")}
                  hint={t("settings.remoteHint")}
                  checked={tunnel.enabled}
                  disabled={!tunnel.available || tunnelBusy}
                  onChange={(value) => void toggleTunnel(value)}
                />
                {tunnelBusyText ? (
                  <div className="settings-loading" role="status" aria-live="polite">
                    <span className="spinner" aria-hidden="true" />
                    <span>
                      {tunnelBusyText === "enabling" ? t("settings.remoteEnabling") : t("settings.remoteDisabling")}
                    </span>
                  </div>
                ) : null}
                {!tunnel.available ? <p className="empty-note">{t("settings.remoteUnavailable")}</p> : null}
                {tunnel.available && tunnel.enabled ? (
                  <>
                    <div className="settings-reveal">
                      <button
                        type="button"
                        className="btn btn-soft btn-sm"
                        aria-expanded={pairingVisible}
                        onClick={() => setPairingVisible((value) => !value)}
                      >
                        <Icon name={pairingVisible ? "x" : "qr"} size={15} />
                        <span>
                          {pairingVisible ? t("settings.remoteHide") : t("settings.remoteShow")}
                        </span>
                      </button>
                    </div>
                    {pairingVisible ? (
                      <div className="settings-panel">
                        {tunnel.url ? (
                          <div className="field">
                            <span className="field-label">{t("settings.remoteUrl")}</span>
                            <div className="settings-copy-row">
                              <span className="settings-copy-value profile-value-mono">{tunnel.url}</span>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                aria-label={t("common.copy")}
                                title={t("common.copy")}
                                onClick={() => copy(tunnel.url ?? "")}
                              >
                                <Icon name="copy" size={16} />
                              </button>
                            </div>
                          </div>
                        ) : null}
                        {tunnel.url ? (
                          <div className="settings-qr">
                            <QrCode
                              text={pairTargetUrl(tunnel.url, tunnel.code) ?? tunnel.url}
                              label={t("settings.remoteQr")}
                            />
                            <span className="section-hint">{t("settings.remoteQr")}</span>
                          </div>
                        ) : (
                          <div className="settings-remote-waiting" role="status" aria-live="polite">
                            <span className="spinner" aria-hidden="true" />
                            <span>{t("settings.remoteWaiting")}</span>
                          </div>
                        )}
                        <div className="field">
                          <span className="field-label">{t("settings.remoteCode")}</span>
                          {tunnel.code ? (
                            <div className="settings-copy-row">
                              <span className="settings-copy-value settings-pair-code">{tunnel.code}</span>
                              <button
                                type="button"
                                className="icon-btn icon-btn-sm"
                                aria-label={t("common.copy")}
                                title={t("common.copy")}
                                onClick={() => copy(tunnel.code ?? "")}
                              >
                                <Icon name="copy" size={16} />
                              </button>
                            </div>
                          ) : (
                            <span className="section-hint">{t("settings.serverPairCodeNone")}</span>
                          )}
                          {tunnel.code && tunnel.expiresAt ? (
                            <span className="section-hint">
                              {t("settings.remoteCodeExpires", {
                                time: formatCountdown(tunnel.expiresAt - now),
                              })}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}
                {tunnelError ? (
                  <p className="error-text" role="alert">
                    {tunnelError}
                  </p>
                ) : null}
              </>
            ) : null}
            {activeId && activeInstance?.mode === "remote" ? (
              <div className="settings-subsection">
                <ServerUpdate key={activeId} activeId={activeId} />
              </div>
            ) : null}
          </section>

          <section
            id="settings-server"
            ref={serverRef}
            tabIndex={-1}
            className="card settings-card"
            hidden={activeSection !== "server"}
          >
            <h2 className="settings-section-title">{t("settings.sectionServer")}</h2>
            {!hostStatus ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : (
              <>

                <div className="settings-readonly-row">
                  <span className="settings-readonly-label">{t("settings.localServer")}</span>
                  <span className={`server-state is-${hostStatus.state}`}>
                    <span className="server-dot" aria-hidden="true" />
                    <span>{t(serverStateKey(hostStatus.state))}</span>
                  </span>
                </div>
                {hostStatus.error ? (
                  <div className="notice-error" role="alert">
                    <span>{hostErrorText(hostStatus.error, t) || hostStatus.error}</span>
                  </div>
                ) : null}
                {!hostStatus.enabled ? (
                  <div className="settings-switch-row">
                    <span className="section-hint">{t("settings.serverDisabledNote")}</span>
                    <button
                      type="button"
                      className="btn btn-soft btn-sm"
                      disabled={hostBusy}
                      onClick={() => void enableLocalHost()}
                    >
                      {t("settings.enableLocal")}
                    </button>
                  </div>
                ) : null}
                {hostError ? (
                  <p className="error-text" role="alert">
                    {hostError}
                  </p>
                ) : null}
              </>
            )}
            <div className="settings-updates">
              <div className="settings-switch-text">
                <span className="settings-switch-label">{t("settings.updates")}</span>
                <span className="section-hint">
                  {t("settings.version", {
                    version: updateStatus?.current ?? info?.version ?? "",
                  })}
                </span>
              </div>
              {updateStatus?.available ? (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={
                    updateStatus.state !== "ready" || updateStorm || !updateStatus.canUpdate
                  }
                  onClick={(event) => void applyUpdate(event.currentTarget)}
                >
                  {updateStorm || updateStatus.state === "applying"
                    ? t("update.applying")
                    : updateStatus.state === "downloading"
                      ? t("update.downloading")
                      : t("update.available", { version: updateStatus.latest ?? "" })}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-soft btn-sm"
                  onClick={() => void checkUpdates()}
                >
                  {updateStatus && updateStatus.latest !== null && !updateStatus.error
                    ? t("settings.upToDate")
                    : t("settings.checkUpdates")}
                </button>
              )}
            </div>
            {updateStatus?.available && updateStatus.state === "failed" && updateStatus.error && (
              <p className="section-hint settings-update-error">
                {t("settings.updateFailed", {
                  error: updateErrorText(updateStatus.error, updateStatus.errorCode),
                })}
              </p>
            )}
          </section>
    </>
  );
}
