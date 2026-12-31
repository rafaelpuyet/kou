import type { Dispatch, SetStateAction } from "react";
import { getBridge } from "../../lib/bridge";
import { redoHistory, undoHistory, type HistoryState } from "../shapes";

interface ShortcutDeps {
  busy: boolean;
  voiceRecording: boolean;
  phaseRef: { current: "select" | "edit" };
  sendRef: { current: () => Promise<void> | void };
  selectFullScreenRef: { current: () => void };
  setHidden: Dispatch<SetStateAction<boolean>>;
  setHistory: Dispatch<SetStateAction<HistoryState>>;
}

export function bindCaptureShortcuts(deps: ShortcutDeps): () => void {
  const { busy, voiceRecording, phaseRef, sendRef, selectFullScreenRef, setHidden, setHistory } =
    deps;
    const onKeyDown = (event: KeyboardEvent) => {
      const element = event.target as HTMLElement | null;
      const editable =
        !!element &&
        (element.tagName === "INPUT" ||
          element.tagName === "TEXTAREA" ||
          element.tagName === "SELECT" ||
          element.isContentEditable);
      if (event.isComposing || event.defaultPrevented) return;
      const message = element?.id === "capture-message" ? (element as HTMLTextAreaElement) : null;
      if (event.key === "Escape") {
        if (editable && message?.value !== "") {
          element.blur();
          return;
        }
        event.preventDefault();
        void getBridge()?.capture.close();
        return;
      }
      if (event.key === "Enter" && !event.repeat && (event.ctrlKey || event.metaKey || (message && !event.shiftKey))) {
        event.preventDefault();
        if (element?.classList.contains("capture-text-input")) {
          element.blur();
          requestAnimationFrame(() => void sendRef.current());
        } else {
          void sendRef.current();
        }
        return;
      }
      if (editable || busy) return;
      if (phaseRef.current === "edit" && event.key.toLowerCase() === "h" &&
          !voiceRecording && !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat) {
        setHidden((value) => !value);
        return;
      }
      if (event.key === "Enter" && phaseRef.current === "select" && element?.tagName !== "BUTTON") {
        event.preventDefault();
        selectFullScreenRef.current();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) setHistory((current) => redoHistory(current));
        else setHistory((current) => undoHistory(current));
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
        event.preventDefault();
        setHistory((current) => redoHistory(current));
      }
    };
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}
