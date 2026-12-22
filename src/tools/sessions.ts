import { tool, zodSchema } from "ai";
import type { Tool } from "ai";
import { z } from "zod";
import { createSession, listSessions, renameSession, SessionError } from "../session/sessions.js";
import type { SessionInfo } from "../session/sessions.js";
import { currentRunScope } from "./run-scope.js";

interface SessionsToolDeps {
  dataDir: string;
  /** Called after the tool creates or renames a session so connected apps refresh their list. */
  onChanged?: () => void | Promise<void>;
}

const InputSchema = z.object({
  action: z.enum(["list", "create", "rename"]).optional().describe("Action to perform (default: list)"),
  name: z.string().optional().describe("create/rename: session name, 1 to 60 characters and unique in the profile"),
  id: z.string().optional().describe("rename: id of the session to rename, from list"),
});

type SessionsInput = z.infer<typeof InputSchema>;

function brief(session: SessionInfo) {
  return { id: session.id, name: session.name, default: session.default, lastAt: session.lastAt };
}

export function createSessionsTool(deps: SessionsToolDeps): Tool {
  return tool({
    description:
      "Manages the profile's chat sessions. Actions: `list` (default) returns id, name, default and last activity; " +
      "`create` with `name` opens a new session; `rename` with `id` and `name` changes a session's name and keeps its id. " +
      "Sessions are independent chats with the same agent: same instructions, tools and shared memory; only the conversation " +
      "is each one's own. Create or rename a session only when the person explicitly asks for it; never do it on your own " +
      "initiative. Sessions cannot be deleted with this tool; the person deletes them in the app. Use the returned id to " +
      "bind a routine or notification to a session (the routine tool's `sessionId` parameter); omit it to use the current one.",
    inputSchema: zodSchema(InputSchema),
    execute: async (input: SessionsInput) => {
      const action = input.action ?? "list";
      if (action === "list") return { sessions: listSessions(deps.dataDir).map(brief) };
      if (currentRunScope()?.routineName !== undefined) {
        return { ok: false, error: "A routine cannot create or rename sessions; only the person can ask for that in a chat." };
      }
      const name = input.name ?? "";
      if (name.trim() === "") return { ok: false, error: `${action} needs a session name` };
      const id = (input.id ?? "").trim();
      if (action === "rename" && id === "") return { ok: false, error: "rename needs the id of the session, from list" };
      try {
        const session =
          action === "create"
            ? createSession(deps.dataDir, name)
            : renameSession(deps.dataDir, id, name);
        await deps.onChanged?.();
        return { ok: true, session: brief(session) };
      } catch (error) {
        if (error instanceof SessionError) return { ok: false, error: error.message };
        throw error;
      }
    },
  });
}
