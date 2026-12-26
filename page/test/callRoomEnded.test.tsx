// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started, video } = vi.hoisted(() => ({ started: [] as CallHostOptions[], video: [] as boolean[] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return { mute() {}, setAspect() {}, setBotVideo: (on: boolean) => video.push(on), resumeAudio: async () => {}, hangUp() {} };
  },
}));

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root | null = null;
const onAgain = vi.fn();
const speak = vi.fn();

beforeEach(async () => {
  started.length = 0;
  video.length = 0;
  onAgain.mockClear();
  speak.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" onAgain={onAgain} speak={speak} videoPrice="90 credits a second" />,
    );
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
});

const notice = (value: Parameters<CallHostOptions["onNotice"]>[0]) => act(async () => started[0].onNotice(value));
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((el) => (el.getAttribute("aria-label") ?? el.textContent)?.trim() === label);

describe("CallRoom's end and price", () => {
  it("says aloud why a call failed, links to what fixes it and starts another", async () => {
    const reason = "You are out of credits. Add some at https://console.urun.sh/settings/credits, then call again.";
    await notice({ type: "ended", reason });
    expect(speak).toHaveBeenLastCalledWith(reason);
    expect(container.querySelector(".oc-ended a")?.getAttribute("href")).toBe("https://console.urun.sh/settings/credits");
    await act(async () => button("Call again")?.click());
    expect(onAgain).toHaveBeenCalledOnce();
  });

  it("stays quiet when the caller hung up", async () => {
    await notice({ type: "ended", reason: "You hung up.", hungUp: true });
    expect(speak).not.toHaveBeenCalled();
  });

  it("keeps the name uRun as it is written where a reason starts with it", async () => {
    await notice({ type: "ended", reason: "uRun did not accept your API key." });
    expect(container.querySelector(".oc-ended p")?.textContent).toBe("uRun did not accept your API key.");
  });

  it("turns the bot's video on only after its price was shown", async () => {
    await notice({ type: "ready" });
    await act(async () => button("Bot video on")?.click());
    expect(video).toEqual([]);
    expect(container.textContent).toContain("Video costs 90 credits a second. Press again to turn it on.");
    await act(async () => button("Bot video on")?.click());
    expect(video).toEqual([true]);
    expect(container.textContent).not.toContain("Press again");
  });
});
