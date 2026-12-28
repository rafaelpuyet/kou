import type { ReactNode } from "react";
import { Icon } from "../Icon";

/** One choice of a plain list: without a `type` it only informs. */
export function OptionRow({
  type,
  name,
  value,
  checked = false,
  disabled = false,
  logo,
  title,
  hint,
  onChange,
}: {
  type?: "radio" | "checkbox";
  name?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  logo?: ReactNode;
  title: string;
  hint: string;
  onChange?: () => void;
}) {
  const text = (
    <>
      {logo}
      <span className="option-text">
        <strong>{title}</strong>
        <small>{hint}</small>
      </span>
    </>
  );
  if (!type) return <div className="option-row">{text}</div>;
  return (
    <label className="option-row">
      <input
        type={type}
        name={name}
        value={value}
        className="sr-only"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      {text}
      <span className="option-mark" aria-hidden="true">
        <Icon name="check" size={13} />
      </span>
    </label>
  );
}
