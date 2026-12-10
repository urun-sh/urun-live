// The caller's camera as JPEG stills for the bot, sent on the call socket while no WebRTC peer
// carries the camera: one every STILL_MS, scaled down and compressed until it fits the frame the
// host passes on.

/** The bot looks at one still every few seconds; one a second keeps the newest fresh. */
const STILL_MS = 1000;
const STILL_WIDTH = 320;
/** Tried in turn until a still fits. */
const QUALITIES = [0.7, 0.5, 0.35];
const JPEG_PREFIX = "data:image/jpeg;base64,";

/** Takes a still of `stream` every STILL_MS and hands `onStill` its base64 JPEG of at most
 *  `maxChars` characters (a still that cannot fit is skipped). Returns the stop. */
export function cameraStills(stream: MediaStream, maxChars: number, onStill: (data: string) => void): () => void {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  void video.play().catch(() => undefined);
  const canvas = document.createElement("canvas");
  const timer = setInterval(() => {
    if (!video.videoWidth || !video.videoHeight) return;
    canvas.width = STILL_WIDTH;
    canvas.height = Math.round((video.videoHeight * STILL_WIDTH) / video.videoWidth);
    canvas.getContext("2d")?.drawImage(video, 0, 0, canvas.width, canvas.height);
    for (const quality of QUALITIES) {
      const url = canvas.toDataURL("image/jpeg", quality);
      if (!url.startsWith(JPEG_PREFIX)) return;
      const data = url.slice(JPEG_PREFIX.length);
      if (data.length <= maxChars) return onStill(data);
    }
  }, STILL_MS);
  return () => {
    clearInterval(timer);
    video.srcObject = null;
  };
}
