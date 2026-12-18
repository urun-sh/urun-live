/**
 * The page script meeting-chat.ts bundles: Vexa's chat modules on `window.VexaBrowserUtils`, where
 * Vexa's createChatSender looks for them. Installs once per page, so a reader's recent-sent set
 * survives the sender installing again.
 */
import * as gmeet from "./vexa-chat/gmeet-chat";
import * as jitsi from "./vexa-chat/jitsi-chat";
import * as teams from "./vexa-chat/teams-chat";
import * as zoom from "./vexa-chat/zoom-chat";

const page = globalThis as { VexaBrowserUtils?: Record<string, unknown> };
if (!page.VexaBrowserUtils?.createGmeetChat) page.VexaBrowserUtils = { ...page.VexaBrowserUtils, ...gmeet, ...jitsi, ...teams, ...zoom };
