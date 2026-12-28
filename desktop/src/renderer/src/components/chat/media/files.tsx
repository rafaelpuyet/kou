import type { OpenImageHandler } from "./types";
import type { PushAttachment } from "../../../api/models";
import { translateNow, useI18n } from "../../../i18n";
import { getBridge } from "../../../lib/bridge";
import { formatBytes } from "../../../lib/format";
import { loadMediaObjectUrl } from "../../../lib/media";
import { loadPdfPages } from "../../../lib/pdf";
import { apiFor } from "../../../session/manager";
import { Icon } from "../../Icon";
import { mediaKind } from "../helpers";
import { useState } from "react";

type Action = "open" | "download";

async function openPdf(url: string, name: string, onOpenImage: OpenImageHandler) {
  const pages = await loadPdfPages(url);
  const first = pages[0];
  if (!first) throw new Error("Empty PDF.");
  onOpenImage(
    pages.length > 1
      ? { url: first, name, index: 0, gallery: pages.map((page) => ({ url: page, name })) }
      : { url: first, name },
  );
}

export function FileRow({
  name,
  mime = "",
  bytes,
  onOpen,
  onSave,
}: {
  name: string;
  mime?: string;
  bytes: number;
  onOpen?: () => Promise<void>;
  onSave?: () => Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<Action | null>(null);
  const [failed, setFailed] = useState<Action | null>(null);
  const pdf = mediaKind(mime, name) === "pdf";
  const kind = pdf ? "pdf" : (/\.([a-z0-9]{1,4})$/i.exec(name)?.[1] ?? "");

  async function run(action: Action, work: () => Promise<void>) {
    if (busy) return;
    setBusy(action);
    setFailed(null);
    try {
      await work();
    } catch {
      setFailed(action);
    } finally {
      setBusy(null);
    }
  }

  const content = (
    <>
      <span className="file-glyph" aria-hidden="true">
        <svg aria-hidden="true" viewBox="0 0 32 40" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
          <path d="M5 1.5h15l10 10V36a2.5 2.5 0 0 1-2.5 2.5h-23A2.5 2.5 0 0 1 2 36V4a2.5 2.5 0 0 1 2.5-2.5zM20 1.5v10h10" />
        </svg>
        {busy === "open" ? <span className="spinner" /> : <span>{kind}</span>}
      </span>
      <span className="attachment-file-text">
        <span className="attachment-file-name">{name}</span>
        {!failed && <span className="attachment-file-size">{formatBytes(bytes)}</span>}
      </span>
    </>
  );

  return (
    <div className="attachment-file-wrap">
      {onOpen ? (
        <button
          type="button"
          className="attachment-file"
          title={name}
          aria-label={`${t("chat.mediaOpen")} ${name}`}
          aria-busy={busy === "open"}
          onClick={() => void run("open", onOpen)}
        >
          {content}
        </button>
      ) : (
        <div className="attachment-file" title={name}>
          {content}
        </div>
      )}
      {onSave && (
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          aria-label={`${t("chat.mediaDownload")} ${name}`}
          title={t("chat.mediaDownload")}
          disabled={busy !== null}
          onClick={() => void run("download", onSave)}
        >
          {busy === "download" ? <span className="spinner" /> : <Icon name="download" size={18} />}
        </button>
      )}
      {failed && (
        <span className="error-text" role="status">
          {t(pdf && failed === "open" ? "chat.pdfUnavailable" : "chat.attachmentMissing")}
        </span>
      )}
    </div>
  );
}

export function FileAttachment({
  instanceId,
  attachment,
  onOpenImage,
}: {
  instanceId: string;
  attachment: PushAttachment;
  onOpenImage?: OpenImageHandler;
}) {
  const { name, mime, path, bytes } = attachment;
  async function withFile(action: Action) {
    const content = await (await apiFor(instanceId)).media(path);
    const kou = getBridge();
    if (!kou) throw new Error(translateNow("error.bridgeUnavailable"));
    if (action === "download") await kou.files.saveAs(name, content);
    else await kou.files.openTemp(name, content);
  }
  return (
    <FileRow
      name={name}
      mime={mime}
      bytes={bytes}
      onOpen={async () =>
        onOpenImage && mediaKind(mime, name) === "pdf"
          ? openPdf(await loadMediaObjectUrl(instanceId, path, undefined, mime), name, onOpenImage)
          : withFile("open")
      }
      onSave={() => withFile("download")}
    />
  );
}

export function LocalFile({
  name,
  mime,
  size,
  url,
  onOpenImage,
}: {
  name: string;
  mime: string;
  size: number;
  url?: string;
  onOpenImage: OpenImageHandler;
}) {
  const pdf = url && mediaKind(mime, name) === "pdf";
  return (
    <FileRow name={name} mime={mime} bytes={size} onOpen={pdf ? () => openPdf(url, name, onOpenImage) : undefined} />
  );
}
