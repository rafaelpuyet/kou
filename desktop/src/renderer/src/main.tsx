import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/app.css";
import "./styles/chat.css";
import "./styles/screens.css";
import "./styles/call.css";
import "./styles/handoff.css";
import "./styles/capture.css";
import "./styles/dictation.css";
import "./styles/rows.css";
import { App } from "./App";
import { CaptureEditorApp } from "./capture/CaptureEditorApp";
import { DictationApp } from "./dictation/DictationApp";

if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
  document.documentElement.dataset.theme = "dark";
} else {
  document.documentElement.dataset.theme = "light";
}

const container = document.getElementById("root");
if (container) {
  const hash = window.location.hash;
  const captureMode = hash === "#capture";
  const dictationMode = hash === "#dictation";
  if (dictationMode) document.documentElement.dataset.window = "dictation";
  createRoot(container).render(
    dictationMode ? <DictationApp /> : captureMode ? <CaptureEditorApp /> : <App />,
  );
}
