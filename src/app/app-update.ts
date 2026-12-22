import type { UpdateStatus } from "@kou/protocol";
import { createDesktopBridgeUpdate } from "../update/desktop-bridge.js";
import { createServerInstall } from "../update/server-install.js";
import { createUpdateService, resolveUpdateFeedUrl } from "../update/service.js";

interface UpdateWiringDeps {
  dataDir: string;
  isGatewayBusy: () => boolean;
  getGracefulExit: () => ((code: number) => void) | undefined;
}

export function createUpdateWiring({
  dataDir,
  isGatewayBusy,
  getGracefulExit,
}: UpdateWiringDeps): {
  status(force?: boolean): Promise<UpdateStatus> | UpdateStatus;
  apply(): Promise<UpdateStatus> | UpdateStatus;
} {
  // The update applier needs the gateway (to wait for active turns) and the graceful stop
  // (defined below); both are reached through these refs so the service can be built now.
  const feedUrl = resolveUpdateFeedUrl();
  return process.env["KOU_DESKTOP_HOST"] === "1"
    ? createDesktopBridgeUpdate(dataDir, isGatewayBusy)
    : (() => {
        const install = createServerInstall({
          dataDir,
          feedUrl,
          waitForIdle: async () => {
            while (isGatewayBusy()) await new Promise((resume) => setTimeout(resume, 500));
          },
          exit: (code) => {
            const gracefulExit = getGracefulExit();
            if (gracefulExit !== undefined) gracefulExit(code);
            else process.exit(code);
          },
        });
        return createUpdateService({
          feedUrl,
          canApply: (manifest) => install.canApply(manifest),
          ...(install.layout !== null
            ? { apply: (manifest, report) => install.apply(manifest, report) }
            : {}),
        });
      })();
}

export type UpdateWiring = ReturnType<typeof createUpdateWiring>;
