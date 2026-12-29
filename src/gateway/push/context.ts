import type { Server } from "node:http";
import type { WebSocketServer } from "ws";
import type { ApprovalAnswer, ApprovalChoice } from "../../tools/policy.js";
import type { BrowserHandoffHub } from "../../tools/browser/browser-handoff.js";
import type { Incoming } from "../channel.js";
import type { CallInvites } from "../call/invites.js";
import type { DeviceStore } from "./devices.js";
import type { NotifyService } from "./notify.js";
import type { PushOptions } from "./options.js";
import type { ApprovalDesign } from "../../view/designer/designer.js";
import type { PreApprovalRequest } from "../../tools/context/context.js";
import type { EventQueue, PushApproval } from "./queue.js";

export type ResumeApproval = (answer: ApprovalChoice) => Promise<void>;
export type PrepareApproval = (event: PushApproval) => Promise<ResumeApproval>;
export type SettleApproval = (side: ApprovalAnswer) => void | Promise<void>;

export interface ApprovalEntry {
  event: PushApproval;
  designing?: boolean;
  card?: ApprovalDesign;
  choose?: NonNullable<PreApprovalRequest["vault"]>["choose"];
  finish: (side: ApprovalAnswer, preserve?: boolean) => ReturnType<SettleApproval>;
}

export interface PushChannelContext {
  readonly name: string;
  readonly opts: PushOptions;
  handler: ((incoming: Incoming) => Promise<void>) | null;
  server: Server | null;
  restoringCalls?: Promise<void>;
  live: ReturnType<typeof import("../call/live.js").attachLiveCall> | null;
  browserHub?: BrowserHandoffHub;
  browserLive: WebSocketServer | null;
  browserLiveAttached: boolean;
  approvals: Map<string, ApprovalEntry>;
  prepareApproval?: PrepareApproval;
  questionAudio: Map<number, Promise<string | null>>;
  bound: number;
  lifecycle?: AbortController;
  tunnelAbort?: AbortController;
  tunnelEnabled: boolean;
  publicUrl?: string;
  pairRenew?: ReturnType<typeof setTimeout>;
  instanceName?: string;
  tickets: Map<string, { token: string; expiresAt: number; scope: string }>;
  instanceId: string;
  hostToken: string | undefined;
  devices: DeviceStore;
  notify?: NotifyService;
  queue: EventQueue;
  calls: CallInvites;
  transcribe: (audio: Uint8Array, name: string) => Promise<string | null>;
  activeUploads: Set<string>;
}
