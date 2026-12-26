// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryModelsStatus } from "../../src/renderer/src/api/models";
import { DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL } from "../../src/renderer/src/api/models";
import { MemoryFields } from "../../src/renderer/src/components/screens/MemoryFields";
import {
  DEFAULT_MEMORY_DRAFT,
  type MemoryDraft,
} from "../../src/renderer/src/components/screens/memory";

afterEach(() => {
  cleanup();
});

function setup(
  draft: MemoryDraft = DEFAULT_MEMORY_DRAFT,
  extra: Partial<React.ComponentProps<typeof MemoryFields>> = {},
) {
  const onChange = vi.fn();
  render(<MemoryFields idPrefix="test" draft={draft} onChange={onChange} {...extra} />);
  return onChange;
}

describe("MemoryFields", () => {
  it("keeps embeddings always on and lets the reranker be disabled", () => {
    const onChange = setup();
    const groups = document.querySelectorAll("fieldset");
    expect(groups).toHaveLength(2);
    const embedderOptions = Array.from(
      groups[0]!.querySelectorAll<HTMLInputElement>("input[type=radio]"),
    ).map((input) => input.value);
    expect(embedderOptions).toEqual(["local", "http"]);
    const rerankerOptions = Array.from(
      groups[1]!.querySelectorAll<HTMLInputElement>("input[type=radio]"),
    ).map((input) => input.value);
    expect(rerankerOptions).toEqual(["local", "http"]);

    fireEvent.click(screen.getByRole("switch", { name: "Reorder the results" }));
    expect(onChange).toHaveBeenCalledWith({ rerankerEnabled: false });
    fireEvent.click(groups[0]!.querySelector("input[value=http]")!);
    expect(onChange).toHaveBeenCalledWith({ embedderProvider: "http" });
  });

  it("shows the local model names and download status", () => {
    const models: MemoryModelsStatus = {
      embedder: { state: "downloading", progress: 0.4, model: DEFAULT_EMBEDDING_MODEL, error: "" },
      reranker: { state: "ready", progress: 1, model: DEFAULT_RERANKER_MODEL, error: "" },
    };
    setup(DEFAULT_MEMORY_DRAFT, { models });
    expect((screen.getByLabelText("Local model", { selector: "#test-memory-embedder-local-model" }) as HTMLInputElement).value).toBe(
      DEFAULT_EMBEDDING_MODEL,
    );
    expect(screen.getByText("Downloading 40%")).toBeTruthy();
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText(/596 MB/)).toBeTruthy();
    expect(screen.getByText(/uses 1.2 GB/)).toBeTruthy();
  });

  it("retries a failed local download with the matching model", () => {
    const onPrepare = vi.fn();
    setup(
      { ...DEFAULT_MEMORY_DRAFT, rerankerEnabled: false },
      {
        models: {
          embedder: { state: "error", progress: null, model: DEFAULT_EMBEDDING_MODEL, error: "offline" },
          reranker: { state: "idle", progress: null, model: DEFAULT_RERANKER_MODEL, error: "" },
        },
        onPrepare,
      },
    );
    expect(screen.getByText("offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry download" }));
    expect(onPrepare).toHaveBeenCalledWith({ embedderModel: DEFAULT_EMBEDDING_MODEL });
    cleanup();
    const rerankerPrepare = vi.fn();
    setup(
      { ...DEFAULT_MEMORY_DRAFT, embedderProvider: "http" },
      {
        models: {
          embedder: { state: "idle", progress: null, model: DEFAULT_EMBEDDING_MODEL, error: "" },
          reranker: { state: "error", progress: null, model: DEFAULT_RERANKER_MODEL, error: "boom" },
        },
        onPrepare: rerankerPrepare,
      },
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry download" }));
    expect(rerankerPrepare).toHaveBeenCalledWith({ rerankerModel: DEFAULT_RERANKER_MODEL });
  });

  it("shows endpoint fields and validation for an external embedder", () => {
    const onChange = setup({ ...DEFAULT_MEMORY_DRAFT, embedderProvider: "http" });
    expect(screen.getByText("Enter the base URL of the search service.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Base URL"), {
      target: { value: "https://embed.example.test/v1" },
    });
    expect(onChange).toHaveBeenCalledWith({ embedderBaseUrl: "https://embed.example.test/v1" });
    expect(screen.getByText("API key optional")).toBeTruthy();
    cleanup();
    const modelChange = setup({
      ...DEFAULT_MEMORY_DRAFT,
      embedderProvider: "http",
      embedderBaseUrl: "https://embed.example.test/v1",
    });
    expect(screen.getByText("Enter the search model.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "embed-1" } });
    expect(modelChange).toHaveBeenCalledWith({ embedderModel: "embed-1" });
  });

  it("shows key controls for a saved external key and validates the reranker endpoint", () => {
    const onChange = setup({
      ...DEFAULT_MEMORY_DRAFT,
      embedderProvider: "http",
      embedderBaseUrl: "https://embed.example.test/v1",
      embedderModel: "embed-1",
      embedderHasKey: true,
      rerankerProvider: "http",
      rerankerBaseUrl: "",
      rerankerModel: "rerank-1",
    });
    expect(screen.getByText("Configured")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(onChange).toHaveBeenCalledWith({ embedderClearKey: true, embedderApiKey: "" });
    expect(screen.getByText("Enter the base URL of the reranker service.")).toBeTruthy();
  });

});
