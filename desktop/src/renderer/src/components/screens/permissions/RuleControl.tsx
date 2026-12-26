import { useId } from "react";
import type { PermissionRuleState } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { RULE_OPTIONS, ruleLabelKey } from "./helpers";

export function RuleControl({
  label,
  value,
  disabled = false,
  onChange,
}: {
  label: string;
  value: PermissionRuleState;
  disabled?: boolean;
  onChange: (value: PermissionRuleState) => void;
}) {
  const { t } = useI18n();
  const name = useId();
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {RULE_OPTIONS.map((rule) => (
        <label key={rule} className={`segmented-option${rule === value ? " is-selected" : ""}`}>
          <input
            type="radio"
            className="sr-only"
            name={name}
            value={rule}
            checked={rule === value}
            disabled={disabled}
            onChange={() => onChange(rule)}
          />
          {t(ruleLabelKey(rule))}
        </label>
      ))}
    </div>
  );
}
