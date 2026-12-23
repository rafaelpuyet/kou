import { Icon } from "../components/Icon";
import { useI18n } from "../i18n";
import { useAppStore } from "../store/app";
import "../styles/integrations.css";
import { McpPanel } from "./McpPanel";

export function IntegrationsScreen() {
  const activeId = useAppStore((state) => state.activeId);
  return <Integrations key={activeId} activeId={activeId} />;
}

function Integrations({ activeId }: { activeId: string | null }) {
  const setView = useAppStore((state) => state.setView);
  const profile = useAppStore((state) => state.instances.find((item) => item.id === activeId));
  const { t } = useI18n();

  return (
    <div className="screen integrations-screen">
      <div className="screen-header routines-header">
        <button
          type="button"
          className="btn btn-ghost btn-sm routines-back integrations-back"
          aria-label={t("integrations.back")}
          title={t("integrations.back")}
          onClick={() => setView("chat")}
        >
          <Icon name="arrowLeft" size={16} />
          <span>{t("integrations.chat")}</span>
        </button>
        <span className="agenda-instance">{profile?.name}</span>
      </div>
      <div className="routines-body integrations-body">
        <div className="agenda-toolbar">
          <h1 className="screen-title">{t("integrations.title")}</h1>
        </div>
        {activeId ? (
          <div className="integrations-mcp">
            <McpPanel activeId={activeId} local={profile?.mode === "local"} />
          </div>
        ) : (
          <p className="integrations-empty">{t("integrations.noInstance")}</p>
        )}
      </div>
    </div>
  );
}
