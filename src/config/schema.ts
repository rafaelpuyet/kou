import { z } from "zod";

const ActionRuleSchema = z.enum(["auto", "ask", "deny"]);

/** Per-tool rule: legacy string for the whole tool, or an object keyed by action with an
 *  optional `*` default. */
const ToolRuleSchema = z.union([
  z.enum(["ask", "deny"]),
  z.record(z.string(), ActionRuleSchema),
]);

const PermissionsSchema = z.object({
  tools: z.record(z.string(), ToolRuleSchema).optional(),
  exec: z
    .object({
      // Glob patterns over the full shell command: matching commands ask or are denied.
      ask: z.array(z.string()).optional(),
      deny: z.array(z.string()).optional(),
    })
    .optional(),
});

const ModelTargetSchema = z.object({
  provider: z.string().default(""),
  model: z.string().default(""),
  reasoning: z.string().default("provider-default"),
  contextWindow: z.number().int().positive().nullable().default(null),
});

/** Named model profiles: provider + model for the primary and the optional fallback. */
const ModelProfileSchema = z.object({
  name: z.string().default(""),
  primary: ModelTargetSchema.default({
    provider: "",
    model: "",
    reasoning: "provider-default",
    contextWindow: null,
  }),
  fallback: ModelTargetSchema.nullable().default(null),
});

export const ConfigSchema = z.object({
  modelProfiles: z.record(z.string(), ModelProfileSchema).default({}),
  /** Global decision model for codemode `classify`; never a chat model. */
  decisionModel: z
    .object({
      provider: z.string().default(""),
      model: z.string().default(""),
    })
    .default({ provider: "", model: "" }),
  /** Context window fallback in tokens when the model catalog carries none. */
  contextWindow: z.coerce.number().int().positive().optional(),
  /** Compaction threshold as a fraction of the context window. */
  compactionThreshold: z.coerce.number().gt(0).lte(1).default(0.8),
  dataDir: z.string().min(1),
  memoryDir: z.string().default("memory"),
  timezone: z.string().default(""),
  permissions: PermissionsSchema.default({}),
  memory: z
    .object({
      userCharLimit: z.coerce.number().int().positive().default(1375),
      memoryCharLimit: z.coerce.number().int().positive().default(2200),
    })
    .default({ userCharLimit: 1375, memoryCharLimit: 2200 }),
  /** Embedding endpoint for memory_search; defaults to an in-process ONNX model (always on). */
  embeddings: z
    .object({
      baseUrl: z.string().default(""),
      model: z.string().default(""),
      apiKey: z.string().default(""),
      provider: z.enum(["local", "http", "auto"]).default("auto"),
    })
    .default({ baseUrl: "", model: "", apiKey: "", provider: "auto" }),
  /** Background subagents (delegate_task): how long an idle session lives. No deadline, by design. */
  subagents: z
    .object({ ttlHours: z.coerce.number().int().positive().default(8) })
    .default({ ttlHours: 8 }),
  /** Reranker endpoint for memory_search; falls back to an in-process ONNX reranker. */
  reranker: z
    .object({
      baseUrl: z.string().default(""),
      model: z.string().default(""),
      apiKey: z.string().default(""),
      provider: z.enum(["local", "http", "auto", "off"]).default("auto"),
    })
    .default({ baseUrl: "", model: "", apiKey: "", provider: "auto" }),
  /** Voice out: which engine speaks, its voice/language/speed, and the engines the person adds. */
  voice: z
    .object({
      provider: z.string().default("phonon"),
      voice: z.string().default(""),
      language: z.string().default("en"),
      speed: z.coerce.number().positive().max(3).default(1.0),
      providers: z
        .record(
          z.string(),
          z.object({
            command: z.string().min(1),
            args: z.array(z.string()).default(["{text}", "{output}"]),
            format: z.enum(["mp3", "wav"]).default("mp3"),
          }),
        )
        .default({}),
    })
    .default({ provider: "phonon", voice: "", language: "en", speed: 1.0, providers: {} }),
});

export type KouConfig = z.infer<typeof ConfigSchema>;

export const defaults: KouConfig = {
  modelProfiles: {},
  decisionModel: { provider: "", model: "" },
  dataDir: "./data",
  memoryDir: "memory",
  compactionThreshold: 0.8,
  timezone: "",
  permissions: {},
  memory: {
    userCharLimit: 1375,
    memoryCharLimit: 2200,
  },
  embeddings: {
    baseUrl: "",
    model: "",
    apiKey: "",
    provider: "auto",
  },
  reranker: {
    baseUrl: "",
    model: "",
    apiKey: "",
    provider: "auto",
  },
  voice: {
    provider: "phonon",
    voice: "",
    language: "en",
    speed: 1.0,
    providers: {},
  },
  subagents: {
    ttlHours: 8,
  },
};

