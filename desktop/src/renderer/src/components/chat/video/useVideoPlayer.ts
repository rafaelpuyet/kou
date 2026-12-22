import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useI18n } from "../../../i18n";

const SEEK_STEP_SECONDS = 5;
const IDLE_DELAY_MS = 2600;

function ignoreRejection(result: unknown): void {
  if (result && typeof (result as Promise<unknown>).catch === "function") {
    (result as Promise<unknown>).catch(() => {});
  }
}

export function useVideoPlayer(src: string) {
  const { t } = useI18n();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const playingRef = useRef(false);
  const seekingRef = useRef(false);

  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(true);
  const [buffering, setBuffering] = useState(false);
  const [error, setError] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [speed, setSpeed] = useState(1);
  const [preview, setPreview] = useState<number | null>(null);
  const [idle, setIdle] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [canFullscreen, setCanFullscreen] = useState(false);
  const [canPip, setCanPip] = useState(false);
  const [pipActive, setPipActive] = useState(false);

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  const scheduleHide = useCallback(() => {
    clearHideTimer();
    if (!playingRef.current) return;
    hideTimerRef.current = window.setTimeout(() => setIdle(true), IDLE_DELAY_MS);
  }, [clearHideTimer]);

  const wakeControls = useCallback(() => {
    setIdle(false);
    if (playingRef.current) scheduleHide();
  }, [scheduleHide]);

  useEffect(() => {
    playingRef.current = playing;
    if (!playing) {
      clearHideTimer();
      setIdle(false);
      return;
    }
    scheduleHide();
    return clearHideTimer;
  }, [playing, clearHideTimer, scheduleHide]);

  useEffect(() => clearHideTimer, [clearHideTimer]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.defaultPlaybackRate = speed;
    video.playbackRate = speed;
  }, [speed]);

  useEffect(() => {
    const video = videoRef.current;
    setSpeed(1);
    setError(false);
    setCurrentTime(0);
    setBuffered(0);
    setDuration(0);
    setPreview(null);
    if (!video) return;
    video.defaultPlaybackRate = 1;
    video.playbackRate = 1;
  }, [src]);

  useEffect(() => {
    const container = containerRef.current;
    setCanFullscreen(typeof container?.requestFullscreen === "function");
    const onFullscreenChange = () => {
      setFullscreen(document.fullscreenElement === containerRef.current);
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", onFullscreenChange);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    setCanPip(
      Boolean(
        video &&
          document.pictureInPictureEnabled &&
          typeof video.requestPictureInPicture === "function",
      ),
    );
    if (!video) return;
    const onEnter = () => setPipActive(true);
    const onLeave = () => setPipActive(false);
    video.addEventListener("enterpictureinpicture", onEnter);
    video.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      video.removeEventListener("enterpictureinpicture", onEnter);
      video.removeEventListener("leavepictureinpicture", onLeave);
    };
  }, []);

  const readDuration = (video: HTMLVideoElement) => {
    if (Number.isFinite(video.duration) && video.duration > 0) setDuration(video.duration);
  };

  const syncVolume = (video: HTMLVideoElement) => {
    setMuted(video.muted);
    setVolume(Number.isFinite(video.volume) ? video.volume : 1);
  };

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || error) return;
    if (playing) {
      video.pause();
    } else {
      ignoreRejection(video.play());
    }
  };

  const seekTo = (seconds: number) => {
    const video = videoRef.current;
    const rawLimit = duration > 0 ? duration : video ? video.duration : 0;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 0;
    const target = limit > 0 ? Math.min(Math.max(0, seconds), limit) : Math.max(0, seconds);
    setCurrentTime(target);
    if (!video) return;
    try {
      video.currentTime = target;
    } catch {
      // Some platforms reject writes before metadata is ready.
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !video.muted;
    video.muted = nextMuted;
    if (!nextMuted && video.volume === 0) {
      video.volume = 1;
      setVolume(1);
    }
    setMuted(nextMuted);
  };

  const changeVolume = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Math.min(1, Math.max(0, value));
    video.volume = next;
    if (next > 0 && video.muted) video.muted = false;
    setVolume(next);
    setMuted(video.muted);
  };

  const changeSpeed = (value: number) => {
    const video = videoRef.current;
    setSpeed(value);
    if (!video) return;
    video.defaultPlaybackRate = value;
    video.playbackRate = value;
  };

  const toggleFullscreen = () => {
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement === container) {
      ignoreRejection(document.exitFullscreen?.());
    } else if (typeof container.requestFullscreen === "function") {
      ignoreRejection(container.requestFullscreen());
    }
  };

  const togglePip = () => {
    const video = videoRef.current;
    if (!video) return;
    if (document.pictureInPictureElement === video) {
      ignoreRejection(document.exitPictureInPicture?.());
    } else if (typeof video.requestPictureInPicture === "function") {
      ignoreRejection(video.requestPictureInPicture());
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
    const onButton = Boolean(target?.closest("button"));
    const key = event.key;
    if ((key === " " || key === "Enter") && onButton) return;
    if (key === " " || key === "k" || key === "K") {
      event.preventDefault();
      togglePlay();
      return;
    }
    if (key === "ArrowLeft") {
      event.preventDefault();
      seekTo(currentTime - SEEK_STEP_SECONDS);
      return;
    }
    if (key === "ArrowRight") {
      event.preventDefault();
      seekTo(currentTime + SEEK_STEP_SECONDS);
      return;
    }
    if (key === "m" || key === "M") {
      event.preventDefault();
      toggleMute();
      return;
    }
    if ((key === "f" || key === "F") && canFullscreen) {
      event.preventDefault();
      toggleFullscreen();
    }
  };

  const safeDuration = Math.max(duration, 0);
  const playedPercent =
    safeDuration > 0 ? Math.min(100, Math.max(0, (currentTime / safeDuration) * 100)) : 0;
  const bufferedPercent =
    safeDuration > 0
      ? Math.min(100, Math.max(playedPercent, (buffered / safeDuration) * 100))
      : 0;
  const seekStyle = {
    "--video-played": `${playedPercent}%`,
    "--video-buffered": `${bufferedPercent}%`,
  } as CSSProperties;
  const volumeStyle = {
    "--video-volume": `${Math.round((muted ? 0 : volume) * 100)}%`,
  } as CSSProperties;
  const playLabel = playing ? t("chat.videoPause") : t("chat.videoPlay");
  const muteLabel = muted || volume === 0 ? t("chat.videoUnmute") : t("chat.videoMute");
  const pipLabel = pipActive ? t("chat.videoExitPip") : t("chat.videoPip");
  const fullscreenLabel = fullscreen ? t("chat.videoExitFullscreen") : t("chat.videoFullscreen");

  const className = [
    "video-player",
    playing ? "is-playing" : "",
    idle ? "is-idle" : "",
    fullscreen ? "is-fullscreen" : "",
    error ? "is-error" : "",
  ]
    .filter(Boolean)
    .join(" ");


  return {
    t,
    buffered,
    buffering,
    canFullscreen,
    canPip,
    changeSpeed,
    changeVolume,
    className,
    containerRef,
    currentTime,
    duration,
    error,
    fullscreen,
    fullscreenLabel,
    loading,
    muteLabel,
    muted,
    onKeyDown,
    pipActive,
    pipLabel,
    playLabel,
    playing,
    preview,
    readDuration,
    safeDuration,
    seekStyle,
    seekTo,
    seekingRef,
    setBuffering,
    setCurrentTime,
    setError,
    setLoading,
    setPlaying,
    setPreview,
    speed,
    syncVolume,
    toggleFullscreen,
    toggleMute,
    togglePip,
    togglePlay,
    videoRef,
    wakeControls,
    setBuffered,
    volume,
    volumeStyle,
  };
}
