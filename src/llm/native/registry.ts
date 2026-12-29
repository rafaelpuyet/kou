import { antigravityClient } from "./antigravity.js";
import { chatgptClient } from "./chatgpt.js";
import { claudeClient } from "./claude.js";
import type { NativeClient } from "./client.js";

let clients: readonly NativeClient[] = [claudeClient, chatgptClient, antigravityClient];

export function officialClients(): readonly NativeClient[] {
  return clients;
}

export function officialClient(id: string): NativeClient | undefined {
  return clients.find((client) => client.id === id);
}

/** Test seam: replaces the clients and returns how to put them back. */
export function replaceClients(next: readonly NativeClient[]): () => void {
  const previous = clients;
  clients = next;
  return () => { clients = previous; };
}
