import { create } from "zustand";

export interface HandoffTarget {
  instanceId: string;
  sessionId: string;
  handoffId: string;
  message: string;
  expiresAt: number;
}

interface HandoffStore {
  active: HandoffTarget | null;
  open: (target: HandoffTarget) => void;
  close: () => void;
}

export const useHandoffStore = create<HandoffStore>((set) => ({
  active: null,
  open(target) {
    set({ active: target });
  },
  close() {
    set({ active: null });
  },
}));
