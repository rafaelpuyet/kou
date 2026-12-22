import { KouAvatar } from "../components/KouAvatar";
import { useI18n } from "../i18n";

export function WelcomeFace({ working = false }: { working?: boolean }) {
  return (
    <div className="welcome-face" aria-hidden="true">
      <svg aria-hidden="true" viewBox="-32 -32 96 96" fill="none" stroke="currentColor">
        {[1.3, 1.65, 2.1, 2.65, 3.3, 4].map((scale) => (
          <circle cx="16" cy="16" r={scale * 14} key={scale} opacity={0.38 / scale} />
        ))}
      </svg>
      <KouAvatar identity="kou" size={112} className={working ? "is-working" : undefined} />
    </div>
  );
}

export function ShellScreen() {
  const { t } = useI18n();
  return (
    <div className="shell">
      <div className="shell-glow" aria-hidden="true" />
      <div className="shell-center">
        <WelcomeFace working />
        <h1 className="shell-title">{t("shell.emptyTitle")}</h1>
        <p className="shell-subtitle">{t("shell.emptySubtitle")}</p>
      </div>
    </div>
  );
}
