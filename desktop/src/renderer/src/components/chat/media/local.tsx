import { PdfPreview } from "./pdf";
import type { OpenImageHandler } from "./types";
import { photoFromThread } from "./types";
import { VoicePlayer } from "./voice";
import { useI18n } from "../../../i18n";
import { formatBytes } from "../../../lib/format";
import { Icon } from "../../Icon";
import { mediaKind } from "../helpers";

export interface LocalUploadInfo {
  name: string;
  mime: string;
  size: number;
  previewUrl?: string;
  voiceDuration?: number;
  peaks?: number[];
}

export function LocalUploadPreview({
  upload,
  onOpenImage,
}: {
  upload: LocalUploadInfo;
  onOpenImage: OpenImageHandler;
}) {
  const { t } = useI18n();
  const kind = mediaKind(upload.mime, upload.name);
  const isAudio = kind === "audio" || upload.voiceDuration !== undefined;

  if (isAudio) {
    return (
      <VoicePlayer
        url={upload.previewUrl ?? null}
        durationSeconds={upload.voiceDuration}
        peaks={upload.peaks}
        name={upload.name}
      />
    );
  }

  if (kind === "image" && upload.previewUrl) {
    return (
      <button
        type="button"
        className="attachment-image-btn"
        aria-label={t("chat.mediaOpen")}
        title={upload.name}
        onClick={(event) => {
          if (upload.previewUrl) {
            onOpenImage(
              photoFromThread(event.currentTarget, { url: upload.previewUrl, name: upload.name }),
            );
          }
        }}
      >
        <img className="attachment-image" src={upload.previewUrl} alt={upload.name} />
      </button>
    );
  }

  if (kind === "pdf" && upload.previewUrl) {
    return (
      <PdfPreview
        url={upload.previewUrl}
        name={upload.name}
        bytes={upload.size}
        onOpenImage={onOpenImage}
      />
    );
  }

  return (
    <div className="attachment-file-wrap">
      <div className="attachment-file is-static" title={upload.name}>
        <Icon name={kind === "image" ? "image" : "file"} size={18} />
        <span className="attachment-file-name">{upload.name}</span>
        <span className="attachment-file-size">{formatBytes(upload.size)}</span>
      </div>
    </div>
  );
}
