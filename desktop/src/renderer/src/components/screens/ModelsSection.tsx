import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { useAppStore } from "../../store/app";
import { ModelProfilesManager } from "./ModelProfilesManager";
import { ProvidersPanel } from "./providers/ProvidersPanel";
import { useModelCatalog } from "./useModelCatalog";

const TABS = ["providers", "profiles"] as const;
type Tab = (typeof TABS)[number];
const PANELS: Record<Tab, string> = { providers: "settings-providers", profiles: "settings-model-profiles" };

/** Which providers are linked, and which model of them each profile uses. */
export function ModelsSection({
  activeId,
  local,
  onDirtyChange,
}: {
  activeId: string;
  local: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const focus = useAppStore((state) => state.settingsFocus);
  const request = useAppStore((state) => state.settingsSectionRequest);
  const state = useModelCatalog(activeId);
  const [chosen, setChosen] = useState<Tab | null>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const tab = chosen ?? (state.catalog?.providers.length === 0 ? "providers" : "profiles");

  useEffect(() => {
    const asked = TABS.find((name) => PANELS[name] === focus);
    if (asked) setChosen(asked);
  }, [focus, request]);

  function open(next: Tab) {
    setChosen(next);
    tabs.current?.querySelector<HTMLElement>(`#${PANELS[next]}-tab`)?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    const target = step ? TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]
      : event.key === "Home" ? TABS[0]
      : event.key === "End" ? TABS.at(-1)
      : undefined;
    if (!target) return;
    event.preventDefault();
    open(target);
  }

  return (
    <>
      <div ref={tabs} className="segmented models-tabs" role="tablist" aria-label={t("settings.sectionAgent")} onKeyDown={onKeyDown}>
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            role="tab"
            id={`${PANELS[name]}-tab`}
            className={`segmented-option${tab === name ? " is-selected" : ""}`}
            aria-selected={tab === name}
            aria-controls={PANELS[name]}
            tabIndex={tab === name ? 0 : -1}
            onClick={() => setChosen(name)}
          >
            {t(name === "providers" ? "settings.manageProviders" : "settings.modelProfiles")}
          </button>
        ))}
      </div>
      <div id={PANELS.providers} role="tabpanel" aria-labelledby={`${PANELS.providers}-tab`} tabIndex={-1} hidden={tab !== "providers"}>
        <ProvidersPanel activeId={activeId} local={local} state={state} />
      </div>
      <div id={PANELS.profiles} role="tabpanel" aria-labelledby={`${PANELS.profiles}-tab`} tabIndex={-1} hidden={tab !== "profiles"}>
        <ModelProfilesManager
          activeId={activeId}
          state={state}
          onDirtyChange={onDirtyChange}
          onOpenProviders={() => open("providers")}
        />
      </div>
    </>
  );
}
