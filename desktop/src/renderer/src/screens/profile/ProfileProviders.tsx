import { ProviderLogo } from "../../components/ProviderLogo";
import { providerLabel } from "../../components/screens/helpers";
import { useModelCatalog } from "../../components/screens/useModelCatalog";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";

/** Which providers are linked; they are managed in Settings. */
export function ProfileProviders({ activeId }: { activeId: string }) {
  const { t } = useI18n();
  const openSettings = useAppStore((state) => state.openSettings);
  const { catalog } = useModelCatalog(activeId);
  return (
    <section className="profile-section identity-agent">
      <h2 className="section-title">{t("settings.manageProviders")}</h2>
      <div className="identity-provider">
        {catalog && catalog.providers.length > 0 && (
          <ul className="provider-linked">
            {catalog.providers.map((provider) => (
              <li key={provider.name}>
                <ProviderLogo provider={provider.name} label={providerLabel(provider)} size={24} />
                {providerLabel(provider)}
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="link-btn" onClick={() => openSettings("agent", "settings-providers")}>
          {t("profile.manageProviders")}
        </button>
      </div>
    </section>
  );
}
