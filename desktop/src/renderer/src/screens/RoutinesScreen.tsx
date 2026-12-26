import { SessionEmblem, useEmblems } from "../components/SessionEmblem";
import { chatKey } from "../store/chat";
import { useEffect, useRef, useState } from "react";
import type { ModelProfile, Routine, Session } from "../api/models";
import { Icon } from "../components/Icon";
import { KouAvatar } from "../components/KouAvatar";
import { featuredRoutine, normalizeSearch, scheduleText, sortRoutines } from "../components/screens/helpers";
import { useNow } from "../components/screens/useNow";
import "../styles/profile-routines.css";
import { useI18n } from "../i18n";
import { routineTitleFor } from "../lib/serverText";
import { routineSessionName } from "../lib/sessions";
import { apiFor } from "../session/manager";
import { RoutineRow } from "./routines/RoutineRow";
import { useAppStore } from "../store/app";
import { useSessionsStore } from "../store/sessions";

const EMPTY_SESSIONS: Session[] = [];

export function RoutinesScreen() {
  const activeId = useAppStore((state) => state.activeId);
  return <Agenda key={activeId} activeId={activeId} />;
}

function Agenda({ activeId }: { activeId: string | null }) {
  const setView = useAppStore((state) => state.setView);
  const sessions = useSessionsStore((state) =>
    activeId ? (state.byInstance[activeId]?.list ?? EMPTY_SESSIONS) : EMPTY_SESSIONS,
  );
  const status = useSessionsStore((state) => activeId && state.byInstance[activeId]?.status);
  const offline = status === "offline" || status === "unpaired";
  const onBack = () => setView("chat");
  const { t, locale } = useI18n();
  const sessionsKey = sessions.map((session) => session.id).join(",");
  const [filter, setFilter] = useState<"all" | "active" | "paused">("all");
  const [routines, setRoutines] = useState<Routine[] | null>(null);
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [savingProfile, setSavingProfile] = useState(false);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const loadingRef = useRef(false);

  async function load() {
    if (!activeId) {
      setRoutines([]);
      setFailed(false);
      return;
    }
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setFailed(false);
    try {
      const api = await apiFor(activeId);
      const list = await api.routines();
      setRoutines(list);
      if (list.some((routine) => routine.modelProfile !== undefined)) {
        setProfiles((await api.modelProfiles().catch(() => null)) ?? []);
      }
    } catch {
      setFailed(true);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }

  useEffect(() => {
    setFailed(false);
    if (!offline) void load();
  }, [activeId, sessionsKey, offline]);

  async function chooseProfile(id: string, profile: string) {
    if (!activeId) return;
    setSavingProfile(true);
    try {
      setRoutines(await (await apiFor(activeId)).setRoutineProfile(id, profile));
    } catch {
      useAppStore.getState().toast(t("chat.modelProfileFailed"), "error");
    } finally {
      setSavingProfile(false);
    }
  }

  function toggle(name: string) {
    setOpen((current) => {
      const next = new Set(current);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  }

  const now = useNow(30000);
  const sorted = sortRoutines(routines ?? [], now);
  const normalized = normalizeSearch(query);
  const visible = sorted.filter((routine) => {
    if (filter === "paused" && !routine.paused) return false;
    if (filter === "active" && routine.paused) return false;
    if (!normalized) return true;
    const title = routineTitleFor(routine, t("routines.untitled"));
    const session = routineSessionName(routine, sessions, t("routines.system"), t("routines.unassigned"));
    return normalizeSearch(
      `${title} ${routine.name} ${routine.prompt} ${session} ${scheduleText(routine, t, locale)}`,
    ).includes(normalized);
  });
  const emblemFor = useEmblems();
  const featured = featuredRoutine(routines ?? [], now);
  const sessionLabel = (routine: Routine) =>
    routineSessionName(routine, sessions, t("routines.system"), t("routines.unassigned"));
  const groups = new Map<string, [Routine, ...Routine[]]>();
  for (const routine of visible) {
    const key = routine.name === featured?.name ? "featured" : routine.system ? "system" : routine.sessionId ? `session:${routine.sessionId}` : "unassigned";
    const items = groups.get(key);
    if (items) items.push(routine);
    else groups.set(key, [routine]);
  }
  const paused = sorted.filter((item) => item.paused).length;
  const count = { all: sorted.length, paused, active: sorted.length - paused };

  return (
    <div className="screen routines-screen">
      <div className="routines-body">
        <div className="agenda-toolbar">
          <h1 className="screen-title">{t("routines.title")}</h1>
          <div className="routines-search">
            <Icon name="search" size={16} className="routines-search-icon" />
            <input
              type="search"
              className="routines-search-input"
              aria-label={t("routines.search")}
              placeholder={t("routines.search")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <button
            type="button"
            className="icon-btn agenda-refresh"
            aria-label={t("routines.refresh")}
            title={t("routines.refresh")}
            onClick={() => void load()}
            disabled={loading || offline}
          >
            <Icon name="refresh" />
          </button>
        </div>
        {sorted.length > 0 && (
          <div className="agenda-filters">
            {(["all", "active", "paused"] as const).map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                onClick={() => setFilter(key)}
              >
                {t(`agenda.${key}`)} <span>{count[key]}</span>
              </button>
            ))}
          </div>
        )}
        {!offline && routines === null && !failed ? (
          <div className="routines-state" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        ) : offline || (failed && routines === null) ? (
          <div className="routines-state">
            <Icon name="wifiOff" size={32} />
            <p role="alert">{t(status === "unpaired" ? "error.401" : offline ? "common.profileOffline" : "routines.loadFailed")}</p>
            {!offline && (
              <button type="button" className="btn btn-soft btn-sm" onClick={() => void load()}>
                {t("common.retry")}
              </button>
            )}
          </div>
        ) : (
          <>
            {failed ? (
              <div className="notice-error" role="alert">
                <span>{t("routines.loadFailed")}</span>
                <button type="button" className="link-btn" onClick={() => void load()}>
                  {t("common.retry")}
                </button>
              </div>
            ) : null}
            {routines && routines.length === 0 ? (
              <div className="routines-state">
                <Icon name="calendar" size={40} />
                <h2>{t("routines.empty")}</h2>
                <p>{t("agenda.hint")}</p>
                <button type="button" className="btn btn-primary" onClick={onBack}>
                  <Icon name="chat" size={16} />
                  {t("agenda.ask")}
                </button>
              </div>
            ) : visible.length === 0 ? (
              <div className="routines-state">
                <Icon name="search" size={28} />
                <p>{t("routines.noMatches")}</p>
                <button
                  type="button"
                  className="btn btn-soft"
                  onClick={() => {
                    setQuery("");
                    setFilter("all");
                  }}
                >
                  {t("agenda.reset")}
                </button>
              </div>
            ) : (
              Array.from(groups, ([key, items]) => {
                const first = items[0];
                const label = sessionLabel(first);
                return (
                  <section className="routine-group" key={key}>
                    {key !== "featured" && (
                      <h2>
                        {first.sessionId && !first.system && activeId ? (
                          <SessionEmblem mark={emblemFor(chatKey(activeId, first.sessionId))} size={22} />
                        ) : first.system ? (
                          <KouAvatar identity="kou" size={22} />
                        ) : (
                          <Icon name="clock" size={20} />
                        )}
                        {label}
                      </h2>
                    )}
                    <ul className="routines-list">
                      {items.map((routine) => (
                        <RoutineRow
                          key={routine.name}
                          routine={routine}
                          session={sessionLabel(routine)}
                          featured={key === "featured"}
                          open={open.has(routine.name)}
                          now={now}
                          profiles={profiles}
                          savingProfile={savingProfile}
                          onToggle={() => toggle(routine.name)}
                          onProfile={(profile) => void chooseProfile(routine.id!, profile)}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })
            )}
          </>
        )}
      </div>
    </div>
  );
}
