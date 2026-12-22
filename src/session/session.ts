import { getOrCreateMeta, recordTurn } from "./store.js";
import type { TranscriptMessage } from "./store.js";

interface SessionIdentity {
  dataDir: string;
  agentId: string;
}

/** Exposes the transcript id and persists finished turns; prompt assembly lives in the turn pipeline. */
export class Session {
  readonly dataDir: string;
  readonly agentId: string;

  constructor(identity: SessionIdentity) {
    this.dataDir = identity.dataDir;
    this.agentId = identity.agentId;
  }

  /** Cursor = index of the first transcript entry no longer in the prompt. */
  async initCursor(): Promise<number> {
    const meta = await getOrCreateMeta(this.dataDir, this.agentId);
    return meta.cursor;
  }

  /** Persists a finished turn; the cursor is NOT advanced here — compaction owns it. With a
   * sessionId (the gateway's conversation id) the turn lands in that transcript. */
  async recordTurn(messages: TranscriptMessage[], sessionId?: string): Promise<void> {
    await recordTurn(this.dataDir, sessionId ?? this.agentId, messages);
  }
}
