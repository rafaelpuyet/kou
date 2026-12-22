// Model profile resolution: the session's profile (or the default one), provider+model
// targets, reasoning and context overrides, and the fallback pair.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelsSubsystem } from "./app-models.js";
import type { AppBase } from "../app-bootstrap.js";
import { loadConfig } from "../../config/index.js";
import { createSession, setSessionProfile } from "../../session/index.js";
import { withDir } from "../../testing/tmp.js";
import { withEnv } from "../../testing/toolkit.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

async function modelsFor(dir: string, config: unknown) {
  await writeFile(join(dir, "kou.config.json"), JSON.stringify(config), "utf-8");
  const cfg = await withEnv(
    { DATA_DIR: undefined, MEMORY_DIR: undefined, MODEL: undefined, PROVIDER: undefined, BASE_URL: undefined, API_KEY: undefined, FALLBACK_MODEL: undefined },
    async () => loadConfig(dir),
  );
  return createModelsSubsystem({ config: cfg, dataDir: dir } as AppBase);
}

describe("model profile resolution", () => {
  it("resolves the default profile, a named profile, the session's profile and the fallback pair", () =>
    withDir("kou-model-resolve-", async (dir) => {
      const models = await modelsFor(dir, {
        dataDir: dir,
        modelProfiles: {
          default: {
            name: "Base",
            primary: { provider: "openai", model: "gpt-base", reasoning: "high", contextWindow: 50000 },
            fallback: null,
          },
          rapido: {
            name: "Rapido",
            primary: { provider: "oc-go", model: "deepseek-flash" },
            fallback: { provider: "openai", model: "gpt-mini", reasoning: "low", contextWindow: 8000 },
          },
        },
      });
      const byDefault = models.resolveModel();
      assert.deepEqual(
        [byDefault.profile, byDefault.model, byDefault.fallback, byDefault.reasoning, byDefault.contextWindowOverride, byDefault.modelError],
        ["default", "openai/gpt-base", "", "high", 50000, undefined],
      );
      const byName = models.resolveModel({ profile: "Rapido" });
      assert.deepEqual(
        [byName.profile, byName.model, byName.fallback, byName.reasoning, byName.fallbackReasoning, byName.fallbackContextWindowOverride],
        ["rapido", "oc-go/deepseek-flash", "openai/gpt-mini", "provider-default", "low", 8000],
      );
      const session = createSession(dir, "Trabajo");
      assert.equal(models.resolveModel({ sessionId: session.id }).profile, "default", "a new session uses the default profile");
      setSessionProfile(dir, session.id, "rapido");
      assert.equal(models.resolveModel({ sessionId: session.id }).profile, "rapido", "the session's own profile wins over the default");
      assert.equal(models.resolveModel({ sessionId: session.id, profile: "default" }).profile, "default", "an explicit profile wins over the session");
      const unknown = models.resolveModel({ profile: "missing" });
      assert.equal(unknown.model, "");
      assert.match(unknown.modelError ?? "", /unknown model profile "missing".*Base, Rapido/);
      const renamed = await models.replaceModelProfiles({
        ...models.modelProfiles,
        rapido: { ...models.modelProfiles["rapido"]!, name: "Veloz" },
      }).then(() => models.resolveModel({ sessionId: session.id }));
      assert.equal(renamed.profile, "rapido", "renaming a profile keeps sessions pointing at its stable id");
      assert.equal(renamed.profileName, "Veloz");
      assert.deepEqual(models.profileNames, ["Base", "Veloz"], "the live name list reflects the rename");
    }));

  it("reports an unconfigured default profile as no model configured", () =>
    withDir("kou-model-empty-", async (dir) => {
      const models = await modelsFor(dir, { dataDir: dir });
      assert.equal(models.resolveModel().modelError, "No model configured");
      assert.equal(models.profileNames[0], "Default", "the default profile always exists");
    }));
});
