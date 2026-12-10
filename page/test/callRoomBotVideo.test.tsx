// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started } = vi.hoisted(() => ({ started: [] as CallHostOptions[] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return { mute() {}, setCamera: async () => null, setBotVideo() {}, resumeAudio: async () => {}, hangUp() {} };
  },
}));

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root | null = null;

beforeEach(() => {
  started.length = 0;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

async function liveCallWithBotVideo() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
  });
  const { onNotice } = started[0];
  await act(async () => {
    onNotice({ type: "ready" });
    onNotice({ type: "state", state: { mic: "on", camera: "off", botVideo: "on" } });
  });
  return onNotice;
}

const botVideo = () => container.querySelector<HTMLVideoElement>("video.oc-botvideo");

describe("CallRoom bot video", () => {
  it("plays the avatar's WebRTC track in a video element, with no image or canvas path", async () => {
    const onNotice = await liveCallWithBotVideo();
    const stream = new MediaStream();

    await act(async () => onNotice({ type: "video-stream", stream }));

    expect(botVideo()?.srcObject).toBe(stream);
    expect(container.querySelector("img, canvas")).toBeNull();
  });

  it("falls back to the avatar when the track mutes and reattaches the next stream", async () => {
    const onNotice = await liveCallWithBotVideo();
    await act(async () => onNotice({ type: "video-stream", stream: new MediaStream() }));

    await act(async () => onNotice({ type: "video-stream", stream: null }));
    expect(botVideo()).toBeNull();
    expect(container.querySelector(".oc-avatar")).not.toBeNull();

    const next = new MediaStream();
    await act(async () => onNotice({ type: "video-stream", stream: next }));
    expect(botVideo()?.srcObject).toBe(next);
  });
});
