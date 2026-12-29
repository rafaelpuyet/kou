import type { ComponentProps } from "react";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { AutoUse } from "./AutoUse";

export function CredentialRow({
  credential,
  busy,
  open,
  onToggle,
  onSave,
  onRemove,
}: ComponentProps<typeof AutoUse> & { open: boolean; onToggle: () => void; onRemove: () => void }) {
  const { t } = useI18n();
  const card = credential.type === "card";
  return (
    <li>
      <div className="vault-row">
        <Icon name={card ? "card" : "globe"} size={20} />
        <span className="settings-switch-text">
          <span className="settings-switch-label">{credential.title}</span>
          <span className="settings-switch-hint">
            {credential.last4 ? `•••• ${credential.last4}` : t(card ? "settings.vaultTypeCard" : "settings.vaultTypeLogin")}
            {credential.auto && `, ${t("vault.withoutAsking")}`}
          </span>
        </span>
        <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={open} onClick={onToggle}>
          {t("vault.use")}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRemove}>
          {t("common.delete")}
        </button>
      </div>
      {open && <AutoUse credential={credential} busy={busy} onSave={onSave} />}
    </li>
  );
}
