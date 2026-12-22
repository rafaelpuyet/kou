// Message shapes shared by the codemode host and its QuickJS worker.
export interface CodemodeManifest {
  core: string[];
  servers: Record<string, string[]>;
}

export interface CodemodeWorkerInput {
  code: string;
  manifest: CodemodeManifest;
  memoryLimitBytes: number;
  stackLimitBytes: number;
  timeoutMs: number;
}

export type CodemodeWorkerMessage =
  | { type: "ready" }
  | { type: "hostCall"; id: number; request: string }
  | { type: "log"; line: string }
  | { type: "done"; ok: true; resultJson: string }
  | { type: "done"; ok: false; error?: string; timeout?: true };

export type CodemodeHostMessage = { type: "hostResult"; id: number; json: string; pausedMs: number };
