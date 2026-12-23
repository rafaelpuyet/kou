import { app, Notification, powerSaveBlocker, shell } from "electron";
import type { AddInstanceInput, NotifyRequest, Prefs } from "../../shared/types";
import { localizeMainErrorFor } from "../i18n";
import { registerWidgetDocument, releaseWidgetDocument } from "../widget-protocol";
import { handle, sanitizePrefsPatch } from "./ipc-support";
import type { IpcContext } from "./ipc-types";

export function registerAppHandlers(ctx: IpcContext): void {
  const { deps } = ctx;
  const { prefs, instances, getWindow, broadcast } = deps;
  const { trusted } = ctx;
  const localize = (error: unknown) =>
    localizeMainErrorFor(prefs.get().language, app.getLocale(), error);

  handle("app:info", () => ({
    version: deps.updater.currentVersion(),
    platform: process.platform,
    isPackaged: app.isPackaged,
    locale: app.getLocale(),
  }));

  handle("update:status", () => deps.updater.status());
  handle("update:check", trusted(() => deps.updater.status(true)));
  handle("update:apply", trusted(() => deps.updater.apply()));

  handle("app:openExternal", async (_event, raw: unknown) => {
    const url = typeof raw === "string" ? raw.trim() : "";
    if (!/^https?:\/\//i.test(url)) return;
    await shell.openExternal(url);
  });

  handle(
    "widget:register",
    trusted((_event, id: unknown, html: unknown) => {
      if (typeof id !== "string" || typeof html !== "string" || !registerWidgetDocument(id, html)) {
        throw new Error("Invalid widget document");
      }
    }),
  );
  handle(
    "widget:release",
    trusted((_event, id: unknown) => {
      if (typeof id === "string") releaseWidgetDocument(id);
    }),
  );

  handle("prefs:get", () => prefs.get());

  handle("prefs:set", trusted((_event, patch: unknown) => {
    const next = prefs.set(sanitizePrefsPatch((patch ?? {}) as Partial<Prefs>));
    deps.onPrefsChanged(next);
    const final = prefs.get();
    broadcast({ type: "prefs", prefs: final });
    return final;
  }));

  handle("window:minimize", () => getWindow()?.minimize());
  handle("window:toggleMaximize", () => {
    const win = getWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  handle("window:close", () => getWindow()?.close());
  handle("window:isMaximized", () => getWindow()?.isMaximized() ?? false);

  handle("instances:list", () => instances.list());
  handle("instances:add", (_event, input: AddInstanceInput) => {
    try {
      if (!input || typeof input.baseUrl !== "string" || typeof input.token !== "string") {
        throw new Error("Invalid instance payload");
      }
      return instances.add({
        name: typeof input.name === "string" ? input.name : "Kou",
        baseUrl: input.baseUrl,
        mode: input.mode === "local" ? "local" : "remote",
        token: input.token,
      });
    } catch (error) {
      throw localize(error);
    }
  });
  handle("instances:update", (_event, id: string, patch: { name?: string; baseUrl?: string }) => {
    try {
      return instances.update(id, patch ?? {});
    } catch (error) {
      throw localize(error);
    }
  });
  handle(
    "instances:remove",
    trusted((_event, id: string) => {
      try {
        instances.remove(id);
      } catch (error) {
        throw localize(error);
      }
    }),
  );
  handle("instances:setActive", trusted((_event, id: string | null) => instances.setActive(id)));
  handle("instances:reorder", (_event, ids: unknown) => {
    if (Array.isArray(ids)) instances.reorder(ids.filter((id) => typeof id === "string"));
  });
  handle("instances:token", (_event, id: string) => instances.getToken(id));
  /** Toasts still in the action center, so reading the chat anywhere withdraws them. */
  const live = new Set<{ notification: Notification; instanceId?: string; sessionId?: string }>();
  handle("notifications:show", (_event, request: NotifyRequest): boolean => {
    if (!prefs.get().notifications) return false;
    const win = getWindow();
    if (win?.isVisible() && win.isFocused()) return false;
    if (!Notification.isSupported()) return false;
    const title = typeof request?.title === "string" ? request.title : "Kou";
    const body = typeof request?.body === "string" ? request.body : "";
    // The renderer plays its own short chime when the notification is shown; keeping the OS
    // toast silent avoids layering the system sound on top of it.
    const notification = new Notification({ title, body, silent: true });
    notification.on("click", () => {
      deps.showWindow();
      if (request?.instanceId && request.sessionId) {
        broadcast({ type: "open-session", instanceId: request.instanceId, sessionId: request.sessionId });
      } else if (request?.instanceId) {
        broadcast({ type: "open-instance", instanceId: request.instanceId });
      }
    });
    const shown = { notification, instanceId: request?.instanceId, sessionId: request?.sessionId };
    live.add(shown);
    notification.on("close", () => live.delete(shown));
    notification.show();
    return true;
  });
  handle("notifications:clear", (_event, instanceId: unknown, sessionId: unknown) => {
    for (const shown of live) {
      if (shown.instanceId !== instanceId || shown.sessionId !== sessionId) continue;
      live.delete(shown);
      shown.notification.close();
    }
  });
  handle("tray:setState", (event, working: unknown, unread: unknown, attention: unknown) => {
    if (event.sender !== getWindow()?.webContents) return;
    const count = (value: unknown) =>
      typeof value === "number" && Number.isSafeInteger(value) ? Math.max(0, value) : 0;
    deps.setTrayState(working === true, count(unread), count(attention));
  });
  handle("computer:setActive", (_event, active: unknown) => {
    deps.setComputerActive(active === true);
  });
  handle("power:start", trusted(() => powerSaveBlocker.start("prevent-app-suspension")));
  handle("power:stop", (_event, id: number) => {
    if (typeof id === "number" && powerSaveBlocker.isStarted(id)) powerSaveBlocker.stop(id);
  });
}
