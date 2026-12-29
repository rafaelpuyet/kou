import type { ModelOption } from "./types";
import { buildOptions } from "./types";
import type { ModelCatalog } from "../../../api/models";
import { useI18n } from "../../../i18n";
import { Icon } from "../../Icon";
import { modelName, PAY_PER_USE_PROVIDER, providerGroup, providerName, providerService } from "../helpers";
import { ProviderLogo, providerLogoKind } from "../../ProviderLogo";
import { useEffect, useMemo, useRef, useState } from "react";

export function ModelPicker({
  id,
  labelledBy,
  value,
  catalog,
  options: givenOptions,
  placeholder,
  disabled = false,
  allowEmpty = false,
  exclude,
  customText,
  onChange,
}: {
  id: string;
  labelledBy: string;
  value: string;
  catalog?: ModelCatalog;
  options?: ModelOption[];
  placeholder: string;
  disabled?: boolean;
  allowEmpty?: boolean;
  exclude?: string;
  /** All options are of one provider, already named beside: this offers what was typed when none is it. */
  customText?: (model: string) => string;
  onChange: (value: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const withFree = (name: string, free?: boolean) => (free ? `${name} · ${t("settings.freeModel")}` : name);
  const allOptions = useMemo(
    () => givenOptions ?? (catalog ? buildOptions(catalog) : []),
    [catalog, givenOptions],
  );
  const single = customText !== undefined;
  const selected: ModelOption | null =
    allOptions.find((option) => option.id === value) ?? (single && value !== "" ? { id: value, label: value, provider: "" } : null);
  const prefix = value.includes("/") ? value.split("/")[0] ?? "" : "";
  const triggerProvider = selected?.provider || prefix;
  const showTriggerLogo =
    !single && triggerProvider !== "" && providerLogoKind(triggerProvider, selected?.label) !== "generic";
  const options = useMemo(() => {
    const list = [...(exclude === undefined ? allOptions : allOptions.filter((option) => option.id !== exclude))];
    if (value !== "" && !list.some((option) => option.id === value)) {
      list.push({ id: value, label: single ? value : modelName(value), provider: "" });
    }
    return list;
  }, [allOptions, exclude, single, value]);
  const showSearch = options.length > 7;

  const needle = query.trim().toLowerCase();
  const customValue = query.trim();
  const canUseCustom =
    customValue !== "" && ![...allOptions, ...options].some((option) => option.id === customValue);
  const filtered = needle
    ? options.filter((option) => {
        const text = `${option.id} ${option.label} ${option.provider} ${providerName(option.provider)} ${option.free ? "gratis free" : ""}`.toLowerCase();
        return needle.split(/\s+/).every((word) => text.includes(word));
      })
    : options;
  const mark = (option: ModelOption) =>
    single
      ? [option.free && t("settings.freeModel"), option.custom && t("settings.modelCustom")].filter(Boolean).join(" · ")
      : providerService(option.provider) && withFree(providerService(option.provider), option.free);
  const groups = useMemo(() => {
    const map = new Map<string, ModelOption[]>();
    for (const option of filtered) {
      const group = single ? "" : providerGroup(option.provider);
      const list = map.get(group) ?? [];
      list.push(option);
      map.set(group, list);
    }
    return [...map.entries()];
  }, [filtered, single]);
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

  const customOption = canUseCustom ? (
    <button
      type="button"
      role="option"
      aria-selected={value === customValue}
      className={`picker-option${value === customValue ? " is-selected" : ""}`}
      onClick={() => choose(customValue)}
    >
      <Icon name={single ? "plus" : "edit"} size={14} className="picker-option-icon" />
      <span className="picker-option-label">
        {customText?.(customValue) ?? t("settings.modelUseCustom", { model: customValue })}
      </span>
    </button>
  ) : null;

  return (
    <div className="picker" ref={rootRef}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`picker-trigger${open ? " is-open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-labelledby={`${labelledBy} ${id}`}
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
        {showTriggerLogo && <ProviderLogo provider={triggerProvider} label={selected?.label} size={24} />}
        <span className="picker-trigger-text">
          <span className={`picker-value${selected ? "" : " is-placeholder"}`}>
            {selected ? selected.label : placeholder}
          </span>
          {selected?.provider && !single ? <span className="picker-sub">{withFree(providerName(selected.provider), selected.free)}</span> : null}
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
                if (event.key !== "Enter") return;
                event.preventDefault();
                // With a single provider, writing part of a name looks for it: only what matches nothing is new.
                const only = single && filtered.length === 1 ? filtered[0]?.id : undefined;
                if (only !== undefined) choose(only);
                else if (canUseCustom && (!single || filtered.length === 0)) choose(customValue);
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
            {!single && customOption}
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
                      <span className="picker-option-label">{option.label}</span>
                      {mark(option) ? <span className="picker-option-service">{mark(option)}</span> : null}
                      {active ? <Icon name="check" size={14} className="picker-option-check" /> : null}
                    </button>
                  );
                })}
              </div>
            ))}
            {single && customOption}
            {noMatches ? <span className="picker-empty">{t("settings.modelNoMatches")}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
