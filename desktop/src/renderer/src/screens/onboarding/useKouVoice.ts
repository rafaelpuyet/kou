import { useEffect, useRef, useState } from "react";
import type { KouApi } from "../../api/client";
import { readLocalJson, writeLocalJson } from "../../lib/storage";

const MUTED_KEY = "kou.welcome-muted.v1";

/** Says each line once. Without a voice, or if it fails, setup goes on in silence. */
export function useKouVoice(api: KouApi | undefined, ready: boolean, line: string) {
  const [muted, setMuted] = useState(() => readLocalJson<boolean>(MUTED_KEY, false));
  const said = useRef("");
  const stop = useRef(() => {});

  useEffect(() => {
    if (!api || !ready || muted || line === "" || said.current === line) return;
    const audio = new Audio();
    let stopped = false;
    stop.current = () => {
      stopped = true;
      audio.pause();
    };
    void api.voiceTest(line, {}).then((speech) => {
      if (stopped || !speech.ok) return;
      said.current = line;
      audio.src = URL.createObjectURL(new Blob([speech.audio as BlobPart], { type: speech.format === "wav" ? "audio/wav" : "audio/mpeg" }));
      return audio.play();
    }).catch(() => undefined);
    return () => {
      stop.current();
      if (audio.src) URL.revokeObjectURL(audio.src);
    };
  }, [api, ready, muted, line]);

  function toggleMuted() {
    setMuted(!muted);
    writeLocalJson(MUTED_KEY, !muted);
  }

  return { hush: () => stop.current(), muted, toggleMuted };
}
