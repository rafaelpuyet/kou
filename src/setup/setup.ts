// The first run belongs to the server, so any paired app can show it and go on where another left it.
import type { SetupSession } from "@kou/protocol";
import { harnessNote } from "../llm/messages.js";
import { appendMessages, loadTranscript, withDb } from "../session/store.js";
import { createSession, defaultSessionId, listSessions, renameSession, type SessionInfo } from "../session/sessions.js";

/** Writing in any chat also ends the first run: an app that does not know it never leaves it open. */
export function setupFinished(dataDir: string): boolean {
  return withDb(dataDir, (db) => {
    if (db.prepare("SELECT 1 FROM setup").get() !== undefined) return true;
    const used = db.prepare(`SELECT 1 FROM messages JOIN sessions ON sessions.id = messages.agent
      WHERE role = 'user' AND coalesce(messages.name, '') = '' LIMIT 1`).get() !== undefined;
    if (used) db.prepare("INSERT INTO setup(finished_at) VALUES(?)").run(new Date().toISOString());
    return used;
  });
}

/** Opens the accepted sessions with what each has to know. The first one takes the empty session of a
 *  new installation, and a name that already exists is reused, so repeating a request adds nothing. */
export async function finishSetup(dataDir: string, accepted: readonly SetupSession[]): Promise<SessionInfo[]> {
  const pending = !setupFinished(dataDir);
  const opened: SessionInfo[] = [];
  for (const [index, { name, context }] of accepted.entries()) {
    const key = name.toLocaleLowerCase();
    const session = listSessions(dataDir).find((item) => item.name.toLocaleLowerCase() === key)
      ?? (pending && index === 0 ? renameSession(dataDir, defaultSessionId(dataDir), name) : createSession(dataDir, name));
    opened.push(session);
    if (!context) continue;
    const note = harnessNote(`Context the person gave for this session when setting up Kou:\n${context}`);
    const known = await loadTranscript(dataDir, session.id);
    if (!known.some((message) => message.content === note.content)) await appendMessages(dataDir, session.id, [note]);
  }
  if (pending) withDb(dataDir, (db) => db.prepare("INSERT INTO setup(finished_at) VALUES(?)").run(new Date().toISOString()));
  return opened;
}
