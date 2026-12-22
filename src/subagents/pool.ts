/** Report handed to the parent agent (never the user directly). */
export interface SubagentOutcome {
  id: string;
  goal: string;
  ok: boolean;
  result: string;
}

/** The one place a subagent's result becomes the text the parent reads. */
export function formatSubagentResult(outcome: SubagentOutcome, tag?: string): string {
  const head = outcome.ok ? "[subagent finished]" : "[subagent failed]";
  const ref = tag === undefined || tag === "" ? "" : ` [subagent-result:${tag}]`;
  const result = outcome.result.trim() === "" ? "The subagent finished without a result." : outcome.result;
  return `${head}${ref} goal: ${outcome.goal}\n\n${result}`;
}
