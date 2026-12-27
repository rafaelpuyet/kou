import { join } from "node:path";
import { safeStorage } from "electron";
import type { AddInstanceInput, InstanceRecord, InstancesState } from "../shared/types";
import { readJsonFile, writeJsonFile } from "./storage";

interface StoredState {
  instances: InstanceRecord[];
  activeId: string | null;
}

type SecretMap = Record<string, string>;

export class InstanceStore {
  private readonly statePath: string;
  private readonly secretsPath: string;
  private state: StoredState;
  private secrets: SecretMap;
  private memorySecrets: SecretMap = {};

  constructor(userDataDir: string) {
    this.statePath = join(userDataDir, "instances.json");
    this.secretsPath = join(userDataDir, "secrets.json");
    const loaded = readJsonFile<Partial<StoredState>>(this.statePath, {});
    this.state = {
      instances: Array.isArray(loaded.instances) ? loaded.instances : [],
      activeId: typeof loaded.activeId === "string" ? loaded.activeId : null,
    };
    this.secrets = readJsonFile<SecretMap>(this.secretsPath, {});
  }

  list(): InstancesState {
    return { instances: [...this.state.instances], activeId: this.state.activeId };
  }

  get(id: string): InstanceRecord | undefined {
    return this.state.instances.find((item) => item.id === id);
  }

  add(input: AddInstanceInput): InstanceRecord {
    const baseUrl = input.baseUrl.replace(/\/+$/, "");
    const name = input.name.trim() || "Kou";
    const linked = this.state.instances.find((item) => item.baseUrl === baseUrl && item.mode === input.mode);
    const record = linked ?? { id: crypto.randomUUID(), name, baseUrl, mode: input.mode, createdAt: Date.now() };
    record.name = name;
    record.lastUsedAt = Date.now();
    if (!linked) this.state.instances.push(record);
    this.state.activeId = record.id;
    this.persistState();
    this.setToken(record.id, input.token);
    return record;
  }

  update(id: string, patch: { name?: string; baseUrl?: string }): InstanceRecord {
    const record = this.get(id);
    if (!record) throw new Error(`Unknown instance: ${id}`);
    if (typeof patch.name === "string" && patch.name.trim()) record.name = patch.name.trim();
    if (typeof patch.baseUrl === "string" && patch.baseUrl.trim()) {
      record.baseUrl = patch.baseUrl.trim().replace(/\/+$/, "");
    }
    this.persistState();
    return record;
  }

  /** Ids the caller did not know about keep their relative order at the end. */
  reorder(ids: string[]): void {
    const place = (id: string) => (ids.includes(id) ? ids.indexOf(id) : ids.length);
    this.state.instances.sort((a, b) => place(a.id) - place(b.id));
    this.persistState();
  }

  remove(id: string): void {
    if (this.get(id)?.mode === "local") throw new Error("Cannot unlink the local profile");
    this.state.instances = this.state.instances.filter((item) => item.id !== id);
    if (this.state.activeId === id) {
      this.state.activeId = this.state.instances[0]?.id ?? null;
    }
    delete this.secrets[id];
    delete this.memorySecrets[id];
    this.persistState();
    writeJsonFile(this.secretsPath, this.secrets);
  }

  setActive(id: string | null): void {
    this.state.activeId = id && this.get(id) ? id : null;
    if (this.state.activeId) {
      const record = this.get(this.state.activeId);
      if (record) record.lastUsedAt = Date.now();
    }
    this.persistState();
  }

  setToken(id: string, token: string): void {
    if (!token) return;
    if (safeStorage.isEncryptionAvailable()) {
      this.secrets[id] = safeStorage.encryptString(token).toString("base64");
      writeJsonFile(this.secretsPath, this.secrets);
      return;
    }
    // Without OS-backed encryption the token only lives in memory for this session.
    this.memorySecrets[id] = token;
  }

  getToken(id: string): string | null {
    if (this.memorySecrets[id]) return this.memorySecrets[id] ?? null;
    const stored = this.secrets[id];
    if (!stored) return null;
    try {
      if (!safeStorage.isEncryptionAvailable()) return null;
      return safeStorage.decryptString(Buffer.from(stored, "base64"));
    } catch {
      return null;
    }
  }

  private persistState(): void {
    writeJsonFile(this.statePath, this.state);
  }
}
