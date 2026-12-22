import { FileAttachment } from "./files";
import { PdfPreview } from "./pdf";
import type { OpenImageHandler } from "./types";
import { photoFromThread } from "./types";
import { VoicePlayer } from "./voice";
import type { PushAttachment } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { useMediaUrl } from "../../../lib/media";
import { Icon } from "../../Icon";
import { VideoPlayer } from "../VideoPlayer";
import { mediaKind } from "../helpers";

export interface ImageAttachmentProps {
  instanceId: string;
  attachment: PushAttachment;
  onOpenImage: OpenImageHandler;
}

export function ImageAttachment({ instanceId, attachment, onOpenImage }: ImageAttachmentProps) {
  const { t } = useI18n();
  const { url, loading, error } = useMediaUrl(instanceId, attachment.path, attachment.mime);
  if (loading) {
    return (
      <div className="attachment-image is-loading">
        <span className="spinner" />
      </div>
    );
  }
  if (error || !url) {
    return (
      <div className="attachment-missing">
        <Icon name="image" size={14} />
        <span>{t("chat.attachmentMissing")}</span>
      </div>
    );
  }
  return (
    <button
      type="button"
      className="attachment-image-btn"
      aria-label={t("chat.mediaOpen")}
      title={attachment.name}
      onClick={(event) =>
        onOpenImage(photoFromThread(event.currentTarget, { url, name: attachment.name }))
      }
    >
      <img className="attachment-image" src={url} alt={attachment.name} loading="lazy" />
    </button>
  );
}

export function AudioAttachment({
  instanceId,
  attachment,
}: {
  instanceId: string;
  attachment: PushAttachment;
}) {
  const { url, loading, error } = useMediaUrl(instanceId, attachment.path, attachment.mime);
  return <VoicePlayer url={url} loading={loading} error={error} name={attachment.name} />;
}

export function VideoAttachment({
  instanceId,
  attachment,
}: {
  instanceId: string;
  attachment: PushAttachment;
}) {
  const { t } = useI18n();
  const { url, loading, error } = useMediaUrl(instanceId, attachment.path, attachment.mime);
  if (loading) {
    return (
      <div className="attachment-image is-loading">
        <span className="spinner" />
      </div>
    );
  }
  if (error || !url) {
    return (
      <div className="attachment-missing">
        <Icon name="file" size={14} />
        <span>{t("chat.attachmentMissing")}</span>
      </div>
    );
  }
  return <VideoPlayer src={url} name={attachment.name} />;
}

export function PdfAttachment({
  instanceId,
  attachment,
  onOpenImage,
}: {
  instanceId: string;
  attachment: PushAttachment;
  onOpenImage: OpenImageHandler;
}) {
  const { t } = useI18n();
  const { url, loading, error } = useMediaUrl(instanceId, attachment.path, attachment.mime);
  if (error) {
    return (
      <div className="attachment-missing">
        <Icon name="file" size={14} />
        <span>{t("chat.attachmentMissing")}</span>
      </div>
    );
  }
  return (
    <PdfPreview
      url={loading ? null : url}
      name={attachment.name}
      bytes={attachment.bytes}
      onOpenImage={onOpenImage}
    />
  );
}

export interface MediaAttachmentProps {
  instanceId: string;
  attachment: PushAttachment;
  onOpenImage: OpenImageHandler;
}

export function MediaAttachment({ instanceId, attachment, onOpenImage }: MediaAttachmentProps) {
  const kind = mediaKind(attachment.mime, attachment.name);
  if (kind === "audio") return <AudioAttachment instanceId={instanceId} attachment={attachment} />;
  if (kind === "image") {
    return (
      <ImageAttachment instanceId={instanceId} attachment={attachment} onOpenImage={onOpenImage} />
    );
  }
  if (kind === "video") return <VideoAttachment instanceId={instanceId} attachment={attachment} />;
  if (kind === "pdf") {
    return (
      <PdfAttachment
        instanceId={instanceId}
        attachment={attachment}
        onOpenImage={onOpenImage}
      />
    );
  }
  return <FileAttachment instanceId={instanceId} attachment={attachment} />;
}
