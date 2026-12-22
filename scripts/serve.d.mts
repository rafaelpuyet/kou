export const RESTART_CODE: number;
export function resolveEntry(appRoot: string, env?: NodeJS.ProcessEnv): string;
export function rollbackPending(dataDir: string, interruptedOnly?: boolean): boolean;
export function runSupervisor(env?: NodeJS.ProcessEnv): void;
