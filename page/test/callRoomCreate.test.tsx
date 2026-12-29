// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";
import type { CreateTimeline } from "../src/create/createTimeline";

const { started, sent } = vi.hoisted(() => ({ started: [] as CallHostOptions[], sent: [] as unknown[][] }));
vi.mock("../src/callHost", () => ({
  CHAT_MAX_CHARS: 4000,
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    const record =
      (name: string) =>
      (...args: unknown[]) =>
        sent.push([name, ...args]);
    return {
      mute() {},
      setCamera: async () => null,
      setBotVideo() {},
      setAspect() {},
      resumeAudio: async () => {},
      hangUp() {},
      setCreate: record("setCreate"),
      editCreate: record("editCreate"),
      exportCreate: record("exportCreate"),
      fetchCreateMedia: record("fetchCreateMedia"),
    };
  },
}));

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  started.length = 0;
  sent.length = 0;
});

const clip = (id: string, state: "ready" | "recording" = "ready") => ({
  id,
  label: `Shot ${id}`,
  prompt: "p",
  state,
  seconds: state === "ready" ? 5 : 0,
  in: 0,
  out: state === "ready" ? 5 : 0,
});

const timeline: CreateTimeline = {
  on: true,
  version: 7,
  title: "Cafe ad",
  seconds: 10,
  clips: [clip("clip1"), clip("clip2"), clip("clip3", "recording")],
  program: ["clip1", "clip2"],
  overlays: [],
  exports: [{ id: "export1", aspect: "9:16", state: "ready", bytes: 3 }],
};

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

const button = (label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent === label,
  );

describe("CallRoom Create mode", () => {
  it("asks the bot for Create mode and shows its strip once the bot says it is on", async () => {
    const onNotice = await liveCall();
    await act(async () => button("Create")?.click());
    expect(sent).toEqual([["setCreate", true]]);
    expect(container.querySelector(".oc-create")).toBeNull();

    await act(async () => onNotice({ type: "create-timeline", timeline }));
    const tiles = [...container.querySelectorAll(".oc-create-tile")];
    expect(tiles.map((tile) => [tile.querySelector("span")?.textContent, tile.getAttribute("data-state")])).toEqual([
      ["Shot clip1", "ready"],
      ["Shot clip2", "ready"],
      ["Shot clip3", "recording"],
    ]);

    await act(async () => onNotice({ type: "create-timeline", timeline: { ...timeline, on: false } }));
    expect(container.querySelector(".oc-create")).toBeNull();
  });

  it("sends edits on the version it shows", async () => {
    const onNotice = await liveCall();
    await act(async () => onNotice({ type: "create-timeline", timeline }));
    await act(async () => (container.querySelectorAll<HTMLButtonElement>(".oc-create-tile")[0]).click());
    await act(async () => button("Move later")?.click());
    await act(async () => button("Delete")?.click());
    expect(sent).toEqual([
      ["editCreate", 7, { kind: "move", clip: "clip1", to: 1 }],
      ["editCreate", 7, { kind: "delete", clip: "clip1" }],
    ]);
  });

  it("plays the program on the stage from the clip's files, asking for each once", async () => {
    const onNotice = await liveCall();
    await act(async () => onNotice({ type: "create-timeline", timeline }));
    await act(async () => button("Play")?.click());
    expect(container.querySelector(".oc-monitor")?.textContent).toContain("Loading Shot clip1");
    expect(sent).toEqual([
      ["fetchCreateMedia", "clip1"],
      ["fetchCreateMedia", "clip2"],
    ]);

    await act(async () => onNotice({ type: "create-media", id: "clip1", kind: "clip", blob: new Blob([new Uint8Array(4)]) }));
    expect(container.querySelector<HTMLVideoElement>(".oc-monitor video")?.getAttribute("src")).toMatch(/^blob:/);
    expect(sent).toHaveLength(2);

    await act(async () => button("Live")?.click());
    expect(container.querySelector(".oc-monitor")).toBeNull();
  });

  it("moves the program monitor to the bot's seek, opening it if it is shut", async () => {
    const onNotice = await liveCall();
    await act(async () => onNotice({ type: "create-timeline", timeline }));
    await act(async () => onNotice({ type: "create-seek", clip: "clip2", clipTime: 2, at: 7 }));
    expect(container.querySelector(".oc-monitor")?.textContent).toContain("Loading Shot clip2");
    expect(container.querySelector(".oc-monitor")?.textContent).toContain("0:07 / 0:10");

    await act(async () => onNotice({ type: "create-seek", clip: "clip1", clipTime: 1, at: 1 }));
    expect(container.querySelector(".oc-monitor")?.textContent).toContain("Loading Shot clip1");
    expect(container.querySelector(".oc-monitor")?.textContent).toContain("0:01 / 0:10");
  });

  it("opens a ready export with a Download of its file", async () => {
    const onNotice = await liveCall();
    await act(async () => onNotice({ type: "create-timeline", timeline }));
    await act(async () => button("9:16 export")?.click());
    expect(sent).toEqual([["fetchCreateMedia", "export1"]]);
    await act(async () =>
      onNotice({ type: "create-media", id: "export1", kind: "export", blob: new Blob([new Uint8Array(3)]) }),
    );
    const download = container.querySelector<HTMLAnchorElement>(".oc-monitor a[download]");
    expect(download?.getAttribute("download")).toBe("Cafe-ad-9x16.mp4");
    expect(download?.getAttribute("href")).toMatch(/^blob:/);
  });
});
