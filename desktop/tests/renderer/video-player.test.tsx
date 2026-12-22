// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VideoPlayer } from "../../src/renderer/src/components/chat/VideoPlayer";

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) {
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    this.dispatchEvent(new Event("pause"));
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "pictureInPictureEnabled");
  Reflect.deleteProperty(document, "pictureInPictureElement");
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
  Reflect.deleteProperty(HTMLVideoElement.prototype, "requestPictureInPicture");
});

function setup(duration = 60) {
  render(<VideoPlayer src="blob:video" name="clip.mp4" />);
  const video = document.querySelector("video") as HTMLVideoElement;
  let time = 0;
  Object.defineProperty(video, "duration", { configurable: true, get: () => duration });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => time,
    set: (value: number) => {
      time = value;
    },
  });
  fireEvent.loadedMetadata(video);
  return { video };
}

describe("VideoPlayer", () => {
  it("renders a custom player with metadata preload and no autoplay", () => {
    render(<VideoPlayer src="blob:video" name="clip.mp4" />);
    const video = document.querySelector("video") as HTMLVideoElement;
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(video.autoplay).toBe(false);
    expect(video.hasAttribute("controls")).toBe(false);
    expect(screen.getByRole("status", { name: "Loading video" })).toBeTruthy();
    Object.defineProperty(video, "duration", { configurable: true, get: () => 75 });
    fireEvent.loadedMetadata(video);
    expect(screen.queryByRole("status", { name: "Loading video" })).toBeNull();
    expect(screen.getByText("1:15")).toBeTruthy();
  });

  it("toggles playback from the button, the stage and on end", () => {
    const { video } = setup();
    const stage = document.querySelector(".video-stage") as HTMLElement;
    fireEvent.click(stage);
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Pause video" })).toBeTruthy();
    fireEvent.click(stage);
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    fireEvent.ended(video);
    expect(screen.getByRole("button", { name: "Play video" })).toBeTruthy();
  });

  it("seeks with the range input and shows buffered progress", () => {
    const { video } = setup();
    const seek = screen.getByLabelText("Seek in video") as HTMLInputElement;
    fireEvent.change(seek, { target: { value: "30" } });
    expect(video.currentTime).toBe(30);
    expect(seek.style.getPropertyValue("--video-played")).toBe("50%");
    Object.defineProperty(video, "buffered", {
      configurable: true,
      value: { length: 1, end: () => 45 },
    });
    fireEvent.progress(video);
    expect(seek.style.getPropertyValue("--video-buffered")).toBe("75%");
  });

  it("supports keyboard shortcuts only while focus stays in the player", () => {
    const { video } = setup();
    const player = screen.getByRole("region", { name: "Video player" });
    player.focus();
    fireEvent.keyDown(player, { key: "k" });
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(player, { key: " " });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(player, { key: "ArrowRight" });
    expect(video.currentTime).toBe(5);
    fireEvent.keyDown(player, { key: "ArrowLeft" });
    expect(video.currentTime).toBe(0);
    fireEvent.keyDown(player, { key: "m" });
    expect(video.muted).toBe(true);
    const seek = screen.getByLabelText("Seek in video");
    fireEvent.keyDown(seek, { key: "ArrowRight" });
    expect(video.currentTime).toBe(0);
  });

  it("changes volume, speed and resets speed when the source changes", () => {
    const { rerender } = render(<VideoPlayer src="blob:one" name="one.mp4" />);
    const video = document.querySelector("video") as HTMLVideoElement;
    fireEvent.loadedMetadata(video);
    const volume = screen.getByLabelText("Volume") as HTMLInputElement;
    fireEvent.change(volume, { target: { value: "0.4" } });
    expect(video.volume).toBeCloseTo(0.4);
    fireEvent.click(screen.getByRole("button", { name: "Mute video" }));
    expect(video.muted).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Unmute video" }));
    expect(video.muted).toBe(false);

    const speed = screen.getByRole("button", { name: "Video playback speed: 1×" });
    fireEvent.click(speed);
    expect(speed.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("listbox", { name: "Video playback speed" })).toBeTruthy();
    const option = screen.getByRole("option", { name: "1.5×" });
    expect(option.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(option);
    expect(video.playbackRate).toBe(1.5);
    expect(speed.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Video playback speed: 1.5×" })).toBeTruthy();
    rerender(<VideoPlayer src="blob:two" name="two.mp4" />);
    expect(screen.getByRole("button", { name: "Video playback speed: 1×" })).toBeTruthy();
    expect(video.playbackRate).toBe(1);
  });

  it("navigates the speed list with the keyboard and closes on escape, outside click and blur", () => {
    const { video } = setup();
    const trigger = screen.getByRole("button", { name: "Video playback speed: 1×" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = screen.getByRole("listbox", { name: "Video playback speed" });
    const options = screen.getAllByRole("option");
    expect(options.map((item) => item.textContent)).toEqual(["1×", "1.25×", "1.5×", "2×"]);
    expect(document.activeElement).toBe(options[0]);
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(listbox, { key: "End" });
    expect(document.activeElement).toBe(options[3]);
    fireEvent.keyDown(listbox, { key: "Home" });
    expect(document.activeElement).toBe(options[0]);
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    fireEvent.keyDown(listbox, { key: "Enter" });
    expect(video.playbackRate).toBe(1.25);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(
      document.activeElement,
    ).toBe(screen.getByRole("button", { name: "Video playback speed: 1.25×" }));

    const current = screen.getByRole("button", { name: "Video playback speed: 1.25×" });
    fireEvent.click(current);
    const reopened = screen.getByRole("listbox", { name: "Video playback speed" });
    expect(document.activeElement).toBe(screen.getByRole("option", { name: "1.25×" }));
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(current);

    fireEvent.keyDown(current, { key: "ArrowUp" });
    expect(screen.getByRole("listbox", { name: "Video playback speed" })).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(current);
    expect(screen.getByRole("listbox", { name: "Video playback speed" })).toBeTruthy();
    fireEvent(window, new Event("blur"));
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.keyDown(current, { key: "ArrowDown" });
    const openList = screen.getByRole("listbox", { name: "Video playback speed" });
    fireEvent.keyDown(openList, { key: "ArrowDown" });
    fireEvent.keyDown(openList, { key: " " });
    expect(video.playbackRate).toBe(1.5);
    expect(
      screen.getByRole("button", { name: "Video playback speed: 1.5×" }),
    ).toBeTruthy();
  });

  it("enters fullscreen and offers picture in picture", () => {
    const requestFullscreen = vi.fn(function (this: HTMLElement) {
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        get: () => this,
      });
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", {
      configurable: true,
      value: requestFullscreen,
    });
    const requestPictureInPicture = vi.fn(() => Promise.resolve({}));
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, value: true });
    Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", {
      configurable: true,
      value: requestPictureInPicture,
    });
    const { video } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Enter fullscreen" }));
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Exit fullscreen" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Picture in picture" }));
    expect(requestPictureInPicture).toHaveBeenCalledTimes(1);
    fireEvent(video, new Event("enterpictureinpicture"));
    expect(screen.getByRole("button", { name: "Exit picture in picture" })).toBeTruthy();
    fireEvent(video, new Event("leavepictureinpicture"));
    expect(screen.getByRole("button", { name: "Picture in picture" })).toBeTruthy();
  });

  it("shows a friendly error when the video fails and fades controls while playing", () => {
    vi.useFakeTimers();
    const { video } = setup();
    const player = screen.getByRole("region", { name: "Video player" });
    const stage = document.querySelector(".video-stage") as HTMLElement;
    fireEvent.click(stage);
    act(() => vi.advanceTimersByTime(3000));
    expect(player.classList.contains("is-idle")).toBe(true);
    fireEvent.pointerMove(player);
    expect(player.classList.contains("is-idle")).toBe(false);

    fireEvent.error(video);
    expect(screen.getByRole("alert").textContent).toContain("This video could not be played.");
    expect(screen.queryByRole("button", { name: "Play video" })).toBeNull();
  });
});
