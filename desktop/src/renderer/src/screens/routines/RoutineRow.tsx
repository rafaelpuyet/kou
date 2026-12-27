import type { ModelProfile, Routine } from "../../api/models";
import { Icon } from "../../components/Icon";
import { routineCron, routineNextMs, scheduleText } from "../../components/screens/helpers";
import { ProfileSelect } from "../../components/screens/model-profiles/ProfileSelect";
import { useI18n } from "../../i18n";
import { formatClock, formatNextRun, formatUpcoming, isSameDay } from "../../lib/format";
import { Markdown } from "../../lib/markdown";
import { routineTitleFor } from "../../lib/serverText";

function ScheduleDial({ time, paused }: { time: number | null; paused: boolean }) {
  if (!time || paused) return <Icon name={paused ? "paused" : "calendar"} size={20} />;
  const date = new Date(time);
  const minutes = date.getMinutes();
  return (
    <svg
      aria-hidden="true"
      className="agenda-clock"
      viewBox="0 0 36 36"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.6"
    >
      <circle cx="18" cy="18" r="16" />
      <path opacity=".6" d="M18 5v1M18 30v1M5 18h1M30 18h1" />
      <path d="M18 18V11" transform={`rotate(${date.getHours() * 30 + minutes / 2} 18 18)`} />
      <path d="M18 18V8" transform={`rotate(${minutes * 6} 18 18)`} />
      <circle cx="18" cy="18" r="1" />
    </svg>
  );
}

export function RoutineRow({
  routine,
  session,
  featured,
  open,
  now,
  profiles,
  savingProfile,
  onToggle,
  onProfile,
}: {
  routine: Routine;
  session: string;
  featured: boolean;
  open: boolean;
  now: number;
  profiles: ModelProfile[];
  savingProfile: boolean;
  onToggle: () => void;
  onProfile: (profile: string) => void;
}) {
  const { t, locale } = useI18n();
  const eventMs = routine.eventIntervalMs;
  const pattern = scheduleText(routine, t, locale);
  const cron = pattern === t("routines.scheduleCustom") ? routineCron(routine.schedule) : null;
  const nextMs = routine.paused ? null : routineNextMs(routine.next, now);
  const when = routine.paused
    ? t("routines.paused")
    : nextMs !== null
      ? isSameDay(nextMs, now) ? formatClock(nextMs, locale) : formatUpcoming(nextMs, locale, now)
      : eventMs ? t("routines.watching") : t("routines.noNext");
  return (
    <li className={`routine-card${featured ? " is-featured" : ""}${open ? " is-open" : ""}`}>
      <button type="button" className="routine-head" aria-expanded={open} onClick={onToggle}>
        <span className="agenda-dial" aria-hidden="true">
          {eventMs && !routine.paused ? <Icon name="pulse" size={22} /> : <ScheduleDial time={nextMs} paused={routine.paused} />}
        </span>
        <span className="routine-main">
          {featured && <span className="agenda-featured">{t("routines.featured")}</span>}
          <span className="routine-title">{routineTitleFor(routine, t("routines.untitled"))}</span>
          <span className="routine-pattern">{eventMs ? t("routines.detect") : pattern}</span>
        </span>
        <span className="routine-time">{when}</span>
        <span className="routine-chevron" aria-hidden="true">
          <Icon name="chevronRight" size={16} />
        </span>
      </button>
      <div className="routine-detail-wrap" aria-hidden={!open}>
        <div className="routine-detail-inner">
          <div className="routine-detail" inert={!open}>
          <div className="routine-meta-row">
            <span className="routine-meta-label">{t("routines.detailNext")}</span>
            <span className="routine-meta-value">
              {nextMs !== null
                ? formatNextRun(routine.next, locale)
                : eventMs ? t("routines.eventHint") : t("routines.noNext")}
            </span>
          </div>
          <div className="routine-meta-row">
            <span className="routine-meta-label">
              {t("routines.detailSession")}
            </span>
            <span className="routine-meta-value">{session}</span>
          </div>
          <div className="routine-meta-row">
            <span className="routine-meta-label">
              {t("routines.detailSchedule")}
            </span>
            <span className={`routine-meta-value${cron ? " routine-code" : ""}`}>
              {eventMs ? t("routines.poll", {
                interval: new Intl.NumberFormat(locale, {
                  style: "unit", unit: eventMs % 60000 === 0 ? "minute" : "second",
                }).format(eventMs / (eventMs % 60000 === 0 ? 60000 : 1000)),
              }) : cron ?? pattern}
            </span>
          </div>
          {routine.id && routine.modelProfile !== undefined && profiles.length > 0 ? (
            <div className="routine-meta-row">
              <span className="routine-meta-label">{t("chat.modelProfile")}</span>
              <ProfileSelect
                profiles={profiles}
                value={routine.modelProfile}
                inherit={t("routines.profileInherit")}
                disabled={savingProfile}
                onChange={onProfile}
              />
            </div>
          ) : null}
          {routine.prompt.trim() ? (
            <div className="routine-meta-row">
              <span className="routine-meta-label">
                {t("routines.detailPrompt")}
              </span>
              <div className="routine-prompt">
                <Markdown text={routine.prompt} />
              </div>
            </div>
          ) : null}
          </div>
        </div>
      </div>
    </li>
  );
}
