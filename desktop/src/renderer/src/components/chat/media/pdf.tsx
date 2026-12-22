import { useEffect, useState } from "react";
import type { OpenImageHandler } from "./types";
import { useI18n } from "../../../i18n";
import { formatBytes } from "../../../lib/format";
import { loadPdfPages, loadPdfPreview, type PdfPreview as Preview } from "../../../lib/pdf";
import { Icon } from "../../Icon";
import "../../../styles/media.css";

export interface PdfPreviewProps {
  url: string | null;
  name: string;
  bytes: number;
  onOpenImage: OpenImageHandler;
}

export function PdfPreview({ url, name, bytes, onOpenImage }: PdfPreviewProps) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [failed, setFailed] = useState(false);
  const [opening, setOpening] = useState(false);

  useEffect(() => {
    setPreview(null);
    setFailed(false);
    if (!url) return;
    let cancelled = false;
    loadPdfPreview(url).then(
      (result) => {
        if (!cancelled) setPreview(result);
      },
      () => {
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [url]);

  async function open() {
    if (!url || !preview || opening) return;
    setOpening(true);
    try {
      const pages = await loadPdfPages(url);
      const first = pages[0];
      if (!first) throw new Error("Empty PDF.");
      onOpenImage(
        pages.length > 1
          ? { url: first, name, index: 0, gallery: pages.map((page) => ({ url: page, name })) }
          : { url: first, name },
      );
    } catch {
      setFailed(true);
    } finally {
      setOpening(false);
    }
  }

  const meta = (
    <span className="attachment-pdf-meta">
      <Icon name="file" size={14} />
      <span className="attachment-file-name">{name}</span>
      <span className="attachment-file-size">{formatBytes(bytes)}</span>
    </span>
  );

  if (failed) {
    return (
      <div className="attachment-pdf" title={name}>
        <span className="attachment-pdf-page is-error">
          <Icon name="file" size={20} />
          <span>{t("chat.pdfUnavailable")}</span>
        </span>
        {meta}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="attachment-pdf"
      title={name}
      aria-label={`${t("chat.mediaOpen")} ${name}`}
      disabled={!preview || opening}
      aria-busy={opening || !preview}
      onClick={() => void open()}
    >
      <span className="attachment-pdf-page">
        {preview ? (
          <img className="attachment-pdf-page-img" src={preview.thumbnail} alt={name} />
        ) : (
          <span className="spinner" />
        )}
        {opening && (
          <span className="attachment-pdf-opening">
            <span className="spinner" />
          </span>
        )}
      </span>
      {meta}
    </button>
  );
}
