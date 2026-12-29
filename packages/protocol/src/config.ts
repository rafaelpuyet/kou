import { z } from "zod";
import { RoutineTitleCodeSchema } from "./common.js";

export const RoutineSchema = z.looseObject({
  id: z.string().optional(),
  name: z.string(),
  titleCode: RoutineTitleCodeSchema.optional(),
  schedule: z.string(),
  next: z.string().nullable(),
  paused: z.boolean(),
  system: z.boolean(),
  prompt: z.string().optional(),
  modelProfile: z.string().optional(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const RoutinesResponseSchema = z.looseObject({
  routines: z.array(RoutineSchema),
});
export type RoutinesResponse = z.infer<typeof RoutinesResponseSchema>;

/** An empty profile makes the routine follow its session again. The answer is a RoutinesResponse. */
export const SetRoutineProfileRequestSchema = z.strictObject({
  id: z.string(),
  profile: z.string(),
});
export type SetRoutineProfileRequest = z.infer<typeof SetRoutineProfileRequestSchema>;

export const ConfigResponseSchema = z.looseObject({
  model: z.string(),
  reasoning: z.string(),
});
export type ConfigResponse = z.infer<typeof ConfigResponseSchema>;

export const ConfigPatchSchema = z.looseObject({
  model: z.string().optional(),
  reasoning: z.string().optional(),
});
export type ConfigPatch = z.infer<typeof ConfigPatchSchema>;

export const VoiceSettingsSchema = z.looseObject({
  provider: z.string(),
  voice: z.string(),
  language: z.string(),
  speed: z.number(),
});
export type VoiceSettings = z.infer<typeof VoiceSettingsSchema>;

export const SttSettingsSchema = z.looseObject({
  provider: z.string(),
  language: z.string(),
  hasKey: z.boolean(),
});
export type SttSettings = z.infer<typeof SttSettingsSchema>;

export const SettingsSnapshotSchema = z.looseObject({
  voice: VoiceSettingsSchema,
  stt: SttSettingsSchema,
  compactionThreshold: z.number().optional(),
  telemetry: z.looseObject({ enabled: z.boolean() }).optional(),
});
export type SettingsSnapshot = z.infer<typeof SettingsSnapshotSchema>;

export const SettingsResponseSchema = z.union([SettingsSnapshotSchema, z.looseObject({})]);
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

export const ProviderPatchSchema = z.looseObject({
  name: z.string().optional(),
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
});
export type ProviderPatch = z.infer<typeof ProviderPatchSchema>;

export const ProviderRemoveRequestSchema = z.strictObject({
  name: z.string(),
});
export type ProviderRemoveRequest = z.infer<typeof ProviderRemoveRequestSchema>;

/** Adds (POST) or removes (DELETE) a model id on `/providers/custom-models`. The id may contain `/`. */
export const CustomModelRequestSchema = z.strictObject({
  provider: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
});
export type CustomModelRequest = z.infer<typeof CustomModelRequestSchema>;

/** A provider with its own key. Only the server's computer sends it, on `PUT /providers/keyed` or as the
 *  `KOU_PROVIDERS` array at startup. `/` separates provider and model, so the id has none. */
export const KeyedProviderSchema = z.strictObject({
  provider: z.string().trim().regex(/^[A-Za-z0-9][^/\p{Cc}]{0,63}$/u),
  label: z.string().trim().max(100).optional(),
  baseURL: z.string().trim(),
  apiKey: z.string().trim(),
  api: z.enum(["openai-completions", "openai-responses"]).optional(),
});
export type KeyedProvider = z.infer<typeof KeyedProviderSchema>;

export const KeyedProviderRemoveRequestSchema = KeyedProviderSchema.pick({ provider: true });
export type KeyedProviderRemoveRequest = z.infer<typeof KeyedProviderRemoveRequestSchema>;

export const SettingsPatchSchema = z.strictObject({
  voice: z.unknown().optional(),
  stt: z.unknown().optional(),
  memory: z.unknown().optional(),
  compactionThreshold: z.number().optional(),
  telemetry: z.unknown().optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

export const CatalogModelSchema = z.looseObject({
  id: z.string(),
  context: z.number().optional(),
  images: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  /** Published by the provider, from less to more; absent when it does not say. */
  reasoningLevels: z.array(z.string()).optional(),
  free: z.boolean().optional(),
  /** Added by hand because the provider does not publish it. */
  custom: z.boolean().optional(),
});
export type CatalogModel = z.infer<typeof CatalogModelSchema>;

export const CatalogProviderSchema = z.looseObject({
  name: z.string(),
  baseURL: z.string(),
  models: z.array(CatalogModelSchema),
  /** Decision models published beside the chat list; absent when the provider has none. */
  decisionModels: z.array(z.string()).optional(),
  /** A linked account, a key typed on the server's computer, or the owner's own configuration. Absent on older servers. */
  origin: z.enum(["account", "key", "config"]).optional(),
  /** Name the person gave to a provider with its own key. */
  label: z.string().optional(),
});
export type CatalogProvider = z.infer<typeof CatalogProviderSchema>;

/** One global decision model `{ provider, model }`; both empty means unconfigured. */
export const DecisionModelSchema = z
  .strictObject({
    provider: z.string().trim(),
    model: z.string().trim(),
  })
  .refine((value) => (value.provider === "") === (value.model === ""), {
    message: "provider and model must both be set or both be empty",
  });
export type DecisionModel = z.infer<typeof DecisionModelSchema>;

export const ModelCatalogResponseSchema = z.looseObject({
  providers: z.array(CatalogProviderSchema),
  levels: z.array(z.string()),
  current: z.looseObject({
    model: z.string(),
    reasoning: z.string(),
  }),
});
export type ModelCatalogResponse = z.infer<typeof ModelCatalogResponseSchema>;

/** An official client on the server's computer that Kou runs with the plan signed in there. Credentials,
 *  account and client output never travel. */
export const OfficialClientSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  installed: z.boolean(),
  signedIn: z.boolean(),
  version: z.string().optional(),
  enabled: z.boolean(),
});
export type OfficialClient = z.infer<typeof OfficialClientSchema>;

export const OfficialClientsResponseSchema = z.looseObject({ clients: z.array(OfficialClientSchema) });
export type OfficialClientsResponse = z.infer<typeof OfficialClientsResponseSchema>;

/** `PUT /clients/:id`. It answers the changed client, or 400 with an `OfficialClientError`. */
export const OfficialClientPatchSchema = z.strictObject({
  enabled: z.boolean().optional(),
});
export type OfficialClientPatch = z.infer<typeof OfficialClientPatchSchema>;

export const OfficialClientErrorSchema = z.enum(["not_installed", "signed_out", "name_taken"]);
export type OfficialClientError = z.infer<typeof OfficialClientErrorSchema>;

/** One of the periods a plan is limited by. */
export const PlanWindowSchema = z.looseObject({
  /** Length of the period: 300 is five hours and 10080 a week. */
  minutes: z.number().optional(),
  /** What it covers, when it is not the whole plan. */
  name: z.string().optional(),
  usedPercent: z.number(),
  resetsAt: z.string().optional(),
});
export type PlanWindow = z.infer<typeof PlanWindowSchema>;

/** `GET /clients/limits`: how much is left of each plan in use. */
export const PlanLimitsSchema = z.looseObject({
  id: z.string(),
  /** The plan, as the service names it. */
  plan: z.string().optional(),
  /** Absent when the client could not say. */
  windows: z.array(PlanWindowSchema).optional(),
});
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;

export const PlanLimitsResponseSchema = z.looseObject({ clients: z.array(PlanLimitsSchema) });
export type PlanLimitsResponse = z.infer<typeof PlanLimitsResponseSchema>;

export const ConnectorDeclarationSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  reads: z.array(z.string()),
});
export type ConnectorDeclaration = z.infer<typeof ConnectorDeclarationSchema>;

export const ConnectorSourceSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["key", "oauth"]),
  status: z.enum(["ready", "unreadable", "unrouted", "unsupported"]),
  provider: z.string().optional(),
  expiresAt: z.string().optional(),
  detail: z.string().optional(),
});
export type ConnectorSource = z.infer<typeof ConnectorSourceSchema>;

export const ConnectorReportSchema = z.looseObject({
  id: z.string(),
  label: z.string(),
  reads: z.array(z.string()),
  found: z.boolean(),
  sources: z.array(ConnectorSourceSchema),
  detail: z.string().optional(),
});
export type ConnectorReport = z.infer<typeof ConnectorReportSchema>;

export const ConnectorEntrySchema = z.union([ConnectorReportSchema, ConnectorDeclarationSchema]);
export type ConnectorEntry = z.infer<typeof ConnectorEntrySchema>;

export const ConnectorsQuerySchema = z.looseObject({
  detect: z.string().optional(),
});
export type ConnectorsQuery = z.infer<typeof ConnectorsQuerySchema>;

export const ConnectorsResponseSchema = z.looseObject({
  connectors: z.array(ConnectorEntrySchema),
});
export type ConnectorsResponse = z.infer<typeof ConnectorsResponseSchema>;

export const ConnectorImportRequestSchema = z.strictObject({
  connector: z.string(),
  source: z.string(),
});
export type ConnectorImportRequest = z.infer<typeof ConnectorImportRequestSchema>;

export const CredentialTestSchema = z.looseObject({
  ok: z.boolean(),
  model: z.string(),
  ms: z.number(),
  error: z.string().optional(),
});
export type CredentialTest = z.infer<typeof CredentialTestSchema>;

const connectorCredentialFields = {
  provider: z.string(),
  baseURL: z.string(),
  api: z.string(),
  apiKeyEnv: z.string(),
  apiKey: z.string(),
  models: z.array(z.string()),
  env: z.record(z.string(), z.string()).optional(),
};

export const ConnectorCredentialSchema = z.looseObject(connectorCredentialFields);
export type ConnectorCredential = z.infer<typeof ConnectorCredentialSchema>;

export const ConnectorImportResponseSchema = z.looseObject({
  ...connectorCredentialFields,
  test: CredentialTestSchema.optional(),
});
export type ConnectorImportResponse = z.infer<typeof ConnectorImportResponseSchema>;

/** The server that owns the manifest validates the permissions themselves. */
export const McpAccessRequestSchema = z.strictObject({
  name: z.string(),
  kouAccess: z.unknown(),
});
export type McpAccessRequest = z.infer<typeof McpAccessRequestSchema>;

export const ProviderModelsRequestSchema = z.strictObject({
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
  api: z.string().optional(),
});
export type ProviderModelsRequest = z.infer<typeof ProviderModelsRequestSchema>;

export const ProviderModelsResponseSchema = z.looseObject({
  models: z.array(z.string()),
});
export type ProviderModelsResponse = z.infer<typeof ProviderModelsResponseSchema>;

/** With `provider`, tests a model of a linked provider with its saved credential; otherwise a custom address. */
export const ProviderProbeRequestSchema = z.strictObject({
  provider: z.string().optional(),
  baseURL: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  api: z.string().optional(),
});
export type ProviderProbeRequest = z.infer<typeof ProviderProbeRequestSchema>;

export const ProviderProbeResponseSchema = CredentialTestSchema;
export type ProviderProbeResponse = CredentialTest;
