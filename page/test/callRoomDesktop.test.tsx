// @vitest-environment happy-dom
// The desktop app's commands on the call page: the "control computer" bar's text goes out as chat.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";
import type { DesktopCommand } from "../src/desktop";

const { started, chats } = vi.hoisted(() => ({ started: [] as CallHostOptions[], chats: [] as string[] }));
vi.mock("../src/callHost", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      mute() {},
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

describe("CallRoom in the desktop app", () => {
  it("sends the bar's text as the caller's chat, and stops listening when it unmounts", async () => {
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
    await act(async () => started[0].onNotice({ type: "ready" }));

    await act(async () => {
      for (const listener of listeners) listener({ type: "say", text: "  open my calendar  " });
      for (const listener of listeners) listener({ type: "say", text: "   " });
    });
    expect(chats).toEqual(["open my calendar"]);

    act(() => root?.unmount());
    root = null;
    expect(listeners.size).toBe(0);
  });
});
