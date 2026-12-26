import { SessionEmblem, useEmblems } from "../components/SessionEmblem";
import { chatKey } from "../store/chat";
import { useEffect, useRef, useState } from "react";
import type { ModelProfile, Routine, Session } from "../api/models";
import { Icon } from "../components/Icon";
import {
  scheduleText,
  routineCron,
  featuredRoutine,
  normalizeSearch,
  routineNextMs,
  sortRoutines,
} from "../components/screens/helpers";
import { ProfileSelect } from "../components/screens/model-profiles/ProfileSelect";
import { useNow } from "../components/screens/useNow";
import "../styles/profile-routines.css";
import { useI18n } from "../i18n";
import { formatClock, formatDayLabel, formatNextRun } from "../lib/format";
import { Markdown } from "../lib/markdown";
import { routineTitleFor } from "../lib/serverText";
import { routineSessionName } from "../lib/sessions";
import { apiFor } from "../session/manager";
import { useAppStore } from "../store/app";
import { useSessionsStore } from "../store/sessions";

function ScheduleDial({ time, paused }: { time: number | null; paused: boolean }) {
  if (!time || paused) return <Icon name={paused ? "pause" : "calendar"} size={20} />;
  const date = new Date(time);
  const minutes = date.getMinutes();
  return (
    <svg
      aria-hidden="true"
      className="agenda-clock"
      viewBox="0 0 36 36"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.6"
    >
      <circle cx="18" cy="18" r="16" />
      <path opacity=".6" d="M18 5v1M18 30v1M5 18h1M30 18h1" />
      <path d="M18 18V11" transform={`rotate(${date.getHours() * 30 + minutes / 2} 18 18)`} />
      <path d="M18 18V8" transform={`rotate(${minutes * 6} 18 18)`} />
      <circle cx="18" cy="18" r="1" />
    </svg>
  );
}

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
  const name = useAppStore((state) => state.instances.find((item) => item.id === activeId)?.name);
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
  const groups = new Map<string, [Routine, ...Routine[]]>();
  for (const routine of visible) {
    const key = routine.system ? "system" : routine.sessionId ? `session:${routine.sessionId}` : "unassigned";
    const items = groups.get(key);
    if (items) items.push(routine);
    else groups.set(key, [routine]);
  }
  const paused = sorted.filter((item) => item.paused).length;
  const count = { all: sorted.length, paused, active: sorted.length - paused };
  const featured = featuredRoutine(routines ?? [], now);

  return (
    <div className="screen routines-screen">
      <div className="screen-header routines-header">
        <button
          type="button"
          className="btn btn-ghost btn-sm routines-back"
          aria-label={t("routines.back")}
          title={t("routines.back")}
          onClick={onBack}
        >
          <Icon name="arrowLeft" size={16} />
          <span>{t("chat.tabChat")}</span>
        </button>
        <span className="agenda-instance">{name}</span>
        <button
          type="button"
          className="icon-btn agenda-refresh"
          aria-label={t("routines.refresh")}
          title={t("routines.refresh")}
          onClick={() => void load()}
          disabled={loading || offline}
        >
          <Icon name="refresh" size={18} />
        </button>
      </div>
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
                const label = routineSessionName(first, sessions, t("routines.system"), t("routines.unassigned"));
                return (
                  <section className="routine-group" key={key}>
                    <h2>
                      {first.sessionId && !first.system && activeId ? (
                        <SessionEmblem mark={emblemFor(chatKey(activeId, first.sessionId))} size={25} />
                      ) : (
                        <Icon name={first.system ? "settings" : "clock"} size={19} />
                      )}
                      {label}
                      <span>{items.length}</span>
                    </h2>
                    <ul className="routines-list">
                {items.map((routine) => {
                  const isFeatured = featured?.name === routine.name && !routine.paused;
                  const isOpen = open.has(routine.name);
                  const eventMs = routine.eventIntervalMs;
                  const nextMs = routine.paused ? null : routineNextMs(routine.next, now);
                  return (
                    <li
                      key={routine.name}
                      className={`routine-card${isFeatured ? " is-featured" : ""}${isOpen ? " is-open" : ""}`}
                    >
                      <button
                        type="button"
                        className="routine-head"
                        aria-expanded={isOpen}
                        onClick={() => toggle(routine.name)}
                      >
                        <span className="agenda-dial" aria-hidden="true">
                          {eventMs && !routine.paused ? <Icon name="pulse" size={20} /> : <ScheduleDial time={nextMs} paused={routine.paused} />}
                        </span>
                        <span className="routine-main">
                          {isFeatured && (
                            <span className="agenda-featured">{t("routines.featured")}</span>
                          )}
                          <span className="routine-title">
                            {routineTitleFor(routine, t("routines.untitled"))}
                          </span>
                          <span className="routine-sub">
                            {routine.paused ? (
                              <span className="chip routine-paused-chip">
                                {t("routines.paused")}
                              </span>
                            ) : (
                              <span className="routine-when">
                                {nextMs !== null
                                  ? t("routines.next", {
                                      time: formatDayLabel(
                                        nextMs,
                                        locale,
                                        {
                                          today: t("chat.today"),
                                          yesterday: t("chat.yesterday"),
                                        },
                                        now,
                                      ),
                                    })
                                  : eventMs ? t("routines.detect") : t("routines.noNext")}
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="routine-side">
                          {nextMs !== null ? (
                            <span className="routine-time">{formatClock(nextMs, locale)}</span>
                          ) : null}
                          <span className="routine-pattern">{scheduleText(routine, t, locale)}</span>
                        </span>
                        <span className="routine-chevron" aria-hidden="true">
                          <Icon name="chevronRight" size={20} />
                        </span>
                      </button>
                      <div className="routine-detail-wrap" aria-hidden={!isOpen}>
                        <div className="routine-detail-inner">
                          <div className="routine-detail" inert={!isOpen}>
                            <div className="routine-meta-row">
                              <span className="routine-meta-label">{t("routines.detailNext")}</span>
                              <span className="routine-meta-value">
                                {nextMs !== null
                                  ? formatNextRun(routine.next, locale)
                                  : eventMs ? t("routines.eventHint") : t("routines.noNext")}
                              </span>
                            </div>
                            <div className="routine-meta-row">
                              <span className="routine-meta-label">
                                {t("routines.detailSession")}
                              </span>
                              <span className="routine-meta-value">{label}</span>
                            </div>
                            <div className="routine-meta-row">
                              <span className="routine-meta-label">
                                {t("routines.detailSchedule")}
                              </span>
                              <span className={`routine-meta-value${routineCron(routine.schedule) ? " routine-code" : ""}`}>
                                {eventMs ? t("routines.poll", {
                                  interval: new Intl.NumberFormat(locale, {
                                    style: "unit", unit: eventMs % 60000 === 0 ? "minute" : "second",
                                  }).format(eventMs / (eventMs % 60000 === 0 ? 60000 : 1000)),
                                }) : routineCron(routine.schedule) ?? scheduleText(routine, t, locale)}
                              </span>
                            </div>
                            {routine.id && routine.modelProfile !== undefined && profiles.length > 0 ? (
                              <div className="routine-meta-row">
                                <span className="routine-meta-label">{t("chat.modelProfile")}</span>
                                <ProfileSelect
                                  profiles={profiles}
                                  value={routine.modelProfile}
                                  inherit={t("routines.profileInherit")}
                                  disabled={savingProfile}
                                  onChange={(profile) => void chooseProfile(routine.id!, profile)}
                                />
                              </div>
                            ) : null}
                            {routine.prompt.trim() ? (
                              <div className="routine-meta-row">
                                <span className="routine-meta-label">
                                  {t("routines.detailPrompt")}
                                </span>
                                <div className="routine-prompt">
                                  <Markdown text={routine.prompt} />
                                </div>
                              </div>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    </li>
                  );
                })}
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
