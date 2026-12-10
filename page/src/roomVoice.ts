// A room's voice track, played in a plain media element, with its power for the speaking ring.

export type RoomVoice = {
  /** Plays `track` (null stops it); `onBlocked` when the browser holds audio until a tap. */
  play(track: MediaStreamTrack | null, onBlocked: () => void): void;
  /** Mutes or unmutes the voice; a muted voice has no power. */
  setOn(on: boolean): void;
  /** Mean power of the voice right now, in the units of WebRTC's audio energy. */
  power(): number;
  resume(): Promise<void>;
  close(): void;
};

export function roomVoice(on: boolean): RoomVoice {
  const element = new Audio();
  element.muted = !on;
  let context: AudioContext | null = null;
  let analyser: AnalyserNode | null = null;
  let samples: Float32Array<ArrayBuffer> | null = null;

  const stopAnalyser = () => {
    context?.close().catch(() => undefined);
    context = null;
    analyser = null;
  };

  return {
    play(track, onBlocked) {
      stopAnalyser();
      element.srcObject = track ? new MediaStream([track]) : null;
      if (!track) return;
      element.play().catch(onBlocked);
      if (typeof AudioContext === "function") {
        context = new AudioContext();
        analyser = context.createAnalyser();
        samples = new Float32Array(analyser.fftSize);
        context.createMediaStreamSource(new MediaStream([track])).connect(analyser);
      }
    },
    setOn(next) {
      element.muted = !next;
    },
    power() {
      if (!analyser || !samples || element.muted) return 0;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      return sum / samples.length;
    },
    resume: () => element.play(),
    close() {
      stopAnalyser();
      element.srcObject = null;
    },
  };
}
