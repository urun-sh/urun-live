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
    return { mute() {}, setCamera: async () => null, setBotVideo() {}, setAspect() {}, resumeAudio: async () => {}, hangUp() {} };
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

async function liveCall() {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
  });
  const { onNotice } = started[0];
  await act(async () => {
    onNotice({ type: "ready" });
    onNotice({ type: "state", state: { mic: "on", camera: "on", botVideo: "off" } });
  });
  return onNotice;
}

const indicator = () => container.querySelector('.oc-self [role="status"]');

describe("CallRoom: the agent looking at the caller's camera", () => {
  it("shows on the self-view while the agent looks, and goes when it stops", async () => {
    const onNotice = await liveCall();
    expect(indicator()).toBeNull();

    await act(async () => onNotice({ type: "looking", on: true }));
    expect(indicator()?.getAttribute("aria-label")).toBe("Mira is looking at your camera");
    expect(indicator()?.textContent).toBe("Looking");

    await act(async () => onNotice({ type: "looking", on: false }));
    expect(indicator()).toBeNull();
  });

  it("does not outlive the call", async () => {
    const onNotice = await liveCall();
    await act(async () => onNotice({ type: "looking", on: true }));

    await act(async () => onNotice({ type: "ended", reason: "Call ended" }));
    expect(indicator()).toBeNull();
  });
});
