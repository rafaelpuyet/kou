import { inventoryEn } from "./inventory";
import { settingsEn } from "./settings";
import { profileEn } from "./profile";
import { welcomeEn } from "./welcome";
import { vaultEn } from "./vault";
import { messagesAEn } from "./messages-a";
import { messagesBEn } from "./messages-b";
import { messagesCEn } from "./messages-c";
import { messagesDEn } from "./messages-d";
import { messagesEEn } from "./messages-e";
import { messagesFEn } from "./messages-f";
export const en = {
  ...inventoryEn,
  ...settingsEn,
  ...profileEn,
  ...welcomeEn,
  ...vaultEn,
  ...messagesAEn,
  ...messagesBEn,
  ...messagesCEn,
  ...messagesDEn,
  ...messagesEEn,
  ...messagesFEn,
} as const;

export type MessageKey = keyof typeof en;
export type Catalog = Record<MessageKey, string>;
