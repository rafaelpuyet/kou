import { useEffect, useRef, useState } from "react";
import { getBridge } from "../bridge";
import { playInBothEars, wakeAudio } from "../sound";

export function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const listener = () => setReduced(query.matches);
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  }, []);
  return reduced;
}

let currentAudio: HTMLAudioElement | null = null;

/** With `bothEars`, a recording with one voice per channel is heard whole on each side. */
export function useAudioPlayer(url: string | null, load?: () => Promise<Blob>, bothEars = false) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const release = useRef<(() => void) | null>(null);
  const [source, setSource] = useState(url);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [duration, setDuration] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [speed, setSpeed] = useState(1);

  useEffect(() => {
    const audio = new Audio();
    audioRef.current = audio;
    setSource(url);
    setDuration(0);
    setElapsed(0);
    setPlaying(false);
    setFailed(false);
    setBusy(false);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration)) setDuration(audio.duration);
    };
    audio.ontimeupdate = () => setElapsed(audio.currentTime);
    audio.onplay = () => {
      if (currentAudio !== audio) currentAudio?.pause();
      currentAudio = audio;
      setPlaying(true);
    };
    audio.onpause = () => setPlaying(false);
    audio.onended = () => setElapsed(0);
    audio.onerror = () => {
      setFailed(true);
      setPlaying(false);
    };
    if (url) audio.src = url;
    return () => {
      audioRef.current = null;
      if (currentAudio === audio) currentAudio = null;
      audio.onloadedmetadata = audio.ontimeupdate = audio.onplay = audio.onpause = audio.onended = audio.onerror = null;
      audio.pause();
      release.current?.();
      release.current = null;
      if (!url && audio.src) URL.revokeObjectURL(audio.src);
      audio.removeAttribute("src");
      audio.load();
    };
  }, [url]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.playbackRate = speed;
    }
  }, [source, speed]);

  async function start(audio: HTMLAudioElement, action?: () => Promise<void>) {
    setFailed(false);
    setBusy(true);
    try {
      if (load && (!audio.src || audio.error)) {
        const blob = await load();
        if (audio !== audioRef.current) return;
        if (audio.src) URL.revokeObjectURL(audio.src);
        audio.src = URL.createObjectURL(blob);
        setSource(audio.src);
      } else if (audio.error) {
        audio.load();
      }
      await action?.();
    } catch {
      if (audio === audioRef.current) setFailed(true);
    } finally {
      if (audio === audioRef.current) setBusy(false);
    }
  }

  /** Fetches the audio without playing it. */
  async function prepare() {
    if (audioRef.current) await start(audioRef.current);
  }

  async function play(from?: number) {
    const audio = audioRef.current;
    if (!audio || busy) return;
    await start(audio, async () => {
      if (from !== undefined) audio.currentTime = from;
      else if (audio.ended) audio.currentTime = 0;
      audio.playbackRate = speed;
      if (bothEars) {
        await wakeAudio();
        if (audio !== audioRef.current) return;
        release.current ??= playInBothEars(audio);
      }
      await audio.play();
    });
  }

  async function toggle() {
    if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
    else await play();
  }

  const time = () => audioRef.current?.currentTime ?? 0;

  function seek(time: number) {
    if (!audioRef.current || !duration) return;
    audioRef.current.currentTime = time;
    setElapsed(time);
  }

  return { source, prepare, play, toggle, time, seek, playing, failed, busy, duration, elapsed, speed, setSpeed };
}

export async function requestMicrophonePermission(): Promise<boolean> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    return true;
  } catch {
    return false;
  }
}

export function powerSaveStart(): Promise<number | null> {
  const kou = getBridge();
  if (!kou) return Promise.resolve(null);
  return kou.power.start().catch(() => null);
}

export function powerSaveStop(id: number | null): void {
  if (id === null) return;
  const kou = getBridge();
  void kou?.power.stop(id);
}
