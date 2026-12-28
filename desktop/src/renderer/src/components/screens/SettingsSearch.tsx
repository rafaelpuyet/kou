import { useState } from "react";
import { useI18n } from "../../i18n";
import { Icon } from "../Icon";

const normalize = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

function findSettings(query: string) {
  const terms = normalize(query).split(/\s+/);
  const labels = document.querySelectorAll<HTMLElement>(
    ".settings-card :is(h2, .field-label, .settings-switch-label, .settings-readonly-label, .settings-reveal button)",
  );
  return Array.from(labels).flatMap((node) => {
    const label = node.textContent?.trim() ?? "";
    const section = node.closest("section")?.querySelector("h2")?.textContent;
    const name = normalize(label);
    if (!label || !terms.every((term) => name.includes(term))) return [];
    const key = node.getAttribute("for") || node.id || `${section}-${label}`;
    return [{ node, key, label, section }];
  });
}

export function SettingsSearch({ onReveal }: { onReveal?: (sectionId: string) => void }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [matches, setMatches] = useState<ReturnType<typeof findSettings>>([]);
  const results = query.trim() ? matches : [];
  const active = Math.min(index, results.length - 1);

  function choose(i: number) {
    const result = results[i];
    if (!result) return;
    const sectionId = result.node.closest("section")?.id.replace(/^settings-/, "");
    const field = result.node.closest<HTMLElement>(
      ".field, fieldset, .settings-switch-row, .settings-readonly-row, .settings-reveal",
    );
    const target = field ?? result.node;
    const control = field?.querySelector<HTMLElement>(
      "input:checked, input:not([type=radio]), select, textarea, button:enabled",
    );
    if (!control) target.tabIndex = -1;
    for (let fold = target.closest("details"); fold; fold = fold.parentElement?.closest("details") ?? null) fold.open = true;
    setQuery("");
    if (sectionId) onReveal?.(sectionId);
    (control ?? target).focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      target.animate([{ opacity: 0.4 }, { opacity: 1 }], { duration: 220 });
    }
  }

  return (
    <div className="settings-find">
      <Icon name="search" size={17} />
      <input
        type="search"
        role="combobox"
        aria-label={t("settings.find")}
        placeholder={t("settings.find")}
        aria-expanded={!!query.trim()}
        aria-controls="settings-matches"
        aria-activedescendant={active >= 0 ? `setting-match-${active}` : undefined}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setMatches(findSettings(event.target.value));
          setIndex(0);
        }}
        onBlur={() => setQuery("")}
        onKeyDown={(event) => {
          if (event.key === "Escape") setQuery("");
          if (event.key === "Enter" && !event.nativeEvent.isComposing) choose(active);
          if (!results.length || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
          event.preventDefault();
          const next = (active + (event.key === "ArrowUp" ? -1 : 1) + results.length) % results.length;
          setIndex(next);
          document.getElementById(`setting-match-${next}`)?.scrollIntoView({ block: "nearest" });
        }}
      />
      {query.trim() && (
        <div className="settings-matches" id="settings-matches" role="listbox" aria-label={t("settings.find")}>
          {!results.length && <span role="status">{t("settings.noMatches")}</span>}
          {results.map(({ key, label, section }, i) => (
            <button
              type="button"
              role="option"
              key={key}
              id={`setting-match-${i}`}
              tabIndex={-1}
              aria-selected={active === i}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(i)}
            >
              {label}
              {label !== section && <small>{section}</small>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}