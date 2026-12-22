import { z } from "zod";

/** A downloadable release file: name inside the release, SHA-256 and size in bytes. */
export const UpdateAssetSchema = z.object({
  file: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  size: z.number().int().nonnegative(),
  /** Server packages only: hash of the dependencies locked in their package-lock.json. */
  depsHash: z.string().regex(/^[a-f0-9]{64}$/i).optional(),
  /** Server packages only: minimum Node.js version they run on, e.g. "22.16.0". */
  node: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
});
export type UpdateAsset = z.infer<typeof UpdateAssetSchema>;

/** Manifest published with every release as `kou-update.json`. */
export const UpdateManifestSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  notes: z.string().optional(),
  minAndroidVersionCode: z.number().int().nonnegative().optional(),
  desktop: UpdateAssetSchema.optional(),
  server: UpdateAssetSchema.optional(),
  /** Windows local-model runtime downloaded on first use of a local model. */
  localRuntime: UpdateAssetSchema.optional(),
  /** Ed25519 signature (base64) over the JSON of the manifest without this field. */
  signature: z.string().optional(),
});
export type UpdateManifest = z.infer<typeof UpdateManifestSchema>;

export const UpdateStateSchema = z.enum(["idle", "downloading", "ready", "applying", "failed"]);
export type UpdateState = z.infer<typeof UpdateStateSchema>;

/** What the server and the desktop app report about the update state of an instance. */
export const UpdateStatusSchema = z.object({
  current: z.string(),
  latest: z.string().nullable(),
  available: z.boolean(),
  notes: z.string().optional(),
  canUpdate: z.boolean(),
  state: UpdateStateSchema,
  /** A turn is running: the update is applied when it ends. */
  busy: z.boolean().optional(),
  error: z.string().optional(),
  checkedAt: z.string().optional(),
});
export type UpdateStatus = z.infer<typeof UpdateStatusSchema>;

/** Semantic version comparison: negative when a < b, zero when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const parts = (value: string): number[] =>
    value
      .trim()
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .slice(0, 3)
      .map((part) => {
        const parsed = Number.parseInt(part, 10);
        return Number.isFinite(parsed) ? parsed : 0;
      });
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
