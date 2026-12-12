import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { FACEFINDER } from "../src/faceCascade";
import { coverPosition, coverShown, FaceTrack } from "../src/faceFrame";
import { findFaces, unpackCascade } from "../src/faceFinder";

describe("face framing", () => {
  it("finds the avatar's face where it is, off the frame's centre", () => {
    // One 240x136 greyscale frame of a real LTX avatar stream (960x544): the face is right of centre.
    const pixels = new Uint8Array(readFileSync(new URL("./fixtures/avatar-240x136.gray", import.meta.url)));
    const classify = unpackCascade(Uint8Array.from(atob(FACEFINDER), (char) => char.charCodeAt(0)));
    const [face] = findFaces(classify, pixels, 136, 240, 28);
    expect(face.score).toBeGreaterThan(40);
    expect(face.col / 240).toBeGreaterThan(0.58);
    expect(face.col / 240).toBeLessThan(0.66);
    expect(face.row / 136).toBeGreaterThan(0.3);
    expect(face.row / 136).toBeLessThan(0.5);
  });

  it("crops a phone screen onto the face, never past the frame's edges", () => {
    const shown = coverShown({ width: 960, height: 544 }, { width: 390, height: 773 });
    expect(shown.y).toBe(1);
    expect(shown.x).toBeCloseTo(0.286, 3);
    // The face at 62% across sits in the middle of the shown span.
    const position = coverPosition(0.62, shown.x, 0.5);
    const start = (position / 100) * (1 - shown.x);
    expect(start + shown.x / 2).toBeCloseTo(0.62, 6);
    expect(coverPosition(0.05, shown.x, 0.5)).toBe(0);
    expect(coverPosition(0.98, shown.x, 0.5)).toBe(100);
    // An axis the box does not crop stays centred.
    expect(coverPosition(0.3, shown.y, 0.4)).toBe(50);
  });

  it("takes the first sighting whole and eases later ones in", () => {
    const track = new FaceTrack();
    track.see(0.7, 0.4);
    expect([track.x, track.y]).toEqual([0.7, 0.4]);
    track.see(0.5, 0.4);
    expect(track.x).toBeGreaterThan(0.5);
    expect(track.x).toBeLessThan(0.7);
  });

  it("holds the face through a missed sample and goes back to the frame's centre after 2 s without one", () => {
    const track = new FaceTrack();
    expect(track.miss()).toBe(false); // nothing seen yet: the crop is already centred
    track.see(0.7, 0.4);
    expect(track.miss()).toBe(false);
    track.see(0.7, 0.4);
    expect([track.miss(), track.miss(), track.miss()]).toEqual([false, false, false]);
    expect(track.x).toBe(0.7);
    expect(track.miss()).toBe(true);
    expect([track.x, track.y]).toEqual([0.5, 0.5]);
    // Found again: taken whole, not eased in from the centre.
    track.see(0.3, 0.4);
    expect(track.x).toBe(0.3);
  });
});
