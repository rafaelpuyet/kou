// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallOverlay } from "../../src/renderer/src/components/CallOverlay";
import { parsePushEvent } from "../../src/renderer/src/api/models";
import { applyServerEvent, chatKey, useChatStore } from "../../src/renderer/src/store/chat";
import { useCallStore } from "../../src/renderer/src/store/call";
import { MessageBubble } from "../../src/renderer/src/components/chat/MessageBubble";
import { VoicePlayer } from "../../src/renderer/src/components/chat/MediaAttachment";
import { VoiceBars } from "../../src/renderer/src/components/VoiceBars";
import { loadPdfPages } from "../../src/renderer/src/lib/pdf";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";

vi.mock("../../src/renderer/src/lib/media", () => ({
  useMediaUrl: () => ({ url: "blob:recording" }),
  loadMediaObjectUrl: async () => "blob:minutes",
}));

vi.mock("../../src/renderer/src/lib/pdf", () => ({
  loadPdfPages: vi.fn(async () => ["blob:page-1", "blob:page-2"]),
}));

const props = { activeId: "home", sessionId: "agenda", searchQuery: "", onOpenImage: vi.fn() };
const note = { name: "recording.wav", mime: "audio/wav", path: "voice", bytes: 1024 };
const message = { key: "m", id: 1, text: "The meeting starts at nine", at: Date.now() };

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("tracks the latest voice levels and keeps short peaks in sent notes", () => {
  const { container, rerender } = render(<VoiceBars levels={[0, 0.6, 1]} count={2} />);
  const bars = container.querySelectorAll<HTMLElement>(".rec-bar");
  expect(Array.from(bars, (bar) => bar.style.height)).toEqual(["14px", "22px"]);
  const peaks = Array(72).fill(0);
  peaks[1] = 1;
  rerender(<VoicePlayer url="blob:recording" peaks={peaks} />);
  const strokes = container.querySelectorAll(".voice-wave path");
  expect(strokes).toHaveLength(36);
  expect(strokes[0]?.getAttribute("d")).toContain("v20");
});

it("tells how long a voice note is before playing it, and offers the speed only once it plays", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event("play"));
  });
  render(<VoicePlayer url="blob:recording" durationSeconds={75} />);
  expect(screen.getByText("1:15")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Playback speed/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Play voice note" }));
  expect(await screen.findByRole("button", { name: /Playback speed/ })).toBeTruthy();
  expect(screen.queryByText("1:15")).toBeNull();
});

it("keeps voice text folded until the sender requests it", () => {
  render(
    <MessageBubble
      {...props}
      side="own"
      item={{ ...message, kind: "user", attachments: [note] }}
    />,
  );
  const details = screen.getByText(message.text).closest("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelectorAll("summary svg")).toHaveLength(1);
  fireEvent.click(screen.getByText("Transcription"));
  expect(details?.open).toBe(true);
  expect(screen.queryByLabelText("Volume")).toBeNull();
});

it("tells what a voice note sent with an image says only once, in the note", () => {
  const image = { ...note, name: "capture.png", mime: "image/png", path: "capture" };
  render(<MessageBubble {...props} side="own" item={{ ...message, kind: "user", attachments: [image, note] }} />);
  expect(screen.getByText(message.text).closest("details")).toBeTruthy();
  expect(screen.getByAltText("capture.png").closest(".bubble")?.textContent).not.toContain(message.text);
});

it("keeps a caption with the photo, gives each audio and file its own bubble and opens a PDF from its row", async () => {
  props.onOpenImage.mockClear();
  const { container } = render(
    <MessageBubble
      {...props}
      side="other"
      item={{
        ...message,
        kind: "assistant",
        attachments: [
          { ...note, name: "ticket.png", mime: "image/png", path: "ticket" },
          note,
          { ...note, path: "voice2" },
          { ...note, name: "minutes.pdf", mime: "application/pdf", path: "minutes" },
          { ...note, name: "notes.txt", mime: "text/plain", path: "notes" },
        ],
      }}
    />,
  );
  expect(container.querySelectorAll(".bubble")).toHaveLength(5);
  const visualBubble = screen.getByAltText("ticket.png").closest(".bubble");
  expect(visualBubble?.textContent).toContain(message.text);
  const pdf = screen.getByTitle("minutes.pdf");
  expect(pdf.tagName).toBe("BUTTON");
  expect(pdf.closest(".bubble")).not.toBe(visualBubble);
  expect(pdf.querySelector("img")).toBeNull();
  expect(screen.getByRole("button", { name: "Download minutes.pdf" })).toBeTruthy();
  vi.mocked(loadPdfPages).mockRejectedValueOnce(new Error("damaged"));
  fireEvent.click(pdf);
  expect(await screen.findByText("Could not open the PDF")).toBeTruthy();
  fireEvent.click(pdf);
  await waitFor(() => expect(props.onOpenImage).toHaveBeenCalledOnce());
  expect(props.onOpenImage).toHaveBeenCalledWith({
    url: "blob:page-1",
    name: "minutes.pdf",
    index: 0,
    gallery: [
      { url: "blob:page-1", name: "minutes.pdf" },
      { url: "blob:page-2", name: "minutes.pdf" },
    ],
  });
  const players = screen.getAllByRole("button", { name: "Play voice note" });
  expect(players).toHaveLength(2);
  expect(players[0]?.closest(".bubble")).not.toBe(players[1]?.closest(".bubble"));
});

it("opens a call with transcript and audio together and filters without hiding playback", () => {
  render(
    <CallBlock
      activeId="home"
      sessionId="agenda"
      item={{
        ...message,
        kind: "call",
        callId: "meeting",
        audio: "ready",
        ending: "hangup",
        durationSeconds: 31,
        startedAt: 0,
        originKind: "routine",
        originTitle: "Team",
        items: [],
        turns: [
          { role: "user", at: 1, text: "When?", tool: "", detail: "" },
          { role: "assistant", at: 2, text: message.text, tool: "", detail: "" },
        ],
      }}
    />,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Team/ }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("region")).toBeTruthy();
  expect(screen.getByText("When?")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Search transcript" }));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nine" } });
  expect(screen.queryByText("When?")).toBeNull();
  expect(screen.getByRole("button", { name: "Play recording" })).toBeTruthy();
});

it("shows in the call what was sent during it, and resumes from the chat without hanging up", () => {
  const original = useCallStore.getState();
  const endCall = vi.fn();
  useCallStore.setState({
    status: "live",
    endCall,
    turns: [{ id: "1", role: "tool", text: "calendar", at: 1 }, { id: "2", role: "user", text: "thanks", at: 3 }],
    instanceId: "home",
    sessionId: "agenda",
  });
  const sent = (raw: Record<string, unknown>) =>
    useChatStore.getState().updateChat(chatKey("home", "agenda"), (chat) => applyServerEvent(chat, parsePushEvent(raw)).chat);
  sent({ id: 1, kind: "message", at: 1, text: "before the call" });
  sent({ id: 2, kind: "call-live", at: 1, callId: "c" });
  sent({ id: 3, kind: "view", at: 2, callId: "c", title: "December", format: "html", code: "<p>1</p>" });
  sent({ id: 5, kind: "question", at: 2, callId: "c", question: "Which day?", options: ["Monday"] });
  sent({ id: 4, kind: "approval", at: 4, callId: "c", requestId: "r", text: "Run it?", options: [{ id: "si", text: "Yes" }], expiresAt: Date.now() + 60_000 });
  try {
    render(<CallOverlay />);
    expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    expect(screen.getByRole("log").textContent).toMatch(/^(?!.*before the call)(?!.*Which day).*calendar.*December.*thanks.*Run it\?/);
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("log")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Return to call/ }));
    expect(screen.getByRole("log").textContent).toContain("calendar");
    expect(endCall).not.toHaveBeenCalled();
  } finally {
    cleanup();
    useCallStore.setState(original);
    useChatStore.getState().removeChat(chatKey("home", "agenda"));
  }
});
