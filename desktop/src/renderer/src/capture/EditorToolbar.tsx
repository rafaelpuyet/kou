import { useState } from "react";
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

const MAIN: { id: CaptureTool; key: MessageKey }[] = [
  { id: "pen", key: "capture.tool.pen" },
  { id: "arrow", key: "capture.tool.arrow" },
  { id: "rect", key: "capture.tool.rect" },
  { id: "text", key: "capture.tool.text" },
];
const ALL: typeof MAIN = [
  ...MAIN,
  { id: "highlighter", key: "capture.tool.highlighter" },
  { id: "line", key: "capture.tool.line" },
  { id: "ellipse", key: "capture.tool.ellipse" },
  { id: "eraser", key: "capture.tool.eraser" },
];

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
  const [more, setMore] = useState(false);
  const tools = more ? ALL : MAIN;
  return (
    <div className="capture-toolbar" role="toolbar" aria-label={t("capture.tools")}>
      <div className="capture-tool-group capture-tools">
        {tools.map((item) => (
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
              const index = tools.indexOf(item);
              const next = (index + (event.key === "ArrowRight" ? 1 : -1) + tools.length) % tools.length;
              const button = event.currentTarget.parentElement?.querySelectorAll("button")[next];
              button?.focus();
              button?.click();
            }}
          >
            <Icon name={item.id} />
          </button>
        ))}
      </div>
      <div className="capture-tool-group">
        <label className="capture-control">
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
      {more && (
        <>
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
        </>
      )}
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
          <Icon name="undo" />
        </button>
        {more && (
          <>
            <button
              type="button"
              className="capture-tool-btn"
              aria-label={t("capture.redo")}
              aria-keyshortcuts="Control+Y"
              title={`${t("capture.redo")} · Ctrl+Y`}
              disabled={disabled || !canRedo}
              onClick={onRedo}
            >
              <Icon name="redo" />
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
          </>
        )}
        <button
          type="button"
          className="capture-tool-btn"
          aria-label={t("capture.more")}
          title={t("capture.more")}
          aria-expanded={more}
          disabled={disabled}
          onClick={() => {
            if (more && !MAIN.some((item) => item.id === tool)) onTool("pen");
            setMore(!more);
          }}
        >
          <Icon name="more" />
        </button>
      </div>
      {tool === "text" ? (
        <span className="capture-toolbar-hint">{t("capture.textHint")}</span>
      ) : null}
    </div>
  );
}
