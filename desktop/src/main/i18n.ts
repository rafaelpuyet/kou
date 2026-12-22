import type { LanguagePref, McpAccess } from "../shared/types";

export type MainLanguage = "en" | "es";

export function resolveMainLanguage(pref: LanguagePref, systemLocale: string): MainLanguage {
  if (pref === "en" || pref === "es") return pref;
  return systemLocale.toLowerCase().startsWith("es") ? "es" : "en";
}

interface MainMessages {
  trayOpen: string;
  trayServer: string;
  trayQuit: string;
  trayActionNeeded: string;
  trayWorking: string;
  trayUnread: (count: number) => string;
  overlayControlling: string;
  mcpConfirmTitle: string;
  mcpConfirm: string;
  mcpCancel: string;
  mcpYes: string;
  mcpNo: string;
  mcpReadOnly: (value: string) => string;
  mcpToolApproval: (value: string) => string;
  mcpNoExceptions: string;
  mcpExceptions: string;
  mcpAsk: string;
  mcpDeny: string;
  mcpAddServer: (name: string) => string;
  mcpAddUrlDetail: (target: string, access: string) => string;
  mcpAddCommandDetail: (target: string, access: string) => string;
  mcpRemoveServer: (name: string) => string;
  mcpRemoveDetail: string;
  mcpChangeAccess: (name: string) => string;
  mcpChangeAccessDetail: (access: string) => string;
  errorProviderUnavailable: string;
  errorHostDisabled: string;
  errorHostManagedOutside: string;
  errorStartupFailed: string;
  errorLocalDataUnavailable: string;
  errorLocalAdminToken: string;
  errorLocalUnreachable: string;
  errorDeviceIdRequired: string;
  errorInvalidInstancePayload: string;
  errorInstanceNotFound: string;
  errorCannotUnlinkLocal: string;
  errorScreenCaptureUnavailable: string;
  errorCaptureUnavailable: string;
  errorRevokeFailed: (status: number) => string;
}

const messages: Record<MainLanguage, MainMessages> = {
  en: {
    trayOpen: "Open Kou",
    trayServer: "Server",
    trayQuit: "Quit",
    trayActionNeeded: "Action needed",
    trayWorking: "Working…",
    trayUnread: (count) => `${count} unread notification${count === 1 ? "" : "s"}`,
    overlayControlling: "Kou is controlling this computer",
    mcpConfirmTitle: "Confirm MCP server",
    mcpConfirm: "Confirm",
    mcpCancel: "Cancel",
    mcpYes: "yes",
    mcpNo: "no",
    mcpReadOnly: (value) => `Read-only: ${value}`,
    mcpToolApproval: (value) => `Tool approval: ${value}`,
    mcpNoExceptions: "No tool exceptions.",
    mcpExceptions: "Tool exceptions:",
    mcpAsk: "ask",
    mcpDeny: "deny",
    mcpAddServer: (name) => `Add MCP server ${name}?`,
    mcpAddUrlDetail: (target, access) =>
      `${target}\n\nKou will connect to this address. Only add servers you trust.\n\n${access}`,
    mcpAddCommandDetail: (target, access) =>
      `This command runs on this computer with your permissions. Continue only if you trust its source.\n\n${target}\n\n${access}`,
    mcpRemoveServer: (name) => `Remove MCP server ${name}?`,
    mcpRemoveDetail: "Kou will stop connecting to this server and reconnect the remaining servers.",
    mcpChangeAccess: (name) => `Change access for MCP server ${name}?`,
    mcpChangeAccessDetail: (access) =>
      `${access}\n\nKou will apply these rules without restarting the server.`,
    errorProviderUnavailable: "The selected provider is not available.",
    errorHostDisabled: "The local server is turned off.",
    errorHostManagedOutside: "The local server is managed outside Kou.",
    errorStartupFailed: "The local server could not be started.",
    errorLocalDataUnavailable: "The local server data folder is not available.",
    errorLocalAdminToken: "The local server admin token is not available.",
    errorLocalUnreachable: "Could not reach the local server.",
    errorDeviceIdRequired: "A device id is required.",
    errorInvalidInstancePayload: "The profile information is not valid.",
    errorInstanceNotFound: "The profile could not be found.",
    errorCannotUnlinkLocal: "The local profile cannot be unlinked.",
    errorScreenCaptureUnavailable: "Screen capture is unavailable.",
    errorCaptureUnavailable: "Capture is unavailable.",
    errorRevokeFailed: (status) => `Could not revoke the device (HTTP ${status}).`,
  },
  es: {
    trayOpen: "Abrir Kou",
    trayServer: "Servidor",
    trayQuit: "Salir",
    trayActionNeeded: "Requiere tu atención",
    trayWorking: "Trabajando…",
    trayUnread: (count) => `${count} notificaci${count === 1 ? "ón" : "ones"} sin leer`,
    overlayControlling: "Kou está controlando este equipo",
    mcpConfirmTitle: "Confirmar servidor MCP",
    mcpConfirm: "Confirmar",
    mcpCancel: "Cancelar",
    mcpYes: "sí",
    mcpNo: "no",
    mcpReadOnly: (value) => `Solo lectura: ${value}`,
    mcpToolApproval: (value) => `Aprobación de herramientas: ${value}`,
    mcpNoExceptions: "Sin excepciones de herramientas.",
    mcpExceptions: "Excepciones de herramientas:",
    mcpAsk: "preguntar",
    mcpDeny: "denegar",
    mcpAddServer: (name) => `¿Añadir el servidor MCP ${name}?`,
    mcpAddUrlDetail: (target, access) =>
      `${target}\n\nKou se conectará a esta dirección. Añade solo servidores de confianza.\n\n${access}`,
    mcpAddCommandDetail: (target, access) =>
      `Este comando se ejecutará en este equipo con tus permisos. Continúa solo si confías en su origen.\n\n${target}\n\n${access}`,
    mcpRemoveServer: (name) => `¿Eliminar el servidor MCP ${name}?`,
    mcpRemoveDetail:
      "Kou dejará de conectarse a este servidor. Los demás servidores se volverán a conectar.",
    mcpChangeAccess: (name) => `¿Cambiar el acceso del servidor MCP ${name}?`,
    mcpChangeAccessDetail: (access) =>
      `${access}\n\nKou aplicará estas reglas sin reiniciar el servidor.`,
    errorProviderUnavailable: "El proveedor seleccionado no está disponible.",
    errorHostDisabled: "El servidor local está desactivado.",
    errorHostManagedOutside: "El servidor local se gestiona fuera de Kou.",
    errorStartupFailed: "No se pudo iniciar el servidor local.",
    errorLocalDataUnavailable: "La carpeta de datos del servidor local no está disponible.",
    errorLocalAdminToken: "No está disponible el token de administración del servidor local.",
    errorLocalUnreachable: "No se pudo conectar con el servidor local.",
    errorDeviceIdRequired: "Falta el identificador del dispositivo.",
    errorInvalidInstancePayload: "La información del perfil no es válida.",
    errorInstanceNotFound: "No se encontró el perfil.",
    errorCannotUnlinkLocal: "No se puede desvincular el perfil local.",
    errorScreenCaptureUnavailable: "La captura de pantalla no está disponible.",
    errorCaptureUnavailable: "La captura no está disponible.",
    errorRevokeFailed: (status) => `No se pudo revocar el dispositivo (HTTP ${status}).`,
  },
};

/** Translates the known IPC errors produced by the desktop main process. */
export function localizeMainError(language: MainLanguage, error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const m = mainMessages(language);
  if (raw === "Local provider unavailable") return new Error(m.errorProviderUnavailable);
  if (raw === "Local server is disabled") return new Error(m.errorHostDisabled);
  if (raw === "Local server is managed outside Kou") return new Error(m.errorHostManagedOutside);
  if (raw === "Provider startup failed") return new Error(m.errorStartupFailed);
  if (raw === "Local server data folder is not available.") return new Error(m.errorLocalDataUnavailable);
  if (raw === "Local server admin token is not available.") return new Error(m.errorLocalAdminToken);
  if (raw === "Could not reach the local server.") return new Error(m.errorLocalUnreachable);
  if (raw === "A device id is required.") return new Error(m.errorDeviceIdRequired);
  if (raw === "Invalid instance payload") return new Error(m.errorInvalidInstancePayload);
  if (raw.startsWith("Unknown instance:")) return new Error(m.errorInstanceNotFound);
  if (raw === "Cannot unlink the local profile") return new Error(m.errorCannotUnlinkLocal);
  if (raw === "Screen capture is unavailable") return new Error(m.errorScreenCaptureUnavailable);
  if (raw === "Capture is unavailable") return new Error(m.errorCaptureUnavailable);
  const revoke = /^Could not revoke the device \(HTTP (\d+)\)\.$/.exec(raw);
  if (revoke) return new Error(m.errorRevokeFailed(Number(revoke[1])));
  return error instanceof Error ? error : new Error(raw);
}

export function localizeMainErrorFor(
  languagePreference: Parameters<typeof resolveMainLanguage>[0],
  systemLocale: string,
  error: unknown,
): Error {
  return localizeMainError(resolveMainLanguage(languagePreference, systemLocale), error);
}

export function mainMessages(language: MainLanguage): MainMessages {
  return language === "es" ? messages.es : messages.en;
}

export function mcpAccessDetail(access: McpAccess, language: MainLanguage): string {
  const m = mainMessages(language);
  const yes = access.readOnly ? m.mcpYes : m.mcpNo;
  const ask = access.ask ? m.mcpYes : m.mcpNo;
  const head = `${m.mcpReadOnly(yes)}\n${m.mcpToolApproval(ask)}`;
  const entries = Object.entries(access.tools).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return `${head}\n${m.mcpNoExceptions}`;
  const lines = entries.map(
    ([tool, value]) => `- ${tool}: ${value === "ask" ? m.mcpAsk : m.mcpDeny}`,
  );
  return `${head}\n${m.mcpExceptions}\n${lines.join("\n")}`;
}
