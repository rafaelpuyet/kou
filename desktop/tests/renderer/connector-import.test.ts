import { describe, expect, it } from "vitest";
import { parseConnectorImport, parseConnectorReport } from "../../src/renderer/src/api/models";

describe("parseConnectorReport", () => {
  it("keeps expired sessions as ready with their detail and does not invent an expired status", () => {
    const report = parseConnectorReport({
      id: "synthetic",
      label: "Synthetic",
      found: true,
      sources: [
        { id: "s1", label: "Session", status: "ready", detail: "session-expired" },
        { id: "s2", label: "Legacy", status: "expired" },
      ],
    });
    expect(report.sources[0]).toMatchObject({ status: "ready", detail: "session-expired" });
    expect(report.sources[1]).toMatchObject({ status: "unknown" });
  });
});

describe("parseConnectorImport", () => {
  it("discards apiKey and env returned by legacy servers", () => {
    const parsed = parseConnectorImport({
      provider: "synthetic",
      baseURL: "https://api.example.com/v1",
      api: "openai-completions",
      apiKey: "sk-synthetic-secret-111",
      models: ["synthetic-model"],
      env: { SYNTHETIC_ACCOUNT: "acct-synthetic-secret-222" },
      test: { ok: true, model: "synthetic-model", ms: 12 },
    });
    expect(parsed).toEqual({
      credential: {
        provider: "synthetic",
        baseUrl: "https://api.example.com/v1",
        api: "openai-completions",
        apiKey: "",
        models: ["synthetic-model"],
        env: {},
      },
      test: { ok: true, model: "synthetic-model", ms: 12, error: null },
    });
    expect(JSON.stringify(parsed)).not.toContain("synthetic-secret");
  });
});
