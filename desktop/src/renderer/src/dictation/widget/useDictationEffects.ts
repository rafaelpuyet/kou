import { useEffect, useLayoutEffect, useRef } from "react";
import type { RefObject } from "react";
import type { DictationCommand, DictationPhase } from "../../../../shared/dictation";
import { getBridge } from "../../lib/bridge";
import {
  DICTATION_PANEL_PADDING,
  DICTATION_WARM_INTERVAL_MS,
  prepareServerModel,
  readSavedDraft,
  releaseServerModel,
  saveDraft,
  type PendingDictation,
} from "./widgetHelpers";

type DictationEffectsArgs = {
  report: (next: DictationPhase) => Promise<void>;
  handleCommand: (command: DictationCommand) => void;
  phase: DictationPhase;
  draft: string;
  setDraft: (value: string) => void;
  setRecovered: (value: boolean) => void;
  phaseRef: RefObject<DictationPhase>;
  pendingRef: RefObject<PendingDictation | null>;
  recordedRef: RefObject<Int16Array[] | null>;
  mountedRef: RefObject<boolean>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  voiceRef: RefObject<{ cancel: () => void }>;
};

export function useDictationEffects(args: DictationEffectsArgs) {
  const {
    report,
    handleCommand,
    phase,
    draft,
    setDraft,
    setRecovered,
    phaseRef,
    pendingRef,
    recordedRef,
    mountedRef,
    inputRef,
    panelRef,
    voiceRef,
  } = args;

  const commandRef = useRef(handleCommand);
  commandRef.current = handleCommand;

  useEffect(() => {
    mountedRef.current = true;
    const kou = getBridge();
    if (!kou) return;
    const unsubscribe = kou.dictation.onCommand((command) => commandRef.current(command));
    const saved = readSavedDraft();
    if (saved.trim() !== "") {
      pendingRef.current = { texts: [saved], audio: [], next: 0 };
      setDraft(saved);
      setRecovered(true);
      void report("review");
    }
    void kou.dictation.ready().catch(() => undefined);
    return () => {
      mountedRef.current = false;
      unsubscribe();
      recordedRef.current = null;
      voiceRef.current.cancel();
      const phaseNow = phaseRef.current;
      if (phaseNow === "starting" || phaseNow === "recording" || phaseNow === "transcribing") {
        releaseServerModel();
      }
    };
  }, [report]);

  useEffect(() => {
    if (phase !== "review") return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [phase]);

  useEffect(() => {
    if (phase !== "review") return;
    saveDraft(draft);
  }, [phase, draft]);

  useLayoutEffect(() => {
    if (phase !== "review") return;
    const panel = panelRef.current;
    if (!panel || panel.offsetHeight <= 0) return;
    const kou = getBridge();
    if (kou) void kou.dictation.resize(panel.offsetHeight + DICTATION_PANEL_PADDING).catch(() => undefined);
  }, [phase, draft]);

  const active = phase === "starting" || phase === "recording" || phase === "transcribing";
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(prepareServerModel, DICTATION_WARM_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active]);
}
