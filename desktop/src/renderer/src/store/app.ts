import { create } from "zustand";
import type { AppInfo, InstanceRecord, Prefs } from "../../../shared/types";
import { translateNow } from "../i18n";
import { resumePoint } from "../lib/resume";
import { defaultPrefs, getBridge, subscribeMainEvents } from "../lib/bridge";
import { clearVoiceDrafts } from "../session/voice-drafts";

export type AppScreen = "boot" | "onboarding" | "app";
export type AppView = "chat" | "tasks" | "chat-tasks" | "routines" | "integrations" | "settings" | "profile" | "session";
export type OnboardingTarget = "local" | "remote";
export type ToastKind = "info" | "error" | "success";

export interface Toast {
  id: number;
  message: string;
  kind: ToastKind;
}

interface AppState {
  ready: boolean;
  info: AppInfo | null;
  prefs: Prefs;
  instances: InstanceRecord[];
  activeId: string | null;
  screen: AppScreen;
  view: AppView;
  onboardingTarget: OnboardingTarget;
  linkAddress: string;
  settingsSection: string | null;
  settingsSectionRequest: number;
  settingsFocus: string | null;
  sidebarOpen: boolean;
  chatSearch: boolean;
  unread: Record<string, number>;
  toasts: Toast[];
  init: () => Promise<void>;
  setPrefs: (patch: Partial<Prefs>) => Promise<void>;
  refreshInstances: () => Promise<void>;
  addInstance: (input: {
    name: string;
    baseUrl: string;
    mode: "local" | "remote";
    token: string;
  }) => Promise<InstanceRecord>;
  removeInstance: (id: string) => Promise<void>;
  updateInstance: (id: string, patch: { name?: string; baseUrl?: string }) => Promise<void>;
  setActive: (id: string | null) => Promise<void>;
  moveInstance: (id: string, targetId: string) => void;
  openSettings: (section?: string, focus?: string) => void;
  closeSettings: () => void;
  openProfile: () => void;
  setView: (view: AppView) => void;
  openChatSearch: () => void;
  setSidebarOpen: (open: boolean) => void;
  markUnread: (id: string) => void;
  clearUnread: (id: string) => void;
  goToOnboarding: (target?: OnboardingTarget, address?: string) => void;
  finishOnboarding: () => void;
  toast: (message: string, kind?: ToastKind) => void;
  dismissToast: (id: number) => void;
}

let toastCounter = 0;
let initialized = false;

export const useAppStore = create<AppState>((set, get) => ({
  ready: false,
  info: null,
  prefs: defaultPrefs,
  instances: [],
  activeId: null,
  screen: "boot",
  view: "chat",
  onboardingTarget: "local",
  linkAddress: "",
  settingsSection: null,
  settingsSectionRequest: 0,
  settingsFocus: null,
  sidebarOpen: false,
  chatSearch: false,
  unread: {},
  toasts: [],

  async init() {
    if (initialized) return;
    initialized = true;
    const kou = getBridge();
    if (!kou) {
      set({ ready: true, screen: "onboarding" });
      return;
    }
    const [prefs, info, instances] = await Promise.all([
      kou.prefs.get(),
      kou.app.info(),
      kou.instances.list(),
    ]);
    const screen: AppScreen = instances.instances.length > 0 ? "app" : "onboarding";
    set({
      ready: true,
      prefs,
      info,
      instances: instances.instances,
      activeId: instances.activeId ?? instances.instances[0]?.id ?? null,
      screen,
      view: resumePoint?.view ?? "chat",
      settingsSection: resumePoint?.settingsSection ?? null,
    });
    subscribeMainEvents((event) => {
      if (event.type === "prefs") set({ prefs: event.prefs });
      if (event.type === "open-settings") {
        set((state) => ({
          screen: "app",
          view: "settings",
          settingsSection: event.section ?? null,
          settingsSectionRequest: state.settingsSectionRequest + 1,
          settingsFocus: null,
        }));
      }
      if (event.type === "tray-server") {
        set((state) => ({
          screen: "app",
          view: "settings",
          settingsSection: "server",
          settingsSectionRequest: state.settingsSectionRequest + 1,
          settingsFocus: null,
        }));
      }
      if (event.type === "open-instance") {
        if (get().instances.some((item) => item.id === event.instanceId)) {
          set({ activeId: event.instanceId, view: "chat", screen: "app" });
        }
      }
    });
  },

  async setPrefs(patch) {
    const kou = getBridge();
    if (!kou) {
      set({ prefs: { ...get().prefs, ...patch } });
      return;
    }
    const prefs = await kou.prefs.set(patch);
    set({ prefs });
  },

  async refreshInstances() {
    const kou = getBridge();
    if (!kou) return;
    const state = await kou.instances.list();
    const activeId =
      state.activeId && state.instances.some((item) => item.id === state.activeId)
        ? state.activeId
        : (state.instances[0]?.id ?? null);
    set({
      instances: state.instances,
      activeId,
      screen: state.instances.length > 0 ? "app" : "onboarding",
    });
  },

  async addInstance(input) {
    const kou = getBridge();
    if (!kou) throw new Error(translateNow("error.bridgeUnavailable"));
    const record = await kou.instances.add(input);
    const state = await kou.instances.list();
    if (get().instances.some((item) => item.id === record.id)) {
      // Linked again: the running session still holds the token the server rejected.
      const { stopSession } = await import("../session/manager");
      stopSession(record.id);
    }
    set({
      instances: state.instances,
      activeId: record.id,
      screen: "app",
      view: "chat",
      onboardingTarget: "local",
      settingsSection: null,
      settingsFocus: null,
    });
    return record;
  },

  async removeInstance(id) {
    const kou = getBridge();
    if (!kou) return;
    const record = get().instances.find((item) => item.id === id);
    if (record?.mode === "remote") {
      try {
        // Dynamic import avoids a static cycle: the session manager imports this store.
        const { apiFor } = await import("../session/manager");
        const api = await apiFor(id);
        await api.revokeSelf();
      } catch {
        // Unlinking must still work when the server is unreachable.
      }
    }
    await kou.instances.remove(id);
    const state = await kou.instances.list();
    const unread = { ...get().unread };
    delete unread[id];
    set({
      instances: state.instances,
      activeId: state.activeId ?? state.instances[0]?.id ?? null,
      screen: state.instances.length > 0 ? "app" : "onboarding",
      view: state.instances.length > 0 ? get().view : "chat",
      unread,
    });
    void clearVoiceDrafts(`${id}:`).catch(() => undefined);
  },

  async updateInstance(id, patch) {
    const kou = getBridge();
    if (!kou) return;
    await kou.instances.update(id, patch);
    const state = await kou.instances.list();
    set({ instances: state.instances });
  },

  /** The moved instance takes the place of the target one. */
  moveInstance(id, targetId) {
    const instances = [...get().instances];
    const from = instances.findIndex((item) => item.id === id);
    const to = instances.findIndex((item) => item.id === targetId);
    if (from < 0 || to < 0 || from === to) return;
    instances.splice(to, 0, ...instances.splice(from, 1));
    set({ instances });
    void getBridge()?.instances.reorder(instances.map((item) => item.id));
  },

  async setActive(id) {
    const kou = getBridge();
    if (!kou) {
      set({ activeId: id });
      return;
    }
    await kou.instances.setActive(id);
    set({ activeId: id });
  },

  openSettings(section, focus) {
    set((state) => ({
      screen: "app",
      view: "settings",
      settingsSection: section ?? null,
      settingsSectionRequest: state.settingsSectionRequest + 1,
      settingsFocus: focus ?? null,
    }));
  },

  closeSettings() {
    set({ view: "chat", settingsSection: null, settingsFocus: null });
  },

  openProfile() {
    set({ screen: "app", view: "profile" });
  },

  setView(view) {
    set({ view, settingsSection: null, settingsFocus: null, sidebarOpen: false, chatSearch: false });
  },

  openChatSearch() {
    set({ view: "chat", chatSearch: true });
  },

  setSidebarOpen(open) {
    set({ sidebarOpen: open });
  },

  markUnread(id) {
    set({ unread: { ...get().unread, [id]: (get().unread[id] ?? 0) + 1 } });
  },

  clearUnread(id) {
    if (!get().unread[id]) return;
    const unread = { ...get().unread };
    delete unread[id];
    set({ unread });
  },

  goToOnboarding(target: OnboardingTarget = "local", address = "") {
    set({ screen: "onboarding", onboardingTarget: target, linkAddress: address });
  },

  finishOnboarding() {
    set({ screen: "app", view: "chat", onboardingTarget: "local" });
  },

  toast(message, kind = "info") {
    const id = ++toastCounter;
    set({ toasts: [...get().toasts, { id, message, kind }] });
    setTimeout(() => get().dismissToast(id), 4200);
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((toast) => toast.id !== id) });
  },
}));
