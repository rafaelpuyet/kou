import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session, TodoSummary } from "../../api/models";
import { useI18n } from "../../i18n";
import { Markdown } from "../../lib/markdown";
import { formatDueDate, formatRelative, parseDueDate } from "../../lib/format";
import { apiFor } from "../../session/manager";
import { chatKey } from "../../store/chat";
import { useSessionsStore } from "../../store/sessions";
import { Icon } from "../Icon";
import { SessionEmblem, useEmblems } from "../SessionEmblem";
import { HighlightedText } from "./HighlightedText";
import { normalizeSearch } from "./helpers";

interface TaskPickerProps {
  activeId: string;
  profileName?: string;
  onClose: () => void;
  onPick: (todo: TodoSummary) => void;
}

const EMPTY_SESSIONS: Session[] = [];

function dueTime(due: string | null): number {
  return parseDueDate(due) ?? Number.POSITIVE_INFINITY;
}

function sessionOf(todo: TodoSummary, defaultSessionId: string | null): string | null {
  return todo.sessionId ?? defaultSessionId;
}

function sessionLabel(id: string | null, sessions: Session[], fallback: string): string {
  return (id ? sessions.find((session) => session.id === id)?.name : undefined) ?? fallback;
}

export function TaskPicker({ activeId, profileName, onClose, onPick }: TaskPickerProps) {
  const { t, locale } = useI18n();
  const status = useSessionsStore((state) => state.byInstance[activeId]?.status);
  const sessions = useSessionsStore((state) =>
    state.byInstance[activeId]?.list ?? EMPTY_SESSIONS,
  );
  const offline = status === "offline" || status === "unpaired";
  const [todos, setTodos] = useState<TodoSummary[]>([]);
  const [pending, setLoading] = useState(true);
  const [failed, setError] = useState(false);
  const loading = !offline && pending;
  const error = offline || failed;
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef(0);
  const emblemFor = useEmblems();
  const defaultSessionId = sessions.find((session) => session.default)?.id ?? sessions[0]?.id ?? null;

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    setError(false);
    try {
      const items = await (await apiFor(activeId)).todos();
      if (request !== requestRef.current) return;
      setTodos(items);
    } catch {
      if (request !== requestRef.current) return;
      setError(true);
    } finally {
      if (request === requestRef.current) setLoading(false);
    }
  }, [activeId]);

  useEffect(() => {
    if (!offline) void load();
  }, [load, offline]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const filtered = useMemo(() => {
    const sorted = [...todos].sort((a, b) => {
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
      const label = sessionLabel(sessionOf(todo, defaultSessionId), sessions, "");
      return normalizeSearch(`${todo.title} ${todo.description ?? ""} ${label}`).includes(needle);
    });
  }, [todos, query, defaultSessionId, sessions]);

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

  return (
    <div className="screen tasks-screen">
      <div className="screen-header routines-header">
        <button
          type="button"
          className="btn btn-ghost btn-sm routines-back"
          aria-label={t("routines.back")}
          title={t("routines.back")}
          onClick={onClose}
        >
          <Icon name="arrowLeft" size={16} />
          <span>{t("chat.tabChat")}</span>
        </button>
        <span className="agenda-instance">{profileName}</span>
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
      <div className="routines-body tasks-body">
        <div className="agenda-toolbar">
          <h1 className="screen-title">{t("chat.tasks")}</h1>
          <div className="routines-search">
            <Icon name="search" size={16} className="routines-search-icon" />
            <input
              ref={searchRef}
              type="search"
              className="routines-search-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("chat.taskSearch")}
              aria-label={t("chat.taskSearch")}
            />
          </div>
        </div>
        {loading && (
          <div className="routines-state" role="status" aria-live="polite">
            <span className="spinner" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        )}
        {!loading && error && (
          <div className="routines-state">
            <Icon name="wifiOff" size={32} />
            <p role="alert">
              {t(
                status === "unpaired"
                  ? "error.401"
                  : offline
                    ? "common.profileOffline"
                    : "chat.tasksLoadFailed",
              )}
            </p>
            {!offline && (
              <button type="button" className="btn btn-soft btn-sm" onClick={() => void load()}>
                {t("common.retry")}
              </button>
            )}
          </div>
        )}
        {!loading && !error && todos.length === 0 && (
          <div className="routines-state">
            <Icon name="task" size={40} />
            <h2>{t("chat.noTasks")}</h2>
          </div>
        )}
        {!loading && !error && todos.length > 0 && groups.length === 0 && (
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
              <h2>
                {group.sessionId && activeId ? (
                  <SessionEmblem mark={emblemFor(chatKey(activeId, group.sessionId))} size={25} />
                ) : (
                  <Icon name="task" size={19} />
                )}
                {group.label}
                <span>{group.items.length}</span>
              </h2>
              <ul className="routines-list tasks-list">
                {group.items.map((todo) => {
                  const due = dueLabel(todo.due);
                  const open = openId === todo.id;
                  const late = dueTime(todo.due) < startOfToday;
                  return (
                    <li key={todo.id}>
                      <button
                        type="button"
                        className="task-row"
                        aria-expanded={open}
                        onClick={() => setOpenId(open ? null : todo.id)}
                      >
                        <span className="task-row-title">
                          <HighlightedText text={todo.title} query={query} />
                        </span>
                        {due && (
                          <span className={late ? "task-row-due late" : "task-row-due"} title={dueHint(todo.due)}>
                            {due}
                          </span>
                        )}
                        <Icon name="chevronRight" size={14} className="task-row-chevron" />
                        {!open && todo.description && (
                          <span className="task-row-desc">
                            <HighlightedText text={todo.description} query={query} />
                          </span>
                        )}
                      </button>
                      {open && (
                        <div className="task-detail">
                          {todo.description ? (
                            <Markdown text={todo.description} />
                          ) : (
                            <p className="task-detail-empty">{t("chat.taskNoDetail")}</p>
                          )}
                          <button
                            type="button"
                            className="btn btn-soft btn-sm"
                            onClick={() => {
                              onPick(todo);
                              onClose();
                            }}
                          >
                            {t("chat.taskUse")}
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
      </div>
    </div>
  );
}
