// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../../src/renderer/src/lib/markdown";

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("agent markdown bubbles", () => {
  it("renders headings, task lists, tables, code with copy and alerts as structured blocks", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const markdown = [
      "## Estado de la entrega",
      "",
      "- [x] Respaldo generado",
      "- [ ] Prueba en dispositivo físico",
      "",
      "| Archivo | Riesgo |",
      "| --- | --- |",
      "| `src/app/turn-stream.ts` | bajo |",
      "",
      "> [!WARNING]",
      "> No publiques el instalador sin correr las pruebas.",
      "",
      "```ts",
      "const retries = 3;",
      "```",
    ].join("\n");

    const { container } = render(<Markdown text={markdown} />);

    expect(container.querySelectorAll("h2")).toHaveLength(1);
    expect(container.querySelectorAll("li.task-list-item")).toHaveLength(2);
    expect(container.querySelector(".md-table table th")?.textContent).toBe("Archivo");
    expect(container.querySelector(".md-callout-warn .md-callout-label")?.textContent).toBe(
      "Warning",
    );
    expect(container.querySelector(".md-code-head")?.textContent).toContain("ts");

    const copy = screen.getByRole("button", { name: "Copy" });
    fireEvent.click(copy);
    expect(writeText).toHaveBeenCalledWith("const retries = 3;");
    await waitFor(() => expect(copy.textContent).toContain("Copied"));
  });

  it("turns legacy inline bullets into list items without touching fenced code", () => {
    const markdown = [
      "Anotadas:",
      "",
      "• Represas: capas del río. • Corte del terreno: roca bajo los pies.",
      "",
      "```txt",
      "• sin tocar",
      "```",
    ].join("\n");

    const { container } = render(<Markdown text={markdown} />);
    const items = container.querySelectorAll("ul li");

    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe("Represas: capas del río.");
    expect(items[1]?.textContent).toBe("Corte del terreno: roca bajo los pies.");
    expect(container.querySelector("pre code")?.textContent).toContain("• sin tocar");
  });
});
