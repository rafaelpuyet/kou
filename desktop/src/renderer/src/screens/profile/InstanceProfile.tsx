import { useInstanceProfile } from "./useInstanceProfile";
import { ProviderManager } from "../OnboardingScreen";
import { Icon } from "../../components/Icon";
import { KouAvatar } from "../../components/KouAvatar";
import { ProviderLogo } from "../../components/ProviderLogo";
import { providerLabel } from "../../components/screens/helpers";
import { ProfileBar } from "./ProfileBar";
import { ProfileDevices } from "./ProfileDevices";
import { ProfileInventory } from "./ProfileInventory";

export function InstanceProfile() {
  const {
    activeId,
    activeInstance,
    cancelButton,
    cancelRename,
    confirmUnlink,
    defaultProfile,
    editing,
    loadError,
    loading,
    nameDraft,
    nameInput,
    offline,
    providerName,
    renameError,
    renaming,
    saveName,
    setEditing,
    setNameDraft,
    setReloadKey,
    setRenameError,
    setUnlinkId,
    status,
    t,
    unlink,
    unlinkButton,
    unlinking,
  } = useInstanceProfile();

  return (
    <div className="screen profile-screen">
      <ProfileBar />
      <div className="screen-body profile-body" inert={confirmUnlink}>
        {!activeInstance ? (
          <p className="empty-note">{t("profile.noInstance")}</p>
        ) : (
          <>
            <section className="profile-identity">
              <KouAvatar identity={activeInstance.name || activeInstance.id} size={96} />
              <div className="profile-identity-main">
                <div className="profile-row">
                  <h1 className="profile-name">{activeInstance.name}</h1>
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={t("identity.rename")}
                    title={t("identity.rename")}
                    disabled={renaming}
                    aria-expanded={editing}
                    onClick={() => (editing ? cancelRename() : setEditing(true))}
                  >
                    <Icon name="edit" size={17} />
                  </button>
                </div>
                <div
                  className="identity-connection"
                  role="status"
                  aria-label={t("profile.connection")}
                >
                  <Icon name={activeInstance.mode === "local" ? "server" : "globe"} size={15} />
                  {activeInstance.mode === "local" ? t("profile.local") : t("profile.remote")}
                  <span className={offline ? "is-offline" : ""}>
                    {offline
                      ? t("chat.offline")
                      : status === "ready"
                        ? t("profile.connected")
                        : t("chat.connecting")}
                  </span>
                </div>
              </div>
            </section>

            {editing && (
              <section className="profile-section identity-edit">
                <div className="field">
                  <label className="field-label" htmlFor="profile-name-input">
                    {t("profile.name")}
                  </label>
                  <div className="input-row">
                    <input
                      ref={nameInput}
                      id="profile-name-input"
                      className="input"
                      value={nameDraft}
                      placeholder={t("profile.namePlaceholder")}
                      disabled={renaming}
                      onChange={(event) => {
                        setNameDraft(event.target.value);
                        if (renameError) setRenameError(null);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !event.nativeEvent.isComposing)
                          void saveName();
                        if (event.key === "Escape") cancelRename();
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void saveName()}
                      disabled={renaming || !nameDraft.trim()}
                    >
                      {renaming ? <span className="spinner" aria-hidden="true" /> : null}
                      {t("common.save")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={renaming}
                      onClick={cancelRename}
                    >
                      {t("common.cancel")}
                    </button>
                  </div>
                </div>
                {renameError ? (
                  <p className="error-text" role="alert">
                    {renameError}
                  </p>
                ) : null}
              </section>
            )}

            {loadError ? (
              <div className="notice-error" role="alert">
                <span>{t("profile.loadFailed")}</span>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  {t("common.retry")}
                </button>
              </div>
            ) : null}

            {loading ? (
              <div className="profile-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : (
              <>
                <>
                  {defaultProfile && (defaultProfile.primary.provider || activeInstance.mode === "local") ? (
                    <section className="profile-section identity-agent">
                      <h2 className="section-title">{t("profile.provider")}</h2>
                        <div className="identity-provider">
                          <ProviderLogo
                            provider={defaultProfile.primary.provider}
                            label={defaultProfile.primary.provider}
                            className="provider-mark"
                          />
                          <div>
                            <strong>{providerLabel({ provider: defaultProfile.primary.provider, name: providerName ?? "" })}</strong>
                          </div>
                          {activeInstance.mode === "local" && (
                            <ProviderManager id={activeInstance.id} refresh={() => setReloadKey((key) => key + 1)} />
                          )}
                        </div>
                    </section>
                  ) : null}

                  <ProfileInventory activeId={activeInstance.id} />
                </>
                <ProfileDevices
                  activeId={activeInstance.id}
                  local={activeInstance.mode === "local"}
                  offline={offline}
                />
                {activeInstance.mode === "remote" && <section className="profile-danger-row">
                  <button
                    type="button"
                    ref={unlinkButton}
                    className="btn btn-ghost"
                    onClick={() => setUnlinkId(activeId)}
                  >
                    <Icon name="trash" size={16} />
                    {t("profile.unlink")}
                  </button>
                </section>}
              </>
            )}
          </>
        )}
      </div>

      {confirmUnlink && activeInstance?.mode === "remote" ? (
        <div className="scrim">
          <div
            className="dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="profile-unlink-title"
          >
            <h2 id="profile-unlink-title" className="dialog-title">
              {t("identity.confirm", { name: activeInstance?.name ?? "" })}
            </h2>
            <p className="dialog-body">{t("profile.unlinkConfirm")}</p>
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-ghost"
                ref={cancelButton}
                onClick={() => setUnlinkId(null)}
                disabled={unlinking}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void unlink()}
                disabled={unlinking}
              >
                {unlinking ? <span className="spinner" aria-hidden="true" /> : null}
                {t("profile.unlink")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
