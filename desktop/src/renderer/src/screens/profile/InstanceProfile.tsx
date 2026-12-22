import { SessionEmblem, useEmblem } from "../../components/SessionEmblem";
import { chatKey } from "../../store/chat";
import { useInstanceProfile } from "./useInstanceProfile";
import { ProviderManager } from "../OnboardingScreen";
import { Icon } from "../../components/Icon";
import { KouAvatar } from "../../components/KouAvatar";
import { ProviderLogo } from "../../components/ProviderLogo";
import { ProfileDevices } from "./ProfileDevices";
import { ProfileInventory } from "./ProfileInventory";

export function InstanceProfile() {
  const {
    activeId,
    activeInstance,
    activeSession,
    cancelButton,
    cancelRename,
    changeModelProfile,
    confirmUnlink,
    defaultProfile,
    editModelProfiles,
    editing,
    loadError,
    loading,
    nameDraft,
    nameInput,
    offline,
    profiles,
    providerName,
    renameError,
    renaming,
    saveName,
    savingProfile,
    setEditing,
    setNameDraft,
    setReloadKey,
    setRenameError,
    setUnlinkId,
    setView,
    status,
    t,
    unlink,
    unlinkButton,
    unlinking,
  } = useInstanceProfile();

  const emblem = useEmblem(activeInstance && activeSession ? chatKey(activeInstance.id, activeSession.id) : "");
  return (
    <div className="screen profile-screen">
      <div className="screen-header routines-header" inert={confirmUnlink}>
        <button
          type="button"
          className="btn btn-ghost btn-sm routines-back"
          aria-label={t("common.back")}
          onClick={() => setView("chat")}
        >
          <Icon name="arrowLeft" size={16} />
          <span>{t("chat.tabChat")}</span>
        </button>
        <h1 className="screen-title agenda-instance">{t("profile.title")}</h1>
      </div>

      <div className="screen-body profile-body" inert={confirmUnlink}>
        {!activeInstance ? (
          <p className="empty-note">{t("profile.noInstance")}</p>
        ) : (
          <>
            <section className="profile-identity">
              <KouAvatar identity={activeInstance.name || activeInstance.id} size={76} />
              <div className="profile-identity-main">
                <div className="profile-row">
                  <h2 className="profile-name">{activeInstance.name}</h2>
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
                <section className="profile-section identity-model-profile">
                  {activeSession && <div className="session-identity"><SessionEmblem mark={emblem} size={30} />{activeSession.name}</div>}
                  <h3 className="section-title">{t("chat.modelProfile")}</h3>
                  <p className="section-hint">{t("profile.modelProfileHint")}</p>
                  <div className="profile-model-card">
                    {!activeSession ? (
                      <p className="empty-note">{t("profile.noSession")}</p>
                    ) : profiles && profiles.length > 0 ? (
                      <select
                        id="profile-session-model-profile"
                        className="input"
                        aria-label={t("chat.modelProfile")}
                        value={activeSession.modelProfile || "default"}
                        disabled={savingProfile || offline}
                        onChange={(event) => void changeModelProfile(event.target.value)}
                      >
                        {profiles.map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <p className="empty-note">
                        {loadError
                          ? t("settings.modelProfilesLoadError")
                          : profiles === null
                            ? t("settings.modelProfilesUnavailable")
                            : t("settings.modelProfilesEmpty")}
                      </p>
                    )}
                    <button
                      type="button"
                      className="btn btn-soft btn-sm"
                      onClick={editModelProfiles}
                    >
                      {t("profile.editModelProfiles")}
                    </button>
                  </div>
                </section>

                <div className="identity-columns">
                  {defaultProfile && (defaultProfile.primary.provider || activeInstance.mode === "local") ? (
                    <section className="profile-section identity-agent">
                      <h3 className="section-title">
                        {t("settings.sectionAgent")}
                      </h3>
                        <div className="identity-provider">
                          <ProviderLogo
                            provider={defaultProfile.primary.provider}
                            label={defaultProfile.primary.provider}
                            className="provider-mark"
                          />
                          <div>
                            <span>{t("profile.provider")}</span>
                            <strong>{providerName ?? defaultProfile.primary.provider}</strong>
                          </div>
                          {activeInstance.mode === "local" && (
                            <ProviderManager id={activeInstance.id} refresh={() => setReloadKey((key) => key + 1)} />
                          )}
                        </div>
                    </section>
                  ) : null}

                  <ProfileInventory activeId={activeInstance.id} />
                </div>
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
