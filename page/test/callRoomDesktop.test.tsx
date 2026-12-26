// @vitest-environment happy-dom
// The desktop app's commands on the call page: the "control computer" bar's text goes out as chat,
// the mic shortcuts mute, unmute and push to talk, and the ⚡ shortcut turns fast mode on and off.
// The page also mirrors the shared screen into the app's popup, or, for the caller's own screen,
// draws the marks in the app's overlay popup over that screen.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions, CallNotice } from "../src/callHost";
import { type DesktopCommand, MIRROR_WINDOW, OVERLAY_WINDOW } from "../src/desktop";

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

/** Mounts a live CallRoom with a fake desktop bridge; returns what sends it commands and its listeners. */
async function mount() {
  const listeners = new Set<(command: DesktopCommand) => void>();
  const desktop = {
    onCommand(listener: (command: DesktopCommand) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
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
  const notice = async (...notices: CallNotice[]) => {
    for (const each of notices) await act(async () => started.at(-1)?.onNotice(each));
  };
  return { send, notice, listeners };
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

  it("mirrors the shared screen with its pointer and marks in the app's popup, shut by the caller until the next share", async () => {
    type Popup = EventTarget & { document: Document; closed: boolean; close(): void };
    const popups: Popup[] = [];
    const style = document.head.appendChild(Object.assign(document.createElement("style"), { textContent: ".oc-room { color: red }" }));
    const open = vi.spyOn(window, "open").mockImplementation((url, name) => {
      expect([url, name]).toEqual(["", MIRROR_WINDOW]);
      const popup: Popup = Object.assign(new EventTarget(), {
        document: document.implementation.createHTMLDocument(""),
        closed: false,
        close: () => {
          popup.closed = true;
        },
      });
      popups.push(popup);
      return popup as unknown as Window;
    });
    const { notice } = await mount();
    const stream = new MediaStream();

    await notice(
      { type: "screen", on: true, source: "browser" },
      { type: "screen-stream", stream },
      { type: "fast", on: true },
      { type: "overlay", id: "o1", overlay: { id: "o1", shape: "circle", x: 960, y: 540 } },
      { type: "pointer", x: 0.5, y: 0.25, click: false },
    );
    expect(open).toHaveBeenCalledTimes(1);
    const mirror = popups[0].document;
    expect(mirror.title).toBe("your agent's screen");
    expect(mirror.head.querySelector("style")?.textContent).toBe(style.textContent);
    expect(mirror.body.querySelector("video")?.srcObject).toBe(stream);
    expect(mirror.body.querySelectorAll(".oc-overlays circle")).toHaveLength(1);
    expect(mirror.body.querySelector<HTMLElement>(".oc-cursor")?.style.left).toBe("50%");

    // The caller closed it: a new mark does not bring it back.
    await act(async () => popups[0].dispatchEvent(new Event("pagehide")));
    await notice({ type: "overlay", id: "o2", overlay: { id: "o2", shape: "box", x: 1, y: 2 } });
    expect(open).toHaveBeenCalledTimes(1);

    // The next share opens it again, and the share's end closes it.
    await notice({ type: "screen", on: false }, { type: "screen", on: true, source: "desktop" });
    expect(open).toHaveBeenCalledTimes(2);
    await notice({ type: "screen", on: false });
    expect(popups[1].closed).toBe(true);
    style.remove();
    open.mockRestore();
  });

  it("draws ⚡ marks on the caller's own screen in the overlay popup, only where it can be see-through, and opens no mirror", async () => {
    type Popup = { name: string; document: Document; closed: boolean; close(): void; addEventListener(): void; removeEventListener(): void };
    const popups: Popup[] = [];
    const open = vi.spyOn(window, "open").mockImplementation((_url, name) => {
      const popup: Popup = {
        name: String(name),
        document: document.implementation.createHTMLDocument(""),
        closed: false,
        close: () => {
          popup.closed = true;
        },
        addEventListener() {},
        removeEventListener() {},
      };
      popups.push(popup);
      return popup as unknown as Window;
    });
    const { notice } = await mount();

    // Without a compositor a see-through window shows black: no window for the marks, and no mirror.
    await notice(
      { type: "screen", on: true, source: "desktop", own: { width: 1280, height: 1024, overlay: false } },
      { type: "screen-stream", stream: new MediaStream() },
      { type: "fast", on: true },
      { type: "overlay", id: "o1", overlay: { id: "o1", shape: "circle", x: 960, y: 540 } },
    );
    expect(popups).toEqual([]);

    // A 1280x1024 screen sits 1350x1080 in the middle of the 1920x1080 frame the marks are in, so the frame is laid
    // over the window with that box covering it and the bars outside.
    await notice({ type: "screen", on: true, source: "desktop", own: { width: 1280, height: 1024, overlay: true } });
    await notice(
      { type: "overlay", id: "o1", overlay: { id: "o1", shape: "circle", x: 960, y: 540 } },
      { type: "overlay", id: "o2", overlay: { id: "o2", shape: "text", x: 960, y: 200, text: "here" } },
    );
    expect(popups.map((popup) => popup.name)).toEqual([OVERLAY_WINDOW]);
    const overlay = popups[0].document.body;
    expect(overlay.className).toBe("oc-room oc-overlay");
    const frame = overlay.querySelector<HTMLElement>(".oc-ownframe")?.style;
    expect(parseFloat(frame?.left ?? "")).toBeCloseTo((-285 / 1350) * 100);
    expect(parseFloat(frame?.width ?? "")).toBeCloseTo((1920 / 1350) * 100);
    expect(parseFloat(frame?.top ?? "")).toBe(0);
    expect(parseFloat(frame?.height ?? "")).toBe(100);
    expect(overlay.querySelector(".oc-overlays")?.getAttribute("viewBox")).toBe("0 0 1920 1080");
    expect(overlay.querySelectorAll(".oc-overlays circle")).toHaveLength(1);
    expect(overlay.querySelector(".oc-pill")?.textContent).toBe("here");
    expect(overlay.querySelector("video")).toBeNull();

    // Fast mode off takes the marks away, and the window with them.
    await notice({ type: "fast", on: false });
    expect(popups[0].closed).toBe(true);
    expect(open).toHaveBeenCalledTimes(1);
    open.mockRestore();
  });
});
