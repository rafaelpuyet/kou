/** Lightning drawn over a window that keeps showing its interface: it strikes a point, the point
 *  stays electrified while there is work to wait for, and a wave leaves it when the work is done. */
export interface StormOptions {
  x: number;
  y: number;
  accent: string;
  dark: boolean;
  /** False when the strike already happened in another layer. */
  strike: boolean;
}

export interface Storm {
  /** Sends the wave out; `reveal` receives its radius on every frame. */
  release: (reveal: (radius: number) => void) => Promise<void>;
  stop: () => void;
}

type Point = [number, number];
interface Arc {
  points: Point[];
  born: number;
  life: number;
  width: number;
}

const STRIKE_MS = 460;
const DESCENT_MS = 110;
const WAVE_MS = 620;

function jagged(from: Point, to: Point, sway: number): Point[] {
  let points: Point[] = [from, to];
  for (let size = sway; size > 2; size /= 2) {
    points = points.flatMap((point, index) => {
      const next = points[index + 1];
      if (!next) return [point];
      const length = Math.hypot(next[0] - point[0], next[1] - point[1]) || 1;
      const shift = (Math.random() - 0.5) * size;
      return [point, [
        (point[0] + next[0]) / 2 - ((next[1] - point[1]) / length) * shift,
        (point[1] + next[1]) / 2 + ((next[0] - point[0]) / length) * shift,
      ] as Point];
    });
  }
  return points;
}

export function startStorm(canvas: HTMLCanvasElement, options: StormOptions): Storm {
  const context = canvas.getContext("2d");
  if (!context) return { release: async () => undefined, stop: () => undefined };
  const pen = context;
  const { x, y, accent, dark } = options;
  const target: Point = [x, y];
  const started = performance.now() - (options.strike ? 0 : STRIKE_MS);
  let width = 0;
  let height = 0;
  let arcs: Arc[] = [];
  let bolt: Point[][] = [];
  let boltDrawn = 0;
  let nextArc = 0;
  let wave: { start: number; reveal: (radius: number) => void; done: () => void } | null = null;
  let frame = 0;

  const resize = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    pen.setTransform(ratio, 0, 0, ratio, 0, 0);
    pen.lineCap = "round";
    pen.lineJoin = "round";
  };

  // Stacked strokes give the glow at a fraction of the cost of a blur.
  const trace = (points: Point[], thickness: number, alpha: number, closed = false) => {
    pen.beginPath();
    for (const [px, py] of points) pen.lineTo(px, py);
    if (closed) pen.closePath();
    for (const [scale, strength, color] of [
      [9, 0.1, accent],
      [4, 0.28, accent],
      [1, 1, dark ? "#fff" : accent],
    ] as const) {
      pen.globalAlpha = alpha * strength;
      pen.lineWidth = thickness * scale;
      pen.strokeStyle = color;
      pen.stroke();
    }
  };

  const strike = (elapsed: number) => {
    if (elapsed - boltDrawn > 55 || bolt.length === 0) {
      boltDrawn = elapsed;
      const trunk = jagged([x + width * 0.16, -20], target, Math.min(190, height * 0.24));
      bolt = [trunk, ...[0.3, 0.48, 0.66].map((at) => {
        const start = trunk[Math.floor(trunk.length * at)] ?? target;
        const side = Math.random() < 0.5 ? -1 : 1;
        return jagged(start, [start[0] + side * (60 + Math.random() * 130), start[1] + 70 + Math.random() * 120], 60);
      })];
    }
    const reach = Math.min(1, elapsed / DESCENT_MS);
    const fade = elapsed < DESCENT_MS ? 0.75 : 1 - (elapsed - DESCENT_MS) / (STRIKE_MS - DESCENT_MS);
    bolt.forEach((points, index) => {
      if (index > 0 && reach < 1) return;
      trace(points.slice(0, Math.max(2, Math.ceil(points.length * reach))), index ? 1.1 : 2.6, fade * (index ? 0.6 : 1));
    });
    if (reach < 1) return;
    const glow = pen.createRadialGradient(x, y, 0, x, y, Math.max(width, height) * 0.7);
    glow.addColorStop(0, accent);
    glow.addColorStop(1, "transparent");
    pen.globalAlpha = 0.4 * fade * fade;
    pen.fillStyle = glow;
    pen.fillRect(0, 0, width, height);
  };

  const edgePoint = (): Point => {
    const at = Math.random() * 2 * (width + height);
    if (at < width) return [at, 1];
    if (at < width + height) return [width - 1, at - width];
    if (at < 2 * width + height) return [at - width - height, height - 1];
    return [1, at - 2 * width - height];
  };

  const across = (now: number) => arcs.push({
    points: jagged(target, edgePoint(), 170), born: now, life: 240 + Math.random() * 120, width: 1.2,
  });

  const electrify = (now: number) => {
    if (nextArc === 0 && options.strike) for (let index = 0; index < 7; index += 1) across(now);
    if (now >= nextArc && !wave) {
      nextArc = now + 45 + Math.random() * 60;
      const angle = Math.random() * Math.PI * 2;
      const length = 26 + Math.random() * 64;
      arcs.push({ points: jagged(target, [x + Math.cos(angle) * length * 1.6, y + Math.sin(angle) * length], 24), born: now, life: 150, width: 1.1 });
      for (let index = 0; index < 2; index += 1) {
        const start = edgePoint();
        const along = (120 + Math.random() * 260) * (Math.random() < 0.5 ? -1 : 1);
        const vertical = start[0] <= 1 || start[0] >= width - 1;
        arcs.push({ points: jagged(start, vertical ? [start[0], start[1] + along] : [start[0] + along, start[1]], 60), born: now, life: 260, width: 1.4 });
      }
      if (Math.random() < 0.3) across(now);
    }
    arcs = arcs.filter((arc) => now - arc.born < arc.life);
    for (const arc of arcs) trace(arc.points, arc.width, 0.85 * (1 - (now - arc.born) / arc.life));
  };

  const spread = (now: number) => {
    if (!wave) return;
    const progress = Math.min(1, (now - wave.start) / WAVE_MS);
    const full = Math.hypot(Math.max(x, width - x), Math.max(y, height - y)) + 60;
    const radius = full * (1 - (1 - progress) ** 3);
    wave.reveal(radius);
    const around = (index: number): Point => {
      const angle = (index / 24) * Math.PI * 2;
      return [x + Math.cos(angle) * radius, y + Math.sin(angle) * radius];
    };
    const ring = Array.from({ length: 24 }, (_, index) =>
      jagged(around(index), around(index + 1), Math.min(30, radius * 0.12))).flat();
    trace(ring, 2, 1 - progress, true);
    if (progress === 1) {
      const { done } = wave;
      stop();
      done();
    }
  };

  const draw = (now: number) => {
    frame = requestAnimationFrame(draw);
    pen.clearRect(0, 0, width, height);
    const elapsed = now - started;
    if (elapsed < STRIKE_MS) strike(Math.max(0, elapsed));
    if (elapsed > DESCENT_MS) electrify(now);
    spread(now);
  };

  const stop = () => {
    cancelAnimationFrame(frame);
    window.removeEventListener("resize", resize);
    pen.clearRect(0, 0, width, height);
  };

  resize();
  window.addEventListener("resize", resize);
  frame = requestAnimationFrame(draw);
  return {
    release: (reveal) => new Promise((done) => { wave = { start: performance.now(), reveal, done }; }),
    stop,
  };
}
