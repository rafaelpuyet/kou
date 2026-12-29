import { useCallback, useEffect, useRef, useState } from "react";
import {
  buildViewDocument,
  parseWidgetMessage,
  VIEW_MAX_HEIGHT,
  viewThemeCss,
  WIDGET_PARENT_SOURCE,
  type ViewTheme,
} from "../../lib/view";
import { openExternal } from "../../lib/media";

function currentTheme(): ViewTheme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function useDocumentTheme(): ViewTheme {
  const [theme, setTheme] = useState<ViewTheme>(() => currentTheme());
  useEffect(() => {
    const update = () => setTheme(currentTheme());
    update();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

function newWidgetId(): string {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  return `w-${random.toLowerCase().replace(/[^a-z0-9-]/g, "")}`;
}

/** Runs code from the server in its own origin, as tall as its content. */
export function WidgetFrame({
  code,
  format,
  title,
  disabled = false,
  onPrompt,
  onShown,
  onError,
}: {
  code: string;
  format: string;
  title: string;
  disabled?: boolean;
  onPrompt?: (prompt: string) => void;
  /** Its content has a size on screen. */
  onShown?: () => void;
  onError?: () => void;
}) {
  const theme = useDocumentTheme();
  const latest = useRef({ theme, disabled, onPrompt, onShown, onError });
  latest.current = { theme, disabled, onPrompt, onShown, onError };
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const widgetId = useRef<string>("");
  if (!widgetId.current) widgetId.current = newWidgetId();
  const id = widgetId.current;
  const [page, setPage] = useState<{ url: string; load: number } | null>(null);
  const loads = useRef(0);
  const [height, setHeight] = useState(0);

  const post = useCallback((message: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage({ source: WIDGET_PARENT_SOURCE, ...message }, "*");
  }, []);

  const sendState = useCallback(() => {
    post({ type: "theme", theme: latest.current.theme, css: viewThemeCss(latest.current.theme) });
    post({ type: "disabled", disabled: latest.current.disabled });
  }, [post]);

  useEffect(() => {
    let cancelled = false;
    let registered = false;
    const html = buildViewDocument({ code, format, theme: latest.current.theme });
    const widget = window.kou?.widget;
    const ready = widget ? widget.register(id, html).then(() => { registered = true; }) : Promise.resolve();
    setPage(null);
    void ready
      .then(() => {
        if (cancelled) {
          if (registered) void widget?.release(id);
          return;
        }
        setPage({ url: `kou-widget://${id}/index.html`, load: ++loads.current });
      })
      .catch(() => {
        if (!cancelled) latest.current.onError?.();
      });
    return () => {
      cancelled = true;
      if (registered) void widget?.release(id);
    };
  }, [format, id, code]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;
      const message = parseWidgetMessage(event.data);
      if (!message) return;
      if (message.type === "resize") {
        setHeight(Math.min(Math.max(Math.ceil(message.height), 24), VIEW_MAX_HEIGHT));
        if (message.height > 1) latest.current.onShown?.();
      } else if (message.type === "open-url") {
        void openExternal(message.url).catch(() => undefined);
      } else if (message.type === "ready") {
        sendState();
      } else if (message.type === "prompt") {
        latest.current.onPrompt?.(message.prompt);
      } else if (message.type === "error") {
        latest.current.onError?.();
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [sendState]);

  useEffect(sendState, [sendState, theme, disabled]);

  if (page === null) return null;
  return (
    <iframe
      key={page.load}
      ref={iframeRef}
      className={`view-card-frame${format === "svg" ? " view-card-frame-svg" : ""}`}
      title={title}
      sandbox="allow-scripts"
      src={page.url}
      onLoad={sendState}
      style={{ height: `${height}px` }}
    />
  );
}
