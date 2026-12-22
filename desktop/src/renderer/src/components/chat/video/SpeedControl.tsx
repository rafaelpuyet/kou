import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";

const PLAYBACK_RATES = [1, 1.25, 1.5, 2];

function formatRate(rate: number): string {
  return `${rate}×`;
}

export function SpeedControl({
  speed,
  onChange,
}: {
  speed: number;
  onChange: (value: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();
  const selectedIndex = Math.max(0, PLAYBACK_RATES.indexOf(speed));
  const currentRate = PLAYBACK_RATES[selectedIndex] ?? 1;

  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const choose = (rate: number) => {
    onChange(rate);
    close(true);
  };

  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    const onPointerDown = (event: PointerEvent) => {
      if (root && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
    };
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as Node | null;
      if (root && next && !root.contains(next)) setOpen(false);
    };
    const onWindowBlur = () => setOpen(false);
    document.addEventListener("pointerdown", onPointerDown);
    root?.addEventListener("focusout", onFocusOut);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      root?.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open]);

  useEffect(() => {
    if (open) optionRefs.current[selectedIndex]?.focus();
  }, [open, selectedIndex]);

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const focused = optionRefs.current.indexOf(document.activeElement as HTMLButtonElement | null);
    const active = focused >= 0 ? focused : selectedIndex;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = (active + delta + PLAYBACK_RATES.length) % PLAYBACK_RATES.length;
      optionRefs.current[next]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      optionRefs.current[event.key === "Home" ? 0 : PLAYBACK_RATES.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "Tab") {
      setOpen(false);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const rate = PLAYBACK_RATES[active];
      if (rate !== undefined) choose(rate);
    }
  };

  return (
    <div ref={rootRef} className={`video-speed-control${open ? " is-open" : ""}`}>
      <button
        ref={triggerRef}
        type="button"
        className="video-speed-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={`${t("chat.videoSpeedLabel")}: ${formatRate(currentRate)}`}
        title={t("chat.videoSpeed")}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          } else if (event.key === "Escape" && open) {
            event.stopPropagation();
            close(true);
          }
        }}
      >
        <span className="video-speed-value">{formatRate(currentRate)}</span>
        <Icon name="chevronDown" size={12} className="video-speed-chevron" />
      </button>
      {open && (
        <div
          id={listboxId}
          className="video-speed-menu"
          role="listbox"
          aria-label={t("chat.videoSpeedLabel")}
          onKeyDown={onListKeyDown}
        >
          {PLAYBACK_RATES.map((rate, index) => {
            const selected = rate === currentRate;
            return (
              <button
                key={rate}
                ref={(node) => {
                  optionRefs.current[index] = node;
                }}
                type="button"
                role="option"
                aria-selected={selected}
                tabIndex={-1}
                className={`video-speed-option${selected ? " is-selected" : ""}`}
                onClick={() => choose(rate)}
              >
                <span>{formatRate(rate)}</span>
                <span className="video-speed-check" aria-hidden="true">
                  {selected ? <Icon name="check" size={12} /> : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
