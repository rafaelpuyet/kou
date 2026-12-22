import type { PushAttachment } from "../../../api/models";
import { translateNow, useI18n } from "../../../i18n";
import { getBridge } from "../../../lib/bridge";
import { formatBytes } from "../../../lib/format";
import { apiFor } from "../../../session/manager";
import { Icon } from "../../Icon";
import { useState } from "react";

export interface FileAttachmentProps {
  instanceId: string;
  attachment: PushAttachment;
}

export function FileAttachment({ instanceId, attachment }: FileAttachmentProps) {
  const { t } = useI18n();
  const [busy, setBusy] = useState<"open" | "download" | null>(null);
  const [failed, setFailed] = useState(false);

  const run = async (action: "open" | "download") => {
    if (busy) return;
    setBusy(action);
    setFailed(false);
    try {
      const bytes = await (await apiFor(instanceId)).media(attachment.path);
      const kou = getBridge();
      if (!kou) throw new Error(translateNow("error.bridgeUnavailable"));
      if (action === "download") await kou.files.saveAs(attachment.name, bytes);
      else await kou.files.openTemp(attachment.name, bytes);
    } catch {
      setFailed(true);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="attachment-file-wrap">
      <button
        type="button"
        className="attachment-file"
        title={attachment.name}
        onClick={() => void run("open")}
      >
        {busy === "open" ? <span className="spinner" /> : <Icon name="file" size={18} />}
        <span className="attachment-file-name">{attachment.name}</span>
        <span className="attachment-file-size">{formatBytes(attachment.bytes)}</span>
      </button>
      <button
        type="button"
        className="icon-btn icon-btn-sm"
        aria-label={t("chat.mediaDownload")}
        title={t("chat.mediaDownload")}
        disabled={busy !== null}
        onClick={() => void run("download")}
      >
        {busy === "download" ? <span className="spinner" /> : <Icon name="download" size={15} />}
      </button>
      {failed && (
        <span className="attachment-missing" role="status">
          <Icon name="x" size={12} />
          <span>{t("chat.attachmentMissing")}</span>
        </span>
      )}
    </div>
  );
}
