import { inventoryEn } from "./inventory";
import { settingsEn } from "./settings";
import { profileEn } from "./profile";
import { welcomeEn } from "./welcome";
import { vaultEn } from "./vault";
import { approvalsEn } from "./approvals";
import { callEn } from "./call";
import { captureEn } from "./capture";
import { chatEn } from "./chat";
import { chatMediaEn } from "./chat-media";
import { commonEn } from "./common";
import { onboardingEn } from "./onboarding";
import { routinesEn } from "./routines";
import { sessionsEn } from "./sessions";
import { settingsAppEn } from "./settings-app";
import { settingsModelsEn } from "./settings-models";
import { settingsVoiceEn } from "./settings-voice";
import { toolsEn } from "./tools";
export const en = {
  ...inventoryEn,
  ...settingsEn,
  ...profileEn,
  ...welcomeEn,
  ...vaultEn,
  ...approvalsEn,
  ...callEn,
  ...captureEn,
  ...chatEn,
  ...chatMediaEn,
  ...commonEn,
  ...onboardingEn,
  ...routinesEn,
  ...sessionsEn,
  ...settingsAppEn,
  ...settingsModelsEn,
  ...settingsVoiceEn,
  ...toolsEn,
} as const;

export type MessageKey = keyof typeof en;
export type Catalog = Record<MessageKey, string>;
