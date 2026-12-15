// @vitest-environment happy-dom
// ⚡ fast mode on the call page: the toggle, and the bot's marks over its shared screen.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started, sent } = vi.hoisted(() => ({ started: [] as CallHostOptions[], sent: [] as boolean[] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      mute() {},
      setCamera: async () => null,
      setBotVideo() {},
      setAspect() {},
      setFast: (on: boolean) => sent.push(on),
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
  sent.length = 0;
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

async function liveCall() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
  });
  const { onNotice } = started[0];
  await act(async () => onNotice({ type: "ready" }));
  return onNotice;
}

const toggle = () => container.querySelector<HTMLButtonElement>(".oc-fast");
const marks = () => [...container.querySelectorAll(".oc-overlays > *")].map((mark) => mark.tagName.toLowerCase());
const screenStream = { type: "screen-stream", stream: new MediaStream() } as const;

describe("CallRoom fast mode", () => {
  it("shows ⚡ only for a bot that has fast mode, and asks it to turn fast mode on and off", async () => {
    const onNotice = await liveCall();
    expect(toggle()).toBeNull();

    await act(async () => onNotice({ type: "fast", on: false }));
    expect(toggle()?.getAttribute("aria-label")).toBe("Fast mode on");
    expect(toggle()?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => toggle()?.click());
    expect(sent).toEqual([true]);

    await act(async () => onNotice({ type: "fast", on: true }));
    expect(toggle()?.getAttribute("aria-label")).toBe("Fast mode off");
    expect(toggle()?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => toggle()?.click());
    expect(sent).toEqual([true, false]);
  });

  it("draws the bot's marks over the screen until it clears them or fast mode goes off", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, source: "browser" });
      onNotice(screenStream);
      onNotice({ type: "fast", on: true });
      onNotice({ type: "overlay", id: "o1", overlay: { id: "o1", shape: "circle", x: 960, y: 540, w: 120, color: "#0f0" } });
      onNotice({ type: "overlay", id: "o2", overlay: { id: "o2", shape: "arrow", x: 100, y: 100, w: 200, h: 0 } });
      onNotice({ type: "overlay", id: "o3", overlay: { id: "o3", shape: "text", x: 50, y: 60, text: "Pay here", size: 48 } });
    });
    expect(marks()).toEqual(["circle", "g", "text"]);
    const circle = container.querySelector(".oc-overlays circle");
    expect([circle?.getAttribute("cx"), circle?.getAttribute("cy"), circle?.getAttribute("r")]).toEqual(["960", "540", "60"]);
    const text = container.querySelector<SVGTextElement>(".oc-overlays text");
    expect(text?.textContent).toBe("Pay here");
    expect(text?.style.fontSize).toBe("48px");

    await act(async () => onNotice({ type: "overlay", id: "o2", overlay: null }));
    expect(marks()).toEqual(["circle", "text"]);
    // An id reused replaces its mark.
    await act(async () => onNotice({ type: "overlay", id: "o1", overlay: { id: "o1", shape: "box", x: 1, y: 2 } }));
    expect(marks()).toEqual(["text", "rect"]);

    await act(async () => onNotice({ type: "fast", on: false }));
    expect(container.querySelector(".oc-overlays")).toBeNull();
  });

  it("drops the marks when the screen goes off", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, source: "desktop" });
      onNotice(screenStream);
      onNotice({ type: "fast", on: true });
      onNotice({ type: "overlay", id: "o1", overlay: { id: "o1", shape: "box", x: 1, y: 2 } });
    });
    expect(marks()).toEqual(["rect"]);
    await act(async () => onNotice({ type: "screen", on: false }));
    await act(async () => onNotice({ type: "screen", on: true, source: "desktop" }));
    expect(container.querySelector(".oc-overlays")).toBeNull();
  });
});
