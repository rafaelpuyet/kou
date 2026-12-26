import { integrationsEn, integrationsEs } from "./integrations";
import { mcpEn, mcpEs } from "./mcp";

export const inventoryEn = {
  ...integrationsEn,
  ...mcpEn,
  "inventory.title": "Integrations",
  "inventory.refresh": "Refresh integrations",
  "inventory.connected": "Connected",
  "inventory.offline": "Offline",
  "inventory.empty": "No integrations yet",
  "inventory.unavailable": "Update Kou on the computer running the server to see the integrations.",
  "inventory.error": "Could not load the integrations.",
  "inventory.search": "Find an integration or tool",
  "inventory.noMatches": "No integrations or tools match.",
};

export const inventoryEs: typeof inventoryEn = {
  ...integrationsEs,
  ...mcpEs,
  "inventory.title": "Integraciones",
  "inventory.refresh": "Actualizar integraciones",
  "inventory.connected": "Conectada",
  "inventory.offline": "Sin conexión",
  "inventory.empty": "Todavía no hay integraciones",
  "inventory.unavailable": "Actualiza Kou en el equipo que ejecuta el servidor para ver las integraciones.",
  "inventory.error": "No se pudieron cargar las integraciones.",
  "inventory.search": "Buscar integración o herramienta",
  "inventory.noMatches": "No hay integraciones ni herramientas que coincidan.",
};
