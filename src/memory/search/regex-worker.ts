// Scan only the caller's indexed Markdown. A slow expression can be stopped without blocking a turn.
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

const { path, pattern, ignoreCase, limit } = workerData;
const regex = new RegExp(pattern, ignoreCase ? "imu" : "mu");
const db = new DatabaseSync(path, { readOnly: true });
try {
  const hits = [];
  for (const row of db.prepare("SELECT id, text FROM chunks ORDER BY rowid").iterate()) {
    const text = String(row.text);
    const match = regex.exec(text);
    if (!match) continue;
    const start = Math.max(0, match.index - 100);
    hits.push({ id: row.id, score: 1, excerpt: text.slice(start, start + 400) });
    if (hits.length >= limit) break;
  }
  parentPort?.postMessage(hits);
} finally {
  db.close();
}
