import { Icon } from "./Icon";
import { useI18n } from "../i18n";
import { useUpdateStore } from "../store/update";

export function UpdateBanner() {
  const { t } = useI18n();
  const status = useUpdateStore((state) => state.status);
  const storm = useUpdateStore((state) => state.storm);
  const apply = useUpdateStore((state) => state.apply);
  const applying = storm || status?.state === "applying";
  if (!applying && !(status?.available && status.state === "ready" && status.canUpdate)) return null;
  const label = applying ? t("update.applying") : t("update.available", { version: status?.latest ?? "" });
  return (
    <button type="button" title={label} aria-label={label} disabled={applying}
      onClick={(event) => void apply(event.currentTarget)}>
      <Icon name="download" size={19} /><span>{label}</span>
    </button>
  );
}
