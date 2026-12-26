import { useI18n } from "../i18n";
import { useAppStore } from "../store/app";
import "../styles/integrations.css";
import { McpPanel } from "./McpPanel";

export function IntegrationsScreen() {
  const activeId = useAppStore((state) => state.activeId);
  return <Integrations key={activeId} activeId={activeId} />;
}

function Integrations({ activeId }: { activeId: string | null }) {
  const profile = useAppStore((state) => state.instances.find((item) => item.id === activeId));
  const { t } = useI18n();

  return (
    <div className="screen integrations-screen">
      <div className="routines-body integrations-body">
        {activeId ? (
          <McpPanel activeId={activeId} local={profile?.mode === "local"} />
        ) : (
          <p className="integrations-empty">{t("integrations.noInstance")}</p>
        )}
      </div>
    </div>
  );
}
