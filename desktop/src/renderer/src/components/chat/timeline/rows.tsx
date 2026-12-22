import type { TimelineRow } from "../helpers";
import type { ToolItem } from "../../../store/chat";
import type { RenderRow } from "./types";

/** Consecutive tool items collapse into one group row; a single tool stays loose. */
export function groupToolRows(rows: TimelineRow[]): RenderRow[] {
  const out: RenderRow[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) continue;
    if (row.type === "item" && row.item.kind === "tool" && !row.item.outcome) {
      const tools: ToolItem[] = [row.item];
      let next = index + 1;
      while (next < rows.length) {
        const candidate = rows[next];
        if (candidate?.type === "item" && candidate.item.kind === "tool" && !candidate.item.outcome) {
          tools.push(candidate.item);
          next += 1;
        } else {
          break;
        }
      }
      if (tools.length > 1) {
        const first = tools[0];
        const last = tools[tools.length - 1];
        out.push({ type: "tools", key: `tools-${first?.key ?? ""}-${last?.key ?? ""}`, tools });
        index = next - 1;
        continue;
      }
    }
    out.push(row);
  }
  return out;
}

