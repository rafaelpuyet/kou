import { KouApiVault } from "./client/vault";

export {
  ApiError,
  TimeoutError,
  UploadCancelled,
  type ApiOptions,
  type ApiTimeouts,
} from "./client/errors";
export type {
  SttTestDraftPatch,
  SttTestResponse,
  VoiceTestDraftPatch,
  VoiceTestResponse,
} from "./client/codecs";

export class KouApi extends KouApiVault {}
