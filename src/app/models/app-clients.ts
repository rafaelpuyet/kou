// The official clients as the apps see them: what is on this computer and what the person allows.
import type { OfficialClient, OfficialClientError, OfficialClientPatch, PlanLimits } from "@kou/protocol";
import { clientLimits, clientSettings, clientStatus, saveClientSettings } from "../../llm/native/access.js";
import type { NativeClient } from "../../llm/native/client.js";
import { officialClient, officialClients } from "../../llm/native/registry.js";

export interface ClientHandlers {
  list(): Promise<OfficialClient[]>;
  /** What is left of the plans in use. */
  limits(): Promise<PlanLimits[]>;
  /** Undefined for a client the product does not know. */
  change(id: string, patch: OfficialClientPatch): Promise<OfficialClient | { error: OfficialClientError } | undefined>;
}

async function view(client: NativeClient): Promise<OfficialClient> {
  const { installed, signedIn, version } = await clientStatus(client);
  return { id: client.id, label: client.label, installed, signedIn, ...(version !== undefined ? { version } : {}), ...clientSettings(client.id) };
}

export function createClientHandlers(deps: {
  dataDir: string;
  /** The installation already has a provider of its own with that name. */
  nameTaken: (name: string) => boolean;
  changed: (provider: string) => void;
}): ClientHandlers {
  return {
    list: () => Promise.all(officialClients().map(view)),
    limits: () => Promise.all(officialClients().filter(({ id }) => clientSettings(id).enabled)
      .map(async (client) => ({ id: client.id, ...await clientLimits(client) }))),
    async change(id, { enabled }) {
      const client = officialClient(id);
      if (client === undefined) return undefined;
      if (enabled === true) {
        if (deps.nameTaken(id)) return { error: "name_taken" };
        const status = await clientStatus(client, true);
        if (!status.installed) return { error: "not_installed" };
        if (!status.signedIn) return { error: "signed_out" };
      }
      if (enabled !== undefined) {
        saveClientSettings(deps.dataDir, client.id, { enabled });
        deps.changed(id);
      }
      return view(client);
    },
  };
}
