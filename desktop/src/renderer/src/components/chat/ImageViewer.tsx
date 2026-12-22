import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { Icon } from "../Icon";
import type { OpenImage } from "./MediaAttachment";
import "../../styles/media.css";

export function ImageViewer({ image, onClose }: { image: OpenImage; onClose: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const gallery = image.gallery ?? [image];
  const [index, setIndex] = useState(image.index ?? 0);
  const photo = gallery[index] ?? image;
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [size, setSize] = useState("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const viewer = dialog.current;
    viewer?.showModal();
    return () => viewer?.close();
  }, []);

  function zoom(value: number) {
    const next = Math.min(4, Math.max(1, value));
    setScale(next);
    drag.current = null;
    setOffset({ x: 0, y: 0 });
  }

  function move(delta: number) {
    const next = index + delta;
    if (!gallery[next]) return;
    setIndex(next);
    setFailed(false);
    setSize("");
    zoom(1);
  }

  return (
    <dialog
      ref={dialog}
      className="photo-viewer"
      aria-label={photo.name}
      onCancel={onClose}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key === "ArrowLeft") move(-1);
        if (event.key === "ArrowRight") move(1);
        if (event.key === "+" || event.key === "=") zoom(scale + 0.25);
        if (event.key === "-") zoom(scale - 0.25);
        if (event.key === "0") zoom(1);
        event.stopPropagation();
      }}
    >
      <header className="photo-heading">
        <Icon name="image" size={20} />
        <div aria-live="polite">
          <strong title={photo.name}>{photo.name}</strong>
          {size && <span>{size}</span>}
        </div>
        {gallery.length > 1 && <span>{index + 1} / {gallery.length}</span>}
        <button
          type="button"
          className="icon-btn image-viewer-close"
          aria-label={t("chat.imageViewerClose")}
          title={t("chat.imageViewerClose")}
          onClick={onClose}
        >
          <Icon name="x" size={20} />
        </button>
      </header>
      {failed ? (
        <div className="photo-error" role="alert">{t("chat.attachmentMissing")}</div>
      ) : (
        <img
          key={index}
          className="image-viewer-img"
          src={photo.url}
          alt={photo.name}
          draggable={false}
          onError={() => setFailed(true)}
          onLoad={({ currentTarget }) => setSize(`${currentTarget.naturalWidth} × ${currentTarget.naturalHeight}`)}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
            cursor: scale > 1 ? "grab" : "zoom-in",
          }}
          onWheel={(event) => zoom(scale + (event.deltaY < 0 ? 0.25 : -0.25))}
          onDoubleClick={() => zoom(scale === 1 ? 2 : 1)}
          onPointerDown={(event) => {
            if (scale === 1 || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { x: event.clientX - offset.x, y: event.clientY - offset.y };
          }}
          onLostPointerCapture={() => { drag.current = null; }}
          onPointerMove={(event) => {
            if (!drag.current) return;
            const limit = (value: number, length: number) => {
              const max = length * (scale - 1) / 2;
              return Math.min(max, Math.max(-max, value));
            };
            setOffset({
              x: limit(event.clientX - drag.current.x, event.currentTarget.width),
              y: limit(event.clientY - drag.current.y, event.currentTarget.height),
            });
          }}
        />
      )}
      <div className="image-viewer-controls">
        {gallery.length > 1 && (
          <button className="image-viewer-btn" type="button" aria-label={t("chat.previousImage")}
            title={t("chat.previousImage")} disabled={index === 0} onClick={() => move(-1)}>
            <Icon name="arrowLeft" size={18} />
          </button>
        )}
        <button className="image-viewer-btn" type="button" aria-label={t("chat.zoomOut")}
          title={t("chat.zoomOut")} disabled={failed || scale <= 1} onClick={() => zoom(scale - 0.25)}>
          −
        </button>
        <button className="image-viewer-btn photo-scale" type="button" aria-label={t("chat.fitImage")}
          title={t("chat.fitImage")} disabled={failed} onClick={() => zoom(1)}>
          {Math.round(scale * 100)}%
        </button>
        <button className="image-viewer-btn" type="button" aria-label={t("chat.zoomIn")}
          title={t("chat.zoomIn")} disabled={failed || scale >= 4} onClick={() => zoom(scale + 0.25)}>
          <Icon name="plus" size={18} />
        </button>
        {gallery.length > 1 && (
          <button className="image-viewer-btn photo-next" type="button" aria-label={t("chat.nextImage")}
            title={t("chat.nextImage")} disabled={index + 1 === gallery.length} onClick={() => move(1)}>
            <Icon name="arrowLeft" size={18} />
          </button>
        )}
      </div>
    </dialog>
  );
}
