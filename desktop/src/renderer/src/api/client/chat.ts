import { KouApiBase } from "./base";
import { parseDeletedSessions, parseHistoryPage, parsePairResult, parsePending, parseSession, parseSessionList, parseTodoSummary } from "../models";
import type { DeletedSession, HistoryPage, PairResult, Pending, Session, TodoSummary } from "../models";

export class KouApiChat extends KouApiBase {
  async health(): Promise<boolean> {
    try {
      const response = await this.request("GET", "/health", { auth: false, timeoutMs: 3000 });
      return response.ok;
    } catch {
      return false;
    }
  }

  async pair(code: string, name: string, publicKey?: string): Promise<PairResult> {
    const response = await this.request("POST", "/pair", {
      auth: false,
      json: { code: code.trim().toUpperCase(), name, ...(publicKey ? { publicKey } : {}) },
    });
    if (!response.ok) await this.fail(response);
    return parsePairResult(await response.json(), name);
  }

  async history(options: {
    limit?: number;
    before?: number;
    epoch?: string;
    sessionId?: string;
    signal?: AbortSignal;
  } = {}): Promise<HistoryPage> {
    const response = await this.request("GET", "/history", {
      query: {
        limit: String(options.limit ?? 100),
        before: options.before,
        epoch: options.epoch,
        sessionId: options.sessionId,
      },
      signal: options.signal,
    });
    if (!response.ok) await this.fail(response);
    return parseHistoryPage(await response.json());
  }

  async listSessions(): Promise<Session[]> {
    const response = await this.request("GET", "/sessions");
    if (!response.ok) await this.fail(response);
    return parseSessionList(await response.json());
  }

  async createSession(name: string): Promise<Session> {
    const response = await this.request("POST", "/sessions", { json: { name } });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { session?: unknown };
    return parseSession(body.session);
  }

  async renameSession(id: string, name: string): Promise<Session> {
    const response = await this.request("POST", "/sessions/rename", { json: { id, name } });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { session?: unknown };
    return parseSession(body.session);
  }

  /** Shares with the other clients that this session was read up to an event. */
  async readSession(id: string, through: number): Promise<void> {
    const response = await this.request("POST", "/sessions/read", { json: { id, through } });
    if (!response.ok) await this.fail(response);
  }

  async setSessionProfile(id: string, profile: string): Promise<Session> {
    const response = await this.request("POST", "/sessions/profile", { json: { id, profile } });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { session?: unknown };
    return parseSession(body.session);
  }

  async deleteSession(id: string): Promise<{ deleted: string; defaultId: string }> {
    const response = await this.request("POST", "/sessions/delete", { json: { id } });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { deleted?: unknown; defaultId?: unknown };
    return {
      deleted: typeof body.deleted === "string" ? body.deleted : id,
      defaultId: typeof body.defaultId === "string" ? body.defaultId : "",
    };
  }

  /** Null when the server is older and deletes sessions for good. */
  async deletedSessions(): Promise<DeletedSession[] | null> {
    const response = await this.request("GET", "/sessions/deleted");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseDeletedSessions(await response.json());
  }

  async restoreSession(id: string): Promise<void> {
    const response = await this.request("POST", "/sessions/restore", { json: { id } });
    if (!response.ok) await this.fail(response);
  }

  async purgeSession(id: string): Promise<void> {
    const response = await this.request("POST", "/sessions/purge", { json: { id } });
    if (!response.ok) await this.fail(response);
  }

  async pending(
    since: number,
    options: { wait?: number; epoch?: string; signal?: AbortSignal } = {},
  ): Promise<Pending> {
    const wait = options.wait ?? 25;
    const response = await this.request("GET", "/pending", {
      query: { since: String(since), wait: String(wait * 1000), epoch: options.epoch },
      timeoutMs: Math.max(0, wait) * 1000 + this.timeouts.longPollMargin,
      signal: options.signal,
    });
    if (!response.ok) await this.fail(response);
    return parsePending(await response.json(), since);
  }

  async send(
    text: string,
    replyTo?: number | null,
    todo?: TodoSummary | null,
    sessionId?: string,
    deliveryId?: string,
  ): Promise<void> {
    const response = await this.request("POST", "/message", {
      json: {
        text,
        ...(deliveryId ? { deliveryId } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(todo
          ? {
              todo: {
                id: todo.id,
                title: todo.title,
                ...(todo.due ? { due: todo.due } : {}),
              },
            }
          : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    });
    if (response.status !== 202) await this.fail(response);
  }

  async retry(userMessageId?: number, sessionId?: string): Promise<void> {
    const response = await this.request("POST", "/retry", {
      json: {
        ...(userMessageId ? { userMessageId } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    });
    if (response.status !== 202) await this.fail(response);
  }

  async renameInstance(name: string): Promise<string> {
    const response = await this.request("POST", "/instance/name", { json: { name } });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { name?: unknown };
    return typeof body.name === "string" ? body.name : name;
  }

  async todos(): Promise<TodoSummary[]> {
    const response = await this.request("GET", "/todos");
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { items?: unknown };
    return Array.isArray(body.items) ? body.items.map(parseTodoSummary).filter((item) => item.id && item.title) : [];
  }
}
