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
      setControl: (human: boolean) => sent.push({ type: "control", human }),
      showTab: (id: string) => sent.push({ type: "tab", id }),
      closeTab: (id: string) => sent.push({ type: "tab-close", id }),
      sendInput: (input: object) => sent.push({ type: "input", ...input }),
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
    expect(container.querySelector(".oc-presenting")?.textContent).toBe("Mira has controlPull request #42");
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

  it("a key on the page takes the bot's screen with that key, and the stage names who drives", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, title: "Sign in", source: "browser" });
      onNotice(screenStream);
    });
    const key = (type: string, key: string, code: string) =>
      act(async () => void document.body.dispatchEvent(new KeyboardEvent(type, { key, code, bubbles: true })));

    await key("keydown", "a", "KeyA");
    await key("keyup", "a", "KeyA");
    expect(sent).toEqual([
      { type: "control", human: true },
      { type: "input", kind: "key", action: "down", key: "a", code: "KeyA", mods: 0 },
      { type: "input", kind: "key", action: "up", key: "a", code: "KeyA", mods: 0 },
    ]);
    await act(async () => onNotice({ type: "control", human: true, source: "browser" }));
    expect(container.querySelector(".oc-presenting")?.textContent).toBe("You're controlling Mira's browser");

    // The bot took the screen back (the caller, idle, talked to it).
    await act(async () => onNotice({ type: "control", human: false }));
    expect(container.querySelector(".oc-presenting b")?.textContent).toBe("Mira has control");
  });

  it("Escape and keys in the page's own fields leave the bot's screen alone", async () => {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "screen", on: true, source: "browser" });
      onNotice(screenStream);
    });
    const field = document.createElement("input");
    container.appendChild(field);
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", bubbles: true }));
    });
    expect(sent).toEqual([]);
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

describe("CallRoom full screen", () => {
  let fullscreenElement: Element | null = null;
  const changed = () => document.dispatchEvent(new Event("fullscreenchange"));
  const requestFullscreen = vi.fn(function (this: Element) {
    fullscreenElement = this;
    changed();
    return Promise.resolve();
  });
  const exitFullscreen = vi.fn(() => {
    fullscreenElement = null;
    changed();
    return Promise.resolve();
  });
  const button = (name: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

  function allowFullscreen(enabled: boolean) {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => enabled });
    Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement });
    Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exitFullscreen });
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: requestFullscreen });
  }

  async function presentBrowser() {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "share", browser: true, computer: false });
      onNotice({ type: "screen", on: true, title: "Pull request #42", source: "browser" });
      onNotice(screenStream);
    });
    return onNotice;
  }

  afterEach(() => {
    fullscreenElement = null;
    requestFullscreen.mockClear();
    exitFullscreen.mockClear();
    for (const key of ["fullscreenEnabled", "fullscreenElement", "exitFullscreen"]) delete (document as unknown as Record<string, unknown>)[key];
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).requestFullscreen;
  });

  it("puts the shared screen with its browser bar and stage buttons full screen, and Exit full screen brings the call back", async () => {
    allowFullscreen(true);
    await presentBrowser();

    await act(async () => button("Full screen")!.click());
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    const target = requestFullscreen.mock.contexts[0] as Element;
    expect(target.contains(screenEl())).toBe(true);
    expect(target.querySelector('input[aria-label="Address"]')).not.toBeNull();
    expect(target.querySelector(".oc-film")).toBeNull();
    const exit = button("Exit full screen");
    expect(exit?.textContent).toBe("Exit full screen");
    expect(target.contains(exit)).toBe(true);
    expect(target.contains(button("Stop sharing"))).toBe(true);

    await act(async () => exit!.click());
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(button("Exit full screen")).toBeNull();
    expect(button("Full screen")).not.toBeNull();
  });

  it("follows the browser's own exit (Esc)", async () => {
    allowFullscreen(true);
    await presentBrowser();
    await act(async () => button("Full screen")!.click());
    expect(button("Exit full screen")).not.toBeNull();

    await act(async () => {
      fullscreenElement = null;
      changed();
    });
    expect(button("Exit full screen")).toBeNull();
    expect(button("Full screen")).not.toBeNull();
  });

  it("offers no full screen where the browser allows none", async () => {
    allowFullscreen(false);
    await presentBrowser();
    expect(button("Full screen")).toBeNull();
    expect(button("Stop sharing")).not.toBeNull();
  });
});

describe("CallRoom browser tabs", () => {
  const tabs = [
    { id: "t1", title: "Pull request", url: "https://github.com/pr/42" },
    { id: "t2", title: "Docs", url: "https://docs.example" },
  ];

  async function twoTabs() {
    const onNotice = await liveCall();
    await act(async () => {
      onNotice({ type: "share", browser: true, computer: false });
      onNotice({ type: "screen", on: true, title: "Pull request", source: "browser" });
      onNotice(screenStream);
      onNotice({ type: "tabs", tabs, shown: "t1", back: false, forward: false });
    });
  }

  it("closes a tab from its x and leaves the shown tab alone", async () => {
    await twoTabs();
    expect(container.querySelectorAll(".oc-tab-close")).toHaveLength(2);
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Close Docs"]')!.click());
    expect(sent).toContainEqual({ type: "tab-close", id: "t2" });
    expect(sent).not.toContainEqual(expect.objectContaining({ type: "tab" }));
  });

  it("closes a tab on a middle click, and shows it on a left click", async () => {
    await twoTabs();
    const docsWrap = container.querySelectorAll<HTMLElement>(".oc-tabwrap")[1];
    await act(async () => {
      docsWrap.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    });
    expect(sent).toContainEqual({ type: "tab-close", id: "t2" });

    await act(async () => container.querySelector<HTMLButtonElement>(".oc-tab")!.click());
    expect(sent).toContainEqual({ type: "tab", id: "t1" });
    expect(sent.map((message) => JSON.stringify(message)).filter((text) => text.includes('"tab-close"'))).toHaveLength(1);
  });
});
