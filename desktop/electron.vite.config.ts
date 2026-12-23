import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";

const entry = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const prodCsp = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' data: blob:",
  "connect-src 'self' blob: http: https: ws: wss:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: about: kou-widget:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

const devCsp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' data:",
  "img-src 'self' data: blob: https: http:",
  "media-src 'self' data: blob:",
  "connect-src 'self' blob: http: https: ws: wss:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: about: kou-widget:",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

const cspPlugin = {
  name: "kou-csp",
  transformIndexHtml(html: string, context: { server?: unknown }) {
    return html.replace("__KOU_CSP__", context.server ? devCsp : prodCsp);
  },
};

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: { index: entry("./src/main/index.ts"), runtime: entry("./src/main/runtime.ts") },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: entry("./src/preload/index.ts") },
        output: {
          format: "cjs",
          entryFileNames: "index.cjs",
        },
      },
    },
  },
  renderer: {
    root: entry("./src/renderer"),
    publicDir: entry("./resources"),
    plugins: [react(), cspPlugin],
    build: {
      rollupOptions: {
        input: {
          index: entry("./src/renderer/index.html"),
          cover: entry("./src/renderer/cover.html"),
        },
      },
    },
  },
});
