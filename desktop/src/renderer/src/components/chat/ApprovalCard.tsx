import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { toEpoch } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatCountdown } from "../../lib/format";
import { approvalErrorText, approvalReasonText } from "../../lib/serverText";
import { toolDisplayName } from "../../lib/tools";
import { answerApproval, apiFor } from "../../session/manager";
import type { ApprovalItem } from "../../store/chat";
import { useAppStore } from "../../store/app";
import { Icon } from "../Icon";
import { approvalOptionKey } from "./helpers";
import { useNow } from "./useNow";

export function ApprovalCard({
  approval,
  activeId,
  sessionId,
}: {
  approval: ApprovalItem;
  activeId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const [chosenSide, setChosenSide] = useState<string | null>(null);
  const [vaultUnlocked, setVaultUnlocked] = useState(false);
  const [pinSide, setPinSide] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSubmitted, setPinSubmitted] = useState(false);
  const instance = useAppStore((state) => state.instances.find((item) => item.id === activeId));
  const event = approval.event;
  const deadline = toEpoch(event.expiresAt);
  const resolvedSide = approval.resolvedSide ?? null;
  const resolved = resolvedSide !== null;
  const active = !resolved && !approval.expired && deadline > 0;
  const now = useNow(active, 1000);
  const expired = approval.expired === true || (!resolved && deadline > 0 && deadline <= now);
  const options = event.options;

  useEffect(() => {
    if (!event.requiresVaultUnlock) return;
    let cancelled = false;
    void (async () => {
      try {
        const api = await apiFor(activeId);
        const status = await api.vaultStatus();
        if (!cancelled) setVaultUnlocked(status.unlocked);
      } catch {
        // If the check fails, asking for the PIN is still safe.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeId, event.requiresVaultUnlock]);

  useEffect(() => {
    if (!event.requiresVaultUnlock) return;
    if (approval.errorCode !== "vault_locked" && approval.errorCode !== "vault_pin_not_set") {
      return;
    }
    setVaultUnlocked(false);
    if (chosenSide && approvalOptionKey(chosenSide) !== "chat.approvalDeny") {
      setPinSide((current) => current ?? chosenSide);
      setPinError(null);
    }
  }, [approval.errorCode, chosenSide, event.requiresVaultUnlock]);

  useEffect(() => {
    if (!resolved && !expired) return;
    setPinSide(null);
    setPin("");
    setPinError(null);
    setPinSubmitted(false);
  }, [resolved, expired]);

  const baseLabel = (optionId: string, optionText: string): string => {
    const key = approvalOptionKey(optionId);
    return key ? t(key) : optionText;
  };

  const labelFor = (optionId: string, optionText: string): string => {
    const key = approvalOptionKey(optionId);
    if (!key) return optionText;
    if (event.requiresSignature && key !== "chat.approvalDeny") {
      return approval.resolving ? t("chat.approvalSigning") : t("chat.approvalSign");
    }
    return t(key);
  };

  const resolvedOption = resolvedSide
    ? options.find((option) => option.id === resolvedSide)
    : undefined;
  const resolvedLabel = resolvedSide
    ? resolvedOption
      ? baseLabel(resolvedOption.id, resolvedOption.text)
      : resolvedSide
    : "";

  const activeLockout =
    approval.lockoutUntil && approval.lockoutUntil > now ? approval.lockoutUntil : null;
  const disabled = resolved || expired || Boolean(approval.resolving);

  function chooseOption(optionId: string) {
    if (disabled) return;
    const isDeny = approvalOptionKey(optionId) === "chat.approvalDeny";
    if (event.requiresVaultUnlock && !isDeny && !vaultUnlocked) {
      setPinSide(optionId);
      setPin("");
      setPinError(null);
      setPinSubmitted(false);
      return;
    }
    setChosenSide(optionId);
    void answerApproval(activeId, sessionId, approval.requestId, optionId);
  }

  function submitPin() {
    if (pinSide === null || disabled || activeLockout !== null) return;
    if (!/^\d{6}$/.test(pin)) {
      setPinError(t("vault.pinFormat"));
      return;
    }
    const side = pinSide;
    setPinError(null);
    setPinSubmitted(true);
    setChosenSide(side);
    void answerApproval(activeId, sessionId, approval.requestId, side, pin).then(() => setPin(""));
  }

  function closePinPrompt() {
    if (disabled) return;
    setPinSide(null);
    setPin("");
    setPinError(null);
    setPinSubmitted(false);
    setChosenSide(null);
  }

  let pinMessage: string | null = null;
  if (pinSide !== null) {
    if (activeLockout !== null) {
      pinMessage = t("vault.lockedOut", { time: formatCountdown(activeLockout - now) });
    } else if (pinError) {
      pinMessage = pinError;
    } else if (pinSubmitted) {
      if (approval.errorCode === "wrong_pin") pinMessage = t("vault.wrongPin");
      else if (approval.errorCode !== "locked_out") {
        pinMessage = approvalErrorText(approval.errorCode, approval.error ?? "");
      }
    }
  }

  let footer: ReactNode = null;
  if (approval.error && pinSide === null) {
    footer = (
      <span className="error-text">
        {approvalErrorText(approval.errorCode, approval.error)}
      </span>
    );
  } else if (resolved) {
    footer = t("chat.approvalResolved", { side: resolvedLabel });
  } else if (expired) {
    footer = t("chat.approvalExpired");
  } else if (approval.resolving) {
    footer = (
      <span className="approval-resolving">
        <span className="spinner" />
        <span>{event.requiresSignature ? t("chat.approvalSigning") : t("common.loading")}</span>
      </span>
    );
  } else if (deadline > 0) {
    footer = t("chat.approvalExpiresIn", { time: formatCountdown(Math.max(0, deadline - now)) });
  }

  const rawText = event.text || event.reason;
  const primary = event.reasonCode
    ? approvalReasonText(event.reasonCode, event.reasonParams, rawText)
    : rawText;
  const detail =
    event.reasonCode || event.preview
      ? [event.tool ? toolDisplayName(event.tool, t) : "", event.preview].filter(Boolean).join(" · ")
      : [event.tool ? toolDisplayName(event.tool, t) : "", event.reason && event.reason !== event.text ? event.reason : null]
          .filter(Boolean)
          .join(" · ");

  return (
    <div
      className={`chat-card approval-card bubble-arrival${expired ? " is-expired" : ""}${
        resolved ? " is-resolved" : ""
      }`}
    >
      <div className="approval-label">
        <Icon name="permission" size={20} />
        {t("chat.approvalTitle")}
        {instance && <span>{instance.name}</span>}
      </div>
      <div className="approval-text">{primary}</div>
      {detail && <div className="approval-detail">{detail}</div>}
      {options.length > 0 && (
        <div className={`approval-options${options.length >= 3 ? " is-stacked" : ""}`}>
          {options.map((option) => {
            const key = approvalOptionKey(option.id);
            const isDeny = key === "chat.approvalDeny";
            const selected = resolvedSide === option.id;
            const sending = Boolean(approval.resolving) && chosenSide === option.id;
            const label = labelFor(option.id, option.text);
            return (
              <button
                key={option.id}
                type="button"
                className={`approval-option${isDeny ? " is-deny" : " is-primary"}${
                  selected ? " is-selected" : ""
                }${resolved && !selected ? " is-dim" : ""}`}
                disabled={disabled}
                onClick={() => chooseOption(option.id)}
              >
                {sending ? (
                  <span className="spinner" />
                ) : selected ? (
                  <Icon name="check" size={15} />
                ) : null}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}
      {pinSide !== null && (
        <form
          className="approval-pin"
          onSubmit={(formEvent) => {
            formEvent.preventDefault();
            submitPin();
          }}
        >
          <p className="approval-pin-notice">{t("approval.vaultNotice")}</p>
          {pinMessage ? (
            <p className="error-text" role="alert">
              {pinMessage}
            </p>
          ) : null}
          <div className="approval-pin-row">
            <label className="sr-only" htmlFor={`approval-pin-${approval.requestId}`}>
              {t("approval.vaultPin")}
            </label>
            <input
              id={`approval-pin-${approval.requestId}`}
              className="input"
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              maxLength={6}
              autoComplete="off"
              spellCheck={false}
              placeholder={t("approval.vaultPin")}
              value={pin}
              disabled={disabled || activeLockout !== null}
              onChange={(inputEvent) =>
                setPin(inputEvent.target.value.replace(/\D/g, "").slice(0, 6))
              }
            />
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={disabled || activeLockout !== null}
            >
              {t("approval.vaultUnlock")}
            </button>
            <button
              type="button"
              className="btn btn-soft btn-sm"
              disabled={disabled}
              onClick={closePinPrompt}
            >
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}
      {footer && <div className="approval-footer">{footer}</div>}
    </div>
  );
}
