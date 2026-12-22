export function Segmented({
  name,
  label,
  value,
  options,
  disabled = false,
  onChange,
}: {
  name: string;
  label: string;
  value: string;
  options: { value: string; label: string; preview?: React.ReactNode }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <fieldset className="segmented-field" disabled={disabled}>
      <legend className="field-label">{label}</legend>
      <div className="segmented">
        {options.map((option) => (
          <label
            key={option.value}
            className={`segmented-option${value === option.value ? " is-selected" : ""}`}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              className="sr-only"
              checked={value === option.value}
              disabled={disabled}
              onChange={() => onChange(option.value)}
            />
            {option.preview}
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
