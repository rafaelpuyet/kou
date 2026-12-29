import type { PreApprovalRequest } from "../../tools/context/context.js";
import type { PushChannelContext } from "./context.js";

/** What stays in the chat of an account or a card that was used. */
export async function tellUse(ctx: PushChannelContext, { use, used, automatic }: NonNullable<PreApprovalRequest["vault"]>, sessionId: string): Promise<void> {
  const id = await used;
  if (id === null) return;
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
      ...(use.logo !== undefined ? { logo: use.logo } : {}),
      ...(automatic ? {} : { asked: 1 }),
    },
  });
  // Who has just approved it already knows.
  if (automatic) void ctx.notify?.notify(text, notice.id, "message", { sessionId });
}
