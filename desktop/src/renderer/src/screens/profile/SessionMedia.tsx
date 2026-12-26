import { useState } from "react";
import { ImageViewer } from "../../components/chat/ImageViewer";
import { MediaAttachment, type OpenImage } from "../../components/chat/MediaAttachment";
import { FileAttachment } from "../../components/chat/media/files";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";
import { formatClock, formatListTime, intlLocale, isSameDay } from "../../lib/format";
import { openExternal } from "../../lib/media";
import { type MediaEntry, type MediaTab, useSessionMedia } from "./useSessionMedia";

const TABS: MediaTab[] = ["photos", "files", "audios", "links"];
const STEP = 30;
const WEEK_MS = 7 * 86_400_000;

function readablePath(pathname: string): string {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}

export function SessionMedia({ instanceId, sessionId, offline }: { instanceId: string; sessionId: string; offline: boolean }) {
  const { t, locale } = useI18n();
  const { entries, hasMore, loading, failed, load } = useSessionMedia(instanceId, sessionId, offline);
  const [tab, setTab] = useState<MediaTab>("photos");
  const [shown, setShown] = useState(STEP);
  const [viewer, setViewer] = useState<OpenImage | null>(null);

  const inTab = entries.filter((entry) => entry.tab === tab);
  const now = Date.now();
  const groups = new Map<string, MediaEntry[]>();
  for (const entry of inTab.slice(0, shown)) {
    const date = new Date(entry.at);
    const month = new Intl.DateTimeFormat(intlLocale(locale), {
      month: "long",
      ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
    }).format(date);
    const label = now - entry.at < WEEK_MS ? t("profile.thisWeek") : month.charAt(0).toUpperCase() + month.slice(1);
    const group = groups.get(label);
    if (group) group.push(entry);
    else groups.set(label, [entry]);
  }
  const when = (at: number) => {
    const day = formatListTime(at, locale, t("chat.yesterday"), now);
    return isSameDay(at, now) ? `${t("chat.today")}, ${day}` : `${day}, ${formatClock(at, locale)}`;
  };

  function row(entry: MediaEntry) {
    if (entry.url) {
      const { url } = entry;
      const { host, pathname } = new URL(url);
      return (
        <button type="button" className="session-link" title={url} onClick={() => void openExternal(url).catch(() => undefined)}>
          <Icon name="globe" size={20} />
          <span>
            <strong>{host}</strong>
            {pathname !== "/" && <small>{readablePath(pathname)}</small>}
          </span>
          <small>{when(entry.at)}</small>
          <Icon name="chevronRight" size={16} />
        </button>
      );
    }
    if (!entry.attachment) return null;
    if (tab === "photos") {
      return <MediaAttachment instanceId={instanceId} attachment={entry.attachment} onOpenImage={setViewer} />;
    }
    if (tab === "files") {
      return (
        <>
          <FileAttachment instanceId={instanceId} attachment={entry.attachment} />
          <small>{when(entry.at)}</small>
        </>
      );
    }
    return (
      <>
        <span className="session-audio-who">
          <strong>{entry.mine ? t("profile.you") : "Kou"}</strong>
          <small>{when(entry.at)}</small>
        </span>
        <MediaAttachment instanceId={instanceId} attachment={entry.attachment} onOpenImage={setViewer} />
      </>
    );
  }

  return (
    <section className="session-media" aria-label={t("profile.shared")}>
      <div className="agenda-filters">
        {TABS.map((key) => {
          const count = entries.filter((entry) => entry.tab === key).length;
          return (
            <button
              key={key}
              type="button"
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key);
                setShown(STEP);
              }}
            >
              {t(`profile.${key}`)} {count > 0 && <span>{hasMore ? `${count}+` : count}</span>}
            </button>
          );
        })}
      </div>
      {Array.from(groups, ([label, items]) => (
        <div key={label} className="session-media-group">
          <h2>{label}</h2>
          <ul className={`session-${tab}`}>
            {items.map((entry) => (
              <li key={entry.key}>{row(entry)}</li>
            ))}
          </ul>
        </div>
      ))}
      {loading ? (
        <div className="profile-loading" role="status">
          <span className="spinner" aria-hidden="true" />
          {t("common.loading")}
        </div>
      ) : failed || offline ? (
        <div className="notice-error" role="alert">
          <span>{t(offline ? "common.profileOffline" : "profile.mediaFailed")}</span>
          {!offline && (
            <button type="button" className="link-btn" onClick={() => void load()}>
              {t("common.retry")}
            </button>
          )}
        </div>
      ) : hasMore || inTab.length > shown ? (
        <button
          type="button"
          className="btn btn-soft"
          onClick={() => {
            if (inTab.length <= shown + STEP && hasMore) void load();
            setShown(shown + STEP);
          }}
        >
          {t("profile.older")}
        </button>
      ) : (
        inTab.length === 0 && <p className="section-hint">{t("profile.mediaEmpty")}</p>
      )}
      {viewer && <ImageViewer image={viewer} onClose={() => setViewer(null)} />}
    </section>
  );
}
