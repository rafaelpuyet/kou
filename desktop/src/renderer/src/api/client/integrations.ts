import { translateNow } from "../../i18n";
import { KouApiDictation } from "./dictation";
import { parseConnectorImport, parseConnectorReport, parseGoogleIntegrationStatus, parseModelCatalog, parseServerDevice } from "../models";
import type { ConnectorImport, ConnectorReport, GoogleIntegrationStatus, ModelCatalog, ServerDevice } from "../models";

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

  async googleStatus(): Promise<GoogleIntegrationStatus> {
    const response = await this.request("GET", "/integrations/google");
    if (response.status === 404) {
      return { available: false, connected: false, email: "", scopes: [], redirectUri: "" };
    }
    if (!response.ok) await this.fail(response);
    return parseGoogleIntegrationStatus(await response.json());
  }

  async googleAuthUrl(): Promise<string> {
    const response = await this.request("POST", "/integrations/google/auth", { json: {} });
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { url?: unknown };
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (url === "") throw new Error(translateNow("error.googleAuthUrl"));
    return url;
  }

  async googleDisconnect(): Promise<GoogleIntegrationStatus> {
    const response = await this.request("POST", "/integrations/google/disconnect", { json: {} });
    if (!response.ok) await this.fail(response);
    return parseGoogleIntegrationStatus(await response.json());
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

  async callStatus(): Promise<{ available: boolean; busy: boolean; ringing: boolean }> {
    const response = await this.request("GET", "/call/status");
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { available?: unknown; busy?: unknown; ringing?: unknown };
    return {
      available: body.available === true,
      busy: body.busy === true,
      ringing: body.ringing === true,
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

  callLiveUrl(id?: string, sessionId?: string, ticket = ""): string {
    const url = new URL(`${this.baseUrl}/call/live`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    if (ticket !== "") url.searchParams.set("ticket", ticket);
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

  async callAudio(id: string): Promise<Blob> {
    const response = await this.request("GET", "/call/audio", {
      query: { id },
      headers: this.authHeaders(),
      timeoutMs: this.timeouts.download,
    });
    if (!response.ok) await this.fail(response);
    return response.blob();
  }
}
