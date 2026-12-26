import { asObject, bool, list, str } from "./parse";
import { parseLocalModelStatus } from "./catalog";
import type { LocalModelStatus } from "./catalog";

export interface SetupSession {
  name: string;
  context?: string;
}

export interface SetupDownload extends LocalModelStatus {
  id: string;
  queued: boolean;
}

/** The first run as the server keeps it, so any app goes on where another left it. */
export interface SetupState {
  step: "model" | "sessions" | "done";
  model: { provider: string; model: string } | null;
  downloads: SetupDownload[];
  messages: Array<{ role: "user" | "assistant"; text: string; at: string }>;
  proposal: { reason: string; sessions: SetupSession[] } | null;
  busy: boolean;
}

export function parseSetupState(raw: unknown): SetupState | null {
  const json = asObject(raw);
  const { step } = json;
  if (step !== "model" && step !== "sessions" && step !== "done") return null;
  const model = asObject(json.model);
  const proposal = asObject(json.proposal);
  const sessions = list(proposal.sessions).map(asObject).flatMap((session) => {
    const name = str(session.name);
    const context = str(session.context);
    return name === "" ? [] : [{ name, ...(context ? { context } : {}) }];
  });
  return {
    step,
    model: str(model.model) ? { provider: str(model.provider), model: str(model.model) } : null,
    downloads: list(json.downloads).map((item) => ({
      ...parseLocalModelStatus(item),
      id: str(asObject(item).id),
      queued: asObject(item).queued === true,
    })),
    messages: list(json.messages).map(asObject).flatMap(({ role, text, at }) =>
      role === "user" || role === "assistant" ? [{ role, text: str(text), at: str(at) }] : [],
    ),
    proposal: sessions.length > 0 ? { reason: str(proposal.reason), sessions } : null,
    busy: bool(json.busy, false),
  };
}
