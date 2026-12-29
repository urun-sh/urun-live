/** The bot's voice as it comes on the socket: PCM16 mono 24 kHz, played in the order it arrives. */
const RATE = 24_000;
/** Absorbs the socket's jitter at the start of each run of audio. */
const LEAD_S = 0.1;

export type SocketAudio = {
  play(pcm: ArrayBuffer): void;
  /** Mean power of what plays right now, in the units of WebRTC's audio energy. */
  power(): number;
  resume(): Promise<void>;
  close(): void;
};

/** `onBlocked`: the browser holds the audio until a tap (then call resume()). */
export function socketAudio(onBlocked: () => void): SocketAudio {
  let context: AudioContext | null = null;
  let end = 0;
  let queued: { from: number; to: number; power: number }[] = [];
  return {
    play(pcm) {
      if (!context) {
        context = new AudioContext({ sampleRate: RATE });
        if (context.state === "suspended") onBlocked();
      }
      const samples = new Int16Array(pcm, 0, pcm.byteLength >> 1);
      if (!samples.length) return;
      const buffer = context.createBuffer(1, samples.length, RATE);
      const data = buffer.getChannelData(0);
      let energy = 0;
      for (let i = 0; i < samples.length; i++) {
        data[i] = samples[i]! / 0x8000;
        energy += data[i]! * data[i]!;
      }
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      const now = context.currentTime;
      const from = end > now ? end : now + LEAD_S;
      end = from + buffer.duration;
      source.start(from);
      queued = queued.filter((chunk) => chunk.to > now);
      queued.push({ from, to: end, power: energy / samples.length });
    },
    power() {
      const now = context?.currentTime ?? 0;
      return queued.find((chunk) => chunk.from <= now && now < chunk.to)?.power ?? 0;
    },
    async resume() {
      await context?.resume();
    },
    close() {
      void context?.close().catch(() => undefined);
      context = null;
      queued = [];
      end = 0;
    },
  };
}
