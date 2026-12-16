// The call page as standalone/main.tsx mounts it, on a call whose host is fakeHost.ts: overlay.mjs
// bundles it for headless Chromium.
import { createRoot } from "react-dom/client";

import "../../src/call.css";
import { CallRoom } from "../../src/CallRoom";

const root = document.getElementById("call");
if (root) createRoot(root).render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
