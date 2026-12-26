import type { SVGProps } from "react";
import { ICON_FILLS, ICON_SHAPES, type IconName } from "./icon-shapes";

export type { IconName };

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "name"> {
  name: IconName;
  size?: number;
  filled?: boolean;
}

export function Icon({ name, size = 20, filled = false, ...rest }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 256 256" fill="currentColor" aria-hidden="true" {...rest}>
      <path d={(filled && ICON_FILLS[name]) || ICON_SHAPES[name]} />
    </svg>
  );
}
