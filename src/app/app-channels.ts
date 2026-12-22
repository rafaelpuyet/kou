import { CallChannel, createChannels } from "../gateway/index.js";
import type { Channel } from "../gateway/index.js";
import { createPushOptions } from "./app-push-options.js";
import type { PushOptionsDeps } from "./app-push-options.js";

interface AppChannelsDeps extends PushOptionsDeps {
  channelNames: string[];
  optsChannels?: Channel[];
}

export function createAppChannels(deps: AppChannelsDeps) {
  const channels = deps.optsChannels ?? createChannels(deps.channelNames, {
    raw: deps.rawConfig,
    push: createPushOptions(deps),
  });
  // The call is one more channel for the gateway, but it is not configured in gateway.channels:
  // it only exists when the phone is enabled and starts from `/call`.
  if (deps.channelNames.includes("push") && !channels.some((c) => c.name === "call")) {
    channels.push(new CallChannel());
  }
  return { channels };
}

export type AppChannels = ReturnType<typeof createAppChannels>;
