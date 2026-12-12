// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started, sent } = vi.hoisted(() => ({ started: [] as CallHostOptions[], sent: [] as object[] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      mute() {},
      setCamera: async () => null,
      setBotVideo() {},
      setAspect() {},
      setShare: (target: string, on: boolean) => sent.push({ type: "share", target, on }),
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

const screenStream = { type: "screen-stream", stream: new MediaStream() } as const;
const room = () => container.querySelector(".oc-room")!;
const screenEl = () => container.querySelector('[aria-label="Mira\'s screen"]');

describe("CallRoom screen share", () => {
  it("puts the shared screen on stage and the bot's tile in the filmstrip while the bot presents", async () => {
    const onNotice = await liveCall();
    expect(room().getAttribute("data-presenting")).toBe("false");
    expect(container.querySelector(".oc-stage > .oc-avatar")).not.toBeNull();

    await act(async () => {
      onNotice({ type: "screen", on: true, title: "Pull request #42", source: "browser" });
      onNotice(screenStream);
    });

    expect(room().getAttribute("data-presenting")).toBe("true");
    const screen = screenEl();
    expect(screen?.classList.contains("oc-screen")).toBe(true);
    expect(screen?.closest(".oc-stage")).not.toBeNull();
    expect(container.querySelector(".oc-presenting")?.textContent).toBe("Mira is presentingPull request #42");
    const film = container.querySelector(".oc-film")!;
    expect(film.querySelector('.oc-tile[aria-label="Mira\'s video"] .oc-avatar')).not.toBeNull();
    expect(film.querySelector(".oc-self")).not.toBeNull();
  });

  it("returns to the normal layout when the share stops", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true });
      onNotice(screenStream);
    });
    expect(room().getAttribute("data-presenting")).toBe("true");

    await act(async () => onNotice({ type: "screen", on: false }));

    expect(room().getAttribute("data-presenting")).toBe("false");
    expect(screenEl()).toBeNull();
    expect(container.querySelector(".oc-film")).toBeNull();
    expect(container.querySelector('.oc-stage[aria-label="Mira\'s video"] > .oc-avatar')).not.toBeNull();
  });
});

describe("CallRoom share toggles", () => {
  const toggle = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

  it("start off and follow only the bot's share frames", async () => {
    const onNotice = await liveCall();
    expect(toggle("Browser").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("Computer").getAttribute("aria-pressed")).toBe("false");

    await act(async () => onNotice({ type: "share", browser: true, computer: false }));
    expect(toggle("Browser").getAttribute("aria-pressed")).toBe("true");
    expect(toggle("Computer").getAttribute("aria-pressed")).toBe("false");
  });

  it("asks the bot to flip a share without flipping the button itself", async () => {
    await liveCall();
    await act(async () => toggle("Computer").click());
    expect(sent).toEqual([{ type: "share", target: "computer", on: true }]);
    expect(toggle("Computer").getAttribute("aria-pressed")).toBe("false");
  });

  it("Stop sharing on the stage turns off every share that is on", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "share", browser: true, computer: true });
      onNotice({ type: "screen", on: true, title: "Desktop", source: "desktop" });
      onNotice(screenStream);
    });
    await act(async () => toggle("Stop sharing").click());
    expect(sent).toEqual([
      { type: "share", target: "browser", on: false },
      { type: "share", target: "computer", on: false },
    ]);
  });
});
