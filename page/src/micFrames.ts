/** The bridge's audio: PCM16 mono 24 kHz, here in 20 ms frames. */
const RATE = 24_000;
const FRAME = 480;
const WORKLET = `registerProcessor("mic-frames", class extends AudioWorkletProcessor {
  process([[samples]]) {
    if (samples) this.port.postMessage(samples);
    return true;
  }
});`;

/** Hands `onFrame` the mic's audio until the returned stop. A disabled track gives silence.
 *  `onFailure`: the browser refused, so no audio will come. */
export function micFrames(
  track: MediaStreamTrack,
  onFrame: (pcm: ArrayBuffer) => void,
  onFailure: (error: unknown) => void,
): () => void {
  const context = new AudioContext({ sampleRate: RATE });
  let frame = new Int16Array(FRAME);
  let filled = 0;
  const take = (samples: Float32Array) => {
    for (const sample of samples) {
      frame[filled++] = Math.max(-1, Math.min(1, sample)) * 0x7fff;
      if (filled < FRAME) continue;
      onFrame(frame.buffer);
      frame = new Int16Array(FRAME);
      filled = 0;
    }
  };
  const module = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
  void context.audioWorklet
    .addModule(module)
    .then(() => {
      if (context.state === "closed") return;
      const node = new AudioWorkletNode(context, "mic-frames");
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => take(data);
      context.createMediaStreamSource(new MediaStream([track])).connect(node);
      // Its output is silence: a node that leads nowhere may not be run.
      node.connect(context.destination);
      return context.resume();
    })
    .catch((error: unknown) => {
      // Stopping closes the context under a load still running: not a failure.
      if (context.state !== "closed") onFailure(error);
    })
    .finally(() => URL.revokeObjectURL(module));
  return () => void context.close().catch(() => undefined);
}
