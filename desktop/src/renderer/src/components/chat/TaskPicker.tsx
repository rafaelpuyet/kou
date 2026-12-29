import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session, TodoSummary } from "../../api/models";
import { useI18n } from "../../i18n";
import { Markdown } from "../../lib/markdown";
import { formatDueDate, formatRelative, parseDueDate } from "../../lib/format";
import { apiFor } from "../../session/manager";
import { chatKey } from "../../store/chat";
import { confirmReachable, useSessionsStore } from "../../store/sessions";
import { Icon } from "../Icon";
import { SessionEmblem, useEmblems } from "../SessionEmblem";
import { HighlightedText } from "./HighlightedText";
import { normalizeSearch } from "./helpers";
import { ErrorState } from "../ErrorState";

interface TaskPickerProps {
  activeId: string;
  /** The chat whose tasks are shown; without it, those of every session. */
  sessionId?: string | null;
  onClose: () => void;
  onPick: (todo: TodoSummary) => void;
}

const EMPTY_SESSIONS: Session[] = [];

const focusNow = (element: HTMLElement | null) => element?.focus();

/** The first line with words, without its Markdown marks. */
function firstLine(text: string): string {
  const lines = text.split("\n").map((line) => line.replace(/^\s*(#+|[-*+>]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, "").trim());
  return lines.find((line) => /[\p{L}\p{N}]/u.test(line)) ?? "";
}

function dueTime(due: string | null): number {
  return parseDueDate(due) ?? Number.POSITIVE_INFINITY;
}

function sessionOf(todo: TodoSummary, defaultSessionId: string | null): string | null {
  return todo.sessionId ?? defaultSessionId;
}

function sessionLabel(id: string | null, sessions: Session[], fallback: string): string {
  return (id ? sessions.find((session) => session.id === id)?.name : undefined) ?? fallback;
}

export function TaskPicker({ activeId, sessionId = null, onClose, onPick }: TaskPickerProps) {
  const { t, locale } = useI18n();
  const status = useSessionsStore((state) => state.byInstance[activeId]?.status);
  const sessions = useSessionsStore((state) =>
    state.byInstance[activeId]?.list ?? EMPTY_SESSIONS,
  );
  const offline = status === "offline" || status === "unpaired";
  const [todos, setTodos] = useState<TodoSummary[]>([]);
  const [loading, setLoading] = useState(!offline);
  const [failed, setError] = useState<unknown>(null);
  const error = offline || Boolean(failed);
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const lastOpened = useRef<string | null>(null);
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const requestRef = useRef(0);
  const emblemFor = useEmblems();
  const defaultSessionId = sessions.find((session) => session.default)?.id ?? sessions[0]?.id ?? null;

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    try {
      const items = await (await apiFor(activeId)).todos();
      if (request !== requestRef.current) return;
      setTodos(items);
      confirmReachable(activeId);
    } catch (caught) {
      if (request !== requestRef.current) return;
      setError(caught);
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [activeId]);

  useEffect(() => {
    if (!offline) void load();
  }, [load, offline]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (openId) setOpenId(null);
      else onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, openId]);

  const shown = useMemo(
    () => (sessionId ? todos.filter((todo) => sessionOf(todo, defaultSessionId) === sessionId) : todos),
    [todos, sessionId, defaultSessionId],
  );
  const opened = shown.find((todo) => todo.id === openId);

  const filtered = useMemo(() => {
    const sorted = [...shown].sort((a, b) => {
      const da = dueTime(a.due);
      const db = dueTime(b.due);
      if (da !== db) {
        if (!Number.isFinite(da)) return 1;
        if (!Number.isFinite(db)) return -1;
        return da - db;
      }
      return a.title.localeCompare(b.title);
    });
    const needle = normalizeSearch(query.trim());
    if (!needle) return sorted;
    return sorted.filter((todo) => {
      const label = sessionId ? "" : sessionLabel(sessionOf(todo, defaultSessionId), sessions, "");
      return normalizeSearch(`${todo.title} ${todo.description ?? ""} ${label}`).includes(needle);
    });
  }, [shown, query, sessionId, defaultSessionId, sessions]);

  const groups = useMemo(() => {
    const order = new Map(sessions.map((session, index) => [session.id, index]));
    const map = new Map<
      string,
      { key: string; sessionId: string | null; label: string; items: TodoSummary[] }
    >();
    for (const todo of filtered) {
      const id = sessionOf(todo, defaultSessionId);
      const key = id ? `session:${id}` : "unassigned";
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          sessionId: id,
          label: sessionLabel(id, sessions, t("routines.unassigned")),
          items: [],
        };
        map.set(key, group);
      }
      group.items.push(todo);
    }
    return [...map.values()].sort((a, b) => {
      const ia = a.sessionId ? order.get(a.sessionId) : undefined;
      const ib = b.sessionId ? order.get(b.sessionId) : undefined;
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
    });
  }, [filtered, defaultSessionId, sessions, t]);

  const dueLabel = (due: string | null): string => {
    if (!due) return "";
    return formatDueDate(due, locale);
  };

  const dueHint = (due: string | null): string | undefined => {
    const at = parseDueDate(due);
    return at === null ? undefined : formatRelative(at, locale);
  };

  if (opened) {
    const due = parseDueDate(opened.due);
    const when = dueLabel(opened.due);
    const near = due === null ? "" : due === startOfToday ? t("chat.today") : formatRelative(due, locale, startOfToday);
    return (
      <div className="screen tasks-screen">
        <div className="profile-bar">
          <button type="button" className="btn btn-ghost" aria-keyshortcuts="Escape" onClick={() => setOpenId(null)}>
            <Icon name="arrowLeft" size={20} />
            {t("common.back")}
          </button>
        </div>
        <article className="task-detail">
          <h1 ref={focusNow} tabIndex={-1}>{opened.title}</h1>
          <p className={due !== null && due < startOfToday ? "task-detail-due late" : "task-detail-due"}>
            {when ? t("chat.taskDue", { date: near && near !== when ? `${when} · ${near}` : when }) : t("chat.taskNoDate")}
          </p>
          {opened.description ? (
            <Markdown text={opened.description} />
          ) : (
            <p className="task-detail-empty">{t("chat.taskNoDetail")}</p>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => {
              onPick(opened);
              onClose();
            }}
          >
            <Icon name="chat" size={18} />
            {t("chat.taskUse")}
          </button>
        </article>
      </div>
    );
  }

  return (
    <div className="screen tasks-screen">
      <div className="routines-body tasks-body">
        <div className="agenda-toolbar">
          <h1 className="screen-title">{t(sessionId ? "chat.sessionTasks" : "chat.tasks")}</h1>
          <div className="routines-search">
            <Icon name="search" size={16} className="routines-search-icon" />
            <input
              type="search"
              className="routines-search-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("chat.taskSearch")}
              aria-label={t("chat.taskSearch")}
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
        {loading && (
          <div className="routines-state" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        )}
        {!loading && error && (
          <ErrorState
            title={t("chat.tasksLoadFailed")}
            cause={failed}
            onRetry={() => void load()}
          />
        )}
        {!loading && !error && shown.length === 0 && (
          <div className="routines-state">
            <Icon name="task" size={40} />
            <h2>{t(sessionId ? "chat.noSessionTasks" : "chat.noTasks")}</h2>
            <p>{t("chat.taskHint")}</p>
            <button type="button" className="btn btn-primary" onClick={onClose}>
              <Icon name="chat" size={16} />
              {t("agenda.ask")}
            </button>
          </div>
        )}
        {!loading && !error && shown.length > 0 && groups.length === 0 && (
          <div className="routines-state">
            <Icon name="search" size={28} />
            <p>{t("chat.searchNoResults")}</p>
            <button type="button" className="btn btn-soft" onClick={() => setQuery("")}>
              {t("agenda.reset")}
            </button>
          </div>
        )}
        {!loading &&
          !error &&
          groups.map((group) => (
            <section className="routine-group" key={group.key}>
              {!sessionId && <h2>
                {group.sessionId && activeId ? (
                  <SessionEmblem mark={emblemFor(chatKey(activeId, group.sessionId))} size={22} />
                ) : (
                  <Icon name="task" size={20} />
                )}
                {group.label}
              </h2>}
              <ul className="routines-list tasks-list">
                {group.items.map((todo) => {
                  const due = dueLabel(todo.due);
                  const late = dueTime(todo.due) < startOfToday;
                  return (
                    <li key={todo.id}>
                      <button
                        type="button"
                        className="task-row"
                        ref={lastOpened.current === todo.id ? focusNow : undefined}
                        onClick={() => {
                          lastOpened.current = todo.id;
                          setOpenId(todo.id);
                        }}
                      >
                        <span className="task-row-title">
                          <HighlightedText text={todo.title} query={query} />
                        </span>
                        <span className={late ? "task-row-due late" : "task-row-due"} title={dueHint(todo.due)}>
                          {due || t("chat.taskNoDate")}
                        </span>
                        <Icon name="chevronRight" size={16} className="task-row-chevron" />
                        {todo.description && (
                          <span className="task-row-desc">
                            <HighlightedText text={firstLine(todo.description)} query={query} />
                          </span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        {!loading && !error && shown.length > 0 && <p className="section-hint tasks-hint">{t("chat.taskHint")}</p>}
      </div>
    </div>
  );
}
