import { type RefObject, useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { marks, SessionEmblem } from "../../components/SessionEmblem";
import { QuestionReply } from "../../components/chat/QuestionReply";
import { modelName } from "../../components/screens/helpers";
import { Markdown } from "../../lib/markdown";
import { modelRef } from "../../lib/modelProfiles";
import type { OnboardingController } from "./OnboardingScreen";
import { MAX_MESSAGE } from "./useOnboardingTalk";

export function OnboardingTalkSteps({ state }: { state: OnboardingController }) {
  const { busy, changeModel, firstRun, remote, resumed, setStep, step, t, testError, testModel } = state;
  if (step !== "test" && step !== "talk") return null;
  const model = firstRun?.model;
  return (
    <>
      {resumed && <p className="welcome-note is-centered">{t("welcome.resumed")}</p>}
      {model && (
        <p className="welcome-mine">
          {modelName(modelRef(model.provider, model.model))}
          {!remote && (
            <button type="button" className="welcome-change" disabled={busy} onClick={changeModel}>
              {t("welcome.change")}
            </button>
          )}
        </p>
      )}
      {step === "talk" ? (
        <Conversation state={state} />
      ) : testError === null ? (
        <p className="welcome-say is-waiting" role="status">
          <span className="spinner" aria-hidden="true" />
          {t("welcome.testing")}
        </p>
      ) : (
        <>
          <div className="welcome-say" role="alert">
            <strong>{t("welcome.testFailed")}</strong> {testError}
          </div>
          <div className="welcome-purposes welcome-ways">
            <button type="button" onClick={() => void testModel()}>
              <Icon name="refresh" size={18} />
              <strong>{t("welcome.testAgain")}</strong>
            </button>
            {!remote && (
              <>
                <button type="button" onClick={changeModel}>
                  <Icon name="cpu" size={18} />
                  <strong>{t("welcome.otherModel")}</strong>
                </button>
                <button type="button" onClick={() => setStep("providers")}>
                  <Icon name="link" size={18} />
                  <strong>{t("welcome.otherProvider")}</strong>
                </button>
              </>
            )}
          </div>
          <button type="button" className="welcome-change" onClick={() => setStep("session")}>
            {t("welcome.withoutModel")}
          </button>
        </>
      )}
    </>
  );
}

/** Keeps the end in view while the thread or its room changes, unless the person scrolled up to read. */
function useThreadEnd(card: RefObject<HTMLElement | null>, sentText: string | undefined) {
  const atEnd = useRef(true);
  useEffect(() => {
    const content = card.current;
    const thread = content?.parentElement;
    if (!content || !thread || typeof ResizeObserver === "undefined") return;
    let last = thread.scrollTop;
    // Only going up leaves the end: content that grew before the event is not the person scrolling.
    const track = () => {
      if (thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40) atEnd.current = true;
      else if (thread.scrollTop < last) atEnd.current = false;
      last = thread.scrollTop;
    };
    const observer = new ResizeObserver(() => {
      if (atEnd.current) thread.scrollTop = thread.scrollHeight;
      last = thread.scrollTop;
    });
    thread.addEventListener("scroll", track);
    observer.observe(thread);
    observer.observe(content);
    return () => {
      thread.removeEventListener("scroll", track);
      observer.disconnect();
    };
  }, [card]);
  useEffect(() => {
    if (sentText !== undefined) atEnd.current = true;
  }, [sentText]);
}

function Conversation({ state }: { state: OnboardingController }) {
  const { busy, changeModel, error, firstRun, join, notice, page, remote, say, sent, setStep, t } = state;
  const messages = firstRun?.messages ?? [];
  const proposal = firstRun?.proposal ?? null;
  const writing = sent ? sent.error === null : firstRun?.busy === true;
  useThreadEnd(page, sent?.text);
  return (
    <>
      <p className="welcome-note">
        <Icon name="check" size={15} />
        {t("welcome.modelWorks")}
      </p>
      <p className="welcome-say">{t("welcome.firstQuestion")}</p>
      {messages.map(({ role, text, at }) =>
        role === "user" ? (
          <p className="welcome-mine" key={`user-${at}`}>{text}</p>
        ) : (
          <div className="welcome-say" key={`kou-${at}`}><Markdown text={text} /></div>
        ),
      )}
      {sent && <p className="welcome-mine">{sent.text}</p>}
      {writing && (
        <p className="welcome-say is-waiting" role="status">
          <span className="spinner" aria-hidden="true" />
          {t("welcome.writing")}
        </p>
      )}
      {sent?.error && (
        <>
          {notice(sent.error)}
          <div className="onboarding-actions">
            <button type="button" className="btn btn-primary" onClick={() => void say(sent.text)}>
              {t("welcome.sendAgain")}
            </button>
            {!remote && (
              <button type="button" className="btn btn-ghost" onClick={changeModel}>{t("welcome.otherModel")}</button>
            )}
          </div>
        </>
      )}
      {proposal && !writing && (
        <>
          <ul className="welcome-proposal">
            {proposal.sessions.map(({ name, context }, index) => (
              <li key={name}>
                <SessionEmblem mark={marks[index % marks.length]} size={26} />
                <div>
                  <strong>{name}</strong>
                  {context && <small>{context}</small>}
                </div>
              </li>
            ))}
          </ul>
          {error && notice(error)}
          <div className="onboarding-actions">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void join(proposal.sessions)}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {proposal.sessions.length === 1
                ? t("welcome.createOne", { name: proposal.sessions[0]!.name })
                : t("welcome.createMany", { count: proposal.sessions.length })}
            </button>
            <span className="welcome-note">{t("welcome.orChange")}</span>
          </div>
        </>
      )}
      {!proposal && !writing && (
        <button type="button" className="welcome-change" disabled={busy} onClick={() => setStep("session")}>
          {t("welcome.skipTalk")}
        </button>
      )}
    </>
  );
}

export function OnboardingComposer({ state }: { state: OnboardingController }) {
  const { busy, firstRun, hush, pendingRef, say, sent, t } = state;
  const [text, setText] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const waiting = busy || firstRun?.busy === true || sent?.error === null;
  const hears = firstRun?.downloads.some(({ id, state: ready }) => id === "stt" && ready === "ready") ?? false;
  const long = text.trim().length > MAX_MESSAGE;

  useEffect(() => {
    if (!waiting) box.current?.querySelector("input")?.focus();
  }, [waiting]);

  async function sayAloud(audio: Uint8Array) {
    const heard = await pendingRef.current!.api.dictationTranscribe(audio);
    if (!heard.ok) throw new Error(heard.error);
    if (heard.text.length > MAX_MESSAGE) setText(heard.text);
    else void say(heard.text);
  }

  return (
    <div className="welcome-composer" ref={box}>
      {long && <p className="error-text" role="alert">{t("welcome.tooLong", { count: MAX_MESSAGE })}</p>}
      <QuestionReply
        draftKey="welcome"
        value={text}
        placeholder={t(firstRun?.proposal ? "welcome.askChange" : hears ? "welcome.writeOrSpeak" : "welcome.write")}
        disabled={waiting}
        sending={waiting}
        voice={hears}
        onChange={setText}
        onRecord={hush}
        onSend={() => {
          if (long) return;
          setText("");
          void say(text);
        }}
        onAudio={sayAloud}
      />
    </div>
  );
}
