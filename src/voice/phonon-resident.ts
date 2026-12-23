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
const IDLE_MS = 45_000;
const START_RETRY_MS = 60_000;
/** A longer text would keep the shared worker from the next sentence of a call. */
const SHORT_TEXT = 500;

interface ResidentDeps {
  install?: typeof ensurePhononInstalled;
  single?: PhononRunner;
  start?: (args: string[]) => PhononProcess;
}

/** One resident local voice shared by calls, the speak tool and the voice test. */
export class ResidentPhonon {
  private active?: { key: string; worker: PhononProcess };
  private expiry?: ReturnType<typeof setTimeout>;
  private holds = 0;
  private busy = 0;
  private retryAt = 0;
  private readonly install: typeof ensurePhononInstalled;
  private readonly single: PhononRunner;
  private readonly start: (args: string[]) => PhononProcess;

  constructor(deps: ResidentDeps = {}) {
    this.install = deps.install ?? ensurePhononInstalled;
    this.single = deps.single ?? runPhonon;
    this.start = deps.start ?? ((args) => new PhononProcess(helper, args));
    this.present = deps.start !== undefined || existsSync(helper);
  }

  private readonly present: boolean;

  hold(): () => void {
    clearTimeout(this.expiry);
    this.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds -= 1;
      if (this.holds === 0 && this.busy === 0) this.close();
    };
  }

  private close(): void {
    clearTimeout(this.expiry);
    this.active?.worker.close();
    this.active = undefined;
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiry);
    if (this.holds > 0 || this.busy > 0 || !this.active) return;
    this.expiry = setTimeout(() => this.close(), IDLE_MS);
    this.expiry.unref();
  }

  async warm(dataDir: string, target: PhononTarget & { speed: number }): Promise<void> {
    await this.install(dataDir, target);
    const worker = this.worker(dataDir, target);
    this.scheduleExpiry();
    if (worker !== undefined) await this.started(worker);
  }

  /** The worker for this voice, or undefined where there is no helper or it did not start. */
  private worker(dataDir: string, target: PhononTarget & { speed: number }): PhononProcess | undefined {
    if (!this.present || Date.now() < this.retryAt) return undefined;
    const language = target.language.trim();
    const voice = target.voice.trim();
    const args = [modelDir(dataDir, language), language,
      voice ? voiceFilePath(dataDir, language, voice) : "", phononDurationDelta(target.speed)];
    const key = JSON.stringify(args);
    if (key !== this.active?.key || this.active.worker.closed) {
      this.active?.worker.retire();
      this.active = { key, worker: this.start(args) };
    }
    return this.active.worker;
  }

  private async started(worker: PhononProcess): Promise<boolean> {
    try {
      await worker.ready;
      return true;
    } catch (err) {
      this.retryAt = Date.now() + START_RETRY_MS;
      log.warn(`[voice] resident voice could not start: ${reason(err)}`);
      return false;
    }
  }

  /** A sentence that kills or hangs the worker gets a fresh one, and then a process of its own. */
  readonly run: PhononRunner = async (request) => {
    this.busy++;
    clearTimeout(this.expiry);
    try {
      await this.install(request.dataDir, request);
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const worker = this.worker(request.dataDir, request);
        if (worker === undefined) break;
        try {
          await worker.synthesize(request.text, request.output);
          return { voice: request.voice || "default" };
        } catch (err) {
          if (!(await this.started(worker))) break;
          log.warn(`[voice] resident voice failed, attempt ${attempt}, ${request.text.length} chars: ${reason(err)}`);
        }
      }
      return await this.single(request);
    } finally {
      this.busy--;
      this.scheduleExpiry();
    }
  };

  /** For audio nobody is waiting to hear: it never makes a call wait. */
  readonly runAside: PhononRunner = (request) =>
    this.holds > 0 || request.text.length > SHORT_TEXT ? this.single(request) : this.run(request);
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const residentPhonon = new ResidentPhonon();
