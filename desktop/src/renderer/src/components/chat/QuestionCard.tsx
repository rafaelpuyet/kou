import { useEffect, useState } from "react";
import { questionState } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatCountdown } from "../../lib/format";
import { answerQuestion, answerQuestionAudio, apiFor } from "../../session/manager";
import { clearVoiceDrafts, questionVoiceDraft } from "../../session/voice-drafts";
import type { QuestionItem } from "../../store/chat";
import { Icon } from "../Icon";
import { QuestionReply } from "./QuestionReply";
import { useNow } from "./useNow";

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
  const question = item.question;
  const state = questionState(question);
  const pending = state === "pending";
  const now = useNow(pending && question.expiresAt !== null, 1000);
  const asked = question.questions ?? [];
  const series = asked.length > 1;
  const fields = series ? asked : [{ question: question.text, options: question.options }];
  const [step, setStep] = useState(0);
  const [answers, setAnswers] = useState(() => fields.map(() => ""));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chat = `${activeId}:${sessionId}`;
  useEffect(() => {
    if (!pending) void clearVoiceDrafts(questionVoiceDraft(chat, item.id)).catch(() => undefined);
  }, [chat, item.id, pending]);

  const field = fields[step];
  const answer = answers[step] ?? "";
  const keep = (value: string) =>
    setAnswers((current) => current.map((old, index) => (index === step ? value : old)));

  const submit = async (value: string | string[] | null) => {
    if (submitting || !pending) return;
    setSubmitting(true);
    setError(null);
    try {
      await answerQuestion(activeId, sessionId, item.id, value);
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : t("common.error"));
    } finally {
      setSubmitting(false);
    }
  };

  const answerByVoice = async (audio: Uint8Array) => {
    if (!series) {
      await answerQuestionAudio(activeId, sessionId, item.id, audio);
      return;
    }
    const result = await (await apiFor(activeId)).dictationTranscribe(audio);
    if (!result.ok) throw new Error(result.error);
    keep(result.text);
  };

  const remaining =
    pending && question.expiresAt !== null ? Math.max(0, question.expiresAt - now) : null;

  return (
    <div className={`chat-card question-card bubble-arrival${pending ? "" : " is-closed"}`}>
      <div className="question-head">
        <span className="card-label">
          <Icon name="question" size={20} />
          <span>{t("chat.questionTitle")}</span>
        </span>
        {series && pending && field && (
          <span className="question-count" aria-live="polite">
            {t("chat.questionProgress", { current: step + 1, total: fields.length })}
          </span>
        )}
        {pending && (
          <button type="button" className="question-cancel" disabled={submitting}
            onClick={() => void submit(null)}>
            {t("common.cancel")}
          </button>
        )}
      </div>

      {!pending ? (
        <div className="question-outcome">
          {fields.map(({ question: text }) => <div key={text} className="question-text">{text}</div>)}
          <div className={`question-status is-${state}`} role="status">
            {state === "answered"
              ? t("chat.questionAnswered", { answer: question.result?.answer ?? "" })
              : t(state === "expired" ? "chat.questionExpired" : "chat.questionInterrupted")}
          </div>
        </div>
      ) : (
        <>
          {series && (
            <div className="question-progress" aria-hidden="true">
              {fields.map(({ question: text }, index) => (
                <i key={text} className={index <= step ? "is-done" : undefined} />
              ))}
            </div>
          )}
          {field ? (
            <div key={step} className="question-step">
              <div className="question-text">{field.question}</div>
              {field.options.map((option) => (
                <button key={option} type="button" className="question-option" disabled={submitting}
                  aria-pressed={answer === option}
                  onClick={() => {
                    keep(option);
                    if (!series) void submit(option);
                  }}>
                  <i aria-hidden="true" />
                  <span>{option}</span>
                </button>
              ))}
              <QuestionReply
                draftKey={questionVoiceDraft(chat, item.id, step)}
                value={field.options.includes(answer) ? "" : answer}
                placeholder={t(field.options.length ? "chat.questionOther" : "chat.questionAnswer")}
                disabled={submitting}
                sending={submitting}
                onChange={keep}
                onAudio={answerByVoice}
                {...(series ? {} : { onSend: () => void submit(answer.trim()) })}
              />
            </div>
          ) : (
            <div key="review" className="question-step">
              <div className="question-text">{t("chat.questionReviewTitle")}</div>
              {fields.map(({ question: text }, index) => (
                <button key={text} type="button" className="question-review" disabled={submitting}
                  title={t("chat.questionEdit")} onClick={() => setStep(index)}>
                  <span>
                    <small>{text}</small>
                    {answers[index]}
                  </span>
                  <Icon name="edit" size={15} />
                </button>
              ))}
            </div>
          )}
          {series && (
            <div className="question-actions">
              {step > 0 && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={submitting}
                  onClick={() => setStep(step - 1)}>
                  {t("chat.questionBack")}
                </button>
              )}
              {field ? (
                <button type="button" className="btn btn-primary btn-sm" disabled={!answer.trim()}
                  onClick={() => setStep(step + 1)}>
                  {t(step === fields.length - 1 ? "chat.questionReview" : "chat.questionNext")}
                </button>
              ) : (
                <button type="button" className="btn btn-primary btn-sm" disabled={submitting}
                  onClick={() => void submit(answers.map((value) => value.trim()))}>
                  {submitting && <span className="spinner" />}
                  {t("chat.questionSendAll")}
                </button>
              )}
            </div>
          )}
          {remaining !== null && (
            <div className="question-countdown">
              {t("chat.approvalExpiresIn", { time: formatCountdown(remaining) })}
            </div>
          )}
        </>
      )}
      {error && <div className="error-text" role="alert">{error}</div>}
    </div>
  );
}
