import { useEffect, useState } from "react";
import type { Integration, Inventory } from "../../api/models";
import { Icon } from "../../components/Icon";
import { normalizeSearch } from "../../components/screens/helpers";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";

export function ProfileInventory({ activeId }: { activeId: string }) {
  const { t } = useI18n();
  const [inventory, setInventory] = useState<Inventory | null>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await (await apiFor(activeId)).inventory();
        if (stopped) return;
        setInventory(next);
        setFailed(false);
        if (next?.loading) timer = setTimeout(load, 2500);
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        if (!stopped) setLoading(false);
      }
    }
    setLoading(true);
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [activeId, refresh]);

  const needle = normalizeSearch(search);
  function group(items: Integration[]) {
    const rows = items.filter((item) =>
      normalizeSearch([item.name, ...item.tools].join(" ")).includes(needle),
    );
    if (needle && !rows.length) return null;
    return (
      <div className="inventory-group">
        {inventory?.loading ? (
          <span className="section-hint" role="status">{t("common.loading")}</span>
        ) : rows.length === 0 ? (
          <span className="section-hint">{t("inventory.empty")}</span>
        ) : rows.map((item) => {
          const status = t(item.active ? "inventory.connected" : "inventory.offline");
          const label = (
            <>
              <Icon name="server" size={16} />
              <span>{item.name} {item.version}</span>
              <small className={item.active ? "is-active" : undefined}>{status}</small>
            </>
          );
          return item.tools.length ? (
            <details key={item.name} open={Boolean(needle)}>
              <summary className="inventory-item">
                {label}
                <Icon name="chevronDown" size={14} />
              </summary>
              <ul>{item.tools.map((tool) => <li key={tool}>{tool}</li>)}</ul>
            </details>
          ) : <div key={item.name} className="inventory-item">{label}</div>;
        })}
      </div>
    );
  }

  const mcp = inventory && group(inventory.mcp);
  return (
    <section className="profile-section identity-accounts">
      <h3 className="section-title">
        {t("inventory.title")}
        <button
          type="button"
          className="icon-btn icon-btn-sm agenda-refresh"
          disabled={loading}
          aria-label={t("inventory.refresh")}
          title={t("inventory.refresh")}
          onClick={() => setRefresh((previous) => previous + 1)}
        >
          <Icon name="refresh" size={16} />
        </button>
      </h3>
      {failed && <p className="notice-error" role="alert">{t("inventory.error")}</p>}
      {inventory === null && !failed && <p className="section-hint">{t("inventory.unavailable")}</p>}
      {inventory && (
        <>
          {(inventory.mcp.length > 0 || search) && (
            <label className="identity-search">
              <Icon name="search" size={16} />
              <input
                type="search"
                value={search}
                placeholder={t("inventory.search")}
                aria-label={t("inventory.search")}
                onChange={(event) => setSearch(event.target.value)}
              />
            </label>
          )}
          {mcp}
          {!mcp && <p className="section-hint" role="status">{t("inventory.noMatches")}</p>}
        </>
      )}
    </section>
  );
}
