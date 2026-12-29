import { useI18n } from "../../i18n";
import { ProviderLogo } from "../ProviderLogo";
import { PAY_PER_USE_PROVIDER, type Translate } from "./helpers";
import { OptionRow } from "./OptionRow";

/** The services that are set up with a key. */
export const keyProviders = (t: Translate) => [
  { value: "oc-go", label: t("onboarding.providerOcGo"), hint: t("onboarding.providerOcGoHint") },
  { value: PAY_PER_USE_PROVIDER, label: t("onboarding.providerZen"), hint: t("onboarding.providerZenHint") },
  { value: "openai-compatible", label: t("onboarding.providerOther"), hint: t("onboarding.providerCustomHint") },
];

export function KeyProviderList({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div id={id} className="option-list" role="radiogroup" aria-label={t("onboarding.providerProvider")}>
      {keyProviders(t).map((item) => (
        <OptionRow
          key={item.value}
          type="radio"
          name={id}
          value={item.value}
          checked={value === item.value}
          disabled={disabled}
          logo={<ProviderLogo provider={item.value} label={item.label} />}
          title={item.label}
          hint={item.hint}
          onChange={() => onChange(item.value)}
        />
      ))}
    </div>
  );
}
