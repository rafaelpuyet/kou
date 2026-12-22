import qrcodeTerminal from "qrcode-terminal";
import { log } from "../../logger.js";
import type { TunnelStatus } from "@kou/protocol";
import type { PushChannelContext } from "./context.js";
import { runOpenTunnel } from "./tunnel.js";

export function startTunnel(ctx: PushChannelContext): void {
  if (ctx.tunnelAbort !== undefined) return;
  ctx.tunnelEnabled = true;
  const controller = new AbortController();
  ctx.tunnelAbort = controller;
  const { signal } = controller;
  log.info(
    "[push] Preparing the OpenTunnel address for phone pairing. First-time setup can take a few minutes.",
  );
  void (ctx.opts.runTunnel ?? runOpenTunnel)(
    ctx.opts.dataDir ?? "data",
    ctx.bound,
    signal,
    (url) => {
      if (signal.aborted || ctx.publicUrl === url) return;
      ctx.publicUrl = url;
      announcePairing(ctx, );
    },
  ).catch((error: unknown) => {
    if (signal.aborted) return;
    const reason = error instanceof Error ? error.message : String(error);
    log.warn(`[push] OpenTunnel unavailable: ${reason}`);
  });
}

export function stopTunnel(ctx: PushChannelContext): void {
  ctx.tunnelAbort?.abort();
  ctx.tunnelAbort = undefined;
  ctx.tunnelEnabled = false;
  ctx.publicUrl = ctx.opts.publicUrl;
}

export function tunnelStatus(ctx: PushChannelContext): TunnelStatus {
  if (ctx.lifecycle !== undefined && ctx.devices.currentCode() === null) announcePairing(ctx, );
  const current = ctx.devices.currentCode();
  return {
    available: ctx.opts.publicUrl === undefined,
    enabled: ctx.tunnelEnabled,
    url: ctx.publicUrl ?? null,
    code: current?.code ?? null,
    expiresAt: current?.expiresAt ?? null,
  };
}

export function announcePairing(ctx: PushChannelContext): void {
  const code = ctx.devices.newPairCode();
  schedulePairRenewal(ctx, );
  if (ctx.opts.printPairing === false) return;
  if (ctx.publicUrl === undefined) {
    process.stdout.write(
      `\n  Pair phone (one use, 10 minutes): enter your server address and code ${code}.\n\n`,
    );
    return;
  }
  const url = ctx.publicUrl.replace(/\/+$/, "");
  const target = `${url}/pair?code=${code}`;
  qrcodeTerminal.generate(target, { small: false }, (qr) => process.stdout.write(`\n${qr}\n`));
  process.stdout.write(`  Pair phone (one use, 10 minutes): ${target}\n\n`);
}

export function schedulePairRenewal(ctx: PushChannelContext): void {
  if (ctx.pairRenew !== undefined) clearTimeout(ctx.pairRenew);
  const current = ctx.devices.currentCode();
  if (current === null) return;
  ctx.pairRenew = setTimeout(
    () => {
      ctx.pairRenew = undefined;
      if (ctx.lifecycle !== undefined) announcePairing(ctx, );
    },
    Math.max(0, current.expiresAt - Date.now()) + 50,
  );
  ctx.pairRenew.unref();
}

