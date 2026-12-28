import { LocalFile } from "./files";
import type { OpenImageHandler } from "./types";
import { photoFromThread } from "./types";
import { VoicePlayer } from "./voice";
import { useI18n } from "../../../i18n";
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

  return (
    <LocalFile
      name={upload.name}
      mime={upload.mime}
      size={upload.size}
      url={upload.previewUrl}
      onOpenImage={onOpenImage}
    />
  );
}
