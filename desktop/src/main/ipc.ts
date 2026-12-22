import { McpManager } from "./mcp";
import { registerAppHandlers } from "./ipc/ipc-app";
import { registerHostHandlers } from "./ipc/ipc-host";
import { registerMediaHandlers } from "./ipc/ipc-media";
import { createIpcContext } from "./ipc/ipc-support";
import type { IpcDeps } from "./ipc/ipc-types";

export type { CaptureIpc, DictationIpc, IpcDeps } from "./ipc/ipc-types";
export { revokeLocalDevice } from "./ipc/ipc-host";
export { removeIpcHandlers } from "./ipc/ipc-support";

export function registerIpc(deps: IpcDeps): void {
  const mcp = new McpManager(() => deps.host.mcpDataDir());
  const ctx = createIpcContext(deps, mcp);
  registerAppHandlers(ctx);
  registerHostHandlers(ctx);
  registerMediaHandlers(ctx);
}
