import { globalShortcut } from "electron";
import { DEFAULT_CAPTURE_SHORTCUT, DEFAULT_DICTATION_SHORTCUT, isValidAccelerator } from "../shared/shortcut";

export interface ShortcutDeps {
  openCapture: () => void;
  toggleDictation: () => void;
}

export class ShortcutController {
  private activeCapture: string | null = null;
  private requestedCapture: string | null = null;
  private activeDictation: string | null = null;
  private requestedDictation: string | null = null;

  constructor(private readonly deps: ShortcutDeps) {}

  get captureShortcut(): string | null {
    return this.activeCapture;
  }

  get captureRequested(): string | null {
    return this.requestedCapture;
  }

  get dictationShortcut(): string | null {
    return this.activeDictation;
  }

  get dictationRequested(): string | null {
    return this.requestedDictation;
  }

  private bindCapture(accelerator: string): boolean {
    const registered = globalShortcut.register(accelerator, () => {
      this.deps.openCapture();
    });
    if (registered) this.activeCapture = accelerator;
    return registered;
  }

  applyCapture(accelerator: string): boolean {
    const desired = isValidAccelerator(accelerator) ? accelerator.trim() : DEFAULT_CAPTURE_SHORTCUT;
    if (this.requestedCapture === desired && this.activeCapture === desired) return true;
    this.requestedCapture = desired;
    if (this.activeCapture === desired) return true;
    const previous = this.activeCapture;
    if (previous && globalShortcut.isRegistered(previous)) {
      globalShortcut.unregister(previous);
    }
    this.activeCapture = null;
    if (this.bindCapture(desired)) return true;
    if (previous) this.bindCapture(previous);
    return false;
  }

  private bindDictation(accelerator: string): boolean {
    const registered = globalShortcut.register(accelerator, () => {
      this.deps.toggleDictation();
    });
    if (registered) this.activeDictation = accelerator;
    return registered;
  }

  applyDictation(accelerator: string): boolean {
    const desired = isValidAccelerator(accelerator) ? accelerator.trim() : DEFAULT_DICTATION_SHORTCUT;
    if (this.requestedDictation === desired && this.activeDictation === desired) return true;
    this.requestedDictation = desired;
    if (this.activeDictation === desired) return true;
    const previous = this.activeDictation;
    if (previous && globalShortcut.isRegistered(previous)) {
      globalShortcut.unregister(previous);
    }
    this.activeDictation = null;
    if (this.bindDictation(desired)) return true;
    if (previous) this.bindDictation(previous);
    return false;
  }

  unregisterAll(): void {
    globalShortcut.unregisterAll();
  }
}
