import type { CSSProperties, ReactNode } from "react";
import { emblemColor, useEmblem } from "../SessionEmblem";
import { Icon, type IconName } from "../Icon";
import { CallSeal, type SealMode } from "./CallSeal";

export function useSealStyle(sessionKey: string): CSSProperties {
  return { "--seal": emblemColor(useEmblem(sessionKey)) } as CSSProperties;
}

/** Header, seal, conversation and controls, placed alike in every state of a call. */
export function CallFrame({
  sessionKey,
  mode,
  level,
  header,
  talk,
  controls,
}: {
  sessionKey: string;
  mode: SealMode;
  level?: () => number;
  header: ReactNode;
  talk: ReactNode;
  controls: ReactNode;
}) {
  return (
    <div className="call-frame" style={useSealStyle(sessionKey)}>
      <header className="call-header">{header}</header>
      <CallSeal mark={useEmblem(sessionKey)} mode={mode} level={level} />
      {talk}
      <div className="call-controls">{controls}</div>
    </div>
  );
}

export function CallControl({
  icon,
  label,
  look,
  pressed,
  onClick,
  ref,
}: {
  icon: IconName;
  label: string;
  look: "mic" | "end" | "answer";
  pressed?: boolean;
  onClick: () => void;
  ref?: React.Ref<HTMLButtonElement>;
}) {
  return (
    <button ref={ref} type="button" className={`call-control is-${look}`} aria-pressed={pressed} onClick={onClick}>
      <span className="call-control-icon">
        <Icon name={icon} size={22} />
      </span>
      {label}
    </button>
  );
}
