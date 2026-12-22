import { useI18n } from "../../i18n";
import { Icon } from "../Icon";

interface SelectionBarProps {
  count: number;
  onCopy: () => void;
  onClear: () => void;
}

export function SelectionBar({ count, onCopy, onClear }: SelectionBarProps) {
  const { t } = useI18n();
  return (
    <div className="selection-bar">
      <div className="selection-bar-inner">
        <span className="selection-count">{t("chat.selectedCount", { count })}</span>
        <span className="selection-spacer" />
        <button
          type="button"
          className="btn btn-soft btn-sm"
          disabled={count === 0}
          onClick={onCopy}
        >
          <Icon name="copy" size={14} />
          <span>{t("chat.copySelected")}</span>
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClear}>
          <Icon name="x" size={14} />
          <span>{t("chat.deleteSelection")}</span>
        </button>
      </div>
    </div>
  );
}
