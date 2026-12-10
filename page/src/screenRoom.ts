// The bot's shared screen played straight from the voice session's own SFU room. The bot sends
// `room {url, token, gen, room, expiresAt}`: a play-only token for that room (the session's grant
// without participant tokens), again at each refresh (same room, new token) and for a new room (a
// voice pick starts a new session). While a share is on, the bot publishes the screen into the room
// as its "screen" stream. The page joins as a viewer leg over WebRTC (WebTransport off, as
// avatarRoom.ts) and plays that stream, so the screen never crosses the call host. Once it plays,
// the page tells the bot (`screen-direct {room, on:true}`), which stops sending the screen down the
// bridge; when the stream stops, or the leg fails or ends, the page says `on:false` and the bridge
// carries it again.
import { joinRealtimeVideo, type SfuRoomGrant } from "@urun-sh/openai/realtime-video";

/** The room's stream the bot publishes its shared screen as. */
const SCREEN_STREAM = "screen";

export type ScreenRoomEvents = {
  /** The room's screen while it plays; null when it stops. */
  onScreen(stream: MediaStream | null): void;
  /** The page plays the screen from the room (true), or stopped playing it (false). */
  onDirect(on: boolean): void;
};

export type ScreenRoom = {
  readonly room: string;
  /** The same room's fresh token: the leg's next redial presents it. */
  refresh(grant: SfuRoomGrant): void;
  leave(): void;
};

export function joinScreenRoom(grant: SfuRoomGrant, events: ScreenRoomEvents): ScreenRoom {
  const video = joinRealtimeVideo(grant);
  // WebRTC only: the screen plays in a plain media element.
  video.session.negotiateMediaTransport({ allowWebTransport: false });
  let direct = false;
  let left = false;

  const stopDirect = () => {
    if (!direct) return;
    direct = false;
    events.onScreen(null);
    events.onDirect(false);
  };

  const offScreen = video.stream(SCREEN_STREAM).on("track", (track) => {
    if (left) return;
    if (!track) return stopDirect();
    const show = () => {
      if (left) return;
      events.onScreen(new MediaStream([track]));
      if (!direct) {
        direct = true;
        events.onDirect(true);
      }
    };
    if (track.muted) track.addEventListener("unmute", show, { once: true });
    else show();
  });
  const offPhase = video.session.onPhase((phase) => {
    if (phase.name === "error" || phase.name === "unavailable") stopDirect();
  });

  return {
    room: grant.room,
    refresh(next) {
      video.session.refreshGrant(next);
    },
    leave() {
      if (left) return;
      stopDirect();
      left = true;
      offScreen();
      offPhase();
      video.disconnect();
    },
  };
}
