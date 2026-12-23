import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { startStorm } from "../lib/storm";
import { useUpdateStore } from "../store/update";
import "../styles/update-storm.css";

export function UpdateStorm() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { x, y } = useUpdateStore((state) => state.origin);
  useEffect(() => {
    if (!canvas.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const root = document.documentElement;
    const storm = startStorm(canvas.current, {
      x, y, strike: true,
      accent: getComputedStyle(root).getPropertyValue("--accent").trim(),
      dark: root.dataset.theme === "dark",
    });
    return storm.stop;
  }, [x, y]);
  // The main process reads the point to continue from it while the window reloads.
  return createPortal(
    <canvas ref={canvas} className="update-storm" data-x={x} data-y={y} />,
    document.body,
  );
}
