import { viewBridgeScript } from "./bridge";
import { VIEW_BASE_CSS, VIEW_CSP, viewThemeCss, type ViewTheme } from "./theme";

export interface BuildViewOptions {
  code: string;
  format: string;
  theme: ViewTheme;
}

/** Builds the sandboxed widget document served by the kou-widget protocol with its own CSP. */
export function buildViewDocument(options: BuildViewOptions): string {
  const isSvg = options.format === "svg";
  const content = isSvg ? `<div class="view-svg">${options.code}</div>` : options.code;
  return `<!doctype html>
<html data-theme="${options.theme}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${VIEW_CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style id="kou-view-theme">${viewThemeCss(options.theme)}</style>
<style>${VIEW_BASE_CSS}</style>
<script>${viewBridgeScript()}</script>
</head>
<body>
${content}
</body>
</html>`;
}
