import { VoiceBars } from "../VoiceBars";
import { useEffect, useState } from "react";
import { questionState } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatCountdown, formatDuration } from "../../lib/format";
import { answerQuestion, answerQuestionAudio } from "../../session/manager";
import { useAppStore } from "../../store/app";
import type { QuestionItem } from "../../store/chat";
import { Icon } from "../Icon";
import { useNow } from "./useNow";
import { useVoiceRecording } from "./useVoiceRecording";


export function QuestionCard({
  item,
  activeId,
  sessionId,
}: {
  item: QuestionItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const toast = useAppStore((state) => state.toast);
  const question = item.question;
  const state = questionState(question);
  const pending = state === "pending";
  const now = useNow(pending && question.expiresAt !== null, 1000);
  const voice = useVoiceRecording();
  const [answerText, setAnswerText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submittedOption, setSubmittedOption] = useState<string | null>(null);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pending && voice.recording) voice.cancel();
  }, [pending, voice.recording, voice.cancel]);

  const fields = question.questions ?? [];
  const [answers, setAnswers] = useState(() => fields.map(() => ""));
  const submit = async (value: string | string[] | null) => {
    const answer = typeof value === "string" ? value.trim() : value;
    if (answer === "" || submitting || !pending) return;
    setSubmitting(true);
    setError(null);
    setSubmittedOption(typeof answer === "string" ? answer : null);
    try {
      await answerQuestion(activeId, sessionId, item.id, answer);
      setAnswerText("");
    } catch (caught) {
      const message = caught instanceof Error && caught.message ? caught.message : t("common.error");
      setError(message);
      setSubmittedOption(null);
    } finally {
      setSubmitting(false);
    }
  };

  const startVoice = async () => {
    setError(null);
    const started = await voice.start();
    if (!started) toast(t("call.micDenied"), "error");
  };

  const stopVoiceAndSend = async () => {
    const result = voice.stop();
    if (!result) return;
    setTranscribing(true);
    setError(null);
    try {
      await answerQuestionAudio(activeId, sessionId, item.id, result.bytes);
    } catch (caught) {
      const message = caught instanceof Error && caught.message ? caught.message : t("common.error");
      toast(message, "error");
    } finally {
      setTranscribing(false);
    }
  };

  const remaining =
    pending && question.expiresAt !== null ? Math.max(0, question.expiresAt - now) : null;
  const selectedAnswer = question.result?.answer ?? null;

  let statusLine: string | null = null;
  if (state === "answered") {
    statusLine = t("chat.questionAnswered", { answer: selectedAnswer ?? "" });
  } else if (state === "expired") {
    statusLine = t("chat.questionExpired");
  } else if (state === "interrupted") {
    statusLine = t("chat.questionInterrupted");
  }

  const options = question.options;

  return (
    <div className={`chat-card question-card bubble-arrival${pending ? "" : " is-closed"}`}>
      <div className="question-head">
        <span className="card-label">
          <Icon name="chat" size={14} />
          <span>{t("chat.questionTitle")}</span>
        </span>
        {remaining !== null && (
          <span className="question-countdown">
            <Icon name="clock" size={13} />
            <span>{t("chat.approvalExpiresIn", { time: formatCountdown(remaining) })}</span>
          </span>
        )}
      </div>
      {fields.length > 1 ? <>
        {fields.map((field, index) => {
          const update = (value: string) => setAnswers(current => current.map((old, i) => i === index ? value : old));
          return <div key={field.question} className="question-field">
            <div className="question-text">{index + 1}. {field.question}</div>
            {pending && <>
              <div className="question-options">
                {field.options.map((option) => <button type="button" key={option}
                  className={answers[index] === option ? "question-option is-selected" : "question-option"}
                  disabled={submitting} onClick={() => update(option)}>{option}</button>)}
              </div>
              <div className="question-reply">
                <input className="question-input" aria-label={field.question} placeholder={t("chat.questionAnswer")}
                  disabled={submitting} value={answers[index] ?? ""} onChange={e => update(e.currentTarget.value)} />
              </div>
            </>}
          </div>;
        })}
      </> : <>
      <div className="question-text">{question.text}</div>

      {options.length > 0 && (
        <div className="question-options">
          {options.map((option) => {
            const selected = state === "answered" && selectedAnswer === option;
            const sending = submitting && submittedOption === option;
            return (
              <button
                key={option}
                type="button"
                className={`question-option${selected ? " is-selected" : ""}`}
                disabled={!pending || submitting || transcribing}
                onClick={() => void submit(option)}
              >
                {sending ? (
                  <span className="spinner" />
                ) : selected ? (
                  <Icon name="check" size={15} />
                ) : null}
                <span>{option}</span>
              </button>
            );
          })}
        </div>
      )}

      {pending && (
        <div className="question-reply-wrap">
          {transcribing ? (
            <div className="question-transcribing" role="status">
              <span className="spinner" />
              <span>{t("common.loading")}</span>
            </div>
          ) : voice.recording ? (
            <div className="question-recording">
              <span
                className={`rec-dot${voice.paused ? " is-paused" : ""}`}
                aria-hidden="true"
              />
              <span className="rec-time">{formatDuration(voice.seconds)}</span>
              <VoiceBars levels={voice.levels} count={24} />
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label={t("chat.cancelRecording")}
                title={t("chat.cancelRecording")}
                onClick={voice.cancel}
              >
                <Icon name="x" size={17} />
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label={voice.paused ? t("chat.resumeRecording") : t("chat.pauseRecording")}
                title={voice.paused ? t("chat.resumeRecording") : t("chat.pauseRecording")}
                onClick={() => (voice.paused ? voice.resume() : voice.pause())}
              >
                <Icon name={voice.paused ? "play" : "pause"} size={17} />
              </button>
              <button
                type="button"
                className="composer-btn composer-action"
                aria-label={t("chat.send")}
                title={t("chat.stopRecording")}
                onClick={() => void stopVoiceAndSend()}
              >
                <Icon name="arrowUp" size={18} />
              </button>
            </div>
          ) : (
            <form
              className="question-reply"
              onSubmit={(event) => {
                event.preventDefault();
                void submit(answerText);
              }}
            >
              <input
                className="question-input"
                value={answerText}
                onChange={(event) => setAnswerText(event.target.value)}
                placeholder={t("chat.questionAnswer")}
                aria-label={t("chat.questionAnswer")}
                disabled={submitting}
              />
              <button
                type="submit"
                className="icon-btn icon-btn-sm"
                aria-label={t("chat.questionSend")}
                title={t("chat.questionSend")}
                disabled={!answerText.trim() || submitting}
              >
                {submitting && submittedOption === answerText.trim() ? (
                  <span className="spinner" />
                ) : (
                  <Icon name="arrowUp" size={18} />
                )}
              </button>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label={t("chat.questionDictate")}
                title={t("chat.questionDictate")}
                disabled={submitting}
                onClick={() => void startVoice()}
              >
                <Icon name="mic" size={18} />
              </button>
            </form>
          )}
        </div>
      )}

      </>}
      {pending && (
        <div className="question-actions">
          <button type="button" className="btn btn-ghost btn-sm" disabled={submitting || transcribing}
            onClick={() => void submit(null)}>{t("common.cancel")}</button>
          {fields.length > 1 && <button type="button" className="btn btn-primary btn-sm"
            disabled={submitting || answers.some(a => !a.trim())}
            onClick={() => void submit(answers.map(a => a.trim()))}>{t("chat.send")}</button>}
        </div>
      )}
      {error && (
        <div className="error-text" role="alert">
          {error}
        </div>
      )}
      {statusLine && (
        <div className={`question-status is-${state}`} role="status">
          {statusLine}
        </div>
      )}
    </div>
  );
}
