// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CallOverlay } from "../../src/renderer/src/components/CallOverlay";
import { useCallStore } from "../../src/renderer/src/store/call";
import { MessageBubble } from "../../src/renderer/src/components/chat/MessageBubble";
import { VoicePlayer } from "../../src/renderer/src/components/chat/MediaAttachment";
import { VoiceBars } from "../../src/renderer/src/components/VoiceBars";
import { CallBlock } from "../../src/renderer/src/components/chat/CallBlock";

vi.mock("../../src/renderer/src/lib/media", () => ({
  useMediaUrl: () => ({ url: "blob:recording" }),
}));

vi.mock("../../src/renderer/src/lib/pdf", () => ({
  loadPdfPreview: async () => ({ pages: 2, thumbnail: "blob:page-1" }),
  loadPdfPages: async () => ["blob:page-1", "blob:page-2"],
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

it("keeps a caption with the photo and inline PDF while giving each audio and file a separate bubble", async () => {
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
  expect(container.querySelectorAll(".bubble")).toHaveLength(4);
  const visualBubble = screen.getByAltText("ticket.png").closest(".bubble");
  expect(visualBubble?.textContent).toContain(message.text);
  const pdf = screen.getByTitle("minutes.pdf");
  expect(pdf.tagName).toBe("BUTTON");
  expect(pdf.closest(".bubble")).toBe(visualBubble);
  expect(container.querySelector("iframe")).toBeNull();
  expect(pdf.classList.contains("attachment-image-btn")).toBe(false);
  await waitFor(() => expect(pdf.hasAttribute("disabled")).toBe(false));
  expect(pdf.querySelector("img")?.getAttribute("src")).toBe("blob:page-1");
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
      item={{
        ...message,
        kind: "call",
        callId: "meeting",
        audio: "ready",
        ending: "hangup",
        durationSeconds: 31,
        originKind: "routine",
        originTitle: "Team",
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
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "nine" } });
  expect(screen.queryByText("When?")).toBeNull();
  expect(screen.getByRole("button", { name: "Play recording" })).toBeTruthy();
});

it("returns to the chat and resumes a live call without hanging up", () => {
  const original = useCallStore.getState();
  const endCall = vi.fn();
  useCallStore.setState({
    status: "live",
    endCall,
    turns: [{ id: "1", role: "tool", text: "calendar" }],
  });
  try {
    render(<CallOverlay />);
    expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    expect(screen.getByRole("log").textContent).toContain("calendar");
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("log")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Return to call/ }));
    expect(screen.getByRole("log").textContent).toContain("calendar");
    expect(endCall).not.toHaveBeenCalled();
  } finally {
    cleanup();
    useCallStore.setState(original);
  }
});
