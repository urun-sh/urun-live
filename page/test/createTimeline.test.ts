import { describe, expect, it } from "vitest";

import { MediaAssembler, programSpans, seekProgram, timelineOf } from "../src/create/createTimeline";

const clip = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  label: id,
  prompt: "p",
  generator: "ltx-realtime",
  state: "ready",
  seconds: 5,
  in: 0,
  out: 5,
  ...extra,
});

const frame = (clips: Record<string, unknown>[], program: string[], version = 1) => ({
  type: "timeline",
  on: true,
  version,
  title: "Ad",
  seconds: 0,
  clips,
  program,
  overlays: [],
  exports: [],
});

const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe("timelineOf", () => {
  it("keeps a clip's last thumb when a large timeline leaves it out", () => {
    const first = timelineOf(frame([clip("clip1", { thumb: "data:image/jpeg;base64,AAA" })], ["clip1"]), null);
    const next = timelineOf(frame([clip("clip1"), clip("clip2")], ["clip1", "clip2"], 2), first);
    expect(next?.clips.map((c) => c.thumb)).toEqual(["data:image/jpeg;base64,AAA", undefined]);
  });

  it("drops malformed clips and program ids naming no clip", () => {
    const timeline = timelineOf(frame([clip("clip1"), { id: "x", state: "weird" }], ["clip1", "x", "gone"]), null);
    expect(timeline?.clips.map((c) => c.id)).toEqual(["clip1"]);
    expect(timeline?.program).toEqual(["clip1"]);
    expect(timelineOf({ type: "timeline", clips: [] }, null)).toBeNull();
  });
});

describe("MediaAssembler", () => {
  it("joins a file's chunks in order and keeps ids apart", async () => {
    const media = new MediaAssembler();
    expect(media.push({ id: "a", kind: "clip", seq: 0, last: false, b64: b64([1, 2]) })).toBeNull();
    expect(media.push({ id: "b", kind: "export", seq: 0, last: true, b64: b64([9]) })?.kind).toBe("export");
    const whole = media.push({ id: "a", kind: "clip", seq: 1, last: true, b64: b64([3]) });
    expect(whole?.blob.type).toBe("video/mp4");
    expect([...new Uint8Array(await whole!.blob.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("drops a file that lost a chunk until it starts over", () => {
    const media = new MediaAssembler();
    media.push({ id: "a", kind: "clip", seq: 0, last: false, b64: b64([1]) });
    expect(media.push({ id: "a", kind: "clip", seq: 2, last: true, b64: b64([3]) })).toBeNull();
    expect(media.push({ id: "a", kind: "clip", seq: 3, last: true, b64: b64([4]) })).toBeNull();
    expect(media.push({ id: "a", kind: "clip", seq: 0, last: true, b64: b64([5]) })?.blob.size).toBe(1);
  });
});

describe("program clock", () => {
  const timeline = timelineOf(
    frame(
      [clip("clip1", { in: 1, out: 4 }), clip("clip2", { state: "recording", seconds: 0, out: 0 }), clip("clip3")],
      ["clip3", "clip1"],
    ),
    null,
  )!;
  const spans = programSpans(timeline);

  it("lays the program's ready clips end to end by their trimmed length", () => {
    expect(spans.map((s) => [s.clip.id, s.start, s.end])).toEqual([
      ["clip3", 0, 5],
      ["clip1", 5, 8],
    ]);
  });

  it("seeks into the right clip at its in point, clamped to the program", () => {
    expect(seekProgram(spans, 6)).toEqual({ index: 1, clipTime: 2 });
    expect(seekProgram(spans, 5)).toEqual({ index: 1, clipTime: 1 });
    expect(seekProgram(spans, -1)).toEqual({ index: 0, clipTime: 0 });
    expect(seekProgram(spans, 99)).toEqual({ index: 1, clipTime: 4 });
    expect(seekProgram([], 1)).toBeNull();
  });
});
