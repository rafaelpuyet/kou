import type { UpdateCover } from "../../shared/update";
import { startStorm, type Storm } from "./lib/storm";

const FADE_MS = 220;
const shot = document.getElementById("shot") as HTMLImageElement;
const canvas = document.getElementById("storm") as HTMLCanvasElement;
let storm: Storm | null = null;
let origin = { x: 0, y: 0 };

/** Holds a picture of the window above it while it reloads; the main process drives it. */
const cover: UpdateCover = {
  start(scene) {
    if (scene.x === null || scene.y === null || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    origin = { x: scene.x, y: scene.y };
    storm = startStorm(canvas, { ...origin, accent: scene.accent, dark: scene.dark, strike: false });
  },
  async hold(picture) {
    shot.src = picture;
    await shot.decode();
    shot.hidden = false;
  },
  async reveal() {
    if (!storm) {
      await shot.animate({ opacity: [1, 0] }, { duration: FADE_MS, fill: "forwards" }).finished;
      return;
    }
    await storm.release((radius) => {
      shot.style.maskImage = `radial-gradient(circle at ${origin.x}px ${origin.y}px, transparent ${radius}px, black ${radius + 36}px)`;
    });
  },
};

window.kouCover = cover;
