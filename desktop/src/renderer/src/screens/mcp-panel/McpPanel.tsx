import { Icon } from "../../components/Icon";
import { AccessOptions, type ToolChoice } from "./helpers";
import { McpAddForm } from "./McpAddForm";
import { useMcpPanel } from "./useMcpPanel";
import { ErrorState } from "../../components/ErrorState";

export function McpPanel({ activeId, local }: { activeId: string; local: boolean }) {
  const state = useMcpPanel({ activeId, local });
  const {
    blocked,
    busy,
    closeAccess,
    closeForm,
    editor,
    editorReq,
    failed,
    formOpen,
    initialLoading,
    inventory,
    loading,
    namesFailed,
    namesUnavailable,
    notice,
    openAccess,
    reconnectAll,
    refreshing,
    removeServer,
    rows,
    saveAccess,
    setAddAsk,
    setAddReadOnly,
    setEditor,
    setEditorGlobal,
    setFormError,
    setFormOpen,
    setNotice,
    setRefreshKey,
    setToolChoice,
    t,
    toggleAccess,
    unavailable,
  } = state;

  const sections = [
    { title: "integrations.connected" as const, items: rows.filter((row) => row.integration?.active) },
    { title: "integrations.attention" as const, items: rows.filter((row) => !row.integration?.active) },
  ];

  return (
  <div className="mcp-panel">
    <header className="mcp-head">
      <h1 className="screen-title">{t("integrations.title")}</h1>
      <p className="mcp-hint">{local ? t("integrations.hint") : t("mcp.remoteReadOnly")}</p>
      <div className="mcp-head-actions">
        <button
          type="button"
          className="icon-btn"
          aria-label={t("mcp.refresh")}
          title={t("mcp.refresh")}
          disabled={loading}
          onClick={() => setRefreshKey((key) => key + 1)}
        >
          <Icon name="refresh" />
        </button>
        {local && !formOpen ? (
          <>
            {!blocked && rows.length > 0 ? (
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => void reconnectAll()}
              >
                {t("mcp.reconnect")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || blocked}
              onClick={() => {
                setNotice(null);
                setFormError(null);
                editorReq.current += 1;
                setEditor(null);
                setAddReadOnly(false);
                setAddAsk(false);
                setFormOpen(true);
              }}
            >
              {t("mcp.add")}
            </button>
          </>
        ) : null}
      </div>
    </header>

    {refreshing ? (
      <p className="mcp-refreshing" role="status">
        {t("mcp.refreshing")}
      </p>
    ) : null}

      <McpAddForm {...state} />

    {namesUnavailable ? (
      <div className="error-text" role="alert">
        {t("mcp.error.unavailable")}
      </div>
    ) : null}
    {namesFailed ? (
      <div className="error-text" role="alert">
        <span>{t("mcp.namesError")}</span>
        <button type="button" className="link-btn" onClick={() => setRefreshKey((key) => key + 1)}>
          {t("mcp.retry")}
        </button>
      </div>
    ) : null}
    {failed && rows.some((row) => row.integration) ? (
      <div className="error-text" role="alert">
        <span>{t("mcp.inventoryError")}</span>
        <button type="button" className="link-btn" onClick={() => setRefreshKey((key) => key + 1)}>
          {t("mcp.retry")}
        </button>
      </div>
    ) : null}
    {unavailable && !failed && !namesUnavailable ? (
      <p className="mcp-empty">{t("mcp.unavailable")}</p>
    ) : null}
    {notice ? (
      notice.tone === "error" ? (
        <div className="error-text" role="alert">
          {t(notice.key)}
        </div>
      ) : (
        <p className="mcp-notice" role="status">
          {t(notice.key)}
        </p>
      )
    ) : null}

    {initialLoading ? (
      <div className="settings-loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{t("mcp.loading")}</span>
      </div>
    ) : failed && !rows.some((row) => row.integration) ? (
      <ErrorState title={t("mcp.inventoryError")} cause={failed} onRetry={() => setRefreshKey((key) => key + 1)} />
    ) : rows.length > 0 ? (
      sections.filter(({ items }) => items.length > 0).map(({ title, items }) => (
      <section key={title} className="routine-group">
      <h2>{t(title)}</h2>
      <ul className="mcp-list">
        {items.map((row) => {
          const tools = row.integration?.tools ?? [];
          const managedName = row.managedName;
          const active = row.integration?.active;
          const statusKey = row.integration ? (active ? "mcp.connected" : "mcp.offline") : "mcp.pending";
          const dotClass = row.integration ? (active ? "is-on" : "is-off") : "is-pending";
          const countLabel =
            tools.length === 1 ? t("mcp.toolOne") : t("mcp.toolCount", { count: String(tools.length) });
          const editorOpen = !!managedName && editor?.name === managedName;
          const content = (
            <>
              <span className="mcp-logo" aria-hidden="true">
                <Icon name="integrations" size={18} />
              </span>
              <span className="mcp-main">
                <span className="mcp-name">{row.name}</span>
                <span className="mcp-status">
                  <span className={`mcp-dot ${dotClass}`} aria-hidden="true" />
                  {t(statusKey)}
                  {tools.length > 0 && <span className="mcp-count">{countLabel}</span>}
                </span>
              </span>
              <span className="mcp-row-end">
                {local && managedName ? (
                  <>
                    <button
                      type="button"
                      className={`btn btn-ghost btn-sm${editorOpen ? " is-active" : ""}`}
                      aria-label={t("mcp.permissionsFor", { name: row.name })}
                      aria-expanded={editorOpen}
                      title={t("mcp.permissionsFor", { name: row.name })}
                      disabled={busy || blocked}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (formOpen) closeForm();
                        toggleAccess(managedName);
                      }}
                    >
                      {t("mcp.permissions")}
                    </button>
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm mcp-remove"
                      aria-label={t("mcp.remove", { name: row.name })}
                      title={t("mcp.remove", { name: row.name })}
                      disabled={busy || blocked}
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        void removeServer(managedName);
                      }}
                    >
                      <Icon name="trash" size={18} />
                    </button>
                  </>
                ) : null}
                <span className="mcp-chevron" aria-hidden="true">
                  {tools.length > 0 && <Icon name="chevronDown" size={16} />}
                </span>
              </span>
            </>
          );
          return (
            <li key={row.name.toLowerCase()} className="mcp-item">
              <div className="mcp-row">
                {tools.length > 0 ? (
                  <details className="mcp-details">
                    <summary className="mcp-summary">{content}</summary>
                    <ul className="mcp-tools">
                      {tools.map((tool) => (
                        <li key={tool}>{tool}</li>
                      ))}
                    </ul>
                  </details>
                ) : (
                  <div className="mcp-summary">{content}</div>
                )}
              </div>
              {local && managedName && editor && editor.name === managedName ? (
                <section
                  className="mcp-access"
                  aria-label={t("mcp.permissionsFor", { name: row.name })}
                >
                  {editor.loading ? (
                    <div className="mcp-access-status" role="status" aria-live="polite">
                      <span className="spinner" aria-hidden="true" />
                      <span>{t("mcp.accessLoading")}</span>
                    </div>
                  ) : editor.error ? (
                    <div className="error-text" role="alert">
                      <span>{t(editor.error)}</span>
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => openAccess(editor.name)}
                      >
                        {t("mcp.retry")}
                      </button>
                    </div>
                  ) : editor.access ? (
                    <>
                      <AccessOptions
                        readOnly={editor.access.readOnly}
                        ask={editor.access.ask}
                        disabled={editor.saving}
                        onReadOnly={(value) => setEditorGlobal("readOnly", value)}
                        onAsk={(value) => setEditorGlobal("ask", value)}
                      />
                      {tools.length > 0 ? (
                        <div className="mcp-tool-list">
                          <span className="mcp-access-label">{t("mcp.accessTools")}</span>
                          {tools.map((tool) => (
                            <label key={tool} className="mcp-tool-row">
                              <span className="mcp-tool-name">{tool}</span>
                              <select
                                className="mcp-select"
                                aria-label={t("mcp.toolPermission", { tool })}
                                value={editor.access?.tools[tool] ?? "inherit"}
                                disabled={editor.saving}
                                onChange={(event) =>
                                  setToolChoice(tool, event.target.value as ToolChoice)
                                }
                              >
                                <option value="inherit">{t("mcp.permInherit")}</option>
                                <option value="ask">{t("mcp.permAsk")}</option>
                                <option value="deny">{t("mcp.permDeny")}</option>
                              </select>
                            </label>
                          ))}
                        </div>
                      ) : (
                        <p className="mcp-field-hint">{t("mcp.accessNoTools")}</p>
                      )}
                    </>
                  ) : null}
                  <div className="mcp-form-actions">
                    {editor.access && !editor.loading ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={editor.saving}
                        onClick={() => void saveAccess()}
                      >
                        {editor.saving ? <span className="spinner" aria-hidden="true" /> : null}
                        {editor.saving ? t("mcp.accessSaving") : t("mcp.accessSave")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={editor.saving}
                      onClick={closeAccess}
                    >
                      {t("mcp.cancel")}
                    </button>
                  </div>
                </section>
              ) : null}
            </li>
          );
        })}
      </ul>
      </section>
      ))
    ) : !formOpen && !failed && inventory ? (
      <p className="mcp-empty">{t("mcp.empty")}</p>
    ) : null}
  </div>
);
}
