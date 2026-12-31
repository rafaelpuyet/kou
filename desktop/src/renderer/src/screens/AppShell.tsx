import { useState } from "react";
import { Relief } from "../components/chat/Relief";
import { Icon } from "../components/Icon";
import { Sidebar } from "../components/sidebar/Sidebar";
import { useI18n } from "../i18n";
import { useAppStore } from "../store/app";
import { ChatScreen } from "./ChatScreen";
import { IntegrationsScreen } from "./IntegrationsScreen";
import { ProfileScreen } from "./ProfileScreen";
import { RoutinesScreen } from "./RoutinesScreen";

export function AppShell() {
  const [compact, setCompact] = useState(false);
  const { t } = useI18n();
  const view = useAppStore((state) => state.view);
  const sidebarOpen = useAppStore((state) => state.sidebarOpen);
  const setSidebarOpen = useAppStore((state) => state.setSidebarOpen);
  return (
    <div className={`app-shell${compact ? " is-compact" : ""}`}>
      <Relief />
      <div className={`app-sidebar-wrap${sidebarOpen ? " is-open" : ""}`}>
        <Sidebar compact={compact} onCompact={setCompact} />
      </div>
      {sidebarOpen && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label={t("common.close")}
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <button
        type="button"
        className="sidebar-toggle"
        aria-label={t("sidebar.instances")}
        title={t("sidebar.instances")}
        onClick={() => setSidebarOpen(true)}
      >
        <Icon name="menu" size={20} />
      </button>
      <main className="app-main">
        {(view === "chat" || view === "tasks" || view === "chat-tasks") && <ChatScreen />}
        {view === "routines" && <RoutinesScreen />}
        {view === "integrations" && <IntegrationsScreen />}
        {(view === "profile" || view === "session") && <ProfileScreen />}
      </main>
    </div>
  );
}
