import { type ReactNode, useEffect, useRef, useState } from "react";

/** The menu scrolls instead of running past the bottom of the window. */
function fitBelow(menu: HTMLDivElement | null) {
  if (menu) menu.style.maxHeight = `${Math.max(160, window.innerHeight - menu.getBoundingClientRect().top - 12)}px`;
}

/** A button that opens a menu; it closes on Escape, on a choice and when the focus leaves. */
export function PopMenu({
  label,
  className = "icon-btn",
  align = "right",
  trigger,
  children,
}: {
  label: string;
  className?: string;
  align?: "left" | "right";
  trigger: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", outside);
    return () => window.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: it only watches the keys and focus of the button and its menu
    <div
      ref={root}
      className="pop-menu"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
      onBlur={(event) => {
        if (event.relatedTarget && !root.current?.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={button}
        type="button"
        className={className}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {trigger}
      </button>
      {open && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: the choices are buttons and already answer to the keyboard
        <div ref={fitBelow} className={`menu${align === "right" ? " align-right" : ""}`} role="menu" tabIndex={-1} onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}
