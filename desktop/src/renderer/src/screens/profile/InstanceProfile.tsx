import { useInstanceProfile } from "./useInstanceProfile";
import { Icon } from "../../components/Icon";
import { KouAvatar } from "../../components/KouAvatar";
import { ProfileBar } from "./ProfileBar";
import { ProfileDevices } from "./ProfileDevices";
import { ProfileInventory } from "./ProfileInventory";
import { ProfileProviders } from "./ProfileProviders";

export function InstanceProfile() {
  const {
    activeId,
    activeInstance,
    cancelButton,
    cancelRename,
    confirmUnlink,
    editing,
    nameDraft,
    nameInput,
    offline,
    renameError,
    renaming,
    saveName,
    setEditing,
    setNameDraft,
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

            <ProfileProviders activeId={activeInstance.id} />
            <ProfileInventory activeId={activeInstance.id} />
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
