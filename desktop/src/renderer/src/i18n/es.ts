import { inventoryEs } from "./inventory";
import { settingsEs } from "./settings";
import { profileEs } from "./profile";
import { welcomeEs } from "./welcome";
import { vaultEs } from "./vault";
import { messagesAEs } from "./messages-a";
import { messagesBEs } from "./messages-b";
import { messagesCEs } from "./messages-c";
import { messagesDEs } from "./messages-d";
import { messagesEEs } from "./messages-e";
import { messagesFEs } from "./messages-f";
import type { Catalog } from "./en";

export const es: Catalog = {
  ...inventoryEs,
  ...settingsEs,
  ...profileEs,
  ...welcomeEs,
  ...vaultEs,
  ...messagesAEs,
  ...messagesBEs,
  ...messagesCEs,
  ...messagesDEs,
  ...messagesEEs,
  ...messagesFEs,
};
