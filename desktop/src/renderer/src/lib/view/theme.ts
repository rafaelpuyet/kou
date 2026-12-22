
import { WIDGET_CSP } from "../../../../shared/widget-csp";

export type ViewTheme = "light" | "dark";

export const VIEW_MAX_HEIGHT = 2400;
export const MAX_VIEW_PROMPT_CHARS = 4000;
export const VIEW_CSP = WIDGET_CSP;

export const VIEW_THEME_TOKENS: Record<ViewTheme, Record<string, string>> = {
  light: {
    "--kou-bg": "#faf9f6",
    "--kou-surface": "#ffffff",
    "--kou-surface-2": "#f6f6f6",
    "--kou-surface-raised": "#fcfcfc",
    "--kou-text": "#1e1e1d",
    "--kou-muted": "#474747",
    "--kou-border": "rgba(0, 0, 0, 0.102)",
    "--kou-border-strong": "rgba(0, 0, 0, 0.149)",
    "--kou-accent": "#8a4627",
    "--kou-accent-ink": "#fff4e7",
    "--kou-danger": "#b4453f",
    "--kou-radius-sm": "6px",
    "--kou-radius": "10px",
    "--kou-radius-lg": "14px",
    "--kou-shadow": "0 1px 2px rgba(0, 0, 0, 0.05), 0 4px 14px rgba(0, 0, 0, 0.08)",
    "--kou-font": '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
    "--kou-font-mono": 'ui-monospace, "Cascadia Mono", Consolas, monospace',
  },
  dark: {
    "--kou-bg": "#141414",
    "--kou-surface": "#292929",
    "--kou-surface-2": "#242424",
    "--kou-surface-raised": "#303030",
    "--kou-text": "#f6f6f6",
    "--kou-muted": "#cdcdcd",
    "--kou-border": "rgba(255, 255, 255, 0.078)",
    "--kou-border-strong": "rgba(255, 255, 255, 0.149)",
    "--kou-accent": "#f0b990",
    "--kou-accent-ink": "#090909",
    "--kou-danger": "#e4a0a0",
    "--kou-radius-sm": "6px",
    "--kou-radius": "10px",
    "--kou-radius-lg": "14px",
    "--kou-shadow": "0 1px 2px rgba(0, 0, 0, 0.3), 0 4px 16px rgba(0, 0, 0, 0.35)",
    "--kou-font": '"Inter", "Segoe UI", system-ui, -apple-system, sans-serif',
    "--kou-font-mono": 'ui-monospace, "Cascadia Mono", Consolas, monospace',
  },
};

export const VIEW_BASE_CSS = `
*, *::before, *::after { box-sizing: border-box; }
html, body { margin: 0; padding: 0; max-width: 100%; overflow-x: hidden; background: transparent; }
body { color: var(--kou-text); font-family: var(--kou-font); font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; }
p { margin: 0 0 8px; }
h1, h2, h3, h4, h5, h6 { margin: 14px 0 6px; font-weight: 600; line-height: 1.3; }
h1 { font-size: 20px; }
h2 { font-size: 17px; }
h3, h4, h5, h6 { font-size: 15px; }
ul, ol { margin: 6px 0 10px; padding-left: 20px; }
li { margin: 2px 0; }
a { color: var(--kou-accent); text-underline-offset: 2px; }
img { max-width: 100%; height: auto; border-radius: 8px; }
svg { max-width: 100%; height: auto; }
blockquote { margin: 8px 0; padding-left: 10px; border-left: 2px solid var(--kou-border-strong); color: var(--kou-muted); }
table { width: 100%; max-width: 100%; margin: 8px 0; border-collapse: collapse; table-layout: fixed; }
th, td { padding: 7px 9px; border-bottom: 1px solid var(--kou-border); text-align: left; vertical-align: top; word-break: break-word; overflow-wrap: anywhere; }
th { font-weight: 600; color: var(--kou-muted); font-size: 12.5px; }
pre, code { font-family: var(--kou-font-mono); font-size: 12.5px; }
code { background: var(--kou-surface-2); padding: 1px 4px; border-radius: 4px; }
pre { margin: 8px 0; padding: 10px; border-radius: var(--kou-radius); background: var(--kou-surface-2); overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
pre code { background: transparent; padding: 0; }
button, input, select, textarea { font: inherit; color: var(--kou-text); }
button { color: var(--kou-accent-ink); background: var(--kou-accent); border: 1px solid transparent; border-radius: var(--kou-radius); padding: 8px 14px; font-weight: 500; cursor: pointer; transition: opacity 120ms ease; }
button:hover:not(:disabled) { opacity: 0.92; }
button:disabled { opacity: 0.55; cursor: default; }
button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, summary:focus-visible, a:focus-visible { outline: 2px solid var(--kou-accent); outline-offset: 2px; }
input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea { width: 100%; max-width: 100%; padding: 8px 10px; border: 1px solid var(--kou-border-strong); border-radius: var(--kou-radius-sm); background: var(--kou-surface); color: var(--kou-text); }
textarea { min-height: 76px; resize: vertical; }
input[type="checkbox"], input[type="radio"] { accent-color: var(--kou-accent); width: 15px; height: 15px; vertical-align: -2px; }
input[type="range"] { accent-color: var(--kou-accent); }
label { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; }
fieldset { border: 1px solid var(--kou-border); border-radius: var(--kou-radius); padding: 10px 12px; margin: 8px 0; }
legend { padding: 0 4px; font-weight: 600; }
details { border: 1px solid var(--kou-border); border-radius: var(--kou-radius); padding: 8px 12px; margin: 8px 0; background: var(--kou-surface); }
summary { cursor: pointer; font-weight: 600; }
details[open] > summary { margin-bottom: 8px; }
.view-svg { display: flex; justify-content: center; align-items: flex-start; width: 100%; }
.view-svg > svg { display: block; max-width: 100%; height: auto; }
`;

export function viewThemeCss(theme: ViewTheme): string {
  const tokens = VIEW_THEME_TOKENS[theme];
  const declarations = Object.entries(tokens)
    .map(([name, value]) => `${name}: ${value};`)
    .join(" ");
  return `:root { color-scheme: ${theme}; ${declarations} }`;
}
