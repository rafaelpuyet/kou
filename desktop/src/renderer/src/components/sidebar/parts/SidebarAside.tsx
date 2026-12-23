
import { Icon } from "../../Icon";
import { KouAvatar } from "../../KouAvatar";
import { SessionEmblem } from "../../SessionEmblem";
import { formatRelative } from "../../../lib/format";
import { pendingActionCount } from "../../../lib/attention";
import { matchesQuery } from "../../chat/helpers";
import { UpdateBanner } from "../../UpdateBanner";
import { DeletedSessions } from "./DeletedSessions";
import { MessagePreview, lastMessageOf } from "./helpers";
import { chatKey } from "../../../store/chat";
import type { useSidebar } from "./useSidebar";

export function SidebarAside(props: ReturnType<typeof useSidebar>) {
  const { activeChatOf, activeId, activeSessionId, activeSessions, chats, collapsedId, compact, drag, emblems, filtered, goToOnboarding, locale, moveInstance, onCompact, openCreate, openSettings, pickSession, query, searchRef, searching, sessionUnread, sessionsByInstance, sessionsStatus, setDrag, setMenu, setQuery, setSessionMenu, setSidebarOpen, setView, t, toggleInstance, unread, view } = props;

  return (
  <aside className="sidebar" aria-label={t("sidebar.instances")}>
    <div className="sidebar-top">
      <h1>{t("sidebar.instances")}</h1>
      <span className="sidebar-top-actions">
        <button
          type="button"
          className="icon-btn sidebar-fold"
          aria-label={t(compact ? "sidebar.unfold" : "sidebar.fold")}
          title={t(compact ? "sidebar.unfold" : "sidebar.fold")}
          onClick={() => {
            setQuery("");
            onCompact?.(!compact);
          }}
        >
          <Icon name="panel" size={19} />
        </button>
        <button
          type="button"
          className="icon-btn sidebar-add"
          aria-label={t("sidebar.addInstance")}
          title={t("sidebar.addInstance")}
          onClick={() => goToOnboarding("remote")}
        >
          <Icon name="instanceAdd" size={20} />
        </button>
      </span>
    </div>

    <label className="sidebar-search">
      <Icon name="search" size={18} className="sidebar-search-icon" />
      <input
        ref={searchRef}
        type="search"
        className="sidebar-search-input"
        placeholder={t("sidebar.search")}
        aria-label={t("sidebar.search")}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setQuery("");
            event.currentTarget.blur();
          }
        }}
      />
      {!query && <kbd className="sidebar-search-kbd">Ctrl K</kbd>}
    </label>


    <nav className="sidebar-list" aria-label={t("sidebar.instances")}>
      {filtered.length === 0 && <div className="sidebar-empty">{t("sidebar.noMatches")}</div>}
      {filtered.map((instance, index) => {
        const sortable = !searching && filtered.length > 1;
        const dropping = drag?.over === instance.id && drag.id !== instance.id;
        const dropAfter = dropping && filtered.findIndex((item) => item.id === drag.id) < index;
        const active = instance.id === activeId;
        const collapsed = active && !searching && collapsedId === instance.id;
        const count = unread[instance.id] ?? 0;
        const chat = activeChatOf(instance.id);
        const attention = Object.entries(chats).reduce(
          (sum, [key, entry]) =>
            key === instance.id || key.startsWith(`${instance.id}:`)
              ? sum + pendingActionCount(entry)
              : sum,
          0,
        );
        const badgeCount = Math.max(count, attention);
        const badgeTitle = attention > 0 ? t("action.needed") : undefined;
        const status = chat?.status ?? sessionsByInstance[instance.id]?.status;
        const offline = status === "offline" || status === "unpaired";
        const matches = searching
          ? (sessionsByInstance[instance.id]?.list.filter((session) =>
              matchesQuery(session.name, query),
            ) ?? [])
          : active
            ? activeSessions
            : [];
        const visibleSessions = matches.map((session) => {
          const message = lastMessageOf(chatKey(instance.id, session.id));
          const lastAt = Math.max(message?.at ?? 0, Date.parse(session.lastAt) || Date.parse(session.createdAt) || 0);
          return { session, message, lastAt };
        }).sort((a, b) => b.lastAt - a.lastAt);
        return (
          <section key={instance.id} aria-label={instance.name}
            className={`sidebar-group${active ? " is-current" : ""}${dropping ? (dropAfter ? " is-drop-after" : " is-drop-before") : ""}${drag?.id === instance.id ? " is-dragged" : ""}`}
            onDragOver={(event) => {
              if (!drag) return;
              event.preventDefault();
              if (drag.over !== instance.id) setDrag({ ...drag, over: instance.id });
            }}
            onDrop={(event) => {
              if (!drag) return;
              event.preventDefault();
              moveInstance(drag.id, instance.id);
              setDrag(null);
            }}
          >
            <div className="sidebar-instance">
              <button
                title={instance.name}
                type="button"
                className={`sidebar-row${active ? " is-active" : ""}`}
                aria-current={active ? "true" : undefined}
                aria-expanded={active && !searching ? !collapsed : undefined}
                aria-keyshortcuts={sortable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
                draggable={sortable}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  setDrag({ id: instance.id, over: null });
                }}
                onDragEnd={() => setDrag(null)}
                onKeyDown={(event) => {
                  const step = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
                  const target = event.altKey && sortable && step ? filtered[index + step] : undefined;
                  if (!target) return;
                  event.preventDefault();
                  moveInstance(instance.id, target.id);
                }}
                onClick={() => toggleInstance(instance.id)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ instanceId: instance.id, x: event.clientX, y: event.clientY });
                }}
              >
                <span className="sidebar-face">
                  <KouAvatar identity={instance.name || instance.id} size={40} />
                  {(offline || status === "ready") && (
                    <span
                      className={`presence${offline ? " is-offline" : ""}`}
                      title={t(offline ? "sidebar.disconnected" : "sidebar.online")}
                    />
                  )}
                </span>
                <span className="sidebar-row-main">
                  <span className="sidebar-row-top">
                    <span className="sidebar-row-name">{instance.name}</span>
                    <span className={`sidebar-row-status${offline ? " is-offline" : ""}`}>
                      {!status || status === "loading" ? t("common.loading") : t(offline ? "sidebar.disconnected" : "sidebar.online")}
                    </span>
                    <span className="sidebar-row-chevron" aria-hidden="true">
                      <Icon name={active && !collapsed ? "chevronDown" : "chevronRight"} size={14} />
                    </span>
                  </span>
                </span>
                {badgeCount > 0 && (
                  <span
                    className="badge sidebar-unread"
                    {...(badgeTitle
                      ? { role: "img", title: badgeTitle, "aria-label": badgeTitle }
                      : {})}
                  >
                    {badgeCount > 99 ? "99+" : badgeCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm sidebar-options sidebar-session-add"
                title={t("sessions.new")}
                aria-label={t("sessions.new")}
                onClick={() => openCreate(instance.id)}
              >
                <Icon name="plus" size={17} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm sidebar-options"
                title={t("sidebar.instanceMenu", { name: instance.name })}
                aria-label={t("sidebar.instanceMenu", { name: instance.name })}
                onClick={(event) => {
                  const rect = event.currentTarget.getBoundingClientRect();
                  setMenu({ instanceId: instance.id, x: rect.right - 200, y: rect.bottom });
                }}
              >
                <Icon name="more" size={16} />
              </button>
            </div>
            {(searching ? visibleSessions.length > 0 : active && !collapsed) && (
              <section className="sidebar-sessions" aria-label={t("sessions.title")}>
                <nav className="sidebar-session-list" aria-label={t("sessions.title")}>
                  {visibleSessions.length === 0 && (
                    <div className="sidebar-empty">
                      {sessionsStatus === "loading" || !sessionsStatus
                        ? t("common.loading")
                        : t("sessions.empty")}
                    </div>
                  )}
                  {visibleSessions.map(({ session, message, lastAt }) => {
                    const selected = active && view === "chat" && session.id === activeSessionId;
                    const key = chatKey(instance.id, session.id);
                    const draft = chats[key]?.draftText.trim();
                    const preview = draft || message?.text.trim();
                    const working = Boolean(chats[key]?.working);
                    const count = sessionUnread[key] ?? 0;
                    const attention = chats[key] ? pendingActionCount(chats[key]) : 0;
                    const badgeCount = Math.max(count, attention);
                    const badgeTitle = attention > 0 ? t("action.needed") : undefined;
                    return (
                      <div
                        key={session.id}
                        className={`sidebar-session${selected ? " is-active" : ""}${count ? " has-unread" : ""}${working ? " is-working" : ""}${attention ? " needs-action" : ""}`}
                      >
                        <button
                          type="button"
                          className="sidebar-session-main"
                          aria-current={selected ? "true" : undefined}
                          onClick={() => pickSession(instance.id, session.id)}
                        >
                          <span className="session-glyph"><SessionEmblem mark={emblems(key)} size={21} /></span>
                          <span className="sidebar-session-top">
                            <span className="sidebar-session-name">{session.name}</span>
                            {working && (
                              <span
                                className="sidebar-session-working"
                                role="img"
                                aria-label={t("sidebar.working")}
                                title={t("sidebar.working")}
                              >
                                <span className="sidebar-session-working-dots" aria-hidden="true">
                                  <i />
                                  <i />
                                  <i />
                                </span>
                              </span>
                            )}
                          </span>
                          <span className="sidebar-session-bottom">
                            {preview && (
                              <span className="sidebar-session-preview">
                                {draft && <strong>{t("sidebar.draft")} · </strong>}
                                {draft || <MessagePreview text={preview} />}
                              </span>
                            )}
                            <span className="sidebar-session-time">
                              {lastAt ? formatRelative(lastAt, locale) : ""}
                            </span>
                            {badgeCount > 0 && (
                              <span
                                className="badge sidebar-unread"
                                {...(badgeTitle
                                  ? { role: "img", title: badgeTitle, "aria-label": badgeTitle }
                                  : {})}
                              >
                                {badgeCount > 99 ? "99+" : badgeCount}
                              </span>
                            )}
                          </span>
                        </button>
                        {active && (
                          <button
                            type="button"
                            className="icon-btn icon-btn-sm sidebar-session-more"
                            aria-label={t("sessions.actions", { name: session.name })}
                            title={t("sessions.actions", { name: session.name })}
                            onClick={(event) => {
                              event.stopPropagation();
                              const rect = event.currentTarget.getBoundingClientRect();
                              setMenu(null);
                              setSessionMenu({
                                instanceId: activeId,
                                sessionId: session.id,
                                x: rect.right,
                                y: rect.bottom,
                              });
                            }}
                          >
                            <Icon name="more" size={16} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </nav>
                {active && !searching && <DeletedSessions {...props} />}
              </section>
            )}
          </section>
        );
      })}
    </nav>
    <UpdateBanner />
    <div className="sidebar-tools">
      {activeId && (
        <>
          <button type="button" title={t("chat.tabRoutines")} aria-label={t("chat.tabRoutines")}
            aria-current={view === "routines" ? "page" : undefined}
            onClick={() => setView(view === "routines" ? "chat" : "routines")}>
            <Icon name="clock" size={19} /><span>{t("chat.tabRoutines")}</span>
          </button>
          <button type="button" title={t("chat.tasks")} aria-label={t("chat.tasks")}
            aria-current={view === "tasks" ? "page" : undefined}
            onClick={() => setView(view === "tasks" ? "chat" : "tasks")}>
            <Icon name="task" size={19} /><span>{t("chat.tasks")}</span>
          </button>
          <button type="button" title={t("integrations.title")} aria-label={t("integrations.title")}
            aria-current={view === "integrations" ? "page" : undefined}
            onClick={() => setView(view === "integrations" ? "chat" : "integrations")}>
            <Icon name="integrations" size={19} /><span>{t("integrations.title")}</span>
          </button>
        </>
      )}
      <button type="button" title={t("sidebar.settings")} aria-label={t("sidebar.settings")}
        onClick={() => { setSidebarOpen(false); openSettings(); }}>
        <Icon name="settings" size={19} /><span>{t("sidebar.settings")}</span>
      </button>
    </div>
  </aside>
  );
}
