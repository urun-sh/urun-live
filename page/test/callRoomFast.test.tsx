// @vitest-environment happy-dom
// ⚡ fast mode on the call page: the toggle; and the agent's marks and cursor trail over its shared screen.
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
  localStorage.clear();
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
const marks = () => [...container.querySelectorAll(".oc-overlays > .oc-mark")].map((mark) => mark.getAttribute("data-shape"));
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
    expect(marks()).toEqual(["circle", "arrow", "text"]);
    const circle = container.querySelector(".oc-overlays circle");
    expect([circle?.getAttribute("cx"), circle?.getAttribute("cy"), circle?.getAttribute("r")]).toEqual(["960", "540", "60"]);
    // A text mark is its pill alone, sized from the agent's size (44 frame px is the pill's 12 px).
    const text = container.querySelector<HTMLElement>(".oc-pill[data-shape='text']");
    expect([text?.textContent, text?.dataset.place, text?.style.fontSize]).toEqual(["Pay here", "at", "13px"]);

    await act(async () => onNotice({ type: "overlay", id: "o2", overlay: null }));
    expect(marks()).toEqual(["circle", "text"]);
    // An id reused replaces its mark.
    await act(async () => onNotice({ type: "overlay", id: "o1", overlay: { id: "o1", shape: "box", x: 1, y: 2 } }));
    expect(marks()).toEqual(["text", "box"]);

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
    expect(marks()).toEqual(["box"]);
    await act(async () => onNotice({ type: "screen", on: false }));
    await act(async () => onNotice({ type: "screen", on: true, source: "desktop" }));
    expect(container.querySelector(".oc-overlays")).toBeNull();
  });

  it("keeps the agent's own marks when fast mode goes off, and a duration or a clear of every mark ends them", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, source: "desktop" });
      onNotice(screenStream);
      onNotice({ type: "fast", on: true });
      onNotice({ type: "overlay", id: "a", overlay: { id: "a", shape: "circle", x: 960, y: 540, text: "Send", by: "agent" } });
      onNotice({ type: "overlay", id: "f", overlay: { id: "f", shape: "box", x: 1, y: 2 } });
      onNotice({
        type: "overlay",
        id: "p",
        overlay: { id: "p", shape: "freehand", x: 10, y: 20, points: [[10, 20], [30, 40]], duration: 0.05, by: "agent" },
      });
    });
    expect(marks()).toEqual(["circle", "box", "freehand"]);
    // A circle's text is its caption pill, centred under it; ⚡'s own marks fade, the agent's stay.
    const caption = container.querySelector<HTMLElement>(".oc-pill[data-shape='circle']");
    expect([caption?.textContent, caption?.dataset.place, caption?.style.left, caption?.style.top]).toEqual(["Send", "below", "50%", `${(580 / 1080) * 100}%`]);
    expect(container.querySelector<SVGGElement>(".oc-mark[data-shape='circle']")?.dataset.fleeting).toBeUndefined();
    expect(container.querySelector<SVGGElement>(".oc-mark[data-shape='box']")?.dataset.fleeting).toBe("true");
    expect(container.querySelector(".oc-mark[data-shape='freehand'] path")?.getAttribute("d")).toBe("M10 20 L30 40");

    await act(async () => onNotice({ type: "fast", on: false }));
    expect(marks()).toEqual(["circle", "freehand"]);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 80)));
    expect(marks()).toEqual(["circle"]);
    await act(async () => onNotice({ type: "overlay", id: "*", overlay: null }));
    expect(container.querySelector(".oc-overlays")).toBeNull();
  });

  it("shows where the agent is about to click with a dot, a hairline and a ring, on the desktop too, then drops them", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, source: "desktop" });
      onNotice(screenStream);
    });
    await act(async () => onNotice({ type: "trail", x: 0.25, y: 0.75 }));
    // The desktop draws its own pointer: no page cursor there, only the trail.
    expect(container.querySelector(".oc-cursor")).toBeNull();
    const dot = container.querySelector<HTMLElement>(".oc-trail-dot");
    expect([dot?.style.left, dot?.style.top]).toEqual(["25%", "75%"]);
    const line = container.querySelector(".oc-trail line");
    expect([line?.getAttribute("x2"), line?.getAttribute("y2")]).toEqual(["0.25", "0.75"]);
    expect(container.querySelector<HTMLElement>(".oc-aim")?.style.left).toBe("25%");
    await act(async () => new Promise((resolve) => setTimeout(resolve, 1_300)));
    expect(container.querySelector(".oc-screenmap")).toBeNull();
  });

  it("lets the caller restyle the marks' colour and text size, kept for their next call", async () => {
    let onNotice = await liveCall();
    const show = async () =>
      act(async () => {
        onNotice({ type: "share", browser: true, computer: false });
        onNotice({ type: "screen", on: true, source: "browser" });
        onNotice(screenStream);
        onNotice({ type: "overlay", id: "t", overlay: { id: "t", shape: "text", x: 5, y: 6, text: "Here", color: "#00f", by: "agent" } });
      });
    await show();
    const mark = () => container.querySelector<SVGGElement>(".oc-mark");
    expect(mark()?.style.color).toBe("#00f");
    await act(async () => container.querySelector<HTMLButtonElement>(".oc-mark-style")?.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[aria-label='Rose']")?.click());
    await act(async () => container.querySelector<HTMLButtonElement>("[aria-label='Text size L']")?.click());
    expect(mark()?.style.color).toBe("#fda4af");
    expect(container.querySelector<HTMLElement>(".oc-pill")?.style.fontSize).toBe("18px");

    act(() => root?.unmount());
    container.remove();
    started.length = 0;
    onNotice = await liveCall();
    await show();
    expect(mark()?.style.color).toBe("#fda4af");
    expect(container.querySelector<HTMLElement>(".oc-pill")?.style.fontSize).toBe("18px");
  });
});
