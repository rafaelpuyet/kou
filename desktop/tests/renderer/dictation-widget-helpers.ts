import { act, screen } from "@testing-library/react";
import { vi } from "vitest";
import type { DictationCommand, DictationPhase } from "../../src/shared/dictation";
import type { InstancesState, KouBridge, Prefs } from "../../src/shared/types";
import { normalizePeak } from "../../src/renderer/src/dictation/helpers";
import { cleanAudio } from "../../src/renderer/src/lib/audioCleanup";
import { encodeWav } from "../../src/renderer/src/lib/voice";

export const PREFS: Prefs = {
  theme: "light",
  language: "en",
  closeToTray: true,
  notifications: true,
  startAtLogin: true,
  hostEnabled: true,
  captureShortcut: "CommandOrControl+Alt+S",
  dictationShortcut: "CommandOrControl+Space",
};

export const LOCAL_INSTANCES: InstancesState = {
  instances: [
    { id: "remote-1", name: "remote", baseUrl: "https://remote.example.test", mode: "remote", createdAt: 1 },
    { id: "local-1", name: "kou", baseUrl: "http://127.0.0.1:8788", mode: "local", createdAt: 2 },
  ],
  activeId: "remote-1",
};

export function tone(seconds: number, amplitude: number): Int16Array {
  const out = new Int16Array(Math.round(seconds * 16000));
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * index) / 16000));
  }
  return out;
}

export const SPEECH = tone(1, 30000);

export function longSpeech(): Int16Array {
  const samples = tone(35, 30000);
  samples.fill(0, 24 * 16000, 24.5 * 16000);
  return samples;
}

export function processed(samples: Int16Array): Int16Array {
  return cleanAudio(normalizePeak(samples));
}

export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Final audio carries half a second of silence at the end; the live preview does not. */
export function wavBase64(samples: Int16Array, endSilence = 0.5): string {
  const padded = new Int16Array(samples.length + endSilence * 16000);
  padded.set(samples);
  return base64(encodeWav(padded));
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function mockFetch(...responses: Array<Response | Error>) {
  const requests = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) requests.mockRejectedValueOnce(response);
    else requests.mockResolvedValueOnce(response);
  }
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/dictation/prepare")) return jsonResponse({ ok: true });
    if (url.endsWith("/dictation/release")) return jsonResponse({ ok: true });
    if (url.endsWith("/dictation/foreground")) return jsonResponse({ ok: true, window: 4242 });
    if (url.endsWith("/dictation/focus")) return jsonResponse({ ok: true });
    return requests(input, init);
  });
  return { fetchMock, requests };
}

export function requestedPaths(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map((call) => new URL(String(call[0])).pathname);
}

export function sentBodies(fetchMock: ReturnType<typeof vi.fn>, path: string): unknown[] {
  return fetchMock.mock.calls
    .filter((call) => new URL(String(call[0])).pathname === path)
    .map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body ?? "{}")));
}

export function requestBodies(requests: ReturnType<typeof vi.fn>, path: string): unknown[] {
  return requests.mock.calls
    .filter((call) => new URL(String(call[0])).pathname === path)
    .map((call) => JSON.parse(String((call[1] as RequestInit).body)));
}


export function setup(options: { instances?: InstancesState; token?: string | null } = {}) {
  const listeners = new Set<(command: DictationCommand) => void>();
  const reports: DictationPhase[] = [];
  const bridge = {
    app: {
      info: vi.fn(async () => ({ version: "0.30.4", platform: "win32", isPackaged: false, locale: "en-US" })),
      openExternal: vi.fn(async () => undefined),
    },
    prefs: { get: vi.fn(async () => ({ ...PREFS })), set: vi.fn(async () => ({ ...PREFS })) },
    instances: {
      list: vi.fn(async () => options.instances ?? LOCAL_INSTANCES),
      token: vi.fn(async () => (options.token === undefined ? "device-token" : options.token)),
    },
    dictation: {
      onCommand: vi.fn((listener: (command: DictationCommand) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }),
      ready: vi.fn(async () => undefined),
      report: vi.fn(async (phase: DictationPhase) => {
        reports.push(phase);
      }),
      resize: vi.fn(async () => undefined),
    },
    onEvent: vi.fn(() => () => undefined),
  };
  Object.defineProperty(window, "kou", { value: bridge as unknown as KouBridge, configurable: true, writable: true });
  const emit = (command: DictationCommand) => {
    act(() => {
      for (const listener of [...listeners]) listener(command);
    });
  };
  return { bridge, reports, emit };
}

export function reviewInput(): HTMLTextAreaElement {
  return screen.getByRole("textbox", { name: "Dictation" }) as HTMLTextAreaElement;
}
