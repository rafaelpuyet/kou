// The files of a deleted chat. Only the folders the server itself writes uploads and call audio to.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { archivedStamps, chatDir, liveStamps, stampsIn } from "./archive.js";

const RECEIPTS = join("push", "voice-uploads");
const FOLDERS = ["inbox", "calls", RECEIPTS];

function list(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

function move(from: string, to: string, name: string): void {
  if (existsSync(join(to, name))) return;
  mkdirSync(to, { recursive: true });
  renameSync(join(from, name), join(to, name));
}

/** An audio still being transcribed belongs to the chat too: its receipt travels with it. */
function takeReceipts(dataDir: string, id: string): Set<string> {
  const live = join(dataDir, RECEIPTS);
  const kept = join(chatDir(dataDir, id), RECEIPTS);
  for (const name of list(live)) {
    try {
      if ((JSON.parse(readFileSync(join(live, name), "utf8")) as { sessionId?: unknown }).sessionId === id) move(live, kept, name);
    } catch {
      // An unreadable receipt cannot be attributed; its own recovery reports it.
    }
  }
  return new Set(list(kept).flatMap((name) => stampsIn(name + readFileSync(join(kept, name), "utf8"))));
}

export function takeFiles(dataDir: string, id: string, jsonFiles: readonly string[]): void {
  const own = archivedStamps(dataDir, id);
  for (const stamp of takeReceipts(dataDir, id)) own.add(stamp);
  const stampOf = (name: string): string => stampsIn(name)[0] ?? "";
  const found = ["inbox", "calls"].flatMap((folder) =>
    list(join(dataDir, folder)).filter((name) => own.has(stampOf(name))).map((name) => ({ folder, name })));
  if (found.length === 0) return;
  const elsewhere = liveStamps(dataDir, jsonFiles);
  for (const { folder, name } of found) {
    if (!elsewhere.has(stampOf(name))) move(join(dataDir, folder), join(chatDir(dataDir, id), folder), name);
  }
}

export function returnFiles(dataDir: string, id: string): void {
  for (const folder of FOLDERS) {
    const kept = join(chatDir(dataDir, id), folder);
    for (const name of list(kept)) move(kept, join(dataDir, folder), name);
  }
}
