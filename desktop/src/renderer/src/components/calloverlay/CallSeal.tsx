import { useEffect, useRef } from "react";
import { useReducedMotion } from "../../lib/voice";
import { SessionEmblem, type Mark } from "../SessionEmblem";

export type SealMode = "ring" | "voice" | "person" | "work" | "quiet" | "lost" | "paused";

const POINTS = 120;
/** Radius at rest, as a part of the room there is. */
const RADIUS = 0.345;
const RADIUS_LISTENING = 0.3;
/** A fast screen gains nothing from more drawings per second than this. */
const FRAME_MS = 1000 / 90;

function outline(context: CanvasRenderingContext2D, radius: number, amp: number, turn: number, time: number): void {
  context.beginPath();
  for (let index = 0; index < POINTS; index += 1) {
    const angle = (index / POINTS) * Math.PI * 2;
    const r =
      radius *
      (1 +
        (0.018 + amp * 0.05) * Math.sin(angle * 7 + turn * 2) +
        amp * 0.045 * Math.sin(angle * 3 - time * 2.1) +
        amp * 0.03 * Math.sin(angle * 5 + time * 3.1));
    context.lineTo(Math.cos(angle) * r, Math.sin(angle) * r);
  }
  context.closePath();
}

function swell(mode: SealMode, level: number, time: number): number {
  if (mode === "voice") return 0.45 + level * 0.55;
  if (mode === "person") return 0.06 + level * 0.3;
  if (mode === "ring") return time % 2.2 < 0.9 ? 0.75 : 0.15;
  if (mode === "work") return 0.3;
  return mode === "lost" ? 0 : 0.06;
}

/** The session's emblem on a seal whose edge follows the voice. */
export function CallSeal({ mark, mode, level }: { mark?: Mark; mode: SealMode; level?: () => number }) {
  const reduced = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const emblem = useRef<HTMLSpanElement>(null);
  const motion = useRef({ amp: 0.06, speed: 0, turn: 0, base: RADIUS });
  const read = useRef(level);
  read.current = level;

  useEffect(() => {
    const surface = canvas.current;
    const context = surface?.getContext("2d");
    if (!surface || !context || typeof ResizeObserver === "undefined") return;
    const now = motion.current;
    const base = mode === "person" ? RADIUS_LISTENING : RADIUS;
    let last = performance.now();
    let frame = 0;
    let size = 0;
    const draw = (time: number) => {
      const radius = size * now.base * (1 + now.amp * 0.17);
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, surface.width, surface.height);
      context.translate(surface.width / 2, surface.height / 2);
      context.fillStyle = getComputedStyle(surface).color;
      outline(context, radius, now.amp, now.turn, time);
      context.fill();
      const scale = (now.base / RADIUS) * (1 + now.amp * 0.07);
      if (emblem.current) emblem.current.style.transform = `scale(${scale.toFixed(4)})`;
    };
    if (reduced) {
      now.amp = swell(mode, 0, 0);
      now.base = base;
    }
    const step = (ms: number) => {
      frame = requestAnimationFrame(step);
      if (ms - last < FRAME_MS) return;
      const elapsed = Math.min(0.05, (ms - last) / 1000);
      last = ms;
      const goal = swell(mode, read.current?.() ?? 0, ms / 1000);
      now.speed += ((goal - now.amp) * 120 - now.speed * 15) * elapsed;
      now.amp += now.speed * elapsed;
      now.base += (base - now.base) * Math.min(1, elapsed * 9);
      if (mode !== "paused") now.turn += elapsed * (mode === "work" ? 0.8 : 0.12);
      draw(ms / 1000);
      if (mode === "paused" && Math.abs(goal - now.amp) + Math.abs(now.speed) < 0.004) cancelAnimationFrame(frame);
    };
    const fit = () => {
      surface.width = surface.clientWidth * devicePixelRatio;
      surface.height = surface.clientHeight * devicePixelRatio;
      size = Math.min(surface.width, surface.height);
      draw(last / 1000);
    };
    const room = new ResizeObserver(fit);
    room.observe(surface);
    const theme = new MutationObserver(() => draw(last / 1000));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    fit();
    if (!reduced) frame = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frame);
      room.disconnect();
      theme.disconnect();
    };
  }, [mode, reduced]);

  return (
    <div className={`call-seal is-${mode}`} aria-hidden="true">
      <canvas ref={canvas} />
      <span ref={emblem}>
        <SessionEmblem mark={mark} />
      </span>
    </div>
  );
}
