import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { resolveTray } from "../../src/main/tray-state";

describe("Windows notification surfaces", () => {
  it("keeps the same Kou logo at rest and while working, with work on the taskbar", () => {
    const idle = resolveTray({ working: false, unread: 0, attention: 0 });
    const working = resolveTray({ working: true, unread: 0, attention: 0 }, "es");
    expect(idle).toEqual({ file: "normal.ico", overlay: null, progress: -1, description: "" });
    expect(working).toEqual({
      file: idle.file,
      overlay: null,
      progress: 2,
      description: "Trabajando…",
    });
    const logo = readFileSync(new URL("../../resources/tray/perseus.ico", import.meta.url));
    expect(readFileSync(new URL("../../resources/icon.ico", import.meta.url)).equals(logo)).toBe(
      true,
    );
    expect(
      readFileSync(new URL("../../resources/tray.ico", import.meta.url)).equals(
        readFileSync(new URL("../../resources/tray/normal.ico", import.meta.url)),
      ),
    ).toBe(true);
  });

  it("announces a pending action with a numeric overlay and in the tray", () => {
    const state = resolveTray({ working: true, unread: 3, attention: 1 }, "es");
    expect(state.file).toBe("dot.ico");
    expect(state.overlay).toBe("unread-3.ico");
    expect(state.progress).toBe(2);
    expect(state.description).toBe("Requiere tu atención · Trabajando… · 3 notificaciones sin leer");
    const pending = resolveTray({ working: false, unread: 0, attention: 2 });
    expect(pending.file).toBe("dot.ico");
    expect(pending.overlay).toBe("unread-2.ico");
    expect(pending.description).toBe("Action needed");
  });

  it("keeps only a dot in the tray, even when a count and work coincide", () => {
    for (const unread of [1, 9, 10, 42]) {
      const state = resolveTray({ working: true, unread, attention: 0 });
      expect(state.file).toBe("dot.ico");
      expect(state.overlay).toBe(unread > 9 ? "unread-many.ico" : `unread-${unread}.ico`);
      for (const icon of [state.file, state.overlay]) {
        expect(existsSync(new URL(`../../resources/tray/${icon}`, import.meta.url))).toBe(true);
      }
    }
    expect(resolveTray({ working: false, unread: 1, attention: 0 }).description).toBe(
      "1 unread notification",
    );
  });
});
