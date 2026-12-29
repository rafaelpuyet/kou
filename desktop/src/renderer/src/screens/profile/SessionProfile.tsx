import { useEffect, useState } from "react";
import type { ModelProfile, Routine, Session, TodoSummary } from "../../api/models";
import { Icon } from "../../components/Icon";
import { PopMenu } from "../../components/PopMenu";
import { featuredRoutine, routineNextMs } from "../../components/screens/helpers";
import { targetSummary } from "../../components/screens/model-profiles/rows";
import { SessionSeal, useEmblem } from "../../components/SessionEmblem";
import { openSessionDialog } from "../../components/sidebar/parts/session-dialog";
import { useI18n } from "../../i18n";
import { formatUpcoming, parseDueDate } from "../../lib/format";
import { apiFor } from "../../session/manager";
import { useAppStore } from "../../store/app";
import { chatKey } from "../../store/chat";
import { useSessionsStore } from "../../store/sessions";
import { ProfileBar } from "./ProfileBar";
import { SessionMedia } from "./SessionMedia";

export function SessionProfile() {
  const { t } = useI18n();
  const activeId = useAppStore((state) => state.activeId);
  const sessions = useSessionsStore((state) => (activeId ? state.byInstance[activeId] : undefined));
  const session = sessions?.list.find((item) => item.id === sessions.activeId);
  if (!activeId || !session) return <p className="empty-note">{t("profile.noSession")}</p>;
  const offline = sessions?.status === "offline" || sessions?.status === "unpaired";
  return (
    <SessionDetails
      key={chatKey(activeId, session.id)}
      instanceId={activeId}
      session={session}
      only={sessions?.list.length === 1}
      offline={offline}
    />
  );
}

function SessionDetails({ instanceId, session, only, offline }: { instanceId: string; session: Session; only: boolean; offline: boolean }) {
  const { t, locale } = useI18n();
  const setView = useAppStore((state) => state.setView);
  const openChatSearch = useAppStore((state) => state.openChatSearch);
  const emblem = useEmblem(chatKey(instanceId, session.id));
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [tasks, setTasks] = useState<TodoSummary[] | null>(null);
  const [profiles, setProfiles] = useState<ModelProfile[] | null>(null);

  useEffect(() => {
    if (offline) return;
    let stopped = false;
    void apiFor(instanceId)
      .then((api) =>
        Promise.all([
          api.routines().then((list) => {
            if (!stopped) setRoutines(list.filter((routine) => !routine.system && routine.sessionId === session.id));
          }),
          api.todos().then((list) => {
            if (!stopped) setTasks(list.filter((task) => (task.sessionId ? task.sessionId === session.id : session.default)));
          }),
          api.modelProfiles().then((list) => {
            if (!stopped) setProfiles(list);
          }),
        ]),
      )
      .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [instanceId, session.id, session.default, offline]);

  function routineSummary(): string {
    if (!routines) return "";
    const next = featuredRoutine(routines);
    const at = next && routineNextMs(next.next);
    if (at) return formatUpcoming(at, locale);
    if (routines.length === 0) return t("profile.none");
    return t(routines.every((routine) => routine.paused) ? "agenda.paused" : "agenda.active");
  }

  function taskSummary(): string {
    if (!tasks) return "";
    if (tasks.length === 0) return t("profile.none");
    const today = new Date().setHours(0, 0, 0, 0);
    const overdue = tasks.filter((task) => (parseDueDate(task.due) ?? today) < today).length;
    const open = tasks.length === 1 ? t("profile.taskOpen") : t("profile.tasksOpen", { count: tasks.length });
    if (overdue === 0) return open;
    return `${open}, ${overdue === 1 ? t("profile.taskOverdue") : t("profile.tasksOverdue", { count: overdue })}`;
  }

  async function chooseProfile(profile: string) {
    try {
      const updated = await (await apiFor(instanceId)).setSessionProfile(session.id, profile);
      useSessionsStore.getState().updateSession(instanceId, updated);
    } catch {
      useAppStore.getState().toast(t("chat.modelProfileFailed"), "error");
    }
  }

  const current = session.modelProfile || "default";
  return (
    <div className="screen session-profile">
      <ProfileBar />
      <div className="profile-body">
        <header className="session-profile-head">
          <SessionSeal mark={emblem} size={96} />
          <h1>{session.name}</h1>
          <button type="button" className="icon-btn" aria-label={t("chat.menuSearch")} title={t("chat.menuSearch")} onClick={openChatSearch}>
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("sessions.rename")}
            title={t("sessions.rename")}
            onClick={() => openSessionDialog({ kind: "rename", instanceId, session })}
          >
            <Icon name="edit" />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("sessions.deleteTitle")}
            title={t(only ? "sessions.lastHint" : "sessions.deleteTitle")}
            disabled={only}
            onClick={() => openSessionDialog({ kind: "delete", instanceId, session })}
          >
            <Icon name="trash" />
          </button>
        </header>
        <div className="session-shortcuts">
          <button type="button" className="session-shortcut" onClick={() => setView("routines")}>
            <Icon name="clock" size={18} />
            <strong>{t("chat.menuRoutines")}</strong>
            <span>{routineSummary()}</span>
          </button>
          <button type="button" className="session-shortcut" onClick={() => setView("chat-tasks")}>
            <Icon name="task" size={18} />
            <strong>{t("chat.menuTasks")}</strong>
            <span>{taskSummary()}</span>
          </button>
          <PopMenu
            label={t("chat.modelProfile")}
            className="session-shortcut"
            align="left"
            trigger={
              <>
                <Icon name="cpu" size={18} />
                <strong>{t("chat.modelProfile")}</strong>
                <span>{profiles?.find((profile) => profile.id === current)?.name}</span>
              </>
            }
          >
            <p className="menu-note">{t("profile.modelProfileHint")}</p>
            {profiles?.map((profile) => (
              <button
                key={profile.id}
                type="button"
                role="menuitemradio"
                aria-checked={profile.id === current}
                className="menu-item"
                disabled={offline}
                onClick={() => void chooseProfile(profile.id)}
              >
                <span className="menu-item-text">
                  {profile.name}
                  <small>{targetSummary(profile.primary) || t("settings.modelProfileNotConfigured")}</small>
                </span>
                {profile.id === current && <Icon name="check" size={18} />}
              </button>
            ))}
            <div className="menu-sep" />
            <button
              type="button"
              role="menuitem"
              className="menu-item"
              onClick={() => useAppStore.getState().openSettings("agent", "settings-model-profiles")}
            >
              <Icon name="sliders" size={20} />
              {t("profile.editModelProfiles")}
            </button>
          </PopMenu>
        </div>
        <SessionMedia instanceId={instanceId} sessionId={session.id} offline={offline} />
      </div>
    </div>
  );
}
