import { ApiError } from "../../api/client";
import { useI18n } from "../../i18n";
import { apiFor } from "../../session/manager";
import { ErrorState } from "../ErrorState";
import { Icon } from "../Icon";
import { Advanced } from "./Advanced";
import { PAY_PER_USE_PROVIDER } from "./helpers";
import { TargetPicker } from "./model-fields/TargetPicker";
import { ModelProfileRow } from "./model-profiles/ModelProfileRow";
import { rowErrorKey } from "./model-profiles/rows";
import { useModelProfiles } from "./model-profiles/useModelProfiles";
import type { CatalogState } from "./useModelCatalog";

export function ModelProfilesManager({
  activeId,
  state,
  onDirtyChange,
  onOpenProviders,
}: {
  activeId: string;
  state: CatalogState;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenProviders: () => void;
}) {
  const { t } = useI18n();
  const editor = useModelProfiles(activeId, onDirtyChange);
  const { decision, dirty, expanded, invalid, rows, saving, status } = editor;
  const catalog = state.catalog ?? null;
  const loaded = catalog !== null && !state.failure;
  // Paid per request goes last, as in every other list.
  const providers = [...(catalog?.providers ?? [])].sort(
    (a, b) => Number(a.name === PAY_PER_USE_PROVIDER) - Number(b.name === PAY_PER_USE_PROVIDER),
  );
  const deciders = providers.filter((provider) => provider.decisionModels?.length);

  if (status === "loading") {
    return (
      <div className="settings-loading" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }
  if (status === "unavailable") return <p className="empty-note">{t("settings.modelProfilesUnavailable")}</p>;
  if (status === "failed") {
    return <ErrorState title={t("settings.modelProfilesLoadError")} cause={editor.failure} onRetry={editor.retry} />;
  }

  async function addModel({ provider, model }: { provider: string; model: string }) {
    try {
      await (await apiFor(activeId)).addCustomModel(provider, model);
    } catch (caught) {
      // Older servers have no list of added models, but their profiles accept any.
      if (!(caught instanceof ApiError && caught.status === 404)) throw caught;
    }
    void state.reload();
  }

  return (
    <div className="settings-subsection">
      <p className="field-hint">{t("settings.modelProfilesHint")}</p>
      {loaded && providers.length === 0 ? (
        <p className="profiles-no-provider">
          <span>{t("settings.profilesNoProvider")}</span>
          <button type="button" className="btn btn-soft btn-sm" onClick={onOpenProviders}>
            {t("settings.profilesOpenProviders")}
          </button>
        </p>
      ) : null}
      {rows.length === 0 ? <p className="empty-note">{t("settings.modelProfilesEmpty")}</p> : null}
      <div className="model-profile-list">
        {rows.map((row) => (
          <ModelProfileRow
            key={row.key}
            row={row}
            catalog={catalog}
            providers={providers}
            loaded={loaded}
            expanded={expanded.has(row.key)}
            errorKey={rowErrorKey(row, rows)}
            saving={saving}
            onToggle={() => editor.toggle(row.key)}
            onChange={(patch) => editor.change(row.key, patch)}
            onTargetChange={(side, patch) => editor.changeTarget(row.key, side, patch)}
            onAddModel={addModel}
            onRemove={() => editor.remove(row.key)}
          />
        ))}
      </div>
      {decision ? (
        <Advanced label={t("welcome.advanced")}>
          <fieldset className="model-profile-target">
            <legend className="field-label">{t("settings.decisionModel")}</legend>
            <p className="field-hint">{t("settings.decisionModelHint")}</p>
            <TargetPicker
              idPrefix="decision-model"
              providers={deciders.length > 0 ? deciders : providers}
              target={decision}
              optionsOf={(provider) =>
                (provider.decisionModels ?? []).map((id) => ({ id, label: id, provider: provider.name }))
              }
              emptyLabel={t("settings.decisionModelPlaceholder")}
              loaded={loaded}
              disabled={saving}
              onChange={editor.changeDecision}
            />
          </fieldset>
        </Advanced>
      ) : null}
      {editor.saveError ? <p className="error-text" role="alert">{editor.saveError}</p> : null}
      <div className={`settings-buttons settings-save model-profile-actions${dirty ? " is-dirty" : ""}`}>
        <button
          type="button"
          className="btn btn-soft btn-sm"
          disabled={saving}
          onClick={() => editor.add(providers.length === 1 ? (providers[0]?.name ?? "") : "")}
        >
          <Icon name="plus" size={15} />
          <span>{t("settings.modelProfileAdd")}</span>
        </button>
        <div className="model-profile-footer-actions">
          {dirty ? (
            <>
              <span role="status">{t("settings.unsaved")}</span>
              <button type="button" className="btn btn-ghost btn-sm" disabled={saving} onClick={editor.undo}>
                {t("settings.revert")}
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving || !dirty || invalid !== null}
            onClick={() => void editor.save()}
          >
            {saving ? <span className="spinner" aria-hidden="true" /> : null}
            {t("settings.modelProfilesSave")}
          </button>
        </div>
      </div>
    </div>
  );
}
