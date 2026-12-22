import type { HTMLAttributes, ReactNode } from "react";

interface KouGlassProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  className?: string;
}

export function KouGlass({ children, className, ...rest }: KouGlassProps) {
  return (
    <div className={`kou-glass${className ? ` ${className}` : ""}`} {...rest}>
      {children}
    </div>
  );
}
