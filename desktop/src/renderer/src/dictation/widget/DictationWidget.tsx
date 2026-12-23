import { formatDictationTime } from "../helpers";
import { Icon } from "../../components/Icon";
import { VoiceBars } from "../../components/VoiceBars";
import { useDictationWidget } from "./useDictationWidget";
import { LiveText } from "./LiveText";
import { WAVE_BARS } from "./widgetHelpers";

export function DictationWidget() {
  const {
    t,
    phase,
    live,
    draft,
    setDraft,
    errorMessage,
    copyDraft,
    recovered,
    inputRef,
    panelRef,
    cancel,
    cancelReview,
    discard,
    retry,
    stopAndTranscribe,
    submitText,
    voice,
  } = useDictationWidget();

  if (phase === "idle") return null;

  return (
    <div className={`dictation-app is-${phase}`}>
      {phase === "review" ? (
        <div className="dictation-panel" ref={panelRef}>
          {recovered ? (
            <p className="dictation-panel-note" role="status">
              {t("dictation.recovered")}
            </p>
          ) : null}
          <textarea
            ref={inputRef}
            className="dictation-input"
            value={draft}
            rows={2}
            spellCheck={false}
            aria-label={t("dictation.label")}
            onChange={(event) => setDraft(event.target.value)}
          />
          {errorMessage ? (
            <p className="dictation-panel-error" role="alert">
              {errorMessage}
            </p>
          ) : null}
          <div className="dictation-panel-actions">
            <button type="button" className="dictation-btn dictation-btn-ghost" onClick={copyDraft}>
              {t("dictation.copy")}
            </button>
            <button type="button" className="dictation-btn dictation-btn-ghost" onClick={cancelReview}>
              {t("dictation.cancel")}
            </button>
            <button
              type="button"
              className="dictation-btn dictation-btn-stop"
              disabled={draft.trim() === ""}
              onClick={() => void submitText(draft)}
            >
              <Icon name="arrowUp" size={13} />
              {t("dictation.send")}
            </button>
          </div>
        </div>
      ) : (
        <div
          className={live ? "dictation-pill has-live" : "dictation-pill"}
          role="status"
          aria-live="polite"
          aria-label={t("dictation.label")}
        >
          {live ? <LiveText text={live} /> : null}
          {phase === "starting" ? (
            <>
              <span className="spinner dictation-spinner" aria-hidden="true" />
              <span className="dictation-label">{t("dictation.preparing")}</span>
              <div className="dictation-actions">
                <button type="button" className="dictation-btn dictation-btn-ghost" onClick={cancel}>
                  {t("dictation.cancel")}
                </button>
              </div>
            </>
          ) : null}
          {phase === "recording" ? (
            <>
              <span className="dictation-dot" aria-hidden="true" />
              <span className="dictation-label">{t("dictation.recording")}</span>
              <VoiceBars levels={voice.levels} count={WAVE_BARS} dictation />
              <span className="dictation-time">{formatDictationTime(voice.seconds)}</span>
              <div className="dictation-actions">
                <button
                  type="button"
                  className="dictation-btn dictation-btn-stop"
                  onClick={() => void stopAndTranscribe()}
                >
                  <Icon name="stop" size={13} />
                  {t("dictation.stop")}
                </button>
                <button type="button" className="dictation-btn dictation-btn-ghost" onClick={cancel}>
                  {t("dictation.cancel")}
                </button>
              </div>
            </>
          ) : null}
          {phase === "transcribing" ? (
            <>
              <span className="spinner dictation-spinner" aria-hidden="true" />
              <span className="dictation-label">{t("dictation.transcribing")}</span>
            </>
          ) : null}
          {phase === "sending" ? (
            <>
              <span className="spinner dictation-spinner" aria-hidden="true" />
              <span className="dictation-label">{t("dictation.sending")}</span>
            </>
          ) : null}
          {phase === "done" ? (
            <>
              <span className="dictation-done" aria-hidden="true">
                <span className="dictation-done-ring" />
                <span className="dictation-done-check">
                  <Icon name="check" size={15} />
                </span>
              </span>
              <span className="sr-only">{t("dictation.done")}</span>
            </>
          ) : null}
          {phase === "error" ? (
            <>
              <span className="dictation-icon dictation-icon-error" aria-hidden="true">
                <Icon name="alert" size={15} />
              </span>
              <span className="dictation-error" role="alert">
                {errorMessage}
              </span>
            </>
          ) : null}
          {phase === "failed" ? (
            <>
              <span className="dictation-icon dictation-icon-error" aria-hidden="true">
                <Icon name="alert" size={15} />
              </span>
              <span className="dictation-error" role="alert">
                {errorMessage}
              </span>
              <div className="dictation-actions">
                <button type="button" className="dictation-btn dictation-btn-stop" onClick={retry}>
                  <Icon name="refresh" size={13} />
                  {t("dictation.retry")}
                </button>
                <button type="button" className="dictation-btn dictation-btn-ghost" onClick={discard}>
                  {t("dictation.discard")}
                </button>
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}
