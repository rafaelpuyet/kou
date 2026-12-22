import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { levelLabel } from "../helpers";

export function ReasoningControl({
  id,
  labelledBy,
  levels,
  value,
  disabled = false,
  onChange,
}: {
  id: string;
  labelledBy: string;
  levels: string[];
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const isDefault = value === "" || value === "provider-default";
  const baseLevels = levels.filter((level) => level !== "provider-default");
  const allLevels = !isDefault && !baseLevels.includes(value) ? [...baseLevels, value] : baseLevels;
  return (
    <div
      id={id}
      className="reasoning-options"
      role="radiogroup"
      aria-labelledby={labelledBy}
    >
      <label className={`reasoning-option${isDefault ? " is-selected" : ""}`}>
        <input
          type="radio"
          name={id}
          className="sr-only"
          checked={isDefault}
          disabled={disabled}
          onChange={() => onChange("provider-default")}
        />
        <Icon name="gauge" size={13} />
        <span>{t("settings.reasoningDefault")}</span>
      </label>
      {allLevels.map((level) => (
        <label
          key={level}
          className={`reasoning-option${value === level ? " is-selected" : ""}`}
        >
          <input
            type="radio"
            name={id}
            className="sr-only"
            checked={value === level}
            disabled={disabled}
            onChange={() => onChange(level)}
          />
          <span>{levelLabel(level, t)}</span>
        </label>
      ))}
    </div>
  );
}

export function ReasoningField({
  id,
  labelId,
  label,
  levels,
  value,
  placeholder,
  disabled = false,
  onChange,
}: {
  id: string;
  labelId: string;
  label: string;
  levels: string[];
  value: string;
  placeholder: string;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="field">
      <span className="field-label field-label-icon" id={labelId}>
        <Icon name="gauge" size={14} />
        {label}
      </span>
      {levels.length > 0 ? (
        <ReasoningControl
          id={id}
          labelledBy={labelId}
          levels={levels}
          value={value}
          disabled={disabled}
          onChange={onChange}
        />
      ) : (
        <div className="input-with-icon">
          <Icon name="gauge" size={16} />
          <input
            id={id}
            className="input"
            value={value}
            disabled={disabled}
            aria-labelledby={labelId}
            placeholder={placeholder}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      )}
    </div>
  );
}
