const BLOCKED_EXTRA_KEYS = new Set(["KOU_VAULT_KEY", "KOU_BROWSER_CDP"]);

/** Env handed to child processes: a minimal allowlist so inherited secrets never reach
 * the child. `KOU_VAULT_KEY` must never be added (it decrypts the vault), and
 * `KOU_BROWSER_CDP` is withheld too. Extras come from `KOU_EXEC_ENV`. */
export function childEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const base =
    process.platform === "win32"
      ? [
          "PATH", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USER", "SHELL", "LANG", "LC_ALL", "TERM",
          "TMPDIR", "TEMP", "TMP", "DATA_DIR", "TZ", "NODE_ENV",
          "SystemRoot", "SystemDrive", "PATHEXT", "ComSpec", "APPDATA", "LOCALAPPDATA",
          "ProgramData", "ProgramFiles", "windir", "NUMBER_OF_PROCESSORS", "OS",
        ]
      : ["PATH", "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "DATA_DIR", "TZ", "NODE_ENV"];
  const names = new Set(base);
  for (const name of (process.env["KOU_EXEC_ENV"] ?? "").split(",")) {
    const n = name.trim();
    if (n !== "") names.add(n);
  }
  const out: Record<string, string> = {};
  for (const name of names) {
    // Not even an explicit KOU_EXEC_ENV opt-in may expose the vault key.
    if (name === "KOU_VAULT_KEY") continue;
    const v = process.env[name];
    if (v !== undefined) out[name] = v;
  }
  // KOU_EXEC_ENV could name them, so strip them before extras are merged.
  delete out["KOU_VAULT_KEY"];
  delete out["KOU_BROWSER_CDP"];
  for (const [k, v] of Object.entries(extra)) {
    if (BLOCKED_EXTRA_KEYS.has(k)) continue;
    if (v !== undefined) out[k] = v;
  }
  return out;
}
