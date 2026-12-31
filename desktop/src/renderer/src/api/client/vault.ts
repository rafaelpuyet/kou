import { KouApiIntegrations } from "./integrations";
import { parseAgentError, parseCallLiveEvent, parseVaultCredential, parseVaultStatus } from "../models";
import type { CallLiveEvent, VaultAutoRule, VaultCredentialInput, VaultCredentialSummary, VaultStatus } from "../models";

export class KouApiVault extends KouApiIntegrations {
  async vaultStatus(): Promise<VaultStatus> {
    const response = await this.request("GET", "/vault/status");
    if (!response.ok) await this.fail(response);
    return parseVaultStatus(await response.json());
  }

  async createVaultPin(pin: string): Promise<VaultStatus> {
    const response = await this.request("POST", "/vault/pin", { json: { pin } });
    if (!response.ok) await this.fail(response);
    return parseVaultStatus(await response.json());
  }

  async unlockVault(pin: string): Promise<VaultStatus> {
    const response = await this.request("POST", "/vault/unlock", { json: { pin } });
    if (!response.ok) await this.fail(response);
    return parseVaultStatus(await response.json());
  }

  async lockVault(): Promise<VaultStatus> {
    const response = await this.request("POST", "/vault/lock", { json: {} });
    if (!response.ok) await this.fail(response);
    return parseVaultStatus(await response.json());
  }

  async changeVaultPin(currentPin: string, newPin: string): Promise<VaultStatus> {
    const response = await this.request("POST", "/vault/pin/change", {
      json: { currentPin, newPin },
    });
    if (!response.ok) await this.fail(response);
    return parseVaultStatus(await response.json());
  }

  async vaultCredentials(): Promise<VaultCredentialSummary[]> {
    const response = await this.request("GET", "/vault/credentials");
    if (!response.ok) await this.fail(response);
    const body = (await response.json()) as { credentials?: unknown };
    return Array.isArray(body.credentials)
      ? body.credentials.map(parseVaultCredential).filter((item) => item.id.length > 0)
      : [];
  }

  async addVaultCredential(input: VaultCredentialInput): Promise<VaultCredentialSummary> {
    const response = await this.request("POST", "/vault/credentials", { json: input });
    if (!response.ok) await this.fail(response);
    return parseVaultCredential(await response.json());
  }

  /** A secret left empty stays as it is saved. */
  async updateVaultCredential(id: string, input: VaultCredentialInput, pin: string): Promise<void> {
    const response = await this.request("POST", "/vault/credentials/update", { json: { ...input, id, pin } });
    if (!response.ok) await this.fail(response);
  }

  /** The icon of the site of a login, or an empty text. */
  async vaultIcon(id: string): Promise<string> {
    const response = await this.request("GET", `/vault/credentials/icon?id=${encodeURIComponent(id)}`);
    if (!response.ok) return "";
    const { logo } = (await response.json()) as { logo?: unknown };
    return typeof logo === "string" && logo.startsWith("data:image/") ? logo : "";
  }

  /** Null asks every time again, and needs no PIN. */
  async setVaultAuto(id: string, rule: VaultAutoRule | null, pin?: string): Promise<void> {
    const { spent: _spent, ...auto } = rule ?? { spent: 0 };
    const response = await this.request("POST", "/vault/credentials/auto", { json: { id, auto: rule && auto, ...(pin ? { pin } : {}) } });
    if (response.status !== 200) await this.fail(response);
  }

  async removeVaultCredential(id: string): Promise<void> {
    const response = await this.request("POST", "/vault/credentials/remove", { json: { id } });
    if (response.status !== 200 && response.status !== 404) await this.fail(response);
  }

  parseLiveEvent(raw: unknown): CallLiveEvent {
    return parseCallLiveEvent(raw);
  }

  parseError(raw: unknown) {
    return parseAgentError(raw);
  }
}
