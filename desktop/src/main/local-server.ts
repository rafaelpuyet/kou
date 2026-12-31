import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_SERVER_URL } from "./host-config";

export const SERVER_UNREACHABLE = "Could not reach the local server.";

/** The server writes a new one each time it starts. */
export async function hostToken(dataDir: string | null): Promise<string> {
  if (!dataDir) throw new Error("Local server data folder is not available.");
  const token = await readFile(join(dataDir, "push", "host-admin.token"), "utf8").catch(() => "");
  if (!token.trim()) throw new Error("Local server admin token is not available.");
  return token.trim();
}

/** Calls the local server with its host admin token; the token never leaves main. */
export async function callAsHost(
  dataDir: string | null,
  request: { method: "POST" | "PUT" | "DELETE"; path: string; body: unknown },
  baseUrl = LOCAL_SERVER_URL,
): Promise<{ status: number; detail: string }> {
  const token = await hostToken(dataDir);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${request.path}`, {
      method: request.method,
      headers: {
        "content-type": "application/json",
        "x-kou-host-token": token,
      },
      body: JSON.stringify(request.body),
    });
  } catch {
    throw new Error(SERVER_UNREACHABLE);
  }
  return { status: response.status, detail: response.status === 200 ? "" : await errorDetail(response) };
}

async function errorDetail(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).trim();
  try {
    const body = JSON.parse(text) as { error?: unknown; message?: unknown };
    for (const value of [body.error, body.message]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  } catch {
    return text.slice(0, 200);
  }
}
