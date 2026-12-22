import { useI18n } from "../../i18n";
import { useCallStore } from "../../store/call";
import { Icon } from "../Icon";
import { SessionEmblem, useEmblem } from "../SessionEmblem";
import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";

export function VoiceMark({ sessionKey, state }: { sessionKey: string; state: string }) {
  const mark = useEmblem(sessionKey);
  const level = useCallStore((call) => (call.muted ? 0 : call.micLevel));
  return (
    <div
      className={`call-avatar ${state}`}
      aria-hidden="true"
      style={{ "--level": level } as CSSProperties}
    >
      <span className="call-wave" />
      <span className="call-wave" />
      <span className="call-wave" />
      <SessionEmblem mark={mark} size={72} />
    </div>
  );
}

export function Transcript() {
  const { t } = useI18n();
  const turns = useCallStore((state) => state.turns);
  const partialText = useCallStore((state) => state.partialText);
  const [follow, setFollow] = useState(true);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (follow && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [turns, partialText, follow]);

  return (
    <section className="call-history">
      <div className="call-history-head">
        <h3>{t("chat.transcription")}</h3>
        {!follow && (
          <button type="button" className="link-btn" onClick={() => setFollow(true)}>
            <Icon name="arrowDown" size={14} />
            {t("call.live")}
          </button>
        )}
      </div>
      <div
        className="call-transcript"
        ref={log}
        role="log"
        aria-label={t("chat.transcription")}
        onScroll={(event) => {
          const el = event.currentTarget;
          setFollow(el.scrollHeight - el.scrollTop - el.clientHeight < 32);
        }}
      >
        {!turns.length && !partialText.trim() && (
          <p className="call-placeholder">{t("call.noTurns")}</p>
        )}
        {turns.map((turn) => (
          <div key={turn.id} className={`call-turn call-turn-${turn.role}`}>
            <span className="call-turn-role">
              {turn.role === "user" ? t("call.you") : turn.role === "tool" ? t("call.tool") : t("call.kou")}
            </span>
            <p className="call-turn-text">{turn.text}</p>
          </div>
        ))}
        {partialText.trim() && (
          <div className="call-turn call-turn-assistant is-partial">
            <span className="call-turn-role">{t("call.kou")}</span>
            <p className="call-turn-text">{partialText}</p>
          </div>
        )}
      </div>
    </section>
  );
}
