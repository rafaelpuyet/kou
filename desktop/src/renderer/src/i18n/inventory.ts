import { integrationsEn, integrationsEs } from "./integrations";
import { mcpEn, mcpEs } from "./mcp";

export const inventoryEn = {
  ...integrationsEn,
  ...mcpEn,
  "inventory.title": "MCP servers",
  "inventory.refresh": "Refresh MCP servers",
  "inventory.connected": "Connected",
  "inventory.offline": "Offline",
  "inventory.empty": "No MCP servers configured",
  "inventory.unavailable": "Update Kou on the computer running the server to see MCP servers.",
  "inventory.error": "Could not load MCP servers.",
  "inventory.search": "Find a server or tool",
  "inventory.noMatches": "No servers or tools match.",
};

export const inventoryEs: typeof inventoryEn = {
  ...integrationsEs,
  ...mcpEs,
  "inventory.title": "Servidores MCP",
  "inventory.refresh": "Actualizar servidores MCP",
  "inventory.connected": "Conectado",
  "inventory.offline": "Sin conexión",
  "inventory.empty": "No hay servidores MCP configurados",
  "inventory.unavailable": "Actualiza Kou en el equipo que ejecuta el servidor para ver los servidores MCP.",
  "inventory.error": "No se pudieron cargar los servidores MCP.",
  "inventory.search": "Buscar servidor o herramienta",
  "inventory.noMatches": "No hay servidores ni herramientas que coincidan.",
};
