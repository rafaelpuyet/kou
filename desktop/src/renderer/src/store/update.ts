import { create } from "zustand";
import type { UpdateStatus } from "../../../shared/update";
import { getBridge, subscribeMainEvents } from "../lib/bridge";

interface UpdateStore {
  status: UpdateStatus | null;
  storm: boolean;
  load: () => Promise<void>;
  check: () => Promise<void>;
  apply: () => Promise<void>;
  endStorm: () => void;
}

let subscribed = false;

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export const useUpdateStore = create<UpdateStore>((set, get) => ({
  status: null,
  storm: false,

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

  async apply() {
    const kou = getBridge();
    if (!kou?.update) return;
    if (get().storm) return;
    set({ storm: true });
    const started = Date.now();
    try {
      const status = await kou.update.apply();
      const minimum = reducedMotion() ? 350 : 1900;
      const remaining = minimum - (Date.now() - started);
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
      set({ status, storm: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      set((state) => ({
        storm: false,
        status: state.status ? { ...state.status, state: "failed", error: message } : state.status,
      }));
    }
  },

  endStorm() {
    set({ storm: false });
  },
}));
