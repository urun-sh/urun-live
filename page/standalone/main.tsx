// The call page on its own, as `/urun-live page` serves it from this machine (src/page-host.ts):
// the same CallRoom, with the server it came from as the call host. The server's code rides in the
// URL fragment (`#t=<code>`), which no request carries; the page takes it and drops it from the
// address bar.
import { createRoot } from "react-dom/client";

import "../src/call.css";
import { CallRoom } from "../src/CallRoom";

const code = new URLSearchParams(location.hash.slice(1)).get("t") ?? "";
history.replaceState(null, "", location.pathname);

/** The page again with its code: a new call, from the same server. */
function callAgain() {
  location.hash = `t=${code}`;
  location.reload();
}

function speak(text: string) {
  window.speechSynthesis?.cancel();
  if (text) window.speechSynthesis?.speak(new SpeechSynthesisUtterance(text));
}

const root = document.getElementById("call");
if (root) {
  createRoot(root).render(
    <CallRoom
      hostUrl={location.origin}
      grant={code}
      botId="local"
      botName="your agent"
      unreachable="uRun Live's call page stopped. Open uRun Live again."
      onAgain={callAgain}
      speak={speak}
      videoPrice="90 credits ($0.09) a second"
    />,
  );
}
