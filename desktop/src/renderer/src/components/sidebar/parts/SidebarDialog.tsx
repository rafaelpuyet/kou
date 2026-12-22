

import type { useSidebar } from "./useSidebar";

export function SidebarDialog(props: ReturnType<typeof useSidebar>) {
  const { activeSessions, confirmDelete, dialog, dialogBusy, dialogError, nameInput, nameRef, setDialog, setDialogError, setNameInput, submitName, t } = props;

  return (
    <>
  {dialog ? (
    <div className="scrim">
      <div
        className="dialog session-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-dialog-title"
      >
        {dialog.kind === "delete" ? (
          <>
            <h2 id="session-dialog-title" className="dialog-title">
              {t("sessions.deleteTitle")}
            </h2>
            <p className="dialog-body">
              {t("sessions.deleteConfirm", { name: dialog.session.name })}
            </p>
            {activeSessions.length <= 1 ? (
              <p className="error-text" role="alert">
                {t("sessions.lastHint")}
              </p>
            ) : null}
            {dialogError ? (
              <p className="error-text" role="alert">
                {t(dialogError)}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setDialog(null)}
                disabled={dialogBusy}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void confirmDelete()}
                disabled={dialogBusy || activeSessions.length <= 1}
              >
                {dialogBusy ? <span className="spinner" aria-hidden="true" /> : null}
                {t("common.delete")}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id="session-dialog-title" className="dialog-title">
              {dialog.kind === "create"
                ? t("sessions.createTitle")
                : dialog.kind === "rename"
                  ? t("sessions.renameTitle")
                  : t("identity.rename")}
            </h2>
            <div className="field">
              <label className="field-label" htmlFor="session-dialog-name">
                {dialog.kind === "instance" ? t("profile.name") : t("sessions.nameLabel")}
              </label>
              <input
                ref={nameRef}
                id="session-dialog-name"
                className="input"
                type="text"
                autoComplete="off"
                maxLength={60}
                placeholder={
                  dialog.kind === "instance"
                    ? t("profile.namePlaceholder")
                    : t("sessions.namePlaceholder")
                }
                value={nameInput}
                disabled={dialogBusy}
                onChange={(event) => {
                  setNameInput(event.target.value);
                  if (dialogError) setDialogError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void submitName();
                }}
              />
            </div>
            {dialogError ? (
              <p className="error-text" role="alert">
                {t(dialogError)}
              </p>
            ) : null}
            <div className="dialog-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setDialog(null)}
                disabled={dialogBusy}
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void submitName()}
                disabled={dialogBusy || !nameInput.trim()}
              >
                {dialogBusy ? <span className="spinner" aria-hidden="true" /> : null}
                {dialog.kind === "create" ? t("sessions.create") : t("common.save")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  ) : null}
    </>
  );
}
