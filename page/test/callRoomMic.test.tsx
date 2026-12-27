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
    return {
      mute() {},
      setCamera: async () => null,
      setBotVideo() {},
      setAspect() {},
      setShare() {},
      setControl() {},
      showTab() {},
      closeTab() {},
      sendInput() {},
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

describe("CallRoom mic health", () => {
  it("shows the caller's mic as lost while the device has it back, and clears once the next mic is up", async () => {
    const onNotice = await liveCall();
    expect(container.querySelector(".oc-miclost")).toBeNull();

    await act(async () => onNotice({ type: "mic", live: false }));
    const lost = container.querySelector(".oc-miclost");
    expect(lost?.textContent).toBe("Mic lost, reconnecting");
    expect(lost?.closest(".oc-controls")).not.toBeNull();

    await act(async () => onNotice({ type: "mic", live: true }));
    expect(container.querySelector(".oc-miclost")).toBeNull();
  });
});
