// The bot's avatar played straight from its LTX room. With participant tokens the bot
// sends `avatar {url, token, gen, room, expiresAt}`: a play-only token for the avatar's SFU room,
// again at each refresh (same room, new token) and for a new room. The page joins that room as a
// viewer leg over WebRTC (WebTransport off, as the console's LTX playground) and plays its "video"
// and "audio" tracks, so the avatar's lips and voice come from one room and never cross the call host. Once the
// video plays the page tells the bot (`avatar-direct {room, on:true}`), which stops sending the
// avatar down the bridge; a leg that fails or ends says `on:false` and the bridge carries it again.
import { joinRealtimeVideo, type SfuRoomGrant } from "@urun-sh/openai/realtime-video";

export type AvatarRoomEvents = {
  /** The room's video while it plays; null when it stops. */
  onVideo(stream: MediaStream | null): void;
  /** The page plays the room (true), or stopped playing it (false). */
  onDirect(on: boolean): void;
  /** The browser holds the avatar's voice until a tap. */
  onAudioBlocked(): void;
};

export type AvatarRoom = {
  readonly room: string;
  /** The same room's fresh token: the leg's next redial presents it. */
  refresh(grant: SfuRoomGrant): void;
  /** Mutes (a barge-in) or unmutes (the next reply) the avatar's voice. */
  setVoice(on: boolean): void;
  /** Mean power of the avatar's voice right now, in the units of WebRTC's audio energy. */
  power(): number;
  resumeAudio(): Promise<void>;
  leave(): void;
};

/** Parses an `avatar` or `room` frame (`{url, token, gen, room}`); null when malformed. */
export function roomGrantOf(frame: Record<string, unknown>): SfuRoomGrant | null {
  const { url, token, gen, room } = frame;
  if (typeof url !== "string" || !url || typeof token !== "string" || !token) return null;
  if (typeof gen !== "number" || !Number.isInteger(gen) || gen < 0) return null;
  if (typeof room !== "string" || !room) return null;
  return { url, token, gen, room };
}

export function joinAvatarRoom(grant: SfuRoomGrant, events: AvatarRoomEvents): AvatarRoom {
  const video = joinRealtimeVideo(grant);
  // WebRTC only: the avatar's tracks play in plain media elements.
  video.session.negotiateMediaTransport({ allowWebTransport: false });
  const voice = new Audio();
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let samples: Float32Array<ArrayBuffer> | null = null;
  let direct = false;
  let left = false;

  const stopDirect = () => {
    if (!direct) return;
    direct = false;
    events.onVideo(null);
    events.onDirect(false);
  };

  const offVideo = video.stream("video").on("track", (track) => {
    if (left) return;
    if (!track) return stopDirect();
    const show = () => {
      if (left) return;
      events.onVideo(new MediaStream([track]));
      if (!direct) {
        direct = true;
        events.onDirect(true);
      }
    };
    if (track.muted) track.addEventListener("unmute", show, { once: true });
    else show();
  });
  const offAudio = video.stream("audio").on("track", (track) => {
    if (left) return;
    context?.close().catch(() => undefined);
    context = null;
    analyser = null;
    voice.srcObject = track ? new MediaStream([track]) : null;
    if (!track) return;
    voice.play().catch(() => events.onAudioBlocked());
    if (typeof AudioContext === "function") {
      context = new AudioContext();
      analyser = context.createAnalyser();
      samples = new Float32Array(analyser.fftSize);
      context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
    }
  });
  const offPhase = video.session.onPhase((phase) => {
    if (phase.name === "error" || phase.name === "unavailable") stopDirect();
  });

  return {
    room: grant.room,
    refresh(next) {
      video.session.refreshGrant(next);
    },
    setVoice(on) {
      voice.muted = !on;
    },
    power() {
      if (!analyser || !samples || voice.muted) return 0;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return sum / samples.length;
    },
    resumeAudio: () => voice.play(),
    leave() {
      if (left) return;
      stopDirect();
      left = true;
      offVideo();
      offAudio();
      offPhase();
      voice.srcObject = null;
      context?.close().catch(() => undefined);
      video.disconnect();
    },
  };
}
