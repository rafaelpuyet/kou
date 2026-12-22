import { constants } from "node:fs";
import { access, lstat, stat } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import { sha256Hex } from "../hash.js";
import type { RoutineJobRecord } from "./store.js";

const RepairSchema = z.object({
  at: z.string(),
  summary: z.string(),
  oldPath: z.string().min(1),
  newPath: z.string().min(1),
  offset: z.int().nonnegative(),
  repairedHash: z.string().regex(/^[a-f0-9]{64}$/),
});

export type RoutinePathRepair = z.infer<typeof RepairSchema>;

export function readPathRepairs(value: unknown): RoutinePathRepair[] | undefined {
  const parsed = z.array(RepairSchema).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export interface PathRepairInput {
  oldPath: string;
  newPath: string;
  summary: string;
  expectedUpdatedAt: string;
}

function validPathLiteral(path: string): boolean {
  return isAbsolute(path) && !/[\x00-\x1f`"'<>|;&$]/u.test(path);
}

function literalOffset(prompt: string, path: string): number {
  const start = prompt.indexOf(path);
  if (start < 0 || prompt.indexOf(path, start + path.length) >= 0) {
    throw new Error("The original path must appear exactly once in the routine prompt.");
  }
  const before = prompt[start - 1] ?? " ";
  const after = prompt[start + path.length] ?? " ";
  if (!/[\s`"'(]/u.test(before) || !/[\s`"')]/u.test(after)) {
    throw new Error("The original path must be a complete literal, not part of another path.");
  }
  return start;
}

async function verifyMissing(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error("The original path still exists.");
}

type ExecutionOutcome = { ok: boolean; startedAt: string; error?: string };

function verifyFailure(last: ExecutionOutcome | undefined, current: RoutineJobRecord, oldPath: string): void {
  const error = last?.error ?? "";
  if (last?.ok !== false || !(Date.parse(last.startedAt) >= Date.parse(current.updatedAt))
    || !/(?:ENOENT|no such file|file not found|path not found|does not exist)/iu.test(error)
    || !error.includes(oldPath)) {
    throw new Error("The latest execution of the current definition must show this missing path.");
  }
}

export async function repairRoutinePath(
  current: RoutineJobRecord,
  input: PathRepairInput,
  execution: ExecutionOutcome | undefined,
  readablePath: (path: string) => string,
  at: string,
): Promise<RoutineJobRecord> {
  if (current.system === true || current.script || !current.prompt.trim()) {
    throw new Error("Path repair applies only to a user routine with a prompt and no script.");
  }
  if (current.updatedAt !== input.expectedUpdatedAt) {
    throw new Error("The routine changed. Review the current definition before repairing it.");
  }
  const { oldPath, newPath, summary } = input;
  if (!validPathLiteral(oldPath) || !validPathLiteral(newPath) || basename(oldPath) !== basename(newPath)) {
    throw new Error("Use absolute paths with the same file name and no shell or prompt delimiters.");
  }
  const offset = literalOffset(current.prompt, oldPath);
  verifyFailure(execution, current, oldPath);
  await verifyMissing(readablePath(oldPath));
  const replacement = readablePath(newPath);
  if (!(await stat(replacement)).isFile()) throw new Error("The replacement must be a regular file.");
  await access(replacement, constants.R_OK);
  const prompt = current.prompt.slice(0, offset) + newPath + current.prompt.slice(offset + oldPath.length);
  const repair = { at, summary, oldPath, newPath, offset, repairedHash: sha256Hex(prompt) };
  return { ...current, prompt, updatedAt: at, pathRepairs: [...(current.pathRepairs ?? []), repair] };
}

export function undoRoutinePathRepair(current: RoutineJobRecord, at: string): RoutineJobRecord {
  const repairs = current.pathRepairs ?? [];
  const repair = repairs.at(-1);
  if (repair === undefined) throw new Error("There is no recorded path repair to undo.");
  if (sha256Hex(current.prompt) !== repair.repairedHash) {
    throw new Error("The prompt changed since the repair. Review the current prompt before restoring the path.");
  }
  const { offset, oldPath, newPath } = repair;
  const prompt = current.prompt.slice(0, offset) + oldPath + current.prompt.slice(offset + newPath.length);
  return { ...current, prompt, updatedAt: at, pathRepairs: repairs.slice(0, -1) };
}
