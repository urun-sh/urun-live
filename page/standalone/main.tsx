// The call page on its own, as `/urun-live page` serves it from this machine (src/page-host.ts):
// the same CallRoom, with the server it came from as the call host, or a guest's GuestRoom when the
// link is an invite. The link's code rides in the URL fragment (the owner's `#t=<code>`, a guest's
// `#g=<code>`), which no request carries; the page takes it and drops it from the address bar. In the
// desktop app (app/), the app's commands come in as `window.urunDesktop`.
import { createRoot } from "react-dom/client";

import "../src/call.css";
import { CallRoom } from "../src/CallRoom";
import { GuestRoom } from "../src/GuestRoom";

const fragment = new URLSearchParams(location.hash.slice(1));
const code = fragment.get("t") ?? "";
const invite = fragment.get("g");
history.replaceState(null, "", location.pathname);

/** The page again with its code: a new call, from the same server, or a new ask to join it. */
function callAgain() {
  location.hash = invite ? `g=${invite}` : `t=${code}`;
  location.reload();
}

function speak(text: string) {
  window.speechSynthesis?.cancel();
  if (text) window.speechSynthesis?.speak(new SpeechSynthesisUtterance(text));
}

// uRun Live's Mac app: fast mode works this Mac's own screen there, and the page is the whole product.
const macApp = /Macintosh.*Electron\//.test(navigator.userAgent);

const root = document.getElementById("call");
if (root) {
  createRoot(root).render(
    invite ? (
      <GuestRoom hostUrl={location.origin} code={invite} botName="uRun" onAgain={callAgain} />
    ) : (
      <CallRoom
        hostUrl={location.origin}
        grant={code}
        botId="local"
        botName="uRun"
        unreachable="uRun Live's call page stopped. Open uRun Live again."
        onAgain={callAgain}
        speak={speak}
        videoPrice="5,400 credits ($5.40) a minute"
        // The Mac app's window is the signed-in caller's own: the bot's confirm button is for them.
        canConfirm={macApp}
        ownScreen={
          macApp ? { price: "80 credits ($0.08) more a minute", perMinute: { talking: 100, fastMode: 80, botVideo: 5_400 } } : undefined
        }
        desktop={window.urunDesktop}
      />
    ),
  );
}
