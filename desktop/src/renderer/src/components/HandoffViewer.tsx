import { useHandoffStore, type HandoffTarget } from "../store/handoff";
import { useHandoffSession } from "./handoff/useHandoffSession";
import { Icon } from "./Icon";

/** The stage is focusable so keyboard input reaches the remote page. */
const STAGE_FOCUS_PROPS = { tabIndex: 0 };

export function HandoffViewer() {
  const active = useHandoffStore((state) => state.active);
  if (!active) return null;
  return <HandoffSession key={`${active.instanceId}:${active.handoffId}`} target={active} />;
}

function HandoffSession({ target }: { target: HandoffTarget }) {
  const {
    t,
    status,
    error,
    doneStatus,
    confirming,
    close,
    setAttempt,
    stageRef,
    imgRef,
    onPointerDown,
    onPointerMove,
    endPointer,
    onKeyDown,
    onKeyUp,
    onPaste,
    confirm,
    doneText,
  } = useHandoffSession(target);

  return (
    <div className="handoff-overlay">
      <div className="handoff-panel" data-state={status} role="dialog" aria-modal="true" aria-labelledby="handoff-title">
        <div className="handoff-head">
          <span className="handoff-globe"><Icon name="globe" size={22} /></span>
          <div className="handoff-heading">
            <span className="card-label">
              <span>{t("handoff.title")}</span>
            </span>
            <h2 id="handoff-title" className="handoff-message">
              {target.message}
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("handoff.leave")}
            title={t("handoff.leave")}
            onClick={close}
          >
            <Icon name="x" size={18} />
          </button>
        </div>
        {status === "live" && (
          <div className="handoff-hint" role="status" aria-live="polite">
            <span>{t("handoff.connected")}</span>
            <span className="handoff-hint-extra">{t("handoff.typeHint")}</span>
          </div>
        )}
        <div className="handoff-body">
          {status === "done" ? (
            <div className="handoff-state" role="status">
              <Icon name={doneStatus === "confirmed" ? "check" : "clock"} size={28} />
              <p>{doneText}</p>
            </div>
          ) : status === "error" ? (
            <div className="handoff-state" role="alert">
              <Icon name="alert" size={28} />
              <p>{error ?? t("handoff.error")}</p>
              <button
                type="button"
                className="btn btn-soft btn-sm"
                onClick={() => setAttempt((value) => value + 1)}
              >
                {t("handoff.retry")}
              </button>
            </div>
          ) : (
            <div
              ref={stageRef}
              className={`handoff-stage${status === "live" ? " is-live" : ""}`}
              role="application"
              {...STAGE_FOCUS_PROPS}
              aria-label={t("handoff.frameAlt")}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={endPointer}
              onPointerCancel={endPointer}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={onKeyDown}
              onKeyUp={onKeyUp}
              onPaste={onPaste}
            >
              <img ref={imgRef} className="handoff-frame" alt="" draggable={false} />
              {status === "connecting" && (
                <div className="handoff-connecting" role="status">
                  <span className="spinner" />
                  <span>{t("handoff.connecting")}</span>
                </div>
              )}
            </div>
          )}
        </div>
        <div className="handoff-foot">
          <div className="handoff-foot-hint">
            {status === "live" || status === "connecting" ? t("handoff.leaveHint") : null}
          </div>
          <div className="handoff-actions">
            {status === "done" ? (
              <button type="button" className="btn btn-primary" onClick={close}>
                {t("handoff.close")}
              </button>
            ) : (
              <>
                <button type="button" className="btn btn-soft" onClick={close}>
                  {t("handoff.leave")}
                </button>
                {status === "live" && <button
                  type="button"
                  className="btn btn-primary"
                  disabled={confirming}
                  onClick={confirm}
                >
                  {confirming ? <span className="spinner" /> : <Icon name="check" size={16} />}
                  {confirming ? t("handoff.confirming") : t("handoff.confirm")}
                </button>}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
