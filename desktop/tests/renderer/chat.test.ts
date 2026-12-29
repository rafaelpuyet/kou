import { describe, expect, it } from "vitest";
import {
  parseHistoryMessage,
  parseTodoSummary,
} from "../../src/renderer/src/api/models";
import { formatDueDate, parseDueDate } from "../../src/renderer/src/lib/format";
import {
  buildTimelineRows,
  messageDisplayText,
  replyPreview,
  searchMatchKeys,
  splitHighlight,
} from "../../src/renderer/src/components/chat/helpers";
import {
  historyItem,
  type AssistantMessageItem,
  type TimelineItem,
  type UserMessageItem,
} from "../../src/renderer/src/store/chat";

function user(key: string, text: string, at: number): UserMessageItem {
  return { kind: "user", key, id: Number(key.replace(/\D/g, "")) || 0, text, at, attachments: [] };
}

function assistant(key: string, text: string, at: number): AssistantMessageItem {
  return {
    kind: "assistant",
    key,
    id: Number(key.replace(/\D/g, "")) || 0,
    text,
    at,
    attachments: [],
  };
}

describe("chat timeline rows", () => {
  it("inserts day separators and groups consecutive bubbles from the same side", () => {
    const dayOne = new Date(2026, 0, 10, 10, 0).getTime();
    const dayTwo = new Date(2026, 0, 11, 9, 0).getTime();
    const items: TimelineItem[] = [
      user("e-1", "hola", dayOne),
      user("e-2", "otra vez", dayOne + 60_000),
      assistant("e-3", "respuesta", dayOne + 120_000),
      assistant("e-4", "sigo", dayTwo),
      assistant("e-5", "y sigo", dayTwo + 60_000),
    ];
    const rows = buildTimelineRows(items);
    expect(rows.filter((row) => row.type === "day")).toHaveLength(2);
    const itemRows = rows.filter((row) => row.type === "item");
    expect(itemRows.map((row) => row.key)).toEqual(["e-1", "e-2", "e-3", "e-4", "e-5"]);
    const byKey = new Map(itemRows.map((row) => [row.key, row]));
    expect(byKey.get("e-1")).toMatchObject({ joinedTop: false, joinedBottom: true });
    expect(byKey.get("e-2")).toMatchObject({ joinedTop: true, joinedBottom: false });
    expect(byKey.get("e-3")).toMatchObject({ joinedTop: false, joinedBottom: false });
    expect(byKey.get("e-4")).toMatchObject({ joinedTop: false, joinedBottom: true });
    expect(byKey.get("e-5")).toMatchObject({ joinedTop: true, joinedBottom: false });
  });

  it("says the time once per run, until the other side answers, a pause or a call", () => {
    const at = new Date(2026, 0, 10, 10, 0).getTime();
    const minute = 60_000;
    const items: TimelineItem[] = [
      user("e-1", "one", at),
      user("e-2", "two", at + minute),
      assistant("e-3", "looking", at + 2 * minute),
      { kind: "tool", key: "e-4", id: 4, tool: "browser", detail: "", at: at + 2 * minute },
      assistant("e-5", "found it", at + 3 * minute),
      assistant("e-6", "one more thing", at + 30 * minute),
      { kind: "call", key: "e-7", id: 7, at: at + 31 * minute } as TimelineItem,
      assistant("e-8", "after the call", at + 32 * minute),
    ];
    const ends = buildTimelineRows(items).flatMap((row) => (row.type === "item" && row.endsRun ? [row.key] : []));
    expect(ends.filter((key) => key !== "e-4" && key !== "e-7")).toEqual(["e-2", "e-5", "e-6", "e-8"]);
  });

  it("breaks grouping across different senders and non-message items", () => {
    const at = new Date(2026, 0, 10, 10, 0).getTime();
    const items: TimelineItem[] = [
      user("e-1", "uno", at),
      { kind: "tool", key: "e-2", id: 2, tool: "shell", detail: "ls", at: at + 1000 },
      user("e-3", "dos", at + 2000),
      { kind: "assistant", key: "e-4", id: 4, text: "aviso", at: at + 3000, attachments: [], notice: true },
    ];
    const rows = buildTimelineRows(items).filter((row) => row.type === "item");
    for (const row of rows) {
      expect(row.joinedTop).toBe(false);
      expect(row.joinedBottom).toBe(false);
    }
  });
});

describe("chat search and display", () => {
  it("matches case and accent insensitively, highlights and strips markers", () => {
    const at = 1_700_000_000_000;
    const items: TimelineItem[] = [
      user("e-1", "Hola mundo", at),
      assistant("e-2", "Una Canción bonita", at + 1),
      user("e-3", "nada que ver", at + 2),
    ];
    expect(searchMatchKeys(items, "CANCION")).toEqual(["e-2"]);
    expect(searchMatchKeys(items, "   ")).toEqual([]);
    const segments = splitHighlight("Hola hola HÓLA", "hola");
    expect(segments.map((segment) => segment.text).join("")).toBe("Hola hola HÓLA");
    expect(segments.filter((segment) => segment.hit)).toHaveLength(3);
    expect(messageDisplayText("[file /tmp/a.png (image/png)] mira esto")).toBe("mira esto");
    expect(messageDisplayText("[audio /tmp/v.wav (transcribed)]: hola que tal")).toBe("hola que tal");
    expect(replyPreview(user("e-1", "[audio /tmp/voice.wav (transcribed)]: hola que tal", 1))).toBe(
      "hola que tal",
    );
  });

  it("keeps replyTo and attached tasks on history items", () => {
    const base = { at: "2026-01-10T10:00:00.000Z", text: "hola" };
    const userItem = historyItem(
      parseHistoryMessage({ ...base, id: 5, kind: "user", role: "user", replyTo: 3 }),
    );
    const assistantItem = historyItem(
      parseHistoryMessage({ ...base, id: 6, kind: "message", role: "assistant", replyTo: 5 }),
    );
    expect(userItem).toMatchObject({ kind: "user", id: 5, replyTo: 3 });
    expect(assistantItem).toMatchObject({ kind: "assistant", id: 6, replyTo: 5 });

    const withTask = historyItem(
      parseHistoryMessage({
        ...base,
        id: 8,
        kind: "user",
        role: "user",
        todo: { id: "t-1", title: "Buscar", due: "2026-12-20" },
      }),
    );
    expect(withTask).toMatchObject({
      kind: "user",
      id: 8,
      todo: { id: "t-1", title: "Buscar", due: "2026-12-20" },
    });
  });

  it("parses task descriptions, sessions and both due date formats", () => {
    expect(parseTodoSummary({ id: "t-1", title: "Confirm", content: "Call the office", due: "05-12-2026" })).toEqual({
      id: "t-1",
      title: "Confirm",
      due: "05-12-2026",
      description: "Call the office",
      sessionId: null,
    });
    expect(parseTodoSummary({ id: "t-2", title: "Plan", sessionId: "s-2" }).sessionId).toBe("s-2");
    const dayFirst = parseDueDate("05-12-2026");
    expect(dayFirst).toBe(parseDueDate("2026-12-05"));
    expect(new Date(dayFirst ?? 0).getDate()).toBe(5);
    expect(parseDueDate("not a date")).toBeNull();
    expect([formatDueDate("05-12-2026", "es"), formatDueDate("05-12-2026", "en")]).toEqual(["05-12-26", "12/5/26"]);

    const withTask: UserMessageItem = {
      ...user("e-1", "", 1),
      todo: { id: "t-1", title: "Buscar algo sobre Goku", due: null, description: null, sessionId: null },
    };
    expect(replyPreview(withTask)).toBe("Buscar algo sobre Goku");
    expect(searchMatchKeys([withTask], "goku")).toEqual(["e-1"]);
  });
});
