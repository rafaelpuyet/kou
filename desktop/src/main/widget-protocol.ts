import { protocol } from "electron";
import { WIDGET_CSP } from "../shared/widget-csp";

export const WIDGET_SCHEME = "kou-widget";

const WIDGET_ID = /^[a-z0-9-]{1,80}$/;
const MAX_DOCUMENT_CHARS = 400_000;
const documents = new Map<string, string>();

/** Registers the widget scheme before app ready so each widget gets its own origin and CSP. */
export function registerWidgetScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: WIDGET_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false },
    },
  ]);
}

export function registerWidgetDocument(id: string, html: string): boolean {
  if (!WIDGET_ID.test(id) || typeof html !== "string" || html.length > MAX_DOCUMENT_CHARS) return false;
  documents.set(id, html);
  return true;
}

export function releaseWidgetDocument(id: string): void {
  documents.delete(id);
}

export function widgetDocumentCount(): number {
  return documents.size;
}

/** Serves registered widget documents with their own strict CSP, never touching the parent renderer. */
export function handleWidgetProtocol(): void {
  protocol.handle(WIDGET_SCHEME, (request) => {
    try {
      const url = new URL(request.url);
      const id = url.hostname;
      const html = url.pathname === "/index.html" ? documents.get(id) : undefined;
      if (html === undefined) return new Response("Not found", { status: 404 });
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": WIDGET_CSP,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return new Response("Bad request", { status: 400 });
    }
  });
}
