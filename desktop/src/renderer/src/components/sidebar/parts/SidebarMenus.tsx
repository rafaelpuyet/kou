
import { Icon } from "../../Icon";
import { EmblemPicker, SessionEmblem } from "../../SessionEmblem";
import { chatKey } from "../../../store/chat";
import { reloadHistory } from "../../../session/manager";
import { useAppStore } from "../../../store/app";
import type { useSidebar } from "./useSidebar";

export function SidebarMenus(props: ReturnType<typeof useSidebar>) {
  const { confirmRef, dialogBusy, disconnect, emblems, menu, menuProfile, openDelete, openInstanceRename, openProfile, openRename, picker, removeInstance, sessionMenu, sessionsByInstance, sessionsOf, setActive, setDialogBusy, setDisconnect, setMenu, setPicker, setSessionMenu, setSidebarOpen, t } = props;

  return (
    <>
  {menu && (
    <div
      className="menu sidebar-context-menu"
      role="menu"
      style={{
        left: Math.max(8, Math.min(menu.x, window.innerWidth - 216)),
        top: Math.min(menu.y, window.innerHeight - 210),
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {menuProfile && (
        <button
          type="button"
          role="menuitem"
          className="menu-item"
          onClick={() => openInstanceRename(menuProfile)}
        >
          <Icon name="edit" size={16} />
          {t("identity.rename")}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        onClick={() => {
          setMenu(null);
          setSidebarOpen(false);
          void setActive(menu.instanceId).then(openProfile);
        }}
      >
        <Icon name="sliders" size={16} />
        {t("sidebar.contextOptions")}
      </button>
      {sessionsByInstance[menu.instanceId]?.activeId && (
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        onClick={() => {
          const id = menu.instanceId;
          setMenu(null);
          void reloadHistory(id);
        }}
      >
        <Icon name="refresh" size={16} />
        {t("sidebar.contextRetry")}
      </button>
      )}
      {menuProfile?.mode === "remote" && <>
      <div className="menu-sep" />
      <button
        type="button"
        role="menuitem"
        className="menu-item danger"
        onClick={() => {
          setMenu(null);
          setDisconnect(menuProfile);
          confirmRef.current?.showModal();
        }}
      >
        <Icon name="power" size={16} />
        {t("sidebar.contextDisconnect")}
      </button></>}
    </div>
  )}

  <dialog
    className="dialog disconnect-dialog"
    aria-labelledby="disconnect-title"
    ref={confirmRef}
    onCancel={(event) => {
      if (dialogBusy) event.preventDefault();
    }}
    onClose={() => setDisconnect(null)}
  >
    <h2 className="dialog-title" id="disconnect-title">
      {t("identity.confirm", { name: disconnect?.name ?? "" })}
    </h2>
    <p className="dialog-body">{t("profile.unlinkConfirm")}</p>
    <div className="dialog-actions">
      <button
        type="button"
        className="btn btn-ghost"
        disabled={dialogBusy}
        onClick={() => confirmRef.current?.close()}
      >
        {t("common.cancel")}
      </button>
      <button
        type="button"
        className="btn btn-danger"
        disabled={dialogBusy}
        onClick={async () => {
          if (disconnect?.mode !== "remote" || dialogBusy) return;
          setDialogBusy(true);
          try {
            await removeInstance(disconnect.id);
            confirmRef.current?.close();
          } catch {
            useAppStore.getState().toast(t("common.error"), "error");
          } finally {
            setDialogBusy(false);
          }
        }}
      >
        {t("sidebar.contextDisconnect")}
      </button>
    </div>
  </dialog>

  {picker && <EmblemPicker sessionKey={picker.key} name={picker.name} close={() => setPicker(null)} />}
  {sessionMenu && (
    <div
      className="menu sidebar-context-menu"
      role="menu"
      style={{
        left: Math.max(8, Math.min(sessionMenu.x - 190, window.innerWidth - 216)),
        top: Math.min(sessionMenu.y + 4, window.innerHeight - 206),
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {(() => {
        const sessions = sessionsOf(sessionMenu.instanceId);
        const session = sessions.find((item) => item.id === sessionMenu.sessionId);
        if (!session) return null;
        const lastOne = sessions.length <= 1;
        return (
          <>
            <button type="button" role="menuitem" className="menu-item" onClick={() => {
              setPicker({key:chatKey(sessionMenu.instanceId, session.id), name: session.name});
              setSessionMenu(null);
            }}>
              <SessionEmblem
                mark={emblems(chatKey(sessionMenu.instanceId, session.id))}
                size={16}
              />
              <span>{t("sessions.emblem")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => openRename(sessionMenu.instanceId, session)}
            >
              <Icon name="edit" size={16} />
              <span>{t("sessions.rename")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="menu-item danger"
              disabled={lastOne}
              title={lastOne ? t("sessions.lastHint") : undefined}
              onClick={() => openDelete(sessionMenu.instanceId, session)}
            >
              <Icon name="trash" size={16} />
              <span>{t("sessions.delete")}</span>
            </button>
            {lastOne && <div className="menu-note">{t("sessions.lastHint")}</div>}
          </>
        );
      })()}
    </div>
  )}

    </>
  );
}
