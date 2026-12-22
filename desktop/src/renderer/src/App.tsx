import { useEffect, useRef } from "react";
import { CallOverlay } from "./components/CallOverlay";
import { HandoffViewer } from "./components/HandoffViewer";
import { TitleBar } from "./components/TitleBar";
import { UpdateStorm } from "./components/UpdateStorm";
import { Toasts } from "./components/Toasts";
import { I18nProvider, resolveLocale } from "./i18n";
import { getBridge, subscribeMainEvents } from "./lib/bridge";
import { pendingActionCount } from "./lib/attention";
import { createComputerOverlaySync } from "./lib/computer-status";
import { AppShell } from "./screens/AppShell";
import { OnboardingScreen } from "./screens/OnboardingScreen";
import { SettingsScreen } from "./screens/SettingsScreen";
import { ShellScreen } from "./screens/ShellScreen";
import { apiFor, openSessionById, startAllSessions, stopSession } from "./session/manager";
import { useAppStore } from "./store/app";
import { chatKey, useChatStore } from "./store/chat";
import { useSessionsStore } from "./store/sessions";
import { useUpdateStore } from "./store/update";
import { useResolvedTheme } from "./theme";

export function App() {
  const prefs = useAppStore((state) => state.prefs);
  const info = useAppStore((state) => state.info);
  const init = useAppStore((state) => state.init);
  const ready = useAppStore((state) => state.ready);
  const screen = useAppStore((state) => state.screen);
  const view = useAppStore((state) => state.view);
  const activeId = useAppStore((state) => state.activeId);
  const instances = useAppStore((state) => state.instances);
  const clearUnread = useAppStore((state) => state.clearUnread);
  const activeSessionId = useSessionsStore((state) =>
    activeId ? (state.byInstance[activeId]?.activeId ?? null) : null,
  );
  const clearSessionUnread = useSessionsStore((state) => state.clearUnread);
  const updateStorm = useUpdateStore((state) => state.storm && state.status?.busy !== true);
  const updateVersion = useUpdateStore((state) => state.status?.latest ?? "");

  useEffect(() => {
    void init();
    void useUpdateStore.getState().load();
  }, [init]);

  useEffect(() => {
    return subscribeMainEvents((event) => {
      if (event.type === "open-session") {
        void openSessionById(event.instanceId, event.sessionId);
      }
    });
  }, []);

  useResolvedTheme(prefs.theme);
  const locale = resolveLocale(prefs.language, info?.locale ?? navigator.language);
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  useEffect(() => {
    if (!ready || screen !== "app") return;
    startAllSessions();
  }, [ready, screen]);

  const knownIds = useRef<Set<string> | null>(null);
  useEffect(() => {
    const current = new Set(instances.map((item) => item.id));
    if (knownIds.current) {
      for (const id of knownIds.current) {
        if (!current.has(id)) stopSession(id);
      }
    }
    knownIds.current = current;
  }, [instances]);

  useEffect(() => {
    const kou = getBridge();
    if (!kou) return;
    let lastWorking: boolean | null = null;
    let lastUnread = -1;
    let lastAttention = -1;
    const sync = () => {
      const chats = Object.values(useChatStore.getState().chats);
      const pending = chats.map((chat) => pendingActionCount(chat));
      const attention = pending.reduce((sum, count) => sum + count, 0);
      const working = chats.some((chat, index) => chat.working && pending[index] === 0);
      const unread = Object.values(useSessionsStore.getState().unread).reduce((sum, count) => sum + count, 0);
      if (working === lastWorking && unread === lastUnread && attention === lastAttention) return;
      lastWorking = working;
      lastUnread = unread;
      lastAttention = attention;
      void kou.tray.setState(working, unread, attention);
    };
    sync();
    const stopChat = useChatStore.subscribe(sync);
    const stopSessions = useSessionsStore.subscribe(sync);
    return () => { stopChat(); stopSessions(); };
  }, []);

  useEffect(() => {
    if (!activeId || screen !== "app" || view !== "chat") return;
    const clearAll = () => {
      if (document.hidden || !document.hasFocus() || document.querySelector(".call-page, .record-page")) return;
      clearUnread(activeId);
      if (activeSessionId) clearSessionUnread(chatKey(activeId, activeSessionId));
    };
    clearAll();
    window.addEventListener("focus", clearAll);
    document.addEventListener("visibilitychange", clearAll);
    document.addEventListener("focusin", clearAll);
    return () => {
      window.removeEventListener("focus", clearAll);
      document.removeEventListener("visibilitychange", clearAll);
      document.removeEventListener("focusin", clearAll);
    };
  }, [activeId, activeSessionId, clearUnread, clearSessionUnread, screen, view]);

  const activeIsLocal = instances.find((item) => item.id === activeId)?.mode === "local";
  useEffect(() => {
    if (!ready || screen !== "app" || activeId === null || !activeIsLocal) return;
    const kou = getBridge();
    if (!kou?.computer) return;
    const sync = createComputerOverlaySync(() => apiFor(activeId), kou.computer);
    sync.start();
    return () => sync.stop();
  }, [ready, screen, activeId, activeIsLocal]);

  const previewShell = typeof window !== "undefined" && window.location.hash === "#shell";
  const content = previewShell
    ? <ShellScreen />
    : !ready
      ? <ShellScreen />
      : screen === "onboarding"
        ? <OnboardingScreen />
        : view === "settings"
          ? <SettingsScreen />
          : <AppShell />;

  return (
    <I18nProvider locale={locale}>
      <div className="app-frame">
        <TitleBar />
        <div className="app-content">{content}</div>
        {!previewShell && <CallOverlay />}
        {!previewShell && <HandoffViewer />}
        {!previewShell && <Toasts />}
        {!previewShell && updateStorm && <UpdateStorm version={updateVersion} />}
      </div>
    </I18nProvider>
  );
}
