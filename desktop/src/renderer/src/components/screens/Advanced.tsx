import type { ReactNode } from "react";
import { Icon } from "../Icon";

export function Advanced({ label, open = false, children }: { label: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="advanced" open={open}>
      <summary>
        <Icon name="chevronRight" size={16} />
        {label}
      </summary>
      <div className="advanced-body">{children}</div>
    </details>
  );
}
