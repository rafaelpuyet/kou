import { create } from "zustand";
import type { UpdateStatus } from "../../../shared/update";
import { translateNow } from "../i18n";
import { getBridge, subscribeMainEvents } from "../lib/bridge";
import { useAppStore } from "./app";

interface UpdateStore {
  status: UpdateStatus | null;
  storm: boolean;
  /** Point of the window the lightning strikes. */
  origin: { x: number; y: number };
  load: () => Promise<void>;
  check: () => Promise<void>;
  apply: (button: Element) => Promise<void>;
}

let subscribed = false;

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  status: null,
  storm: false,
  origin: { x: 0, y: 0 },

  async load() {
    const kou = getBridge();
    if (!kou?.update) return;
    if (!subscribed) {
      subscribed = true;
      subscribeMainEvents((event) => {
        if (event.type === "update-status") set({ status: event.status });
      });
    }
    try {
      set({ status: await kou.update.status() });
    } catch {
      // The updater is optional in previews and tests.
    }
  },

  async check() {
    const kou = getBridge();
    if (!kou?.update) return;
    try {
      set({ status: await kou.update.check() });
    } catch {
      // Keep the previous status; the next event or check refreshes it.
    }
  },

  async apply(button) {
    const kou = getBridge();
    if (!kou?.update) return;
    if (get().storm) return;
    const box = (button.querySelector("svg") ?? button).getBoundingClientRect();
    set({ storm: true, origin: { x: box.left + box.width / 2, y: box.top + box.height / 2 } });
    try {
      // The updated window replaces this page, and the storm with it.
      await kou.update.apply();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set((state) => ({
        storm: false,
        status: state.status ? { ...state.status, state: "failed", error: message } : state.status,
      }));
      useAppStore.getState().toast(translateNow("update.failed"), "error");
    }
  },
}));
