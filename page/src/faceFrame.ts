// Face framing: the avatar's video is cover-cropped to fill the caller's screen (or the picked shape), and a crop
// centred on the frame is not centred on the face, so a tall phone screen can cut the face in half. Twice a second
// a small greyscale copy of the frame is searched for the face (faceFinder.ts), and `object-position` moves the crop
// to it, smoothed so a nod or a missed frame does not jolt it; call.css eases each move. With no face for 2 s (the
// avatar turned away, a scene without a person) the crop goes back to the frame's centre.

import { useCallback, useEffect, useRef } from "react";

import { type Classify, findFaces, unpackCascade } from "./faceFinder";

/** How often the frame is searched. */
const SAMPLE_MS = 500;
/** The searched copy's width; ~10 ms a search on a laptop core. */
const SAMPLE_WIDTH = 240;
/** The smallest face searched for, in the copy's pixels: a fifth of a 16:9 frame's height. */
const MIN_FACE = 28;
/** Below this a cluster is texture, not a face (faces score 50-80, a sunlit village 4). */
const MIN_SCORE = 20;
/** Each sighting moves the tracked face this share of the way to it: ~2 s to settle. */
const FOLLOW = 0.35;
/** Where the face sits in a crop that cuts the frame top and bottom: a little above the middle. */
const HEADROOM = 0.4;
/** Samples in a row without a face before the crop goes back to the frame's centre: 2 s. */
const LOST_AFTER = 4;

/** The share of the frame an `object-fit: cover` box shows, per axis (1: that axis is not cropped). */
export function coverShown(frame: { width: number; height: number }, box: { width: number; height: number }) {
  const scale = Math.max(box.width / frame.width, box.height / frame.height);
  return { x: Math.min(1, box.width / (frame.width * scale)), y: Math.min(1, box.height / (frame.height * scale)) };
}

/**
 * `object-position` (percent) on one axis that puts `face` (its centre, as a share of the frame) at `at` of the
 * shown span, `shown` being that span's share of the frame; the crop never runs past the frame's edges.
 */
export function coverPosition(face: number, shown: number, at: number): number {
  if (shown >= 1) return 50;
  const start = Math.min(Math.max(face - at * shown, 0), 1 - shown);
  return (start / (1 - shown)) * 100;
}

/**
 * The face's smoothed centre, as shares of the frame: the first sighting is taken whole, later ones eased in. A
 * missed sample keeps it; `LOST_AFTER` in a row drop it, back to the frame's centre.
 */
export class FaceTrack {
  x = 0.5;
  y = 0.5;
  #seen = false;
  #misses = 0;

  see(x: number, y: number) {
    const follow = this.#seen ? FOLLOW : 1;
    this.#seen = true;
    this.#misses = 0;
    this.x += (x - this.x) * follow;
    this.y += (y - this.y) * follow;
  }

  /** A sample without a face; true when that drops the track. */
  miss(): boolean {
    if (!this.#seen || ++this.#misses < LOST_AFTER) return false;
    this.#seen = false;
    this.#misses = 0;
    this.x = 0.5;
    this.y = 0.5;
    return true;
  }
}

/** Keeps the avatar's video cropped on its face while `on`; returns the ref for its `<video>`. */
export function useFaceFraming(on: boolean): (video: HTMLVideoElement | null) => void {
  const video = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!on) return;
    let classify: Classify | null = null;
    void import("./faceCascade").then(({ FACEFINDER }) => {
      classify = unpackCascade(Uint8Array.from(atob(FACEFINDER), (char) => char.charCodeAt(0)));
    });
    const track = new FaceTrack();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    let pixels = new Uint8Array(0);

    const timer = setInterval(() => {
      const element = video.current;
      if (!classify || !context || !element || document.hidden || element.readyState < 2) return;
      const frame = { width: element.videoWidth, height: element.videoHeight };
      if (!frame.width || !frame.height) return;
      const shown = coverShown(frame, { width: element.clientWidth, height: element.clientHeight });
      if (shown.x >= 1 && shown.y >= 1) return;
      const cols = SAMPLE_WIDTH;
      const rows = Math.round((SAMPLE_WIDTH * frame.height) / frame.width);
      if (canvas.width !== cols || canvas.height !== rows) {
        canvas.width = cols;
        canvas.height = rows;
        pixels = new Uint8Array(cols * rows);
      }
      context.drawImage(element, 0, 0, cols, rows);
      const rgba = context.getImageData(0, 0, cols, rows).data;
      for (let i = 0; i < pixels.length; i++) {
        pixels[i] = (2 * rgba[4 * i] + 7 * rgba[4 * i + 1] + rgba[4 * i + 2]) / 10;
      }
      const face = findFaces(classify, pixels, rows, cols, MIN_FACE)[0];
      if (!face || face.score < MIN_SCORE) {
        // Lost: the stylesheet's centred crop, eased like any other move.
        if (track.miss()) element.style.objectPosition = "";
        return;
      }
      track.see(face.col / cols, face.row / rows);
      const x = coverPosition(track.x, shown.x, 0.5);
      const y = coverPosition(track.y, shown.y, HEADROOM);
      element.style.objectPosition = `${x.toFixed(1)}% ${y.toFixed(1)}%`;
    }, SAMPLE_MS);
    return () => clearInterval(timer);
  }, [on]);

  return useCallback((element: HTMLVideoElement | null) => {
    video.current = element;
  }, []);
}
