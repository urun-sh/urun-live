// @vitest-environment happy-dom
// The call in uRun Live's own window on a Mac: what it offers there, and the bar that says what fast mode does or asks
// while another app is in front.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";

import type { CallHostOptions } from "../src/callHost";

const { started, asked } = vi.hoisted(() => ({ started: [] as CallHostOptions[], asked: [] as string[] }));
vi.mock("../src/callHost", () => ({
  prewarmCall: async () => null,
  startCall: (options: CallHostOptions) => {
    started.push(options);
    return { mute: (on: boolean) => asked.push(`mute ${on}`), controlAgent: (action: string) => asked.push(action), setAspect() {}, hangUp() {} };
  },
}));

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const PER_MINUTE = { talking: 100, fastMode: 80, botVideo: 5_400 };

let container: HTMLElement;
let root: Root;
let bar: { document: Document; close: Mock };

beforeEach(async () => {
  started.length = 0;
  asked.length = 0;
  bar = { document: document.implementation.createHTMLDocument(""), close: vi.fn() };
  vi.spyOn(window, "open").mockReturnValue(bar as unknown as Window);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <CallRoom hostUrl="https://host" grant="g" botId="b" botName="uRun" warmId="w1" ownScreen={{ price: "80 credits more", perMinute: PER_MINUTE }} />,
    );
  });
  await notice({ type: "ready" });
  await notice({ type: "fast", on: false });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

const notice = (value: Parameters<CallHostOptions["onNotice"]>[0]) => act(async () => started[0].onNotice(value));
const press = (name: string) =>
  act(async () => [...bar.document.querySelectorAll("button")].find((button) => button.textContent === name)?.click());

it("offers nothing a Mac cannot do, and says what fast mode costs before it is on", async () => {
  const offered = [...container.querySelectorAll(".oc-controls button")].map((button) => button.getAttribute("aria-label"));
  expect(offered).toContain("Fast mode on");
  for (const absent of ["Browser", "Computer", "Join a call"]) expect(offered).not.toContain(absent);
  expect(container.querySelector(".oc-hint")?.textContent).toContain("80 credits more");
});

it("says what it is waiting for in a sentence of its own while the call connects", async () => {
  await act(async () =>
    root.render(<CallRoom key="again" hostUrl="https://host" grant="g" botId="b" botName="uRun" ownScreen={{ price: "x", perMinute: PER_MINUTE }} />),
  );
  await act(async () => started.at(-1)?.onNotice({ type: "status", text: "connecting…" }));
  expect(container.querySelector(".oc-hint")?.textContent).toBe("Connecting…");
});

it("says about how many credits the call used, fast mode's time at its own price", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  await act(async () =>
    root.render(<CallRoom key="paid" hostUrl="https://host" grant="g" botId="b" botName="uRun" ownScreen={{ price: "x", perMinute: PER_MINUTE }} />),
  );
  const say = (value: Parameters<CallHostOptions["onNotice"]>[0]) => act(async () => started.at(-1)?.onNotice(value));
  await say({ type: "ready" });
  now.mockReturnValue(160_000);
  await say({ type: "fast", on: true });
  now.mockReturnValue(190_000);
  await say({ type: "ended", reason: "You hung up.", hungUp: true });
  // 60 s of talking at 100 a minute, then 30 s with fast mode at 180.
  const ended = container.querySelector(".oc-ended")?.textContent;
  expect(ended).toContain("Call length 1:30");
  expect(ended).toContain("About 190 credits ($0.19) used");
});

it("says in the bar what fast mode does and asks, mutes and stops from it, and closes it with the call", async () => {
  const said = () => bar.document.querySelector("p")?.textContent;
  await notice({ type: "status", text: "listening" });
  expect(said()).toBe("Listening");
  await notice({ type: "fast", on: true });
  await notice({ type: "agent", state: "working" });
  expect(said()).toBe("Working");
  await notice({ type: "overlay", id: "fast-line", overlay: { id: "fast-line", shape: "text", x: 0, y: 0, text: 'Press "Send"? Say yes or no' } });
  expect(said()).toBe('Press "Send"? Say yes or no');
  await press("Mute");
  await press("Stop");
  expect(asked).toEqual(["mute true", "stop"]);
  await notice({ type: "ended", reason: "done" });
  expect(bar.close).toHaveBeenCalled();
});

it("shows one reconnecting state, in the header and the bar, with no hint", async () => {
  await notice({ type: "status", text: "reconnecting…" });
  expect(container.querySelector(".oc-conn")?.textContent).toBe("Reconnecting…");
  expect(bar.document.querySelector("p")?.textContent).toBe("Reconnecting…");
  expect(container.querySelector(".oc-hint")).toBeNull();
  expect(container.querySelector(".oc-note")).toBeNull();
});

it("offers what fixes a microphone that is off, and a new key in place of calling again", async () => {
  const links = () => [...container.querySelectorAll(".oc-ended a")].map((link) => link.getAttribute("href"));
  await notice({ type: "ended", reason: "Your microphone is turned off for uRun Live. Turn it on, then call again." });
  expect(links()).toEqual(["urun-live://grant?grant=microphone", "urun-live://reopen"]);
  await notice({ type: "ended", reason: "uRun did not accept your API key. Close uRun Live and open it again to enter a new one." });
  expect(links()).toEqual(["urun-live://switch-account"]);
});

it("starts a new caption line after a speaker's pause", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
  await notice({ type: "transcript", who: "you", text: "write " });
  now.mockReturnValue(11_000);
  await notice({ type: "transcript", who: "you", text: "hello." });
  now.mockReturnValue(14_000);
  await notice({ type: "transcript", who: "you", text: "Open a new note" });
  expect([...container.querySelectorAll(".oc-captions p")].map((line) => line.textContent)).toEqual([
    "You write hello.",
    "You Open a new note",
  ]);
});
