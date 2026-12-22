import { splitHighlight } from "./helpers";

export function HighlightedText({ text, query }: { text: string; query: string }) {
  if (!query.trim()) return <>{text}</>;
  const segments = splitHighlight(text, query);
  let offset = 0;
  return (
    <>
      {segments.map((segment) => {
        const key = `${offset}-${segment.hit ? "hit" : "plain"}`;
        offset += segment.text.length;
        return segment.hit ? <mark key={key}>{segment.text}</mark> : <span key={key}>{segment.text}</span>;
      })}
    </>
  );
}
