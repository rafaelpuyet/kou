import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { CallReference, CallTurn } from "../../api/models";
import { useI18n } from "../../i18n";
import { getBridge } from "../../lib/bridge";
import { audioLevels, levelAt } from "../../lib/call";
import { placeTurns } from "../../lib/call/timeline";
import { formatClock, formatDayLabel, formatDuration } from "../../lib/format";
import { toolDetail, toolDisplayName, toolLabel } from "../../lib/tools";
import { useAudioPlayer, useReducedMotion } from "../../lib/voice";
import { apiFor } from "../../session/manager";
import { type CallItem, chatKey, eventKey, useChatStore } from "../../store/chat";
import { useSessionsStore } from "../../store/sessions";
import { CallSeal, type SealMode } from "../calloverlay/CallSeal";
import { useSealStyle } from "../calloverlay/CallFrame";
import { SentItem } from "../calloverlay/SentItem";
import { Icon, type IconName } from "../Icon";
import { useEmblem } from "../SessionEmblem";
import { CallPlayer } from "./CallPlayer";
import { HighlightedText } from "./HighlightedText";
import { ImageViewer } from "./ImageViewer";
import type { OpenImage } from "./MediaAttachment";

const ITEM_ICONS: Record<string, IconName> = {
  view: "widget",
  approval: "key",
  handoff: "globe",
  progress: "clock",
};
/** Listening to a longer recording to place its lines would take too much memory. */
const MAX_ANALYSED_SECONDS = 900;
const NO_ITEMS: never[] = [];

export function PastCall({
  item,
  instanceId,
  sessionId,
  playable,
  onClose,
  onJumpTo,
}: {
  item: CallItem;
  instanceId: string;
  sessionId: string;
  playable: boolean;
  onClose: () => void;
  onJumpTo?: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const title = useId();
  const reduced = useReducedMotion();
  const sessionKey = chatKey(instanceId, sessionId);
  const mark = useEmblem(sessionKey);
  const sessionName = useSessionsStore((state) => state.byInstance[instanceId]?.list.find((session) => session.id === sessionId)?.name);
  const chatItems = useChatStore((state) => state.chats[sessionKey]?.items ?? NO_ITEMS);
  const back = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [image, setImage] = useState<OpenImage | null>(null);
  const [levels, setLevels] = useState<Float32Array[] | null>(null);
  const analysed = playable && item.durationSeconds <= MAX_ANALYSED_SECONDS;
  const player = useAudioPlayer(null, async () => {
    const recording = await (await apiFor(instanceId)).callAudio(item.callId);
    if (analysed) void audioLevels(recording).then(setLevels);
    return recording;
  }, true);

  const startedAt = item.startedAt || item.at - item.durationSeconds * 1000;
  const spans = useMemo(() => placeTurns(item.turns, startedAt, levels), [item.turns, startedAt, levels]);
  let current = -1;
  item.turns.forEach((turn, index) => {
    const start = spans[index]?.start ?? 0;
    if (turn.role !== "tool" && player.elapsed > 0 && start <= player.elapsed + 0.05 && start >= (spans[current]?.start ?? 0)) current = index;
  });

  useEffect(() => {
    back.current?.focus();
    if (analysed) void player.prepare();
  }, []);

  useEffect(() => {
    const box = log.current;
    const line = box?.querySelector<HTMLElement>(".is-now");
    if (current < 0 || !box || !line || !following.current) return;
    const top = box.scrollTop + line.getBoundingClientRect().top - box.getBoundingClientRect().top - (box.clientHeight - line.offsetHeight) / 2;
    box.scrollTo?.({ top, behavior: reduced ? "auto" : "smooth" });
  }, [current, reduced]);

  const said = (turn: CallTurn) => [turn.text, toolLabel(turn.tool, t), toolDetail(turn.tool, turn.detail, t)].filter(Boolean).join(" · ");

  function listenFrom(seconds: number) {
    following.current = true;
    void player.play(seconds);
  }

  function turnLine(turn: CallTurn, index: number): ReactNode {
    const text = <HighlightedText text={said(turn)} query={query.trim()} />;
    const className = `call-line is-${turn.role}${index === current ? " is-now" : ""}`;
    if (turn.role === "tool") return <p className={className}>{text}</p>;
    const speaker = <span className="sr-only">{t(turn.role === "user" ? "call.you" : "call.kou")}: </span>;
    if (!playable) return <p className={className}>{speaker}{text}</p>;
    return (
      <button
        type="button"
        className={className}
        aria-current={index === current || undefined}
        onClick={() => listenFrom(spans[index]?.start ?? 0)}
      >
        {speaker}{text}
      </button>
    );
  }

  // The title of a permission is the name of its tool.
  const titleOf = (sent: CallReference) =>
    (sent.kind === "approval" ? toolDisplayName(sent.title, t) : sent.title) || t("call.sent");

  function sentLine(sent: CallReference): ReactNode {
    const shown = chatItems.find((other) => other.key === eventKey(sent.id));
    if (shown) return <SentItem item={shown} instanceId={instanceId} sessionId={sessionId} onOpenImage={setImage} />;
    return (
      <button type="button" className="link-btn" onClick={() => { onClose(); onJumpTo?.(eventKey(sent.id)); }}>
        <Icon name={ITEM_ICONS[sent.kind] ?? "file"} size={14} />
        <HighlightedText text={titleOf(sent)} query={query.trim()} />
      </button>
    );
  }

  const needle = query.trim().toLocaleLowerCase();
  const lines = [
    ...item.turns.map((turn, index) => ({
      // Its outcome has a row of its own.
      hidden: turn.role === "tool" && item.items.some((sent) => sent.kind === "progress" && sent.title === turn.detail),
      key: `turn-${index}`,
      at: turn.at,
      who: t(turn.role === "user" ? "call.you" : turn.role === "tool" ? "call.tool" : "call.kou"),
      text: said(turn),
      show: () => turnLine(turn, index),
    })),
    ...item.items.map((sent) => ({
      hidden: false,
      key: `item-${sent.id}`,
      at: sent.at,
      who: t("call.sent"),
      text: titleOf(sent),
      show: () => sentLine(sent),
    })),
  ]
    .sort((a, b) => a.at - b.at)
    .filter((line) => !line.hidden && line.text.toLocaleLowerCase().includes(needle));

  async function copy() {
    try {
      await navigator.clipboard.writeText(lines.map((line) => `${line.who}\n${line.text}`).join("\n\n"));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function save() {
    setSaving(true);
    setSaveFailed(false);
    try {
      const recording = await (await apiFor(instanceId)).callAudio(item.callId, true);
      const name = `Kou-${item.at}.${recording.type.includes("wav") ? "wav" : "ogg"}`;
      await getBridge()?.files.saveAs(name, new Uint8Array(await recording.arrayBuffer()));
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  }

  function closeSearch() {
    setSearching(false);
    setQuery("");
  }

  const voice = () => (levels ? levelAt(levels[1], player.time()) : 0.5);
  const speaking = item.turns[current]?.role === "assistant" && player.elapsed <= (spans[current]?.end ?? 0);
  const mode: SealMode = !player.playing ? "paused" : speaking ? "voice" : "quiet";
  const day = formatDayLabel(startedAt, locale, { today: t("chat.today"), yesterday: t("chat.yesterday") });
  const facts = [
    item.ending === "interrupted" ? t("call.interrupted") : "",
    `${day}, ${formatClock(startedAt, locale)}`,
    formatDuration(item.durationSeconds),
  ].filter(Boolean).join(" · ");

  return (
    <section className="record-page" aria-labelledby={title}>
      <div className="call-frame" style={useSealStyle(sessionKey)}>
        <header className="call-header">
          <button ref={back} type="button" className="icon-btn" aria-label={t("call.toChat")} title={t("call.toChat")} onClick={onClose}>
            <Icon name="arrowLeft" size={20} />
          </button>
          <div className="call-heading">
            <h2 id={title}>{item.originTitle || sessionName || t("call.kou")}</h2>
            <p>{facts}</p>
          </div>
          {item.turns.length + item.items.length > 0 && (
            <>
              {searching && (
                <input
                  type="search"
                  className="input record-search"
                  // biome-ignore lint/a11y/noAutofocus: it opens to be typed in
                  autoFocus
                  value={query}
                  aria-label={t("audio.find")}
                  placeholder={t("audio.find")}
                  onChange={(event) => { setQuery(event.target.value); setCopied(null); }}
                  onKeyDown={(event) => { if (event.key === "Escape") closeSearch(); }}
                />
              )}
              <button
                type="button"
                className={`icon-btn${searching ? " is-active" : ""}`}
                aria-label={t("audio.find")}
                title={t("audio.find")}
                aria-expanded={searching}
                onClick={() => (searching ? closeSearch() : setSearching(true))}
              >
                <Icon name="search" size={19} />
              </button>
              <button type="button" className="icon-btn" aria-label={t("common.copy")} title={t("common.copy")} disabled={!lines.length} onClick={() => void copy()}>
                <Icon name={copied ? "check" : "copy"} size={18} />
              </button>
            </>
          )}
          {playable && (
            <button type="button" className="icon-btn" aria-label={t("audio.save")} title={t("audio.save")} disabled={saving} onClick={() => void save()}>
              {saving ? <span className="spinner" /> : <Icon name="download" size={18} />}
            </button>
          )}
          <span className="sr-only" role="status">
            {copied === null ? "" : t(copied ? "common.copied" : "common.error")}
          </span>
        </header>
        <CallSeal mark={mark} mode={mode} level={voice} />
        <div className="call-talk">
          <div className="call-log" ref={log} onWheel={() => { following.current = false; }}>
            <div className="call-lines">
              {!lines.length && <p className="empty-note" role="status">{t(needle ? "chat.searchNoResults" : "call.noTurns")}</p>}
              {lines.map((line) => <div key={line.key} className="call-row">{line.show()}</div>)}
            </div>
          </div>
        </div>
        <div className="call-controls">
          {playable ? (
            <CallPlayer
              player={player}
              total={player.duration || item.durationSeconds}
              voices={item.turns.flatMap((turn, index) => (turn.role === "tool" ? [] : [{ role: turn.role, span: spans[index] }]))}
              onPlay={() => { following.current = true; }}
            />
          ) : (
            <p className="call-time">{t("audio.none")}</p>
          )}
          {saveFailed && <span className="error-text" role="alert">{t("chat.attachmentMissing")}</span>}
        </div>
      </div>
      {image && <ImageViewer image={image} onClose={() => setImage(null)} />}
    </section>
  );
}
