import { useLayoutEffect, useRef, useState } from "react";
import { getBridge } from "../../lib/bridge";
import { DICTATION_PANEL_PADDING } from "./widgetHelpers";

interface LiveWord {
  id: number;
  text: string;
  /** Replaces words already shown, instead of following them. */
  fixed: boolean;
}

/** Keeps the words that did not change, so only new and corrected ones are animated. */
export function nextWords(shown: LiveWord[], text: string): LiveWord[] {
  const words = text.split(/\s+/).filter(Boolean);
  const shared = Math.min(shown.length, words.length);
  let start = 0;
  while (start < shared && shown[start]!.text === words[start]) start += 1;
  let end = 0;
  while (end < shared - start && shown[shown.length - 1 - end]!.text === words[words.length - 1 - end]) end += 1;
  let id = shown.reduce((highest, word) => Math.max(highest, word.id), 0);
  return [
    ...shown.slice(0, start),
    ...words.slice(start, words.length - end).map((word, index) => ({
      id: (id += 1),
      text: word,
      fixed: start + index < shown.length,
    })),
    ...shown.slice(shown.length - end),
  ];
}

/** The last lines of what is being said; the window grows with them. */
export function LiveText({ text }: { text: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [shown, setShown] = useState({ text: "", words: [] as LiveWord[] });
  if (shown.text !== text) setShown({ text, words: nextWords(shown.words, text) });
  useLayoutEffect(() => {
    const line = ref.current;
    if (!line) return;
    line.scrollTop = line.scrollHeight;
    const height = line.parentElement?.offsetHeight ?? 0;
    if (height > 0) void getBridge()?.dictation.resize(height + DICTATION_PANEL_PADDING).catch(() => undefined);
  }, [text]);
  return (
    <p ref={ref} className="dictation-live" aria-hidden="true">
      {shown.words.map((word) => (
        <span key={word.id} className={word.fixed ? "dictation-word is-fixed" : "dictation-word"}>
          {word.text}{" "}
        </span>
      ))}
    </p>
  );
}
