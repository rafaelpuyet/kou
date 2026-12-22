export function barHeight(level: number) {
  return Math.round(3 + Math.max(0, Math.min(1, level)) * 19);
}

export function VoiceBars({ levels, count, dictation = false }: {
  levels: number[];
  count: number;
  dictation?: boolean;
}) {
  return (
    <div className={dictation ? "dictation-wave" : "rec-levels"} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => index - count).map((slot) => (
        <span
          key={slot}
          className={dictation ? "dictation-wave-bar" : "rec-bar"}
          style={{ height: barHeight(levels[levels.length + slot] ?? 0) }}
        />
      ))}
    </div>
  );
}
