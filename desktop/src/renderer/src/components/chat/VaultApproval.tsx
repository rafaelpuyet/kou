import { useRef } from "react";
import type { VaultUse } from "../../api/models";
import { useI18n } from "../../i18n";
import { formatMoney } from "../../lib/format";
import { purchaseShop } from "../../lib/serverText";
import type { AssistantMessageItem } from "../../store/chat";
import { Icon } from "../Icon";

const TINTS = ["#14493c", "#a8482a", "#33415e", "#6a4c7d", "#7a5c3e", "#1c4fc4"];
const tintOf = (name: string) => TINTS[[...name].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % TINTS.length];

export function Mark({ name, logo }: { name: string; logo?: string }) {
  return logo ? (
    <img className="use-mark" src={logo} alt="" />
  ) : (
    <span className="use-mark" style={{ background: tintOf(name) }} aria-hidden="true">{name.charAt(0).toUpperCase()}</span>
  );
}

/** What a saved account or card is about to be used for, drawn by the app from the facts of the page. */
export function VaultApproval({
  use,
  picked,
  onPick,
  always,
  onAlways,
}: {
  use: VaultUse;
  picked: string;
  /** Missing once the choice can no longer change. */
  onPick?: (credentialId: string) => void;
  always: boolean;
  onAlways: (always: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const wallet = useRef<HTMLDivElement | null>(null);
  const { purchase, accounts } = use;
  const money = (amount: number) => formatMoney(amount, purchase?.currency ?? "", locale);

  if (!purchase) {
    return (
      <>
        <div className="use-site">
          <Mark name={use.site} logo={use.logo} />
          <h4>{t("approval.enterSite", { site: use.site })}</h4>
        </div>
        {use.purpose && <p className="use-why">{use.purpose}</p>}
        {accounts.length > 1 ? (
          <div className="use-accounts" role="radiogroup" aria-label={t("approval.account")}>
            {accounts.map((account) => (
              <label key={account.id}>
                <span className="use-face" style={{ background: tintOf(account.title) }} aria-hidden="true">
                  {account.title.charAt(0).toUpperCase()}
                </span>
                {account.title}
                <input type="radio" name={`account-${accounts[0]?.id}`} checked={account.id === picked} disabled={!onPick}
                  onChange={() => onPick?.(account.id)} />
              </label>
            ))}
          </div>
        ) : (
          <p className="use-with">{t("approval.withAccount", { title: accounts[0]?.title ?? "" })}</p>
        )}
        <div className="use-always">
          <span id={`always-${accounts[0]?.id}`}>{t("approval.always")}</span>
          <button type="button" className="switch" role="switch" aria-checked={always} aria-labelledby={`always-${accounts[0]?.id}`}
            disabled={!onPick} onClick={() => onAlways(!always)} />
        </div>
      </>
    );
  }

  const shop = purchaseShop(use);
  const shopSite = purchase.site || use.site;
  const receiver = use.receiver || (purchase.site ? use.site : "");
  // The page in the browser is never left unsaid.
  const elsewhere = use.site !== shopSite && use.site !== receiver;
  const items = purchase.items;
  const step = (index: number, by: number) => {
    const next = accounts[(index + by + accounts.length) % accounts.length];
    if (!next) return;
    onPick?.(next.id);
    wallet.current?.querySelectorAll("button")[accounts.indexOf(next)]?.focus();
  };
  return (
    <>
      <div className="use-buy">
        {items.length === 0 && <Mark name={shop} logo={use.logo} />}
        <div>
          <h4>{shop}</h4>
          {shop !== shopSite && <p>{shopSite}</p>}
        </div>
        <span className="use-total">{money(purchase.amount)}</span>
      </div>
      {elsewhere && <p className="use-receiver">{t("approval.payPage", { site: use.site })}</p>}
      {receiver && <p className="use-receiver">{t("approval.charges", { receiver })}</p>}
      {items.length > 0 && (
        <ul className="use-items">
          {items.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: two lines of a purchase may be the same
            <li key={index}>
              {item.image ? <img src={item.image} alt="" /> : <span className="use-thing" aria-hidden="true">{item.name.charAt(0).toUpperCase()}</span>}
              <span>
                {item.name}
                {item.detail && <small>{item.detail}</small>}
              </span>
              {item.amount !== null && <span className="use-price">{money(item.amount)}</span>}
            </li>
          ))}
        </ul>
      )}
      {purchase.recurring && <p className="use-why">{t("approval.recurring", { when: purchase.recurring })}</p>}
      <div className="use-wallet" role="radiogroup" aria-label={t("approval.payWith")} ref={wallet}>
        {accounts.map((card, index) => (
          // biome-ignore lint/a11y/useSemanticElements: a card is picked like a radio and drawn like a card
          <button key={card.id} type="button" role="radio" aria-checked={card.id === picked} tabIndex={card.id === picked ? 0 : -1}
            disabled={!onPick && card.id !== picked} style={{ background: tintOf(card.title + (card.last4 ?? "")) }} onClick={() => onPick?.(card.id)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowDown") step(index, 1);
              else if (event.key === "ArrowLeft" || event.key === "ArrowUp") step(index, -1);
              else return;
              event.preventDefault();
            }}>
            <span>
              {card.title}
              {accounts.length > 1 && <i>{card.id === picked && <Icon name="check" size={14} />}</i>}
            </span>
            <span>{card.last4 ? `•••• ${card.last4}` : "••••"}</span>
          </button>
        ))}
      </div>
    </>
  );
}

/** The request once answered. When it was used, its record comes after. */
export function UseAnswer({ use, picked, text, allowed }: { use: VaultUse; picked: string; text: string; allowed: boolean }) {
  const { t } = useI18n();
  const account = use.accounts.find((item) => item.id === picked) ?? use.accounts[0];
  return (
    <div className="chat-card use-record">
      <Mark name={use.purchase ? purchaseShop(use) : use.site} logo={use.logo} />
      <div>
        <b>{allowed ? (use.purchase ? purchaseShop(use) : use.site) : text}</b>
        {allowed && <small>{use.purchase ? [account?.title, account?.last4 && `•••• ${account.last4}`].filter(Boolean).join(" ") : t("approval.withAccount", { title: account?.title ?? "" })}</small>}
      </div>
      {allowed && <span className="use-state"><Icon name="check" size={14} />{t("approval.allowed")}</span>}
    </div>
  );
}

/** What stays in the chat of an account or a card that was used. */
export function UseRecord({ use }: { use: NonNullable<AssistantMessageItem["use"]> }) {
  const { t, locale } = useI18n();
  const saved = use.last4 ? `${use.title} •••• ${use.last4}` : use.title;
  const shown = use.amount !== null || use.asked;
  const where = use.name === use.site ? "approval.cardOn" : "approval.cardAt";
  const said = use.amount === null ? t("approval.enteredWith", { title: saved }) : t(where, { site: use.site, shop: use.name });
  const head = use.amount === null ? (shown ? use.name : t("approval.enteredAlone", { site: use.site })) : t("approval.cardUsed", { title: saved });
  return (
    <div className="chat-card use-record">
      <Mark name={use.name} logo={use.logo} />
      <div>
        <b>{head}</b>
        {shown && <small>{use.asked ? said : t("approval.unasked", { use: said })}</small>}
        {use.payment?.result === "rejected" && use.payment.reason && <small>{use.payment.reason}</small>}
      </div>
      {use.amount !== null && (
        <div className="use-end">
          <span className="use-price">{formatMoney(use.amount, use.currency, locale)}</span>
          {use.payment && (
            <span className={`use-state is-${use.payment.result}`} role="status">
              {use.payment.result !== "unknown" && <Icon name={use.payment.result === "paid" ? "check" : "x"} size={14} />}
              {t(`payment.${use.payment.result}`)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
