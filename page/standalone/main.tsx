// The call page on its own, as `/urun-live page` serves it from this machine (src/page-host.ts):
// the same CallRoom, with the server it came from as the call host. The server's code rides in the
// URL fragment (`#t=<code>`), which no request carries; the page takes it and drops it from the
// address bar. In the desktop app (app/), the app's commands come in as `window.urunDesktop`.
import { createRoot } from "react-dom/client";

import "../src/call.css";
import { CallRoom } from "../src/CallRoom";

const code = new URLSearchParams(location.hash.slice(1)).get("t") ?? "";
history.replaceState(null, "", location.pathname);

const root = document.getElementById("call");
if (root) {
  createRoot(root).render(
    <CallRoom
      hostUrl={location.origin}
      grant={code}
      botId="local"
      botName="your agent"
      unreachable="The call page's server stopped. Run /urun-live page again."
      desktop={window.urunDesktop}
    />,
  );
}
