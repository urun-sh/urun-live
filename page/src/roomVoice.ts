// A room's voice track, played in a plain media element, with its power for the speaking ring.
//
// Direct-out: on QUIC the SDK plays a room's audio itself, straight into an AudioContext's destination, and surfaces the
// same audio as a bridge track (`SessionStream.directOut`). The element must stay muted then, or every line is heard
// twice, a fraction of a second apart (the echo on the owner's call, 2026-12-16), and muting the element no longer mutes
// the voice. So a direct-out voice gets the context the SDK plays into (`audioPlayout.audioContext`), whose destination
// is a gain stage: `setOn` mutes that.
//
// Echo: on iOS Safari and Android Chrome the browser's echo canceller takes its reference only from media elements and
// WebRTC remote tracks, not from WebAudio output. So that gain stage never reaches the speakers itself: it feeds a
// MediaStreamAudioDestinationNode whose stream an <audio> element plays (owner on speaker, 2026-12-17).

export type RoomVoice = {
  /** The context a room's QUIC audio lane plays into, for `audioPlayout.audioContext`; null for a WebRTC-only room. */
  readonly context: AudioContext | null;
  /** Plays `track` (null stops it); `onBlocked` when the browser holds audio until a tap. `directOut`: the SDK
   *  already plays the track's audio into `context`, so the element only routes it and stays muted. */
  play(track: MediaStreamTrack | null, onBlocked: () => void, directOut?: boolean): void;
  /** Mutes or unmutes the voice; a muted voice has no power. */
  setOn(on: boolean): void;
  /** Mean power of the voice right now, in the units of WebRTC's audio energy. */
  power(): number;
  resume(): Promise<void>;
  close(): void;
};

/** The rate of the room's decoded audio (Opus): the SDK's QUIC playout engages its ring player only at that rate. */
const QUIC_AUDIO_RATE = 48_000;

/**
 * An AudioContext whose `destination` is a gain in front of a media element's stream. The SDK's QUIC playout connects its
 * player to `context.destination` (wt-audio-lane.ts) and offers no mute of its own; the gate is that mute.
 */
function gatedContext(): { context: AudioContext; gate: GainNode; element: HTMLAudioElement } | null {
  if (typeof AudioContext !== "function") return null;
  const context = new AudioContext({ sampleRate: QUIC_AUDIO_RATE });
  const gate = context.createGain();
  // Not `context.destination`: the speakers behind it are outside the browser's echo cancellation.
  const sink = context.createMediaStreamDestination();
  gate.connect(sink);
  Object.defineProperty(context, "destination", { value: gate });
  const element = new Audio();
  element.autoplay = true;
  element.setAttribute("playsinline", "");
  element.srcObject = sink.stream;
  return { context, gate, element };
}

/** `direct`: the room may play over QUIC, so the voice owns the context its audio lane plays into. */
export function roomVoice(on: boolean, direct = false): RoomVoice {
  const element = new Audio();
  const output = direct ? gatedContext() : null;
  let voiceOn = on;
  let directOut = false;
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let samples: Float32Array<ArrayBuffer> | null = null;

  const sync = () => {
    element.muted = !voiceOn || directOut;
    if (output) output.gate.gain.value = voiceOn ? 1 : 0;
  };
  sync();

  const stopAnalyser = () => {
    context?.close().catch(() => undefined);
    context = null;
    analyser = null;
  };

  return {
    context: output?.context ?? null,
    play(track, onBlocked, isDirectOut = false) {
      stopAnalyser();
      directOut = Boolean(track) && isDirectOut;
      sync();
      element.srcObject = track ? new MediaStream([track]) : null;
      if (!track) return;
      element.play().catch(onBlocked);
      if (directOut) output?.element.play().catch(onBlocked);
      if (typeof AudioContext === "function") {
        context = new AudioContext();
        analyser = context.createAnalyser();
        samples = new Float32Array(analyser.fftSize);
        context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
      }
    },
    setOn(next) {
      voiceOn = next;
      sync();
    },
    power() {
      if (!analyser || !samples || !voiceOn) return 0;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return sum / samples.length;
    },
    resume: () => Promise.all([element.play(), output?.element.play(), output?.context.resume()]).then(() => undefined),
    close() {
      stopAnalyser();
      element.srcObject = null;
      if (output) output.element.srcObject = null;
      output?.context.close().catch(() => undefined);
    },
  };
}
