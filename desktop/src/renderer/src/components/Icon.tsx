import type { SVGProps } from "react";
import { ICON_SHAPES, type IconName } from "./icon-shapes";

export type { IconName };

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  size?: number;
}

const STROKE = 1.6;

const FILLED = new Set<IconName>(["more", "pause", "play", "stop"]);
const STROKE_OVERRIDE: Partial<Record<IconName, number>> = { checkDouble: 1.5 };

export function Icon({ name, size = 20, strokeWidth = STROKE, ...rest }: IconProps) {
  const filled = FILLED.has(name);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke={filled ? "none" : "currentColor"}
      strokeWidth={STROKE_OVERRIDE[name] ?? strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {ICON_SHAPES[name]}
    </svg>
  );
}
