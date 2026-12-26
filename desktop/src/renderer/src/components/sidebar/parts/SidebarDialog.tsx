

import { SessionEmblem, marks } from "../../SessionEmblem";
import type { useSidebar } from "./useSidebar";

export function SidebarDialog(props: ReturnType<typeof useSidebar>) {
  const { confirmDelete, deleted, dialog, dialogBusy, dialogError, filtered, nameInput, nameRef, newEmblem, setNewEmblem, setDialog, setDialogError, setNameInput, sessionsOf, submitName, t } = props;

  const onlySession = dialog?.kind === "delete" && sessionsOf(dialog.instanceId).length <= 1;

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
        {dialog.kind === "delete" || dialog.kind === "purge" ? (
          <>
            <h2 id="session-dialog-title" className="dialog-title">
              {t(dialog.kind === "purge" ? "sessions.purgeTitle" : "sessions.deleteTitle")}
            </h2>
            <p className="dialog-body">
              {t(
                dialog.kind === "purge"
                  ? "sessions.purgeConfirm"
                  : deleted[dialog.instanceId]
                    ? "sessions.deleteConfirmRecoverable"
                    : "sessions.deleteConfirm",
                { name: dialog.session.name },
              )}
            </p>
            {onlySession ? (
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
                disabled={dialogBusy || onlySession}
              >
                {dialogBusy ? <span className="spinner" aria-hidden="true" /> : null}
                {t(dialog.kind === "purge" ? "sessions.purge" : "common.delete")}
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id="session-dialog-title" className="dialog-title">
              {dialog.kind === "create"
                ? t("sessions.createTitle", { name: filtered.find((item) => item.id === dialog.instanceId)?.name ?? "" })
                : dialog.kind === "rename"
                  ? t("sessions.renameTitle")
                  : t("identity.rename")}
            </h2>
            {dialog.kind === "create" && <p className="dialog-body">{t("sessions.createHint")}</p>}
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
            {dialog.kind === "create" && (
              <fieldset className="field emblem-field">
                <legend className="field-label">{t("sessions.emblemLabel")}</legend>
                <div className="emblem-grid">
                  {marks.filter((mark) => mark !== "perseus").map((mark) => (
                    <button
                      type="button"
                      key={mark}
                      aria-label={t(`emblem.${mark}`)}
                      aria-pressed={newEmblem === mark}
                      onClick={() => setNewEmblem(newEmblem === mark ? undefined : mark)}
                    >
                      <SessionEmblem mark={mark} size={34} />
                    </button>
                  ))}
                </div>
              </fieldset>
            )}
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
