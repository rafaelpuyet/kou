import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  acceleratorFromKeyboardEvent,
  formatAccelerator,
} from "../../../../shared/shortcut";
import { useI18n } from "../../i18n";

interface ShortcutRecorderProps {
  id: string;
  value: string;
  disabled?: boolean;
  ariaLabel?: string;
  onChange: (accelerator: string) => void;
}

export function ShortcutRecorder({
  id,
  value,
  disabled = false,
  ariaLabel,
  onChange,
}: ShortcutRecorderProps) {
  const { t } = useI18n();
  const [recording, setRecording] = useState(false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (recording) buttonRef.current?.focus();
  }, [recording]);

  useEffect(() => {
    if (disabled && recording) setRecording(false);
  }, [disabled, recording]);

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") {
      setRecording(false);
      return;
    }
    const accelerator = acceleratorFromKeyboardEvent(event);
    if (!accelerator) return;
    setRecording(false);
    onChange(accelerator);
  };

  return (
    <button
      ref={buttonRef}
      id={id}
      type="button"
      className={`shortcut-recorder${recording ? " is-recording" : ""}`}
      disabled={disabled}
      aria-label={ariaLabel ?? t("settings.captureShortcut")}
      onClick={() => setRecording(true)}
      onBlur={() => setRecording(false)}
      onKeyDown={handleKeyDown}
    >
      {recording ? t("settings.captureShortcutListening") : formatAccelerator(value)}
    </button>
  );
}
