import type { MessageKey } from "../../i18n/en";
import { initialCallEventState, type CallDevice, type CallEventState } from "../../lib/call";

export interface CallState extends CallEventState {
  instanceId: string | null;
  sessionId: string | null;
  callId: string | null;
  direction: "outgoing" | "incoming";
  muted: boolean;
  reconnecting: boolean;
  errorKey: MessageKey | null;
  startedAt: number | null;
  micLevel: number;
  devices: CallDevice[];
  deviceId: string | null;
}

export interface CallStore extends CallState {
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
  startOutgoing: (instanceId: string, sessionId?: string) => void;
  acceptIncoming: (instanceId: string, sessionId?: string) => void;
  declineIncoming: (instanceId: string, sessionId?: string) => void;
  endCall: () => void;
  toggleMute: () => void;
  setDevice: (deviceId: string | null) => void;
}

export function initialCallState(): CallState {
  return {
    ...initialCallEventState(),
    instanceId: null,
    sessionId: null,
    callId: null,
    direction: "outgoing",
    muted: false,
    reconnecting: false,
    errorKey: null,
    startedAt: null,
    micLevel: 0,
    devices: [],
    deviceId: null,
  };
}
