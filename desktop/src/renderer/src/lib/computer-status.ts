export interface ComputerStatusReader {
  computerStatus(): Promise<{ active: boolean; available: boolean }>;
}

export interface ComputerOverlayBridge {
  setActive(active: boolean): Promise<void>;
}

export interface ComputerOverlaySync {
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
}

export const COMPUTER_STATUS_INTERVAL_MS = 300;

/** Polls the active instance's computer status and mirrors it to the local overlay, only on changes. */
export function createComputerOverlaySync(
  loadApi: () => Promise<ComputerStatusReader>,
  overlay: ComputerOverlayBridge | undefined,
  intervalMs = COMPUTER_STATUS_INTERVAL_MS,
): ComputerOverlaySync {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let last: boolean | null = null;

  const apply = async (active: boolean): Promise<void> => {
    if (active === last) return;
    last = active;
    if (overlay === undefined) return;
    try {
      await overlay.setActive(active);
    } catch {
      // The indicator is best effort; it must never disturb the chat.
    }
  };

  const poll = async (): Promise<void> => {
    if (stopped) return;
    let active = false;
    try {
      const api = await loadApi();
      const status = await api.computerStatus();
      active = status.active === true;
    } catch {
      active = false;
    }
    if (stopped) return;
    await apply(active);
  };

  const loop = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await poll();
    } finally {
      running = false;
    }
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void loop();
    }, intervalMs);
  };

  return {
    start(): void {
      if (stopped || timer !== null || running) return;
      void loop();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      last = false;
      void overlay?.setActive(false).catch(() => undefined);
    },
    async pollOnce(): Promise<void> {
      await poll();
    },
  };
}
