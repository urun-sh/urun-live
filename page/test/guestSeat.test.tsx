// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";
import type { CreateTimeline } from "../src/create/createTimeline";
import type { GuestNotice } from "../src/guestHost";

const { started, joined, sent } = vi.hoisted(() => ({
  started: [] as CallHostOptions[],
  joined: [] as { name: string; code: string; onNotice: (notice: GuestNotice) => void }[],
  sent: [] as unknown[][],
}));
const record =
  (name: string) =>
  (...args: unknown[]) =>
    sent.push([name, ...args]);
vi.mock("../src/callHost", () => ({
  CHAT_MAX_CHARS: 4000,
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return {
      hangUp() {},
      resumeAudio: async () => {},
      setAspect() {},
      inviteGuest: record("inviteGuest"),
      admitGuest: record("admitGuest"),
      removeGuest: record("removeGuest"),
      sendToBot: record("sendToBot"),
    };
  },
}));
vi.mock("../src/guestHost", () => ({
  joinAsGuest: (options: (typeof joined)[number]) => {
    joined.push(options);
    return { leave() {}, fetchCreateMedia() {}, editCreate: record("editCreate"), exportCreate: record("exportCreate"), sendChat: record("sendChat") };
  },
}));

import { CallRoom } from "../src/CallRoom";
import { GuestRoom } from "../src/GuestRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  started.length = 0;
  joined.length = 0;
  sent.length = 0;
});

const timeline: CreateTimeline = {
  on: true,
  version: 3,
  title: "Cafe ad",
  seconds: 5,
  clips: [{ id: "clip1", label: "Hook", prompt: "p", state: "ready", seconds: 5, in: 0, out: 5 }],
  program: ["clip1"],
  overlays: [],
  exports: [],
};

async function render(element: React.ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
}

const button = (name: string) =>
  [...container.querySelectorAll("button")].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === name);

async function press(name: string) {
  const found = button(name);
  if (!found) throw new Error(`no button ${name}`);
  await act(async () => found.click());
}

describe("the owner's guest seat", () => {
  it("offers Invite once the host has a seat, and asks before anyone gets in", async () => {
    await render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
    const { onNotice } = started[0];
    await act(async () => {
      onNotice({ type: "ready" });
      onNotice({ type: "create-timeline", timeline });
    });
    expect(button("Invite")).toBeUndefined();

    await act(async () => onNotice({ type: "guest", seat: "none" }));
    await press("Invite");

    await act(async () => onNotice({ type: "guest", seat: "waiting", name: "Sam", link: "https://x/call#g=c", remote: true }));
    expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("Sam wants to join");
    await press("Watch only");
    await press("Let in");
    await press("Deny");

    await act(async () => onNotice({ type: "guest", seat: "joined", name: "Sam", steer: false }));
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
    await press("Remove");
    expect(sent).toEqual([["inviteGuest"], ["admitGuest", false], ["admitGuest", true], ["removeGuest"], ["removeGuest"]]);
  });

  it("shows a guest's message with a button, and only the button sends it to the bot", async () => {
    await render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" />);
    const { onNotice } = started[0];
    await act(async () => {
      onNotice({ type: "ready" });
      onNotice({ type: "chat", who: "other", name: "Sam", id: "guest-message-1", text: "make it dusk" });
    });
    await press("Chat, 1 new");
    expect(sent).toEqual([]);

    await press("Send to Mira");
    expect(sent).toEqual([["sendToBot", "guest-message-1"]]);
    await act(async () => onNotice({ type: "guest-said", id: "guest-message-1" }));
    expect(button("Send to Mira")).toBeUndefined();
    expect(container.textContent).toContain("Sent to Mira");
  });
});

describe("the guest's page", () => {
  async function knock() {
    await render(<GuestRoom hostUrl="https://host" code="c" botName="uRun" onAgain={() => {}} />);
    const input = container.querySelector("input");
    const form = container.querySelector("form");
    if (!input || !form) throw new Error("no name form");
    input.value = "Sam";
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    return joined[0].onNotice;
  }

  it("waits for the host, and shows nothing of the workspace before being let in", async () => {
    const onNotice = await knock();
    expect(joined[0]).toMatchObject({ name: "Sam", code: "c" });
    await act(async () => onNotice({ type: "seat", seat: "waiting" }));
    expect(container.textContent).toContain("Waiting for the host");
    expect(container.querySelector('[aria-label="Create"]')).toBeNull();
  });

  it("gives a watching guest the program without the controls that change it", async () => {
    const onNotice = await knock();
    await act(async () => {
      onNotice({ type: "seat", seat: "joined", steer: false });
      onNotice({ type: "create-timeline", timeline });
    });
    expect(button("Play")?.disabled).toBe(false);
    expect(button("9:16")).toBeUndefined();
    await press("Chat");
    expect(container.querySelector("textarea")?.disabled).toBe(true);
  });

  it("lets a steering guest export and message", async () => {
    const onNotice = await knock();
    await act(async () => {
      onNotice({ type: "seat", seat: "joined", steer: true });
      onNotice({ type: "create-timeline", timeline });
      onNotice({ type: "chat", who: "other", name: "Host", text: "over to you" });
    });
    await press("9:16");
    expect(sent).toEqual([["exportCreate", "9:16"]]);
    await press("Chat, 1 new");
    expect(container.querySelector("textarea")?.disabled).toBe(false);
    expect(container.textContent).toContain("over to you");
  });
});
