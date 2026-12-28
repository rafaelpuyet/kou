import { useEffect, useRef } from "react";
import type { CallInvitation } from "../../api/models";
import { useI18n } from "../../i18n";
import { callOriginText } from "../../lib/call";
import { formatCountdown } from "../../lib/format";
import { useCallStore } from "../../store/call";
import { CallControl, CallFrame } from "./CallFrame";

export function IncomingCall({
  call,
  title,
  sessionKey,
  instanceId,
  sessionId,
  now,
}: {
  call: CallInvitation;
  title: string;
  sessionKey: string;
  instanceId: string;
  sessionId?: string;
  now: number;
}) {
  const { t } = useI18n();
  const { acceptIncoming, declineIncoming } = useCallStore.getState();
  const dialog = useRef<HTMLDialogElement>(null);
  const answer = useRef<HTMLButtonElement>(null);
  const origin = callOriginText(call.originKind, call.originTitle, {
    routine: t("chat.callOriginRoutine"),
    notification: t("chat.callOriginNotification"),
    kou: t("chat.callOriginKou"),
  });

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    answer.current?.focus();
  }, [call.id]);

  return (
    <dialog
      ref={dialog}
      className="call-page"
      aria-labelledby="call-title"
      onCancel={(event) => {
        event.preventDefault();
        declineIncoming(instanceId, sessionId);
      }}
    >
      <CallFrame
        sessionKey={sessionKey}
        mode="ring"
        header={
          <div className="call-heading">
            <h2 id="call-title">{title}</h2>
            {origin && <p>{t("call.from", { origin })}</p>}
          </div>
        }
        talk={
          <div className="call-talk">
            <div className="call-log">
              <div className="call-lines">
                <p className="call-state">{t("call.incomingTitle")}</p>
                {call.reason.trim() && <p className="call-line is-now">{call.reason}</p>}
                <p className="call-time">{t("call.ringing", { time: formatCountdown(call.expiresAt - now) })}</p>
              </div>
            </div>
          </div>
        }
        controls={
          <>
            <CallControl
              look="end"
              icon="phone"
              label={t("call.decline")}
              onClick={() => declineIncoming(instanceId, sessionId)}
            />
            <CallControl
              ref={answer}
              look="answer"
              icon="phone"
              label={t("call.answer")}
              onClick={() => acceptIncoming(instanceId, sessionId)}
            />
          </>
        }
      />
    </dialog>
  );
}
