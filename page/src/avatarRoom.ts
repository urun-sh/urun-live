// The bot's avatar played straight from its LTX room. With participant tokens the bot
// sends `avatar {url, token, gen, room, expiresAt}`: a play-only token for the avatar's SFU room,
// again at each refresh (same room and generation, new token) and for a new room or generation. The page joins that room as a
// viewer leg on the SDK's own transport pick, QUIC/WebTransport first and WebRTC where the browser or network has no
// QUIC, as the console's LTX playground. Either way the room's "video" and "audio" arrive as media tracks (on QUIC, the
// SDK's WebCodecs canvas and WebAudio bridges), and the page plays them; so the avatar's lips and voice come from one
// room and never cross the call host. Once the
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
  /** The grant the leg joined on. */
  readonly grant: SfuRoomGrant;
  /** The same leg's fresh token (`sameLeg`): the leg's next redial presents it. */
  refresh(grant: SfuRoomGrant): void;
  /** Mutes (a barge-in) or unmutes (the next reply) the avatar's voice. */
  setVoice(on: boolean): void;
  /** Mean power of the avatar's voice right now, in the units of WebRTC's audio energy. */
  power(): number;
  resumeAudio(): Promise<void>;
  leave(): void;
};

/** Parses an `avatar` frame; null when malformed. */
export function avatarGrantOf(frame: Record<string, unknown>): SfuRoomGrant | null {
  const { url, token, gen, room } = frame;
  if (typeof url !== "string" || !url || typeof token !== "string" || !token) return null;
  if (typeof gen !== "number" || !Number.isInteger(gen) || gen < 0) return null;
  if (typeof room !== "string" || !room) return null;
  return { url, token, gen, room };
}

/**
 * Whether `next` is a fresh token for the leg joined on `joined`: the same url, generation and room. A new generation,
 * member url or room supersedes the joined leg, which is left for a new one (the console's LTX playground, platform
 * admin-panel src/urun/ltxPoolSession.ts joinRoom).
 */
export function sameLeg(joined: SfuRoomGrant, next: SfuRoomGrant): boolean {
  return joined.url === next.url && joined.gen === next.gen && joined.room === next.room;
}

/**
 * False only when the browser lists its video receive codecs and H.264 is not among them (null: it receives no video
 * at all). The member streams H.264 only and the SFU refuses a viewer that cannot take it, so no frame would arrive:
 * the avatar stays on the bridge. A browser without the API joins (the console's ltxBrowserReceivesH264).
 */
export function browserReceivesH264(): boolean {
  const caps = globalThis.RTCRtpReceiver?.getCapabilities?.("video");
  if (caps === undefined) return true;
  return caps?.codecs.some((codec) => codec.mimeType.toLowerCase() === "video/h264") ?? false;
}

export function joinAvatarRoom(grant: SfuRoomGrant, events: AvatarRoomEvents): AvatarRoom {
  const video = joinRealtimeVideo(grant);
  // No transport claim: the SDK negotiates QUIC first, as the console's LTX playground.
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
    grant,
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
