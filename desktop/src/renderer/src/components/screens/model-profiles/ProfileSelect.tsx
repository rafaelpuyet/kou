import type { ModelProfile } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { targetSummary } from "./rows";

/** Picks one model profile and says which models it brings. */
export function ProfileSelect({
  profiles,
  value,
  inherit,
  disabled,
  onChange,
}: {
  profiles: ModelProfile[];
  value: string;
  /** Label of the choice that follows another profile; without it one is always picked. */
  inherit?: string;
  disabled: boolean;
  onChange: (profile: string) => void;
}) {
  const { t } = useI18n();
  const selected = profiles.find((profile) => profile.id === value);
  const badge = t("settings.modelProfileDefaultBadge");
  return (
    <div className="profile-select">
      <select
        className="input"
        aria-label={t("chat.modelProfile")}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {inherit ? <option value="">{inherit}</option> : null}
        {profiles.map((profile) => (
          <option key={profile.id} value={profile.id}>
            {profile.id === "default" && profile.name !== badge ? `${profile.name} · ${badge}` : profile.name}
          </option>
        ))}
      </select>
      {selected ? (
        <span className="field-hint">
          {targetSummary(selected.primary) || t("settings.modelProfileNotConfigured")}
          {" · "}
          {selected.fallback
            ? t("settings.modelProfileFallbackSummary", { target: targetSummary(selected.fallback) })
            : t("settings.modelProfileNoFallback")}
        </span>
      ) : null}
    </div>
  );
}
