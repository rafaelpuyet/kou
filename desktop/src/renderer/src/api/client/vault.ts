import { KouApiIntegrations } from "./integrations";
import { parseAgentError, parseCallLiveEvent, parseVaultCredential, parseVaultStatus } from "../models";
import type { CallLiveEvent, VaultCredentialInput, VaultCredentialSummary, VaultStatus } from "../models";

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
