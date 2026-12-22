import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import {
  buildViewDocument,
  parseWidgetMessage,
  VIEW_MAX_HEIGHT,
  viewThemeCss,
  WIDGET_PARENT_SOURCE,
  type ViewTheme,
} from "../../lib/view";
import { openExternal } from "../../lib/media";
import { sendPrompt } from "../../session/manager";
import type { ViewItem } from "../../store/chat";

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

type ActionState = "idle" | "pending" | "sent";

export function ViewCard({
  item,
  activeId,
  sessionId,
}: {
  item: ViewItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const title = item.view.title || t("chat.viewCardTitle");
  const format = item.view.format || "html";
  const theme = useDocumentTheme();
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const actionRef = useRef<ActionState>("idle");
  const widgetId = useRef<string>("");
  if (!widgetId.current) widgetId.current = newWidgetId();
  const id = widgetId.current;
  const [url, setUrl] = useState<string | null>(null);
  const [height, setHeight] = useState(0);
  const [sendError, setSendError] = useState(false);

  const post = useCallback((message: Record<string, unknown>) => {
    iframeRef.current?.contentWindow?.postMessage(
      { source: WIDGET_PARENT_SOURCE, ...message },
      "*",
    );
  }, []);

  const sendState = useCallback(() => {
    post({ type: "theme", theme: themeRef.current, css: viewThemeCss(themeRef.current) });
    post({ type: "disabled", disabled: actionRef.current !== "idle" });
  }, [post]);

  useEffect(() => {
    let cancelled = false;
    let registered = false;
    const html = buildViewDocument({ code: item.view.code, format, theme: themeRef.current });
    const widget = window.kou?.widget;
    const ready = widget ? widget.register(id, html).then(() => { registered = true; }) : Promise.resolve();
    setUrl(null);
    void ready
      .then(() => {
        if (cancelled) {
          if (registered) void widget?.release(id);
          return;
        }
        setUrl(`kou-widget://${id}/index.html`);
      })
      .catch(() => {
        if (!cancelled) setUrl(null);
      });
    return () => {
      cancelled = true;
      if (registered) void widget?.release(id);
    };
  }, [format, id, item.view.code]);

  const handlePrompt = useCallback(
    (prompt: string) => {
      if (actionRef.current !== "idle") return;
      if (!activeId || !sessionId) {
        setSendError(true);
        post({ type: "disabled", disabled: false });
        return;
      }
      actionRef.current = "pending";
      setSendError(false);
      post({ type: "disabled", disabled: true });
      void sendPrompt(activeId, sessionId, prompt)
        .then(() => {
          actionRef.current = "sent";
          post({ type: "disabled", disabled: true });
        })
        .catch(() => {
          actionRef.current = "idle";
          setSendError(true);
          post({ type: "disabled", disabled: false });
        });
    },
    [activeId, post, sessionId],
  );

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      const iframe = iframeRef.current;
      if (!iframe || event.source !== iframe.contentWindow) return;
      const message = parseWidgetMessage(event.data);
      if (!message) return;
      if (message.type === "resize") {
        setHeight(Math.min(Math.max(Math.ceil(message.height), 24), VIEW_MAX_HEIGHT));
      } else if (message.type === "open-url") {
        void openExternal(message.url).catch(() => undefined);
      } else if (message.type === "ready") {
        sendState();
      } else if (message.type === "prompt") {
        handlePrompt(message.prompt);
      } else if (message.type === "error") {
        setSendError(true);
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [handlePrompt, sendState]);

  useEffect(() => {
    post({ type: "theme", theme, css: viewThemeCss(theme) });
  }, [post, theme]);

  const frameClass = useMemo(
    () => `view-card-frame${format === "svg" ? " view-card-frame-svg" : ""}`,
    [format],
  );

  return (
    <div className="chat-card view-card-shell bubble-arrival">
      <div className="view-card-head">
        <span className="view-card-title">{title}</span>
      </div>
      {url !== null && (
        <iframe
          ref={iframeRef}
          className={frameClass}
          title={title}
          sandbox="allow-scripts"
          src={url}
          onLoad={sendState}
          style={{ height: `${height}px` }}
        />
      )}
      {sendError && (
        <div className="view-card-error" role="status">
          {t("chat.viewCardSendError")}
        </div>
      )}
    </div>
  );
}
