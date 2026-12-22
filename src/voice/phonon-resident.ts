import { existsSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import { PhononProcess } from "./phonon-process.js";
import {
  ensurePhononInstalled,
  modelDir,
  phononDurationDelta,
  runPhonon,
  voiceFilePath,
  type PhononRunner,
  type PhononTarget,
} from "./phonon-runtime.js";

const helperName = process.platform === "win32" ? "kou-phonon.exe" : "kou-phonon";
const root = join(import.meta.dirname, "../..");
const bundled = join(root, helperName);
const helper = existsSync(bundled) ? bundled : join(root, "native/phonon/target/release", helperName);

/** One resident local voice shared by calls, the speak tool and the voice test. */
export class ResidentPhonon {
  private active?: { key: string; worker: PhononProcess };
  private expiry?: ReturnType<typeof setTimeout>;
  private held = false;
  private busy = 0;
  private generation = 0;
  private unavailable = false;

  constructor(private readonly binary = helper) {}

  hold(): () => void {
    clearTimeout(this.expiry);
    this.held = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.held = false;
      this.release();
    };
  }

  private release(): void {
    clearTimeout(this.expiry);
    this.generation++;
    this.active?.worker.close();
    this.active = undefined;
    this.unavailable = false;
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiry);
    if (this.held || this.busy > 0 || !this.active) return;
    this.expiry = setTimeout(() => this.release(), 45_000);
    this.expiry.unref();
  }

  async warm(dataDir: string, target: PhononTarget & { speed: number }): Promise<void> {
    const generation = this.generation;
    const language = target.language.trim();
    const voice = target.voice.trim();
    await ensurePhononInstalled(dataDir, { language, voice });
    if (this.unavailable || generation !== this.generation || !existsSync(this.binary)) return;
    const args = [modelDir(dataDir, language), language,
      voice ? voiceFilePath(dataDir, language, voice) : "", phononDurationDelta(target.speed)];
    const key = JSON.stringify(args);
    if (key !== this.active?.key) {
      this.active?.worker.close();
      this.active = { key, worker: new PhononProcess(this.binary, args) };
    }
    this.scheduleExpiry();
    const active = this.active;
    try {
      await active.worker.ready;
    } catch {
      this.failed(active.worker);
    }
  }

  private failed(worker: PhononProcess): void {
    if (worker !== this.active?.worker) return;
    worker.close();
    this.active = undefined;
    this.unavailable = true;
    log.warn("[call] resident voice unavailable; using per-sentence synthesis");
  }

  readonly run: PhononRunner = async (request) => {
    this.busy++;
    clearTimeout(this.expiry);
    try {
      const generation = this.generation;
      await this.warm(request.dataDir, request);
      if (generation !== this.generation) throw new Error("Call ended");
      const worker = this.active?.worker;
      if (worker) {
        try {
          await worker.synthesize(request.text, request.output);
          return { voice: request.voice || "default" };
        } catch {
          if (generation !== this.generation) throw new Error("Call ended");
          this.failed(worker);
        }
      }
      return await runPhonon(request);
    } finally {
      this.busy--;
      this.scheduleExpiry();
    }
  };
}

export const residentPhonon = new ResidentPhonon();
