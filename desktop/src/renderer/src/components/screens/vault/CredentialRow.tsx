import { useEffect, useState } from "react";
import type { VaultAutoRule, VaultCredentialInput, VaultCredentialSummary } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { Mark } from "../../chat/VaultApproval";
import { Icon } from "../../Icon";
import { AutoUse } from "./AutoUse";
import { CredentialForm } from "./CredentialForm";

export function CredentialRow({
  credential,
  busy,
  open,
  onOpen,
  loadIcon,
  onSaveAuto,
  onEdit,
  onRemove,
}: {
  credential: VaultCredentialSummary;
  busy: boolean;
  /** The one panel open under it. */
  open: "auto" | "edit" | null;
  onOpen: (panel: "auto" | "edit" | null) => void;
  loadIcon: (id: string) => Promise<string>;
  onSaveAuto: (auto: VaultAutoRule | null) => void;
  onEdit: (input: VaultCredentialInput) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const { id, domain } = credential;
  const card = credential.type === "card";
  const [logo, setLogo] = useState("");
  useEffect(() => {
    setLogo("");
    if (!domain) return;
    let gone = false;
    void loadIcon(id).then((found) => { if (!gone) setLogo(found); }, () => undefined);
    return () => { gone = true; };
  }, [id, domain, loadIcon]);
  const detail = card ? credential.last4 && `•••• ${credential.last4}` : credential.identifier;
  const toggle = (panel: "auto" | "edit") => onOpen(open === panel ? null : panel);
  return (
    <li>
      <div className="vault-row">
        {card ? <span className="use-mark is-card"><Icon name="card" size={19} /></span> : <Mark name={domain || credential.title} logo={logo} />}
        <span className="settings-switch-text">
          <span className="settings-switch-label">{credential.title}</span>
          <span className="settings-switch-hint">
            {detail || t(card ? "settings.vaultTypeCard" : "settings.vaultTypeLogin")}
            {credential.auto && `, ${t("vault.withoutAsking")}`}
          </span>
        </span>
        <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={open === "auto"} onClick={() => toggle("auto")}>
          {t("vault.use")}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} aria-expanded={open === "edit"} onClick={() => toggle("edit")}>
          {t("vault.edit")}
        </button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onRemove}>
          {t("common.delete")}
        </button>
      </div>
      {open === "auto" && <AutoUse credential={credential} busy={busy} onSave={onSaveAuto} />}
      {open === "edit" && <CredentialForm type={card ? "card" : "login"} saved={credential} busy={busy} onSave={onEdit} onCancel={() => onOpen(null)} />}
    </li>
  );
}
