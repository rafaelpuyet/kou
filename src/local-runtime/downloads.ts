// Models that download by themselves go one at a time, the most useful first, so a new installation
// can already speak while the rest arrives. What the person asks for directly does not wait here.
export const DOWNLOAD_ORDER = ["tts", "stt", "embedder", "reranker"] as const;

/** A download silent for this long stops holding back the next one. */
const STALL_MS = 10 * 60_000;

const waiting: Array<{ rank: number; begin: () => void }> = [];
let busy = false;

function next(): void {
  if (busy) return;
  const job = waiting.shift();
  if (job === undefined) return;
  busy = true;
  job.begin();
}

/** `load` receives a callback that reports it is still moving. */
export function downloadInOrder(
  kind: (typeof DOWNLOAD_ORDER)[number],
  load: (alive: () => void) => Promise<unknown>,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    waiting.push({ rank: DOWNLOAD_ORDER.indexOf(kind), begin: () => {
      let released = false;
      const release = (): void => {
        clearTimeout(timer);
        if (released) return;
        released = true;
        busy = false;
        next();
      };
      const timer = setTimeout(release, STALL_MS).unref();
      load(() => { if (!released) timer.refresh(); }).then(resolve, reject).finally(release);
    } });
    waiting.sort((a, b) => a.rank - b.rank);
    // Deferred so everything asked for at once is ordered before the first one starts.
    queueMicrotask(next);
  });
}
