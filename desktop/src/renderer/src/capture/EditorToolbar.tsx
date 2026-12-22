import type { SVGProps } from "react";
import type { MessageKey } from "../i18n";
import { useI18n } from "../i18n";
import { Icon } from "../components/Icon";
import type { CaptureTool } from "./shapes";

interface EditorToolbarProps {
  tool: CaptureTool;
  color: string;
  thickness: number;
  opacity: number;
  canUndo: boolean;
  canRedo: boolean;
  hasShapes: boolean;
  disabled?: boolean;
  onTool: (tool: CaptureTool) => void;
  onColor: (color: string) => void;
  onThickness: (value: number) => void;
  onOpacity: (value: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onClear: () => void;
}

const TOOLS: { id: CaptureTool; key: MessageKey }[] = [
  { id: "pen", key: "capture.tool.pen" },
  { id: "highlighter", key: "capture.tool.highlighter" },
  { id: "line", key: "capture.tool.line" },
  { id: "arrow", key: "capture.tool.arrow" },
  { id: "rect", key: "capture.tool.rect" },
  { id: "ellipse", key: "capture.tool.ellipse" },
  { id: "text", key: "capture.tool.text" },
  { id: "eraser", key: "capture.tool.eraser" },
];

const iconProps: SVGProps<SVGSVGElement> = {
  width: 20,
  height: 20,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
};

function ToolIcon({ tool }: { tool: CaptureTool }) {
  if (tool === "pen") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <path d="M4 20l4.5-1 10-10-3.5-3.5-10 10z" />
        <path d="M13.5 7l3.5 3.5" />
      </svg>
    );
  }
  if (tool === "highlighter") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <path d="M5 19h14" />
        <path d="M9 15l7.5-9.5 2.5 2L11.5 17z" />
        <path d="M9 15l2.5 2" />
      </svg>
    );
  }
  if (tool === "line") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <path d="M5 19L19 5" />
      </svg>
    );
  }
  if (tool === "arrow") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <path d="M5 19L19 5" />
        <path d="M11 5h8v8" />
      </svg>
    );
  }
  if (tool === "rect") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <rect x="4" y="6" width="16" height="12" rx="1.5" />
      </svg>
    );
  }
  if (tool === "ellipse") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <ellipse cx="12" cy="12" rx="8" ry="6" />
      </svg>
    );
  }
  if (tool === "text") {
    return (
      <svg {...iconProps} aria-hidden="true">
        <path d="M5 6h14" />
        <path d="M12 6v13" />
        <path d="M9 19h6" />
      </svg>
    );
  }
  return (
    <svg {...iconProps} aria-hidden="true">
      <path d="M4 16l9-10 6 5-8 9H7z" />
      <path d="M11 20h9" />
    </svg>
  );
}

export function EditorToolbar({
  tool,
  color,
  thickness,
  opacity,
  canUndo,
  canRedo,
  hasShapes,
  disabled = false,
  onTool,
  onColor,
  onThickness,
  onOpacity,
  onUndo,
  onRedo,
  onClear,
}: EditorToolbarProps) {
  const { t } = useI18n();
  return (
    <div className="capture-toolbar" role="toolbar" aria-label={t("capture.tools")}>
      <div className="capture-tool-group capture-tools">
        {TOOLS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`capture-tool-btn${tool === item.id ? " is-active" : ""}`}
            aria-label={t(item.key)}
            title={t(item.key)}
            aria-pressed={tool === item.id}
            disabled={disabled}
            onClick={() => onTool(item.id)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
              event.preventDefault();
              const index = TOOLS.indexOf(item);
              const next = (index + (event.key === "ArrowRight" ? 1 : -1) + TOOLS.length) % TOOLS.length;
              const button = event.currentTarget.parentElement?.querySelectorAll("button")[next];
              button?.focus();
              button?.click();
            }}
          >
            <ToolIcon tool={item.id} />
          </button>
        ))}
      </div>
      <div className="capture-tool-group">
        <label className="capture-control">
          <span className="capture-control-label">{t("capture.color")}</span>
          <input
            className="capture-color"
            type="color"
            value={color}
            aria-label={t("capture.color")}
            disabled={disabled || tool === "eraser"}
            onChange={(event) => onColor(event.target.value)}
          />
        </label>
      </div>
      <div className="capture-tool-group">
        <label className="capture-control">
          <span className="capture-control-label">{t("capture.thickness")}</span>
          <input
            type="range"
            className="capture-range"
            min={1}
            max={24}
            step={1}
            value={thickness}
            aria-label={t("capture.thickness")}
            disabled={disabled}
            onChange={(event) => onThickness(Number(event.target.value))}
          />
          <span className="capture-control-value">{thickness}</span>
          <span className="capture-ink-sample" aria-hidden="true">
            <span style={{
              width: thickness,
              height: thickness,
              background: tool === "eraser" ? "var(--text)" : color,
              opacity: tool === "highlighter" ? opacity * 0.45 : tool === "eraser" ? 1 : opacity,
            }} />
          </span>
        </label>
      </div>
      <div className="capture-tool-group">
        <label className="capture-control">
          <span className="capture-control-label">{t("capture.opacity")}</span>
          <input
            type="range"
            className="capture-range"
            min={0.1}
            max={1}
            step={0.05}
            value={opacity}
            aria-label={t("capture.opacity")}
            disabled={disabled || tool === "eraser"}
            onChange={(event) => onOpacity(Number(event.target.value))}
          />
          <span className="capture-control-value">{Math.round(opacity * 100)}%</span>
        </label>
      </div>
      <div className="capture-tool-group capture-tool-actions">
        <button
          type="button"
          className="capture-tool-btn"
          aria-label={t("capture.undo")}
          aria-keyshortcuts="Control+Z"
          title={`${t("capture.undo")} · Ctrl+Z`}
          disabled={disabled || !canUndo}
          onClick={onUndo}
        >
          <svg {...iconProps} aria-hidden="true">
            <path d="M9 5L4 10l5 5" />
            <path d="M4 10h9a5 5 0 010 10h-3" />
          </svg>
        </button>
        <button
          type="button"
          className="capture-tool-btn"
          aria-label={t("capture.redo")}
          aria-keyshortcuts="Control+Y"
          title={`${t("capture.redo")} · Ctrl+Y`}
          disabled={disabled || !canRedo}
          onClick={onRedo}
        >
          <svg {...iconProps} aria-hidden="true">
            <path d="M15 5l5 5-5 5" />
            <path d="M20 10h-9a5 5 0 000 10h3" />
          </svg>
        </button>
        <button
          type="button"
          className="capture-tool-btn"
          aria-label={t("capture.clear")}
          title={t("capture.clear")}
          disabled={disabled || !hasShapes}
          onClick={onClear}
        >
          <Icon name="trash" size={16} />
        </button>
      </div>
      {tool === "text" ? (
        <span className="capture-toolbar-hint">{t("capture.textHint")}</span>
      ) : null}
    </div>
  );
}
