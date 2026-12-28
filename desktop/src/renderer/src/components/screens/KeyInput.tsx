import { useState } from "react";
import { useI18n } from "../../i18n";

/** An API key: hidden until the person asks to see it. */
export function KeyInput({
  id,
  value,
  placeholder,
  disabled = false,
  onChange,
  onPaste,
  onEnter,
}: {
  id: string;
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  onPaste?: () => void;
  onEnter?: () => void;
}) {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  return (
    <div className="key-input">
      <input
        id={id}
        className="input"
        type={visible ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onEnter?.();
        }}
      />
      {value !== "" ? (
        <button
          type="button"
          className="link-btn"
          aria-controls={id}
          aria-pressed={visible}
          disabled={disabled}
          onClick={() => setVisible(!visible)}
        >
          {t(visible ? "common.hide" : "common.show")}
        </button>
      ) : onPaste ? (
        <button type="button" className="link-btn" disabled={disabled} onClick={onPaste}>
          {t("onboarding.paste")}
        </button>
      ) : null}
    </div>
  );
}
