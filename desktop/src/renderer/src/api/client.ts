import { KouApiSetup } from "./client/setup";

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

export class KouApi extends KouApiSetup {}
