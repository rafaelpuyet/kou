import { useI18n } from "../../i18n";
import { ProviderLogo } from "../ProviderLogo";
import { PAY_PER_USE_PROVIDER } from "./helpers";
import { OptionRow } from "./OptionRow";

/** The services that are set up with a key. */
export function KeyProviderList({
  id,
  value,
  linked = [],
  disabled,
  onChange,
}: {
  id: string;
  value: string;
  /** Ids already linked with an account, which keeps the name. */
  linked?: string[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const providers = [
    { value: "oc-go", label: t("onboarding.providerOcGo"), hint: t("onboarding.providerOcGoHint") },
    { value: PAY_PER_USE_PROVIDER, label: t("onboarding.providerZen"), hint: t("onboarding.providerZenHint") },
    { value: "openai-compatible", label: t("onboarding.providerOther"), hint: t("onboarding.providerCustomHint") },
  ];
  return (
    <div id={id} className="option-list" role="radiogroup" aria-label={t("onboarding.providerProvider")}>
      {providers.map((item) => {
        const done = linked.includes(item.value);
        return (
          <OptionRow
            key={item.value}
            type={done ? undefined : "radio"}
            name={id}
            value={item.value}
            checked={value === item.value}
            disabled={disabled}
            logo={<ProviderLogo provider={item.value} label={item.label} />}
            title={item.label}
            hint={done ? t("settings.accountLinked") : item.hint}
            onChange={() => onChange(item.value)}
          />
        );
      })}
    </div>
  );
}
