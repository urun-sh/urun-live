// The voice session's own SFU room. The bot sends `room {url, token, gen, room, expiresAt}`: a
// viewer token for that room, again at each refresh (same room, new token) and for a new room (a
// voice pick starts a new session). The page joins it as a second connection over WebRTC
// (WebTransport off, as avatarRoom.ts), so the call's screen and voice skip the call host:
//
// Screen: while a share is on, the bot publishes it into the room as its "screen" stream. Once that
// plays, the page says `screen-direct {room, on:true}` and the bot stops sending the screen down the
// bridge; when it stops, or the leg fails or ends, `on:false` and the bridge carries it again.
//
// Voice: the page publishes the caller's mic into the room as "audio", which the session hears in
// place of the bot's relayed mic, and receives the session's own voice ("audio"). Once both run,
// the page says `voice-direct {room, on:true}`; the bot stops relaying either and answers
// `session-voice {on}`, again whenever it changes (off while the avatar speaks for the session). The
// room's voice stays muted until that answer, so a bot that still relays its voice is never heard
// twice. A failed or ended leg says `on:false`, mutes the room's voice and puts the mic back on the
// bridge.
import { joinRealtimeVideo, type SfuRoomGrant } from "@urun-sh/openai/realtime-video";

import { roomVoice } from "./roomVoice";

/** The room's stream the bot publishes its shared screen as. */
const SCREEN_STREAM = "screen";
/** The session's voice down, and the caller's mic up. */
const VOICE_STREAM = "audio";

export type SessionRoomEvents = {
  /** The room's screen while it plays; null when it stops. */
  onScreen(stream: MediaStream | null): void;
  /** The page plays the screen from the room (true), or stopped playing it (false). */
  onScreenDirect(on: boolean): void;
  /** The session's voice and the caller's mic run through the room (true), or no longer do (false). */
  onVoiceDirect(on: boolean): void;
  /** The browser holds the session's voice until a tap. */
  onAudioBlocked(): void;
};

export type SessionRoom = {
  readonly room: string;
  /** The same room's fresh token: the leg's next redial presents it. */
  refresh(grant: SfuRoomGrant): void;
  /** The caller's mic, published into the room once it exists; null takes it out of the room (the
   *  hub takes the bot's own mic audio again once no browser publishes). */
  setMic(track: MediaStreamTrack | null): void;
  /** The bot's `session-voice`: plays (true) or mutes the session's voice. */
  setVoice(on: boolean): void;
  /** Mean power of the session's voice right now, in the units of WebRTC's audio energy. */
  power(): number;
  resumeAudio(): Promise<void>;
  leave(): void;
};

export function joinSessionRoom(grant: SfuRoomGrant, events: SessionRoomEvents): SessionRoom {
  const video = joinRealtimeVideo(grant);
  // WebRTC only: the room's tracks play in plain media elements.
  video.session.negotiateMediaTransport({ allowWebTransport: false });
  const voiceStream = video.stream(VOICE_STREAM);
  const voice = roomVoice(false);
  let screenDirect = false;
  let voiceDirect = false;
  let voicePlays = false;
  let micUp = false;
  /** The track the room was asked to publish, until it is taken out. */
  let micAsked: MediaStreamTrack | null = null;
  /** False from a failed leg until it is live again (the SDK republishes the mic on its redial). */
  let legUp = true;
  let left = false;

  const stopScreen = () => {
    if (!screenDirect) return;
    screenDirect = false;
    events.onScreen(null);
    events.onScreenDirect(false);
  };

  const syncVoice = () => {
    const next = !left && legUp && voicePlays && micUp;
    if (next === voiceDirect) return;
    voiceDirect = next;
    if (!next) voice.setOn(false);
    events.onVoiceDirect(next);
  };

  const offScreen = video.stream(SCREEN_STREAM).on("track", (track) => {
    if (left) return;
    if (!track) return stopScreen();
    const show = () => {
      if (left) return;
      events.onScreen(new MediaStream([track]));
      if (!screenDirect) {
        screenDirect = true;
        events.onScreenDirect(true);
      }
    };
    if (track.muted) track.addEventListener("unmute", show, { once: true });
    else show();
  });
  const offVoice = voiceStream.on("track", (track) => {
    if (left) return;
    voice.play(track, () => events.onAudioBlocked());
    voicePlays = track !== null;
    syncVoice();
  });
  const offPhase = video.session.onPhase((phase) => {
    if (phase.name === "live") legUp = true;
    else if (phase.name === "error" || phase.name === "unavailable") {
      stopScreen();
      legUp = false;
    } else return;
    syncVoice();
  });

  return {
    room: grant.room,
    refresh(next) {
      video.session.refreshGrant(next);
    },
    setMic(track) {
      if (left || track === micAsked) return;
      if (!track) {
        micAsked = null;
        micUp = false;
        syncVoice();
        void voiceStream.detach().catch(() => undefined);
        return;
      }
      if (micAsked) return;
      micAsked = track;
      // A mic the room refuses stays on the bridge.
      voiceStream.attach(track).then(
        () => {
          // Taken out while it was being published: take it out again now that the room has it.
          if (micAsked !== track) {
            if (!micAsked) void voiceStream.detach().catch(() => undefined);
            return;
          }
          micUp = true;
          syncVoice();
        },
        () => undefined,
      );
    },
    setVoice(on) {
      voice.setOn(on && voiceDirect);
    },
    power: () => voice.power(),
    resumeAudio: () => voice.resume(),
    leave() {
      if (left) return;
      stopScreen();
      left = true;
      syncVoice();
      offScreen();
      offVoice();
      offPhase();
      voice.close();
      video.disconnect();
    },
  };
}
