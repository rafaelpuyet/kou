import { useId, useState } from "react";
import type { PermissionRuleState } from "../../api/models";
import { getBridge } from "../../lib/bridge";
import { toolDisplayName } from "../../lib/tools";
import { Icon } from "../Icon";
import { RuleControl } from "./permissions/RuleControl";
import { ruleLabelKey } from "./permissions/helpers";
import { usePermissionsSettings } from "./permissions/usePermissionsSettings";

function humanize(value: string) {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function visualToolName(tool: string, t: Parameters<typeof toolDisplayName>[1]) {
  const display = toolDisplayName(tool, t);
  return display === tool ? humanize(tool) : display;
}

function toggleKey(setter: (update: (current: Set<string>) => Set<string>) => void, key: string) {
  setter((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
}

export function PermissionsSettings({ activeId, local, hidden }: { activeId: string; local: boolean; hidden?: boolean }) {
  const baseId = useId();
  const [openTools, setOpenTools] = useState<Set<string>>(new Set());
  const [openServers, setOpenServers] = useState<Set<string>>(new Set());
  const {
    access,
    accessError,
    accessLoading,
    addPattern,
    busyTools,
    changeExec,
    changeMcpTool,
    changeTool,
    drafts,
    execBusy,
    loadError,
    loadMcpAccess,
    loading,
    mcpBusy,
    mcpLoadError,
    servers,
    setDrafts,
    setLoadKey,
    snapshot,
    t,
    unsupported,
  } = usePermissionsSettings(activeId, local);

  return (
    <section id="settings-permissions" className="card settings-card" hidden={hidden}>
      <h2 className="settings-section-title">{t("settings.sectionPermissions")}</h2>
      <p className="section-hint">{t("settings.permissionsInstant")}</p>
      {loading ? (
        <div className="settings-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <span>{t("common.loading")}</span>
        </div>
      ) : loadError ? (
        <div className="notice-error" role="alert">
          <span>{t("settings.permissionsLoadError")}</span>
          <button type="button" className="btn btn-soft btn-sm" onClick={() => setLoadKey((key) => key + 1)}>
            {t("common.retry")}
          </button>
        </div>
      ) : unsupported || !snapshot ? (
        <p className="empty-note">{t("settings.permissionsUnavailable")}</p>
      ) : (
        <>
          <div className="settings-subsection permission-subsection">
            <span className="field-label voice-heading">{t("settings.permissionsTools")}</span>
            <p className="field-hint">{t("settings.permissionsToolsHint")}</p>
            <div className="permission-list">
              {snapshot.tools.map((tool) => {
                const name = toolDisplayName(tool.name, t);
                const visualName = visualToolName(tool.name, t);
                if (tool.actions.length === 0) {
                  return (
                    <div className="permission-card is-single" key={tool.name}>
                      <div className="permission-card-head">
                        <span className="settings-switch-label">{visualName}</span>
                        <RuleControl
                          label={t("settings.permissionFor", { name })}
                          value={tool.rules["*"] ?? tool.default}
                          disabled={busyTools.has(tool.name)}
                          onChange={(rule) => void changeTool(tool, null, rule)}
                        />
                      </div>
                    </div>
                  );
                }
                const open = openTools.has(tool.name);
                const bodyId = `${baseId}-tool-${tool.name}`;
                const states = tool.actions.map(
                  (action) => tool.rules[action] ?? tool.rules["*"] ?? tool.default,
                );
                const summary = states.every((state) => state === states[0])
                  ? t(ruleLabelKey(states[0]!))
                  : t("settings.permissionMixed");
                return (
                  <div className="permission-card" key={tool.name}>
                    <button
                      type="button"
                      className="permission-card-head permission-card-toggle"
                      aria-expanded={open}
                      aria-controls={bodyId}
                      onClick={() => toggleKey(setOpenTools, tool.name)}
                    >
                      <span className="settings-switch-label">{visualName}</span>
                      <span className="permission-summary">{summary}</span>
                      <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
                    </button>
                    {open ? (
                      <div className="permission-card-body" id={bodyId}>
                        {tool.actions.map((action) => {
                          const state = tool.rules[action] ?? tool.rules["*"] ?? tool.default;
                          const busyKey = `${tool.name}.${action}`;
                          return (
                            <div className="permission-row" key={action}>
                              <span className="permission-row-label">{humanize(action)}</span>
                              <RuleControl
                                label={t("settings.permissionForAction", {
                                  tool: name,
                                  action,
                                })}
                                value={state}
                                disabled={busyTools.has(busyKey)}
                                onChange={(rule) => void changeTool(tool, action, rule)}
                              />
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>

          <div className="settings-subsection permission-subsection">
            <span className="field-label voice-heading">{t("settings.shellPatterns")}</span>
            <p className="field-hint">{t("settings.shellPatternsHint")}</p>
            <div className="permission-patterns">
              {(["ask", "deny"] as const).map((kind) => (
                <div className="shell-pattern-group" key={kind}>
                  <span className="settings-readonly-label">
                    {t(kind === "ask" ? "settings.shellAsk" : "settings.shellDeny")}
                  </span>
                  {snapshot.exec[kind].length === 0 ? (
                    <p className="field-hint">{t("settings.shellNoPatterns")}</p>
                  ) : (
                    <ul className="shell-pattern-list">
                      {snapshot.exec[kind].map((pattern) => (
                        <li className="shell-pattern-chip" key={pattern}>
                          <code>{pattern}</code>
                          <button
                            type="button"
                            className="shell-pattern-remove"
                            aria-label={t("settings.shellRemove", { pattern })}
                            disabled={execBusy !== null}
                            onClick={() =>
                              void changeExec(
                                kind,
                                snapshot.exec[kind].filter((item) => item !== pattern),
                              )
                            }
                          >
                            <Icon name="x" size={13} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="input-row shell-pattern-add">
                    <input
                      className="input"
                      aria-label={t(kind === "ask" ? "settings.shellAsk" : "settings.shellDeny")}
                      placeholder={t("settings.shellPatternPlaceholder")}
                      autoComplete="off"
                      spellCheck={false}
                      value={drafts[kind]}
                      disabled={execBusy !== null}
                      onChange={(event) =>
                        setDrafts((current) => ({ ...current, [kind]: event.target.value }))
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          addPattern(kind);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-soft btn-sm"
                      disabled={execBusy !== null || drafts[kind].trim() === ""}
                      onClick={() => addPattern(kind)}
                    >
                      {t("settings.shellPatternAdd")}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="settings-subsection permission-subsection">
            <span className="field-label voice-heading">{t("settings.mcpPermissions")}</span>
            <p className="field-hint">{t("settings.mcpPermissionsHint")}</p>
            {servers === undefined ? (
              <div className="settings-loading" role="status" aria-live="polite">
                <span className="spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            ) : mcpLoadError ? (
              <div className="notice-error" role="alert">
                <span>{t("settings.mcpLoadError")}</span>
                <button
                  type="button"
                  className="btn btn-soft btn-sm"
                  onClick={() => setLoadKey((key) => key + 1)}
                >
                  {t("common.retry")}
                </button>
              </div>
            ) : servers === null ? (
              <p className="empty-note">{t("settings.mcpUnsupported")}</p>
            ) : servers.length === 0 ? (
              <p className="empty-note">{t("settings.mcpNone")}</p>
            ) : (
              <div className="mcp-permission-list">
                {servers.map((server) => {
                  const current = access[server.name];
                  const serverBusy = accessLoading[server.name] === true;
                  const editable = local && typeof getBridge()?.mcp?.setAccess === "function";
                  const open = openServers.has(server.name);
                  const bodyId = `${baseId}-mcp-${server.name}`;
                  return (
                    <div className="permission-card" key={server.name}>
                      <button
                        type="button"
                        className="permission-card-head permission-card-toggle"
                        aria-expanded={open}
                        aria-controls={bodyId}
                        onClick={() => toggleKey(setOpenServers, server.name)}
                      >
                        <span className="settings-switch-label">{server.name}</span>
                        <span className="section-hint">
                          {t(server.active ? "mcp.connected" : "mcp.offline")}
                        </span>
                        <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
                      </button>
                      {open ? (
                        <div className="permission-card-body" id={bodyId}>
                          {!local || !getBridge()?.mcp?.access ? (
                            <p className="field-hint">{t("settings.mcpUnsupported")}</p>
                          ) : accessError[server.name] ? (
                            <div className="notice-error" role="alert">
                              <span>{t("settings.mcpServerAccessError", { name: server.name })}</span>
                              <button
                                type="button"
                                className="btn btn-soft btn-sm"
                                onClick={() => void loadMcpAccess(server.name)}
                              >
                                {t("common.retry")}
                              </button>
                            </div>
                          ) : serverBusy || current === undefined ? (
                            <div className="settings-loading" role="status" aria-live="polite">
                              <span className="spinner" aria-hidden="true" />
                              <span>{t("mcp.accessLoading")}</span>
                            </div>
                          ) : server.tools.length === 0 ? (
                            <p className="field-hint">{t("settings.mcpNoTools")}</p>
                          ) : (
                            server.tools.map((tool) => {
                              const state: PermissionRuleState =
                                current.tools[tool] ?? (current.ask ? "ask" : "auto");
                              const busyKey = `${server.name}.${tool}`;
                              return (
                                <div className="permission-row" key={tool}>
                                  <span className="permission-row-label">{tool}</span>
                                  <RuleControl
                                    label={t("settings.mcpToolPermission", {
                                      server: server.name,
                                      tool,
                                    })}
                                    value={state}
                                    disabled={!editable || mcpBusy.has(busyKey)}
                                    onChange={(rule) => void changeMcpTool(server.name, tool, rule)}
                                  />
                                </div>
                              );
                            })
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
