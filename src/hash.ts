// The one content hash every consumer shares: fragment ids, the memory index,
// saved summaries and the read-before-overwrite guard. Lowercase hex SHA-256.
import { createHash } from "node:crypto";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}
