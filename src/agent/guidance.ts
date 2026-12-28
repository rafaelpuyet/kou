import { homedir, release, tmpdir } from "node:os";

export const RUNTIME_ENVIRONMENT_HEADING = "# kou runtime environment";
export const RUNTIME_ENVIRONMENT_END = "<!-- End kou runtime environment -->";

/** Execution-environment block for a local terminal backend (tools run on this host). */
export function buildRuntimeEnvironment(
  scratchDir?: string,
  opts?: { dataDir?: string; skillsDirs?: readonly string[] },
): string {
  const platform = process.platform;
  const host =
    platform === "win32"
      ? `Windows (${release()})`
      : platform === "darwin"
        ? `macOS (${release()})`
        : `Linux (${release()})`;
  const lines = [
    `Host: ${host}`,
    `User home directory: ${homedir()}`,
    `Current working directory (code root): ${process.cwd()}`,
    `Timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone} (routine schedules and \`date\` use it)`,
  ];
  if (opts?.dataDir !== undefined && opts.dataDir !== "") {
    lines.push(`State root (this profile's data: sessions, routine, scratch): ${opts.dataDir}`);
  }
  if (opts?.skillsDirs !== undefined && opts.skillsDirs.length > 0) {
    lines.push(`Skills directories (first is writable; later ones are shared fallbacks): ${opts.skillsDirs.join(", ")}`);
  }
  lines.push(
    `Scratch directory: ${scratchDir ?? tmpdir()} (write temporary files and probes there, never under the system temp dir)`,
  );
  return lines.join("\n");
}

export function renderMemoryBlock(title: string, content: string, used: number, limit: number): string {
  if (content.trim() === "") return "";
  const sep = "═".repeat(46);
  const pct = limit > 0 ? Math.min(100, Math.floor((used / limit) * 100)) : 0;
  return `${sep}\n${title} [${pct}% - ${used.toLocaleString("en-US")}/${limit.toLocaleString("en-US")} chars]\n${sep}\n${content}`;
}

export const MEMORY_BLOCK_TITLE = "MEMORY (your personal notes)";
export const USER_BLOCK_TITLE = "USER PROFILE (who the user is)";
