export interface VoiceTestDraftPatch {
  provider?: string;
  voice?: string;
  language?: string;
  speed?: number;
  openai?: {
    baseUrl?: string;
    apiKey?: string;
    model?: string;
    voice?: string;
    format?: "mp3" | "wav";
  };
}

export interface SttTestDraftPatch {
  provider?: string;
  language?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
}

export type VoiceTestResponse =
  | { ok: true; audio: Uint8Array; format: "mp3" | "wav" }
  | { ok: false; error: string };

export type SttTestResponse =
  | { ok: true; text: string; provider?: string }
  | { ok: false; error: string; partial?: boolean };

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}
