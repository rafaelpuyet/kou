import type { PaymentResult } from "@kou/protocol";
import { redact } from "../../logger.js";
import type { PreApprovalRequest } from "../../tools/context/context.js";
import type { SettledPayment } from "../../tools/context/context-types.js";
import type { PushChannelContext } from "./context.js";

/** What stays in the chat of an account or a card that was used. */
export async function tellUse(ctx: PushChannelContext, request: NonNullable<PreApprovalRequest["vault"]>, sessionId: string): Promise<void> {
  const { use, used, automatic } = request;
  const id = await used;
  if (id === null) return;
  // Known once used: another card picked at the last moment is another payment.
  const { payment } = request;
  const { type, site, accounts, purchase } = use;
  const account = accounts.find((item) => item.id === id);
  const title = account?.title ?? "";
  const shop = purchase?.shop ?? purchase?.site ?? site;
  const text = purchase === undefined ? `Signed in to ${site} with ${title}` : `${purchase.amount} ${purchase.currency} to ${shop} with ${title}`;
  const notice = ctx.queue.push({
    kind: "notice",
    sessionId,
    text,
    code: `vault.${type}`,
    params: {
      title, site, shop,
      ...(account?.last4 !== undefined ? { last4: account.last4 } : {}),
      ...(purchase !== undefined ? { amount: purchase.amount, currency: purchase.currency } : {}),
      ...(payment !== undefined ? { payment } : {}),
      ...(use.logo !== undefined ? { logo: use.logo } : {}),
      ...(automatic ? {} : { asked: 1 }),
    },
  });
  // Who has just approved it already knows.
  if (automatic) void ctx.notify?.notify(text, notice.id, "message", { sessionId });
}

export function settledPayment(ctx: PushChannelContext, payment: string, result: PaymentResult, reason?: string): SettledPayment {
  const notice = ctx.queue.byReference("notice", payment);
  if (notice?.kind !== "notice" || notice.params?.["payment"] !== payment) return "missing";
  if (ctx.queue.byReference("payment", notice.id) !== undefined) return "already";
  ctx.queue.push({
    kind: "payment", sessionId: notice.sessionId, noticeId: notice.id, result, ...(reason !== undefined ? { reason: redact(reason) } : {}),
  });
  return "marked";
}
