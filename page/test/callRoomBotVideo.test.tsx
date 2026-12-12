// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started, aspects } = vi.hoisted(() => ({ started: [] as CallHostOptions[], aspects: [] as number[][] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      mute() {},
      setCamera: async () => null,
      setBotVideo() {},
      setAspect: (width: number, height: number) => aspects.push([width, height]),
      resumeAudio: async () => {},
      hangUp() {},
    };
  },
}));

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root | null = null;

beforeEach(() => {
  started.length = 0;
  aspects.length = 0;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  testWindow.happyDOM.setViewport({ width: 1024, height: 768 });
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
// happy-dom's window: vitest types it as the DOM's Window, without happy-dom's own test API.
const testWindow = window as unknown as { happyDOM: { setViewport(size: { width: number; height: number }): void } };
/** Turns the phone: the window's new size, and its resize. */
async function turn(width: number, height: number) {
  await act(async () => {
    testWindow.happyDOM.setViewport({ width, height });
    window.dispatchEvent(new Event("resize"));
  });
}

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

  it("fills the caller's screen with the avatar, tells the bot its shape at join and on every turn, and frames a picked shape", async () => {
    await turn(390, 844);
    const onNotice = await liveCallWithBotVideo();
    await act(async () => onNotice({ type: "video-stream", stream: new MediaStream() }));
    expect(aspects.at(-1)).toEqual([390, 844]);
    expect(botVideo()?.dataset.fit).toBe("fill");

    await turn(844, 390);
    expect(aspects.at(-1)).toEqual([844, 390]);

    const shape = container.querySelector<HTMLButtonElement>('button[aria-label="Shape: Match screen"]');
    await act(async () => shape?.click());
    const square = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Call shape"] button')].find(
      (option) => option.textContent?.startsWith("1:1"),
    );
    await act(async () => square?.click());
    expect(aspects.at(-1)).toEqual([1, 1]);
    expect(botVideo()?.dataset.fit).toBe("frame");
    expect(botVideo()?.style.getPropertyValue("--oc-ar")).toBe("1");
    // A picked shape holds while the phone turns.
    await turn(390, 844);
    expect(aspects.at(-1)).toEqual([1, 1]);
  });
});
