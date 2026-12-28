import { inventoryEs } from "./inventory";
import { settingsEs } from "./settings";
import { profileEs } from "./profile";
import { welcomeEs } from "./welcome";
import { vaultEs } from "./vault";
import { approvalsEs } from "./approvals";
import { callEs } from "./call";
import { captureEs } from "./capture";
import { chatEs } from "./chat";
import { chatMediaEs } from "./chat-media";
import { commonEs } from "./common";
import { onboardingEs } from "./onboarding";
import { routinesEs } from "./routines";
import { sessionsEs } from "./sessions";
import { settingsAppEs } from "./settings-app";
import { settingsModelsEs } from "./settings-models";
import { settingsVoiceEs } from "./settings-voice";
import { toolsEs } from "./tools";
import type { Catalog } from "./en";

export const es: Catalog = {
  ...inventoryEs,
  ...settingsEs,
  ...profileEs,
  ...welcomeEs,
  ...vaultEs,
  ...approvalsEs,
  ...callEs,
  ...captureEs,
  ...chatEs,
  ...chatMediaEs,
  ...commonEs,
  ...onboardingEs,
  ...routinesEs,
  ...sessionsEs,
  ...settingsAppEs,
  ...settingsModelsEs,
  ...settingsVoiceEs,
  ...toolsEs,
};
