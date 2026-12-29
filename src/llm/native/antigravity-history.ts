// Writes an earlier conversation where Antigravity keeps its own, so it goes on from real turns.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

type Block = { type: string } & Record<string, unknown>;
type Value = number | string | Buffer;
export type Turns = Array<{ role: string; content: Block[] }>;

const LOCK_MS = 5_000;
const RETRY_MS = 25;
const DONE = 3;
const FAILED = 7;
/** Kinds of step, and the field of a step that holds each. */
const USER = [14, 19] as const;
const MODEL = [15, 20] as const;
const TOOL = [132, 140] as const;
const ERROR_FIELD = 31;

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let left = value;
  do {
    bytes.push(left % 128 + (left >= 128 ? 128 : 0));
    left = Math.floor(left / 128);
  } while (left > 0);
  return Buffer.from(bytes);
}

/** A protobuf message from its numbered fields. */
function message(...fields: Array<readonly [field: number, value: Value]>): Buffer {
  return Buffer.concat(fields.flatMap(([field, value]) => {
    if (typeof value === "number") return [varint(field * 8), varint(value)];
    const bytes = Buffer.from(value as string);
    return [varint(field * 8 + 2), varint(bytes.length), bytes];
  }));
}

interface Step {
  kind: readonly [type: number, field: number];
  body: Buffer;
  call?: Buffer;
  error?: Buffer;
}

export interface EarlierConversation {
  steps: Step[];
  /** What the client has to tell back when it opens the conversation. */
  said: string;
  calls: string[];
}

const texts = (blocks: Block[]): string => blocks.flatMap((block) => block.type === "text" ? [String(block["text"])] : []).join("\n\n");

function images(blocks: Block[]): Buffer[] {
  return blocks.flatMap((block) => {
    if (block.type !== "image") return [];
    const { media_type: mimeType, data } = block["source"] as { media_type: string; data: string };
    return [message([1, mimeType], [2, Buffer.from(data, "base64")])];
  });
}

export function earlierConversation(turns: Turns, toolName: (name: string) => string): EarlierConversation {
  const steps: Step[] = [];
  const said: string[] = [];
  const calls = new Map<string, Buffer>();
  for (const { role, content } of turns) {
    if (role === "assistant") {
      const text = texts(content);
      const asked = content.filter((block) => block.type === "tool_use").map((block) => {
        const call = message([1, String(block["id"])], [2, toolName(String(block["name"]))], [3, JSON.stringify(block["input"])]);
        calls.set(String(block["id"]), call);
        return call;
      });
      steps.push({ kind: MODEL, body: message(...(text === "" ? [] : [[1, text], [8, text]] as const), ...asked.map((call) => [7, call] as const)) });
      said.push(text);
      continue;
    }
    for (const result of content.filter((block) => block.type === "tool_result")) {
      const parts = result["content"] as Block[];
      const text = texts(parts);
      const call = calls.get(String(result["tool_use_id"]));
      if (call === undefined) continue;
      steps.push(result["is_error"] === true
        ? { kind: TOOL, body: message([2, ""]), call, error: message([2, text], [3, text]) }
        : { kind: TOOL, body: message([2, message([1, text], ...images(parts).map((image) => [4, image] as const))]), call });
    }
    const asked = content.filter((block) => block.type !== "tool_result");
    if (asked.length === 0) continue;
    const text = texts(asked);
    steps.push({ kind: USER, body: message([2, text], [3, message([1, text])], ...images(asked).map((image) => [9, image] as const)) });
    said.push(text);
  }
  return { steps, said: said.join(""), calls: [...calls.keys()] };
}

/** Another format than the one known, or a conversation that already has steps, throws and nothing is written. */
function write(path: string, sessionId: string, steps: Step[]): void {
  const db = new DatabaseSync(path);
  try {
    db.exec("BEGIN IMMEDIATE");
    const [owner, ...others] = db.prepare("SELECT trajectory_id FROM trajectory_meta WHERE cascade_id = ?").all(sessionId);
    if (owner === undefined || others.length > 0 || db.prepare("SELECT idx FROM steps").get() !== undefined) throw new Error("unknown conversation");
    const insert = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, error_details, step_payload) VALUES (?, ?, ?, ?, ?, ?)");
    const at = message([1, Math.floor(Date.now() / 1000)]);
    const run = randomUUID();
    steps.forEach(({ kind: [type, field], body, call, error }, index) => {
      const status = error === undefined ? DONE : FAILED;
      const metadata = message(
        [1, at], [3, type === USER[0] ? 4 : 2], ...(call === undefined ? [] : [[4, call] as const]), [12, run],
        [20, message([1, String(owner["trajectory_id"])], [2, index], [4, sessionId])],
      );
      insert.run(index, type, status, metadata, error ?? null, message(
        [1, type], [4, status], [5, metadata], ...(error === undefined ? [] : [[ERROR_FIELD, error] as const]), [field, body],
      ));
    });
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

/** The client lets go of the file a moment after it closes the conversation. */
export async function writeEarlier(path: string, sessionId: string, steps: Step[]): Promise<void> {
  const until = Date.now() + LOCK_MS;
  while (true) {
    try {
      write(path, sessionId, steps);
      return;
    } catch (error) {
      if (!/locked|busy/i.test((error as Error).message) || Date.now() > until) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
  }
}
