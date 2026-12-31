import { KouApiDictation } from "./dictation";
import { parseConnectorImport, parseConnectorReport, parseModelCatalog, parseOfficialClient, parsePlanLimits, parseServerDevice } from "../models";
import type { ConnectorImport, ConnectorReport, ModelCatalog, OfficialClient, PlanLimits, ServerDevice } from "../models";

export class KouApiIntegrations extends KouApiDictation {
  async models(): Promise<ModelCatalog | null> {
    const response = await this.request("GET", "/models");
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return parseModelCatalog(await response.json());
  }

  async removeProvider(name: string): Promise<void> {
    const response = await this.request("DELETE", "/providers", { json: { name } });
    if (!response.ok) await this.fail(response);
  }

  async addCustomModel(provider: string, model: string): Promise<void> {
    const response = await this.request("POST", "/providers/custom-models", { json: { provider, model } });
    if (!response.ok) await this.fail(response);
  }

  async removeCustomModel(provider: string, model: string): Promise<void> {
    const response = await this.request("DELETE", "/providers/custom-models", { json: { provider, model } });
    if (!response.ok) await this.fail(response);
  }

  async connectors(detect = false): Promise<ConnectorReport[]> {
    const response = await this.request("GET", "/connectors", { query: detect ? { detect: "1" } : undefined });
    if (response.status === 404) return [];
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { connectors?: unknown };
    return Array.isArray(body.connectors) ? body.connectors.map(parseConnectorReport) : [];
  }

  async importConnector(connector: string, source: string): Promise<ConnectorImport> {
    const response = await this.request("POST", "/connectors/import", { json: { connector, source } });
    if (!response.ok) await this.fail(response);
    return parseConnectorImport(await response.json());
  }

  /** Empty on a server that does not know them. */
  async clients(): Promise<OfficialClient[]> {
    const response = await this.request("GET", "/clients");
    if (response.status === 404) return [];
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { clients?: unknown };
    return (Array.isArray(body.clients) ? body.clients : [])
      .map(parseOfficialClient)
      .filter((client) => client !== null);
  }

  async setClient(id: OfficialClient["id"], next: { enabled: boolean }): Promise<OfficialClient> {
    const response = await this.request("PUT", `/clients/${id}`, { json: next });
    if (!response.ok) await this.fail(response);
    const client = parseOfficialClient(await response.json());
    if (!client) throw new Error("unexpected client");
    return client;
  }

  /** What is left of the plans in use; empty on a server that does not know it. */
  async planLimits(): Promise<PlanLimits[]> {
    const response = await this.request("GET", "/clients/limits", { timeoutMs: 30_000 });
    if (response.status === 404) return [];
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { clients?: unknown };
    return (Array.isArray(body.clients) ? body.clients : []).map(parsePlanLimits).filter((plan) => plan !== null);
  }

  async providerModels(baseUrl: string, apiKey = ""): Promise<string[]> {
    const response = await this.request("POST", "/providers/models", {
      json: { baseURL: baseUrl, apiKey },
    });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { models?: unknown };
    return Array.isArray(body.models) ? body.models.filter((m): m is string => typeof m === "string") : [];
  }

  async probeProvider(
    baseUrl: string,
    model: string,
    apiKey = "",
  ): Promise<{ ok: boolean; error: string | null; model: string; ms: number }> {
    const response = await this.request("POST", "/providers/probe", {
      json: { baseURL: baseUrl, apiKey, model },
    });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { ok?: unknown; error?: unknown; model?: unknown; ms?: unknown };
    return {
      ok: body.ok === true,
      error: typeof body.error === "string" && body.error.trim() ? body.error : null,
      model: typeof body.model === "string" ? body.model : model,
      ms: typeof body.ms === "number" ? body.ms : 0,
    };
  }

  async devices(): Promise<{ devices: ServerDevice[]; selfId: string | null }> {
    const response = await this.request("GET", "/devices");
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { devices?: unknown; selfId?: unknown };
    return {
      devices: Array.isArray(body.devices) ? body.devices.map(parseServerDevice) : [],
      selfId:
        typeof body.selfId === "string" && body.selfId.trim() ? body.selfId.trim() : null,
    };
  }

  async revokeSelf(): Promise<void> {
    const response = await this.request("POST", "/devices/revoke", { json: {} });
    if (response.status !== 200) await this.fail(response);
  }

  async notifyInfo(): Promise<{ supported?: boolean; registered?: boolean }> {
    const response = await this.request("GET", "/notify");
    if (!response.ok) await this.fail(response);
    return (await response.json()) as { supported?: boolean; registered?: boolean };
  }

  async registerNotify(key: string): Promise<void> {
    const response = await this.request("POST", "/notify", { json: { key } });
    if (response.status !== 200) await this.fail(response);
  }

  async callStatus(): Promise<{ available: boolean; busy: boolean; ringing: boolean; callId: string }> {
    const response = await this.request("GET", "/call/status");
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { available?: unknown; busy?: unknown; ringing?: unknown; callId?: unknown };
    return {
      available: body.available === true,
      busy: body.busy === true,
      ringing: body.ringing === true,
      callId: typeof body.callId === "string" ? body.callId : "",
    };
  }

  async computerStatus(): Promise<{ active: boolean; available: boolean }> {
    try {
      const response = await this.request("GET", "/computer/status", { timeoutMs: 3000 });
      if (!response.ok) return { active: false, available: false };
      const body = (await response.json()) as { active?: unknown; available?: unknown };
      return {
        active: body?.active === true,
        available: body?.available === true,
      };
    } catch {
      return { active: false, available: false };
    }
  }

  callLiveUrl(call: { id?: string; sessionId?: string; ticket?: string; resume?: string }): string {
    const { id, sessionId, resume, ticket = "" } = call;
    const url = new URL(`${this.baseUrl}/call/live`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (ticket !== "") url.searchParams.set("ticket", ticket);
    url.searchParams.set("resumable", "1");
    if (resume) url.searchParams.set("resume", resume);
    if (id) url.searchParams.set("id", id);
    if (sessionId) url.searchParams.set("sessionId", sessionId);
    return url.toString();
  }

  browserLiveUrl(handoffId: string, ticket = ""): string {
    const url = new URL(`${this.baseUrl}/browser/live`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (ticket !== "") url.searchParams.set("ticket", ticket);
    url.searchParams.set("id", handoffId);
    return url.toString();
  }

  /** With `mono` both voices come in one channel; an older server ignores it. */
  async callAudio(id: string, mono = false): Promise<Blob> {
    const response = await this.request("GET", "/call/audio", {
      query: mono ? { id, mono: "1" } : { id },
      headers: this.authHeaders(),
      timeoutMs: this.timeouts.download,
    });
    if (!response.ok) await this.fail(response);
    return response.blob();
  }
}
