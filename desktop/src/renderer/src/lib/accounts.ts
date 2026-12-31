import { ApiError, type KouApi } from "../api/client";
import type { ConnectorReport } from "../api/models";
import { connectorOf } from "../components/screens/helpers";
import type { Translate } from "../components/screens/helpers";

export interface SyncResult {
  sourceId: string;
  label: string;
  provider: string;
  /** Linked accounts can still have failed their test: then `ok` is false and `linked` is true. */
  linked: boolean;
  ok: boolean;
  reason: string | null;
}

export function accountReady(report: ConnectorReport): boolean {
  return report.sources.some((source) => source.status === "ready");
}

/** Links every ready source of these accounts, reporting each one as it finishes. */
export async function linkAccounts(
  api: KouApi,
  reports: ConnectorReport[],
  t: Translate,
  onProgress: (results: SyncResult[]) => void = () => undefined,
): Promise<SyncResult[]> {
  const results: SyncResult[] = [];
  for (const report of reports) {
    for (const source of report.sources.filter((entry) => entry.status === "ready")) {
      const result = { sourceId: source.id, label: source.label, provider: source.provider || report.id };
      try {
        const { credential, test } = await api.importConnector(connectorOf(source.id, report.id), source.id);
        const failed = test && !test.ok ? test : null;
        const model = failed?.model ? ` · ${failed.model}` : "";
        const error = failed?.error && failed.error !== "test_failed" ? failed.error : t("onboarding.providerTestUnknown");
        results.push({
          ...result,
          provider: credential.provider || result.provider,
          linked: true,
          ok: !failed,
          reason: failed ? `${error}${model}` : null,
        });
      } catch (caught) {
        const reason = caught instanceof ApiError ? caught.message : t("onboarding.providerImportFailed");
        results.push({ ...result, linked: false, ok: false, reason });
      }
      onProgress([...results]);
    }
  }
  return results;
}
