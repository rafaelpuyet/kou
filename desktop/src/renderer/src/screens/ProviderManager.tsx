import { useRef, useState } from "react";
import { translateNow, useI18n } from "../i18n";
import { getBridge } from "../lib/bridge";
import { modelRef } from "../lib/modelProfiles";
import { apiFor } from "../session/manager";
import type { ProviderSetup } from "./onboarding/types";
import { OnboardingScreen } from "./onboarding/OnboardingScreen";

export function ProviderManager({ id, refresh }: { id: string; refresh: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [setup, setSetup] = useState<ProviderSetup>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function open() {
    const host = getBridge()?.host;
    if (!host || loading) return;
    setLoading(true);
    setFailed(false);
    try {
      const api = await apiFor(id);
      const [profiles, saved, config] = await Promise.all([
        typeof api.modelProfiles === "function" ? api.modelProfiles() : Promise.resolve(null),
        host.providers(),
        host.config(),
      ]);
      const defaultProfile = profiles?.find((profile) => profile.id === "default") ?? profiles?.[0];
      if (!defaultProfile && !config) throw new Error(translateNow("error.missingProvider"));
      const profile = defaultProfile?.primary;
      // A provider linked without a model is active on the host before any profile points at it.
      const linked = config && config.provider !== "" && config.provider !== profile?.provider
        && (!profile?.provider || config.model === "");
      const primary = profile && !linked ? profile : { provider: config?.provider ?? "", model: config?.model ?? "" };
      const configMatch = config && config.provider === primary.provider ? config : null;
      const fallback = linked ? undefined : defaultProfile?.fallback;
      setSetup({
        api, saved: saved.map((item, slot) => ({ ...item, slot })),
        current: {
          provider: primary.provider,
          name: configMatch?.name,
          baseUrl: configMatch?.baseUrl ?? "",
          model: modelRef(primary.provider, primary.model),
          fallback: fallback ? modelRef(fallback.provider, fallback.model) : "",
        },
        finish(changed) {
          dialog.current?.close();
          if (changed) refresh();
        },
      });
      dialog.current?.showModal();
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }
  return (
    <>
      <button type="button" className="btn btn-ghost btn-sm provider-change" disabled={loading} onClick={open}>
        {t("settings.changeProvider")}
      </button>
      {failed && <span role="alert">{t("settings.providerFailed")}</span>}
      <dialog className="provider-dialog" ref={dialog} aria-label={t("settings.manageProviders")}
        onCancel={(event) => {
          if (dialog.current?.querySelector(".provider-close:disabled")) event.preventDefault();
        }}
        onClose={() => setSetup(undefined)}>
        {setup && <OnboardingScreen setup={setup} />}
      </dialog>
    </>
  );
}
