import type { ModelOption } from "./types";
import { buildOptions } from "./types";
import type { ModelCatalog } from "../../../api/models";
import { useI18n } from "../../../i18n";
import type { IconName } from "../../Icon";
import { Icon } from "../../Icon";
import { modelName, PAY_PER_USE_PROVIDER, providerGroup, providerName, providerService } from "../helpers";
import { ProviderLogo, providerLogoKind } from "../../ProviderLogo";
import { useEffect, useMemo, useRef, useState } from "react";

export function ModelPicker({
  id,
  labelledBy,
  triggerIcon,
  value,
  catalog,
  options: givenOptions,
  placeholder,
  disabled = false,
  allowEmpty = false,
  exclude,
  onChange,
}: {
  id: string;
  labelledBy: string;
  triggerIcon: IconName;
  value: string;
  catalog: ModelCatalog;
  options?: ModelOption[];
  placeholder: string;
  disabled?: boolean;
  allowEmpty?: boolean;
  exclude?: string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const withFree = (name: string, free?: boolean) => (free ? `${name} · ${t("settings.freeModel")}` : name);
  const allOptions = useMemo(
    () => givenOptions ?? buildOptions(catalog),
    [catalog, givenOptions],
  );
  const selected = allOptions.find((option) => option.id === value) ?? null;
  const prefix = value.includes("/") ? value.split("/")[0] ?? "" : "";
  const triggerProvider = selected?.provider || prefix;
  const showTriggerLogo =
    triggerProvider !== "" && providerLogoKind(triggerProvider, selected?.label) !== "generic";
  const options = useMemo(() => {
    const list = [...(exclude === undefined ? allOptions : allOptions.filter((option) => option.id !== exclude))];
    if (value !== "" && !list.some((option) => option.id === value)) {
      list.push({ id: value, label: modelName(value), provider: "" });
    }
    return list;
  }, [allOptions, exclude, value]);
  const showSearch = options.length > 7;

  const needle = query.trim().toLowerCase();
  const customValue = query.trim();
  const canUseCustom =
    customValue !== "" && !allOptions.some((option) => option.id === customValue);
  const filtered = needle
    ? options.filter((option) => {
        const text = `${option.id} ${option.label} ${option.provider} ${providerName(option.provider)} ${option.free ? "gratis free" : ""}`.toLowerCase();
        return needle.split(/\s+/).every((word) => text.includes(word));
      })
    : options;
  const groups = useMemo(() => {
    const map = new Map<string, ModelOption[]>();
    for (const option of filtered) {
      const group = providerGroup(option.provider);
      const list = map.get(group) ?? [];
      list.push(option);
      map.set(group, list);
    }
    return [...map.entries()];
  }, [filtered]);
  const emptyVisible = allowEmpty && (needle === "" || placeholder.toLowerCase().includes(needle));
  const noMatches = !emptyVisible && !canUseCustom && filtered.length === 0;

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector(".picker-popover")?.scrollIntoView?.({ block: "nearest" });
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  function choose(next: string) {
    onChange(next);
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  }

  return (
    <div className="picker" ref={rootRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`picker-trigger${open ? " is-open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={labelledBy}
        disabled={disabled}
        onClick={() => {
          setOpen((current) => !current);
          setQuery("");
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) {
            event.stopPropagation();
            setOpen(false);
          } else if (event.key === "ArrowDown" && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {showTriggerLogo ? (
          <ProviderLogo
            provider={triggerProvider}
            label={selected?.label}
            size={28}
            className="picker-trigger-logo"
          />
        ) : (
          <span className="picker-trigger-icon" aria-hidden="true">
            <Icon name={triggerIcon} size={16} />
          </span>
        )}
        <span className="picker-trigger-text">
          <span className={`picker-value${selected ? "" : " is-placeholder"}`}>
            {selected ? selected.label : placeholder}
          </span>
          {selected?.provider ? <span className="picker-sub">{withFree(providerName(selected.provider), selected.free)}</span> : null}
        </span>
        <Icon name="chevronDown" size={16} className="picker-chevron" />
      </button>
      {open ? (
        <div
          className="picker-popover"
          role="listbox"
          aria-labelledby={labelledBy}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setOpen(false);
              triggerRef.current?.focus();
            }
          }}
        >
          <div className="picker-search">
            <Icon name="search" size={14} />
            <input
              className="picker-search-input"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={t("settings.modelSearch")}
              aria-label={t("settings.modelSearch")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && canUseCustom) {
                  event.preventDefault();
                  choose(customValue);
                }
              }}
              // biome-ignore lint/a11y/noAutofocus: the search field is the first control in the open list
              autoFocus={showSearch || options.length === 0}
            />
          </div>
          <div className="picker-list">
            {emptyVisible ? (
              <button
                type="button"
                role="option"
                aria-selected={value === ""}
                className={`picker-option${value === "" ? " is-selected" : ""}`}
                onClick={() => choose("")}
              >
                <Icon name="x" size={14} className="picker-option-icon" />
                <span className="picker-option-label">{placeholder}</span>
                {value === "" ? <Icon name="check" size={14} className="picker-option-check" /> : null}
              </button>
            ) : null}
            {canUseCustom ? (
              <button
                type="button"
                role="option"
                aria-selected={value === customValue}
                className={`picker-option${value === customValue ? " is-selected" : ""}`}
                onClick={() => choose(customValue)}
              >
                <Icon name="edit" size={14} className="picker-option-icon" />
                <span className="picker-option-label">
                  {t("settings.modelUseCustom", { model: customValue })}
                </span>
              </button>
            ) : null}
            {groups.map(([provider, entries]) => (
              <div className="picker-group" key={provider || "custom"}>
                {provider ? (
                  <span className="picker-group-label">
                    <ProviderLogo provider={provider} size={16} />
                    <span>{provider}</span>
                    {entries.some((option) => option.provider === PAY_PER_USE_PROVIDER) ? (
                      <span className="picker-group-note">{t("settings.zenPayPerUse")}</span>
                    ) : null}
                  </span>
                ) : null}
                {entries.map((option) => {
                  const active = option.id === value;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`picker-option${active ? " is-selected" : ""}`}
                      onClick={() => choose(option.id)}
                    >
                      <ProviderLogo
                        provider={option.provider || option.id}
                        size={20}
                        className="picker-option-icon"
                      />
                      <span className="picker-option-label">{option.label}</span>
                      {providerService(option.provider) ? (
                        <span className="picker-option-service">{withFree(providerService(option.provider), option.free)}</span>
                      ) : null}
                      {active ? <Icon name="check" size={14} className="picker-option-check" /> : null}
                    </button>
                  );
                })}
              </div>
            ))}
            {noMatches ? <span className="picker-empty">{t("settings.modelNoMatches")}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
