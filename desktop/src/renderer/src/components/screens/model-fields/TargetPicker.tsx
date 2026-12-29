import { useState } from "react";
import { ApiError } from "../../../api/client";
import type { ModelProvider } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { ProviderLogo } from "../../ProviderLogo";
import { goneProviderText, providerLabel, providerName } from "../helpers";
import { ModelPicker } from "./picker";
import { bareModel, type ModelOption } from "./types";

interface Target {
  provider: string;
  model: string;
}

/** A provider and one of its models. */
export function TargetPicker({
  idPrefix,
  providers,
  target,
  optionsOf,
  exclude,
  emptyLabel,
  loaded,
  disabled,
  onChange,
  onAdd,
}: {
  idPrefix: string;
  providers: ModelProvider[];
  target: Target;
  optionsOf: (provider: ModelProvider) => ModelOption[];
  exclude?: string;
  /** Lets the person choose none, with this name. */
  emptyLabel?: string;
  /** Without the list of providers, a saved one cannot be said to be missing. */
  loaded: boolean;
  disabled: boolean;
  onChange: (target: Target) => void;
  /** Adds a model the provider does not list; without it, what is typed is used as it is. */
  onAdd?: (target: Target) => Promise<void>;
}) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const provider = providers.find((item) => item.name === target.provider);
  const label = provider ? providerLabel(provider) : providerName(target.provider);
  const options = provider ? optionsOf(provider) : [];
  const blocked = disabled || adding;

  async function choose(value: string) {
    const next = { provider: target.provider, model: bareModel(target.provider, value) };
    setError(null);
    if (onAdd && !options.some((option) => option.id === next.model)) {
      setAdding(true);
      try {
        await onAdd(next);
      } catch (caught) {
        const detail = caught instanceof ApiError ? caught.message : "";
        setError([t("settings.modelAddFailed"), detail].filter(Boolean).join(" "));
        return;
      } finally {
        setAdding(false);
      }
    }
    onChange(next);
  }

  return (
    <>
      <div className="target-pair">
        <div className="field">
          <label className="field-label" htmlFor={`${idPrefix}-provider`}>{t("settings.modelProfileProvider")}</label>
          <div className="target-provider">
            {target.provider && <ProviderLogo provider={target.provider} label={label} size={24} />}
            <select
              id={`${idPrefix}-provider`}
              className="input"
              value={target.provider}
              disabled={blocked}
              onChange={(event) => {
                setError(null);
                onChange({ provider: event.target.value, model: "" });
              }}
            >
              {(emptyLabel || !target.provider) && <option value="">{emptyLabel ?? t("settings.providerChoose")}</option>}
              {target.provider && !provider && <option value={target.provider}>{label === target.provider ? t("settings.providerRemovedOption") : label}</option>}
              {providers.map((item) => (
                <option key={item.name} value={item.name}>{providerLabel(item)}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <span className="field-label" id={`${idPrefix}-model-label`}>{t("settings.model")}</span>
          <ModelPicker
            key={target.provider}
            id={`${idPrefix}-model`}
            labelledBy={`${idPrefix}-model-label`}
            value={bareModel(target.provider, target.model)}
            options={options}
            exclude={exclude}
            placeholder={t(target.provider ? "onboarding.providerChooseModel" : "settings.providerChooseFirst")}
            disabled={blocked || !provider}
            customText={(model) => t(onAdd ? "settings.modelAddTo" : "settings.modelUseCustom", { model, provider: label })}
            onChange={(value) => void choose(value)}
          />
        </div>
      </div>
      {loaded && target.provider && !provider && (
        <p className="field-hint" role="status">{goneProviderText(target.provider, t)}</p>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
    </>
  );
}
