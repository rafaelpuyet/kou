import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import { formatClock } from "../../lib/format";
import type { TimelineItem } from "../../store/chat";
import { normalizeSearch, searchableText } from "./helpers";
import { HighlightedText } from "./HighlightedText";
import { Icon } from "../Icon";

interface SearchBarProps {
  query: string;
  onQueryChange: (value: string) => void;
  matchKeys: string[];
  items: TimelineItem[];
  onPick: (index: number) => void;
  activeIndex: number;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function SearchBar({
  query,
  onQueryChange,
  matchKeys,
  items,
  onPick,
  activeIndex,
  onPrev,
  onNext,
  onClose,
}: SearchBarProps) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const matchCount = matchKeys.length;
  const matches = useMemo(() => {
    if (!matchKeys.length) return [];
    const keys = new Set(matchKeys);
    return items.filter((item) => keys.has(item.key));
  }, [matchKeys, items]);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const hasQuery = query.trim().length > 0;

  return (
    <div className="search-bar">
      <div className="search-bar-inner">
        <Icon name="search" size={17} />
        <input
          ref={inputRef}
          className="search-input"
          value={query}
          onChange={(event) => {
            setExpanded(true);
            onQueryChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              onClose();
            } else if (event.key === "Enter") {
              event.preventDefault();
              setExpanded(false);
              if (event.shiftKey) onPrev();
              else onNext();
            }
          }}
          placeholder={t("chat.searchPlaceholder")}
          aria-label={t("chat.searchPlaceholder")}
        />
        {hasQuery && (
          <span className="search-count" aria-live="polite">
            {matchCount > 0 ? `${activeIndex + 1}/${matchCount}` : t("chat.searchNoResults")}
          </span>
        )}
        {matchCount > 0 && (
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-expanded={expanded}
            aria-label={t("chat.matches")}
            title={t("chat.matches")}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="layers" size={16} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          aria-label={t("chat.searchPrev")}
          title={t("chat.searchPrev")}
          disabled={matchCount === 0}
          onClick={() => {
            setExpanded(false);
            onPrev();
          }}
        >
          <Icon name="arrowUp" size={17} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          aria-label={t("chat.searchNext")}
          title={t("chat.searchNext")}
          disabled={matchCount === 0}
          onClick={() => {
            setExpanded(false);
            onNext();
          }}
        >
          <Icon name="arrowDown" size={17} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={onClose}
        >
          <Icon name="x" size={17} />
        </button>
      </div>
      {expanded && matches.length > 0 && (
        <div className="search-matches" key={query}>
          {matches.map((item, index) => {
            const text = searchableText(item);
            const start = Math.max(
              0,
              normalizeSearch(text).indexOf(normalizeSearch(query.trim())) - 36,
            );
            return (
              <button
                key={item.key}
                type="button"
                aria-current={index === activeIndex ? "true" : undefined}
                onClick={() => {
                  setExpanded(false);
                  onPick(index);
                  inputRef.current?.focus();
                }}
              >
                <Icon name={item.kind === "user" ? "arrowUp" : "chat"} size={15} />
                <span>
                  {start > 0 && "…"}
                  <HighlightedText text={text.slice(start, start + 140)} query={query} />
                </span>
                <time>{formatClock(item.at, locale)}</time>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
