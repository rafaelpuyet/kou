import type { ReactNode } from "react";
import { useState } from "react";
import { toEpoch } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatCountdown, formatMoney } from "../../lib/format";
import { approvalErrorText, approvalText, isVaultApproval, vaultOutcome, vaultUse } from "../../lib/serverText";
import { answerApproval } from "../../session/manager";
import type { ApprovalItem } from "../../store/chat";
import { toolDisplayName } from "../../lib/tools";
import { Icon } from "../Icon";
import { ApprovalRequest } from "./ApprovalRequest";
import { approvalOptionKey } from "./helpers";
import { useNow } from "./useNow";
import { VaultApproval } from "./VaultApproval";
import { WidgetFrame } from "./WidgetFrame";

/** Past this the person decides on the call as it came. */
const DRAWING_MS = 60_000;
/** The time left is only news when it is short. */
const SHORT_MS = 60_000;
const IMAGE = /(<img[^>]*) data-src="([^"]+)"/g;

const isDeny = (optionId: string) => approvalOptionKey(optionId) === "chat.approvalDeny";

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
  const { t, locale } = useI18n();
  const [chosenSide, setChosenSide] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [pin, setPin] = useState("");
  const [pinShort, setPinShort] = useState(false);
  const [since] = useState(() => Date.now());
  const [frame, setFrame] = useState<"waiting" | "shown" | "broken">("waiting");
  const [picked, setPicked] = useState(approval.event.vault?.accounts[0]?.id ?? "");
  const [always, setAlways] = useState(false);
  const [images, setImages] = useState(false);
  const event = approval.event;
  const deadline = toEpoch(event.expiresAt);
  const resolvedSide = approval.resolvedSide ?? null;
  const resolved = resolvedSide !== null;
  const active = !resolved && !approval.expired && deadline > 0;
  const now = useNow(active, 1000);
  const expired = approval.expired === true || (!resolved && deadline > 0 && deadline <= now);
  const options = event.options;

  const labelFor = (optionId: string, optionText: string): string => {
    const key = approvalOptionKey(optionId);
    if (!key) return optionText;
    if (event.requiresSignature && (!needsPin || approving) && key !== "chat.approvalDeny") {
      return approval.resolving ? t("chat.approvalSigning") : t("chat.approvalSign");
    }
    return t(key);
  };

  const disabled = resolved || expired || Boolean(approval.resolving);
  const allowOption = options.find((option) => !isDeny(option.id));
  const needsPin = event.requiresVaultUnlock;
  const enteringPin = needsPin && approving && allowOption !== undefined;
  const lockoutUntil = approval.lockoutUntil ?? 0;
  const lockedOut = enteringPin && lockoutUntil > now;

  function chooseOption(optionId: string) {
    if (disabled) return;
    if (needsPin && !isDeny(optionId)) {
      setApproving(true);
      return;
    }
    setChosenSide(optionId);
    void answerApproval(activeId, sessionId, approval.requestId, optionId);
  }

  function submitPin(value: string) {
    if (!allowOption || disabled || lockedOut) return;
    if (!/^\d{6}$/.test(value)) {
      setPinShort(true);
      return;
    }
    setChosenSide(allowOption.id);
    void answerApproval(activeId, sessionId, approval.requestId, allowOption.id, value, event.vault ? picked : undefined, always).then(() => setPin(""));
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
  } else if (approval.resolving) {
    footer = (
      <span className="approval-resolving">
        <span className="spinner" />
        <span>{event.requiresSignature ? t("chat.approvalSigning") : t("common.loading")}</span>
      </span>
    );
  } else if (deadline > 0 && deadline - now < SHORT_MS) {
    footer = t("chat.approvalExpiresIn", { time: formatCountdown(Math.max(0, deadline - now)) });
  }

  const vault = isVaultApproval(event);
  const details = vault ? event.vault : null;
  const use = vault && !details ? vaultUse(event) : null;
  const card = vault ? null : event.card;
  if (resolved || expired) {
    const allowed = resolvedSide !== null && !isDeny(resolvedSide);
    let text: string;
    if (details) {
      text = vaultOutcome(details, allowed);
      if (expired) text = t("approval.expired", { outcome: text });
    } else if (vault) {
      const item = use ? t("approval.vaultItem", { title: use.title, site: use.site }) : t("tool.name.vault");
      text = t(expired ? "approval.vaultClosed" : allowed ? "approval.vaultAllowed" : "approval.vaultDenied", { item });
    } else {
      const tool = String(event.reasonParams.tool ?? "") || (event.tool ? toolDisplayName(event.tool, t) : "Kou");
      const outcome = card ? (allowed ? card.ok : card.no) : t(allowed ? "approval.used" : "approval.notUsed", { tool });
      text = expired ? t("approval.expired", { outcome }) : outcome;
    }
    return (
      <div className="chat-outcome">
        <Icon name={allowed ? "check" : "x"} size={15} />
        <span>{text}</span>
      </div>
    );
  }
  const drawing = !vault && frame !== "broken" && (event.designing || card !== null) && (frame === "shown" || now - since < DRAWING_MS);
  const ready = !drawing || (card !== null && frame === "shown");
  const hosts = card && ready && !images ? [...new Set([...card.html.matchAll(IMAGE)].map((match) => new URL(match[2] ?? "").host))] : [];
  const useAction = details?.purchase
    ? t("approval.pay", { amount: formatMoney(details.purchase.amount, details.purchase.currency, locale) })
    : t("approval.enter");
  const pinId = `approval-pin-${approval.requestId}`;

  return (
    <div className={`chat-card approval-card bubble-arrival${details ? " is-use" : vault ? " is-vault" : ""}`}>
      {drawing && card && (
        <WidgetFrame
          code={images ? card.html.replace(IMAGE, '$1 src="$2"') : card.html}
          format="html"
          title={t("chat.approvalTitle")}
          onShown={() => setFrame("shown")}
          onError={() => setFrame("broken")}
        />
      )}
      {!ready && <p className="approval-wait" role="status">{t("approval.preparing")}</p>}
      {drawing && hosts.length > 0 && (
        <button type="button" className="approval-images" onClick={() => setImages(true)}>
          {t("approval.loadImages", { host: hosts.join(", ") })}
        </button>
      )}
      {drawing && ready && (
        <details className="approval-source">
          <summary>{t("chat.approvalDetails")}</summary>
          <p>{approvalText(event, event.text || event.reason)}</p>
          <ApprovalRequest event={event} />
        </details>
      )}
      {details ? (
        <VaultApproval use={details} picked={picked} onPick={enteringPin || disabled ? undefined : setPicked} always={always} onAlways={setAlways} />
      ) : use ? (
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
      ) : !drawing && (
        <>
          <div className="approval-text" title={event.tool === "mcp" ? String(event.reasonParams.tool ?? "") : undefined}>
            {approvalText(event, event.text || event.reason)}
          </div>
          {!vault && <ApprovalRequest event={event} />}
        </>
      )}
      {enteringPin ? (
        <form className="approval-options" onSubmit={(submitted) => {
          submitted.preventDefault();
          // The button is about to be disabled; the field keeps the focus for another try.
          submitted.currentTarget.querySelector("input")?.focus();
          submitPin(pin);
        }}>
          <div className="use-pin">
            <div aria-hidden="true">
              {[0, 1, 2, 3, 4, 5].map((digit) => <i key={digit} className={digit < pin.length ? "is-on" : ""} />)}
            </div>
            <p>{t("approval.typePin")}</p>
            <input
              ref={focusNow}
              type="password"
              inputMode="numeric"
              maxLength={6}
              autoComplete="off"
              spellCheck={false}
              aria-label={t("settings.vaultPin")}
              aria-describedby={pinId}
              aria-invalid={error !== null}
              value={pin}
              readOnly={disabled || lockedOut}
              onChange={(change) => {
                const next = change.target.value.replace(/\D/g, "").slice(0, 6);
                setPinShort(false);
                setPin(next);
                if (next.length === 6) submitPin(next);
              }}
            />
          </div>
          {options
            .filter((option) => isDeny(option.id))
            .map((option) => (
              <button key={option.id} type="button" className="approval-option is-deny" disabled={disabled}
                onClick={() => chooseOption(option.id)}>
                {labelFor(option.id, option.text)}
              </button>
            ))}
        </form>
      ) : ready && options.length > 0 && (
        <div className="approval-options">
          {[...options].sort((a, b) => Number(isDeny(b.id)) - Number(isDeny(a.id))).map((option) => {
            const sending = Boolean(approval.resolving) && chosenSide === option.id;
            const label = drawing && card && option.id === allowOption?.id ? card.go : details && !isDeny(option.id) ? useAction : labelFor(option.id, option.text);
            return (
              <button
                key={option.id}
                type="button"
                className={`approval-option${isDeny(option.id) ? " is-deny" : " is-primary"}`}
                disabled={disabled}
                onClick={() => chooseOption(option.id)}
              >
                {sending && <span className="spinner" />}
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
