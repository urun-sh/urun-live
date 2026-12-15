// @vitest-environment happy-dom
// The desktop app's commands on the call page: the "control computer" bar's text goes out as chat,
// the mic shortcuts mute, unmute and push to talk, and the ⚡ shortcut turns fast mode on and off.
// The page hands the app the marks and pointer it draws over the shared screen.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions, CallNotice } from "../src/callHost";
import type { DesktopCommand, DesktopOverlay } from "../src/desktop";

const { started, chats, mutes, fasts } = vi.hoisted(() => ({
  started: [] as CallHostOptions[],
  chats: [] as string[],
  mutes: [] as boolean[],
  fasts: [] as boolean[],
}));
vi.mock("../src/callHost", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      mute: (muted: boolean) => mutes.push(muted),
      setFast: (on: boolean) => fasts.push(on),
      setCamera: async () => null,
      setBotVideo() {},
      setAspect() {},
      resumeAudio: async () => {},
      sendChat: (text: string) => {
        chats.push(text);
        return `chat-${chats.length}`;
      },
      hangUp() {},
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
});

/** Mounts a live CallRoom with a fake desktop bridge; returns what sends it commands, its listeners and the overlays it was shown. */
async function mount() {
  const listeners = new Set<(command: DesktopCommand) => void>();
  const overlays: DesktopOverlay[] = [];
  const desktop = {
    onCommand(listener: (command: DesktopCommand) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    showOverlay: (overlay: DesktopOverlay) => overlays.push(overlay),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<CallRoom hostUrl="http://127.0.0.1:1" grant="g" botId="local" botName="your agent" desktop={desktop} />);
  });
  await act(async () => started.at(-1)?.onNotice({ type: "ready" }));
  const send = async (...commands: DesktopCommand[]) => {
    for (const command of commands) await act(async () => listeners.forEach((listener) => listener(command)));
  };
  return { send, listeners, overlays };
}

describe("CallRoom in the desktop app", () => {
  it("sends the bar's text as the caller's chat, and stops listening when it unmounts", async () => {
    const { send, listeners } = await mount();

    await send({ type: "say", text: "  open my calendar  " }, { type: "say", text: "   " });
    expect(chats).toEqual(["open my calendar"]);

    act(() => root?.unmount());
    root = null;
    expect(listeners.size).toBe(0);
  });

  it("toggles the mic, and push to talk unmutes a muted mic only while the key is held", async () => {
    const { send } = await mount();
    const mic = (action: "toggle" | "hold" | "release") => ({ type: "mic", action }) as const;

    // The mic starts on: holding the key changes nothing.
    await send(mic("hold"), mic("release"));
    expect(mutes).toEqual([]);

    await send(mic("toggle"), mic("hold"), mic("hold"), mic("release"));
    expect(mutes).toEqual([true, false, true]);
    expect(container.querySelector('[aria-label="Unmute"]')).not.toBeNull();

    // A toggle while talking keeps the caller's choice: the release does not mute again.
    await send(mic("hold"), mic("toggle"), mic("release"));
    expect(mutes).toEqual([true, false, true, false, true]);
  });

  it("turns ⚡ to the other side of what the bot last said, and does nothing for a bot without it", async () => {
    const { send } = await mount();
    const notice = (on: boolean) => act(async () => started.at(-1)?.onNotice({ type: "fast", on }));

    await send({ type: "fast" });
    expect(fasts).toEqual([]);

    await notice(false);
    await send({ type: "fast" });
    await notice(true);
    await send({ type: "fast" });
    expect(fasts).toEqual([true, false]);
  });

  it("hands the app ⚡'s marks and the agent's pointer while the shared browser is on the stage", async () => {
    const { overlays } = await mount();
    const notice = (value: CallNotice) => act(async () => started.at(-1)?.onNotice(value));
    const mark = { id: "m1", shape: "box", x: 100, y: 200 } as const;
    const last = () => overlays.at(-1);

    await notice({ type: "fast", on: true });
    await notice({ type: "overlay", id: "m1", overlay: mark });
    expect(last()).toEqual({ marks: [], pointer: null });

    await notice({ type: "screen", on: true, source: "browser" });
    await notice({ type: "screen-stream", stream: new MediaStream() });
    await notice({ type: "pointer", x: 0.25, y: 0.5, click: true });
    expect(last()).toEqual({ marks: [mark], pointer: { x: 0.25, y: 0.5, clicks: 1 } });

    await notice({ type: "fast", on: false });
    expect(last()).toEqual({ marks: [], pointer: { x: 0.25, y: 0.5, clicks: 1 } });
  });
});
