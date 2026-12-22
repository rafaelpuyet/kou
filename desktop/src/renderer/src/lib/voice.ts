export {
  VOICE_SAMPLE_RATE,
  encodeWav,
} from "./voice/wav";
export {
  decodeAudioPeaks,
  peaksFromFloat,
  peaksFromPcm,
  type RecordingResult,
} from "./voice/peaks";
export { VoiceRecorder, type RecorderOptions } from "./voice/recorder";
export { base64ToBytes, pcm16FromFloat } from "./voice/codec";
export {
  powerSaveStart,
  powerSaveStop,
  requestMicrophonePermission,
  useAudioPlayer,
  useReducedMotion,
} from "./voice/hooks";
