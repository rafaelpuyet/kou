import type { FormEvent, ReactNode } from "react";
import { useState } from "react";
import { toEpoch } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatCountdown } from "../../lib/format";
import { approvalErrorText, approvalText, isVaultApproval, vaultUse } from "../../lib/serverText";
import { answerApproval } from "../../session/manager";
import type { ApprovalItem } from "../../store/chat";
import { Icon } from "../Icon";
import { ApprovalRequest } from "./ApprovalRequest";
import { approvalOptionKey } from "./helpers";
import { useNow } from "./useNow";

const focusNow = (input: HTMLInputElement | null) => input?.focus();

/** A sentence with the names it carries standing out. */
function Emphasised({ text, names }: { text: string; names: Record<string, string> }) {
  return text.split(/\{(\w+)\}/).map((part, index) => (index % 2 === 1 ? <strong key={part}>{names[part]}</strong> : part));
}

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
  const [approving, setApproving] = useState(false);
  const [pin, setPin] = useState("");
  const [pinShort, setPinShort] = useState(false);
  const event = approval.event;
  const deadline = toEpoch(event.expiresAt);
  const resolvedSide = approval.resolvedSide ?? null;
  const resolved = resolvedSide !== null;
  const active = !resolved && !approval.expired && deadline > 0;
  const now = useNow(active, 1000);
  const expired = approval.expired === true || (!resolved && deadline > 0 && deadline <= now);
  const options = event.options;

  const baseLabel = (optionId: string, optionText: string): string => {
    const key = approvalOptionKey(optionId);
    return key ? t(key) : optionText;
  };

  const labelFor = (optionId: string, optionText: string): string => {
    const key = approvalOptionKey(optionId);
    if (!key) return optionText;
    if (event.requiresSignature && (!needsPin || approving) && key !== "chat.approvalDeny") {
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

  const disabled = resolved || expired || Boolean(approval.resolving);
  const allowOption = options.find((option) => approvalOptionKey(option.id) !== "chat.approvalDeny");
  const needsPin = event.requiresVaultUnlock;
  const enteringPin = needsPin && approving && allowOption !== undefined;
  const lockoutUntil = approval.lockoutUntil ?? 0;
  const lockedOut = enteringPin && lockoutUntil > now;

  function chooseOption(optionId: string) {
    if (disabled) return;
    if (needsPin && approvalOptionKey(optionId) !== "chat.approvalDeny") {
      setApproving(true);
      return;
    }
    setChosenSide(optionId);
    void answerApproval(activeId, sessionId, approval.requestId, optionId);
  }

  function submitPin(submitted: FormEvent<HTMLFormElement>) {
    submitted.preventDefault();
    if (!allowOption || disabled || lockedOut) return;
    // The button is about to be disabled; the field keeps the focus for another try.
    submitted.currentTarget.querySelector("input")?.focus();
    if (!/^\d{6}$/.test(pin)) {
      setPinShort(true);
      return;
    }
    setChosenSide(allowOption.id);
    void answerApproval(activeId, sessionId, approval.requestId, allowOption.id, pin).then(() => setPin(""));
  }

  let error: string | null = null;
  if (enteringPin && pinShort) error = t("vault.pinFormat");
  else if (approval.error && approval.errorCode !== "locked_out" && !(enteringPin && pin)) {
    if (approval.errorCode === "wrong_pin") error = t("vault.wrongPin");
    else if (approval.errorCode === "vault_locked") error = t("approval.vaultPinAgain");
    else error = approvalErrorText(approval.errorCode, approval.error);
  }

  let footer: ReactNode = null;
  if (lockedOut && !disabled) {
    footer = <span className="error-text">{t("vault.lockedOut", { time: formatCountdown(lockoutUntil - now) })}</span>;
  } else if (error) {
    footer = <span className="error-text" role="alert">{error}</span>;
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

  const vault = isVaultApproval(event);
  const use = vault ? vaultUse(event) : null;
  if (vault && (resolved || expired)) {
    const allowed = resolvedSide !== null && approvalOptionKey(resolvedSide) !== "chat.approvalDeny";
    const outcome = expired ? "approval.vaultClosed" : allowed ? "approval.vaultAllowed" : "approval.vaultDenied";
    const item = use ? t("approval.vaultItem", { title: use.title, site: use.site }) : t("tool.name.vault");
    return (
      <div className="chat-outcome">
        <Icon name={allowed ? "check" : "x"} size={15} />
        <span>{t(outcome, { item })}</span>
      </div>
    );
  }
  const pinId = `approval-pin-${approval.requestId}`;

  return (
    <div
      className={`chat-card approval-card bubble-arrival${expired ? " is-expired" : ""}${
        resolved ? " is-resolved" : ""
      }${vault ? " is-vault" : ""}`}
    >
      <div className="approval-label">
        <Icon name="permission" size={20} />
        {t("chat.approvalTitle")}
      </div>
      {use ? (
        <>
          <div className="approval-text">
            <Emphasised text={t(use.card ? "approval.vaultCard" : "approval.vaultLogin")} names={{ title: use.title, site: use.site }} />
          </div>
          {use.receiver && (
            <div className="approval-text">
              <Emphasised text={t("approval.vaultReceiver")} names={{ receiver: use.receiver }} />
            </div>
          )}
          <div className="approval-detail">{t(use.card ? "approval.vaultCardNote" : "approval.vaultLoginNote")}</div>
        </>
      ) : (
        <div className="approval-text" title={event.tool === "mcp" ? String(event.reasonParams.tool ?? "") : undefined}>
          {approvalText(event, event.text || event.reason)}
        </div>
      )}
      {!vault && <ApprovalRequest event={event} />}
      {enteringPin ? (
        <form className="approval-options" onSubmit={submitPin}>
          <input
            ref={focusNow}
            className="input approval-pin"
            type="password"
            inputMode="numeric"
            maxLength={6}
            autoComplete="off"
            spellCheck={false}
            aria-label={t("settings.vaultPin")}
            aria-describedby={pinId}
            aria-invalid={error !== null}
            placeholder={t("settings.vaultPin")}
            value={pin}
            readOnly={disabled || lockedOut}
            onChange={(change) => {
              setPinShort(false);
              setPin(change.target.value.replace(/\D/g, "").slice(0, 6));
            }}
          />
          <button type="submit" className="approval-option is-primary" disabled={disabled || lockedOut}>
            {labelFor(allowOption.id, allowOption.text)}
          </button>
          {options
            .filter((option) => approvalOptionKey(option.id) === "chat.approvalDeny")
            .map((option) => (
              <button key={option.id} type="button" className="approval-option is-deny" disabled={disabled}
                onClick={() => chooseOption(option.id)}>
                {baseLabel(option.id, option.text)}
              </button>
            ))}
        </form>
      ) : options.length > 0 && (
        <div className="approval-options">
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
      {footer && <div className="approval-footer" id={pinId}>{footer}</div>}
    </div>
  );
}
