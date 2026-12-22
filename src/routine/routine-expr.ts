// 5-field cron, backed by `cron-parser`: `*`, `n`, `a-b`, `a-b/s`, `*/s`, `n/s`,
// comma lists and the day-of-month OR day-of-week rule.

import { CronExpressionParser, type CronExpression } from "cron-parser";

interface RoutineFields {
  expression: CronExpression;
}

export function parseRoutine(expr: string): RoutineFields {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron expression must have 5 fields: "${expr}"`);
  return { expression: CronExpressionParser.parse(fields.join(" ")) };
}

export function matchesRoutine(f: RoutineFields, date: Date): boolean {
  const minute = new Date(date.getTime());
  minute.setSeconds(0, 0);
  return f.expression.includesDate(minute);
}

/** Next run strictly after `from`, minute granularity. */
export function nextRoutineRun(f: RoutineFields, from: Date): Date {
  f.expression.reset(from);
  return f.expression.next().toDate();
}

/** Previous run strictly before `from`, minute granularity. */
export function previousRoutineRun(f: RoutineFields, from: Date): Date {
  f.expression.reset(from);
  return f.expression.prev().toDate();
}
