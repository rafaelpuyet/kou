import { create } from "zustand";
import { acceptIncomingCall, declineIncomingCall } from "./incoming";
import { beginCall, endCallAction, setDeviceAction, toggleMuteAction } from "./transport";
import { initialCallState, type CallStore } from "./types";

export type { CallState, CallStore } from "./types";

export const useCallStore = create<CallStore>((set, get) => ({
  ...initialCallState(),

  minimized: false,
  setMinimized: (minimized) => set({ minimized }),
  startOutgoing(instanceId, sessionId) {
    const state = get();
    if (state.status === "connecting" || state.status === "live") {
      set({ minimized: false });
      return;
    }
    void beginCall(instanceId, sessionId, "outgoing");
  },

  acceptIncoming(instanceId, sessionId) {
    acceptIncomingCall(instanceId, sessionId);
  },

  declineIncoming(instanceId, sessionId) {
    declineIncomingCall(instanceId, sessionId);
  },

  endCall() {
    endCallAction();
  },

  toggleMute() {
    toggleMuteAction();
  },

  setDevice(deviceId) {
    setDeviceAction(deviceId);
  },
}));
