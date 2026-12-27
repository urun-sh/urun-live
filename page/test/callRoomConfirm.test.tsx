// @vitest-environment happy-dom
// The bot's confirm button, through the real CallRoom and callHost on a fake call socket.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallRoom } from "../src/CallRoom";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSocket {
  static last: FakeSocket;
  static readonly OPEN = 1;
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
}

const ASK = {
  type: "confirm",
  id: "c1",
  kind: "sends",
  summary: "Send the email to Dana",
  lines: [{ label: "To", text: "dana@example.com" }],
  button: "Send",
  digest: "d-1",
  expiresInMs: 60_000,
};

let container: HTMLElement;
let root: Root;

/** The Mac app: the caller works in other apps. */
const MAC = { price: "1 credit a minute", perMinute: { talking: 1, fastMode: 1, botVideo: 1 } };

async function mount(canConfirm: boolean, ownScreen?: typeof MAC) {
  await act(async () => {
    root.render(<CallRoom hostUrl="https://host" grant="g" botId="b" botName="Mira" warmId="w1" canConfirm={canConfirm} ownScreen={ownScreen} />);
  });
  FakeSocket.last.readyState = FakeSocket.OPEN;
  await act(async () => FakeSocket.last.onopen?.());
}

const receive = (frame: object) => act(async () => FakeSocket.last.onmessage?.({ data: JSON.stringify(frame) }));
const later = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const card = () => container.querySelector(".oc-confirm");
const button = () => container.querySelector<HTMLButtonElement>(".oc-confirm button")!;
const sent = (type: string) => FakeSocket.last.sent.filter((frame) => frame.type === type);
const presses = () => sent("confirm-press");

/** An event the browser made from the caller's own hand; a script's own events are not trusted. */
function trusted<E extends Event>(event: E): E {
  Object.defineProperty(event, "isTrusted", { value: true });
  return event;
}
const pointerDown = () => act(async () => void button().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
const release = () => act(async () => void button().dispatchEvent(trusted(new MouseEvent("click", { bubbles: true }))));
async function press() {
  await pointerDown();
  await release();
}

/** The ask, on screen and past the moment in which a press does not count. */
async function asked(frame: object = ASK) {
  await receive(frame);
  await later(600);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeSocket);
  // The mic never comes: these frames need none.
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => new Promise(() => {}) } });
  // The host offers no peer here; a call only needs the browser to have one.
  vi.stubGlobal("RTCPeerConnection", class {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await mount(true);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the confirm button", () => {
  it("shows the ask, says it is on screen once it is, and takes no focus", async () => {
    await receive(ASK);
    expect(sent("confirm-shown")).toEqual([]);
    await later(100);
    expect(sent("confirm-shown")).toEqual([{ type: "confirm-shown", id: "c1" }]);
    expect(card()?.textContent).toBe("Send the email to DanaTodana@example.comSend");
    expect(document.activeElement).not.toBe(button());
  });

  it("shows markup in the contents as text", async () => {
    await receive({ ...ASK, summary: "<img src=x>", lines: [{ label: "<b>To</b>", text: "<script>alert(1)</script>" }] });
    expect(card()?.querySelector("img, b, script")).toBeNull();
    expect(card()?.textContent).toContain("<script>alert(1)</script>");
  });

  it("sends nothing when nobody presses, and goes when its time is up", async () => {
    await asked();
    await later(59_300);
    expect(card()).not.toBeNull();
    await later(200);
    expect(card()).toBeNull();
    expect(presses()).toEqual([]);
  });

  it("sends the press once with the digest, greys out and stays until the bot takes it away", async () => {
    await asked();
    await press();
    expect(presses()).toEqual([{ type: "confirm-press", id: "c1", digest: "d-1" }]);
    expect(button().disabled).toBe(true);
    await receive({ type: "confirm-end", id: "c1", why: "pressed" });
    expect(card()).toBeNull();
  });

  it("sends one press for a double press, also when the same ask comes again", async () => {
    await asked();
    await press();
    await press();
    await receive(ASK);
    await press();
    await receive({ type: "confirm-end", id: "c1", why: "pressed" });
    await asked();
    expect(button().disabled).toBe(true);
    await press();
    expect(presses()).toHaveLength(1);
  });

  it("does not count a press begun in the first 500 ms on screen, even one let go later", async () => {
    await receive(ASK);
    await later(100);
    await press();
    await later(200);
    await pointerDown();
    await later(600);
    await release();
    expect(presses()).toEqual([]);
    await press();
    expect(presses()).toHaveLength(1);
  });

  it("does not count a script's click or a held key's repeats", async () => {
    await asked();
    await act(async () => button().click());
    await act(async () => void button().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true })));
    await release();
    expect(presses()).toEqual([]);
  });

  it.each(["stop", "expired", "request", "ended"])("is gone, with nothing to press, after confirm-end %s", async (why) => {
    await asked();
    const before = button();
    await receive({ type: "confirm-end", id: "c1", why });
    expect(card()).toBeNull();
    await act(async () => void before.dispatchEvent(trusted(new MouseEvent("click", { bubbles: true }))));
    expect(presses()).toEqual([]);
  });

  it("sends nothing for a press after the time is up, even before its timer has run", async () => {
    await asked();
    // A background tab: the clock moves on, the timers have not fired.
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + 61_000);
    await press();
    expect(presses()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("is one button: a newer ask replaces it, with its own first 500 ms", async () => {
    await asked();
    await receive({ ...ASK, id: "c2", summary: "Send the email to Lee", digest: "d-2" });
    expect(container.querySelectorAll(".oc-confirm")).toHaveLength(1);
    await press();
    expect(presses()).toEqual([]);
    await later(600);
    await receive({ type: "confirm-end", id: "c1", why: "request" });
    await press();
    expect(presses()).toEqual([{ type: "confirm-press", id: "c2", digest: "d-2" }]);
  });

  it("keeps what it shows when the same ask comes again, takes its new time and says it is shown", async () => {
    await asked();
    await receive({ ...ASK, summary: "Something else", expiresInMs: 5000 });
    expect(card()?.textContent).toContain("Send the email to Dana");
    expect(sent("confirm-shown")).toHaveLength(2);
    await later(5000);
    expect(card()).toBeNull();
  });

  it("shows nothing for an ask it cannot show whole", async () => {
    await asked();
    await receive({ ...ASK, id: "c2", lines: [{ label: "To" }] });
    expect(card()).toBeNull();
    expect(sent("confirm-shown")).toHaveLength(1);
  });

  it("goes when the connection drops, and nothing brings it back", async () => {
    await asked();
    await act(async () => FakeSocket.last.onclose?.());
    expect(card()).toBeNull();
    await receive(ASK);
    expect(card()).toBeNull();
  });

  it("is not drawn, and never reported shown, for a viewer who may not confirm", async () => {
    await mount(false);
    await asked();
    expect(card()).toBeNull();
    expect(sent("confirm-shown")).toEqual([]);
  });
});

/** A window the page opened for the button, as far as the page uses it. */
function panelWindow(name: string) {
  const opened = Object.assign(new EventTarget(), {
    name,
    document: document.implementation.createHTMLDocument(),
    outerWidth: 440,
    closed: false,
    close: () => void (opened.closed = true),
    resizeTo: vi.fn(),
  });
  return opened;
}

describe("the confirm button in the Mac app", () => {
  let panels: ReturnType<typeof panelWindow>[];
  const panel = () => panels[panels.length - 1]!;
  const inPanel = () => panel().document.querySelector<HTMLButtonElement>(".oc-confirm button")!;
  const appSaysSeen = () => act(async () => void panel().dispatchEvent(new Event("urun-live-seen")));
  async function pressInPanel() {
    await act(async () => void inPanel().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await act(async () => void inPanel().dispatchEvent(trusted(new MouseEvent("click", { bubbles: true }))));
  }

  beforeEach(async () => {
    panels = [];
    vi.spyOn(window, "open").mockImplementation((_url, name) => {
      panels.push(panelWindow(String(name)));
      return panel() as unknown as Window;
    });
    act(() => root.unmount());
    root = createRoot(container);
    await mount(true, MAC);
  });
  afterEach(() => vi.restoreAllMocks());

  it("is drawn in a window of its own, not in the call window, and is shown only when the app says it is seen", async () => {
    await receive(ASK);
    await later(5000);
    expect(panels.map((opened) => opened.name)).toEqual(["urun-live-confirm:c1"]);
    expect(card()).toBeNull();
    expect(panel().document.querySelector(".oc-confirm")?.textContent).toBe("Send the email to DanaTodana@example.comSend");
    // Painted frames and time prove nothing: the window may be covered, or the screen locked.
    expect(sent("confirm-shown")).toEqual([]);
    await appSaysSeen();
    await appSaysSeen();
    expect(sent("confirm-shown")).toEqual([{ type: "confirm-shown", id: "c1" }]);
  });

  it("asks for its window's size once its styles are in", async () => {
    const styles = document.head.appendChild(document.createElement("link"));
    styles.rel = "stylesheet";
    await receive(ASK);
    expect(panel().resizeTo).not.toHaveBeenCalled();
    await act(async () => void panel().document.head.querySelector("link")!.dispatchEvent(new Event("load")));
    expect(panel().resizeTo).toHaveBeenCalledOnce();
    styles.remove();
  });

  it("counts a press only 500 ms after it is seen, and again after it comes back", async () => {
    await receive(ASK);
    await later(2000);
    await pressInPanel();
    await appSaysSeen();
    await later(100);
    await pressInPanel();
    await later(600);
    await appSaysSeen();
    await pressInPanel();
    expect(presses()).toEqual([]);
    await later(600);
    await pressInPanel();
    await pressInPanel();
    expect(presses()).toEqual([{ type: "confirm-press", id: "c1", digest: "d-1" }]);
    expect(inPanel().disabled).toBe(true);
  });

  it("closes when its time is up, with nothing pressed", async () => {
    await receive(ASK);
    await appSaysSeen();
    await later(60_000);
    expect(panel().closed).toBe(true);
    expect(presses()).toEqual([]);
  });

  it("closes on a stop, and its button then sends nothing", async () => {
    await receive(ASK);
    await appSaysSeen();
    await later(600);
    const before = inPanel();
    await receive({ type: "confirm-end", id: "c1", why: "stop" });
    expect(panel().closed).toBe(true);
    await act(async () => void before.dispatchEvent(trusted(new MouseEvent("click", { bubbles: true }))));
    expect(presses()).toEqual([]);
  });

  it("gives a newer ask a new window and closes the old one", async () => {
    await receive(ASK);
    await appSaysSeen();
    await receive({ ...ASK, id: "c2", digest: "d-2" });
    expect(panels.map((opened) => [opened.name, opened.closed])).toEqual([
      ["urun-live-confirm:c1", true],
      ["urun-live-confirm:c2", false],
    ]);
    expect(sent("confirm-shown")).toHaveLength(1);
  });

  it("has no button, and says none is shown, when no window opens", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await receive(ASK);
    await later(5000);
    expect(card()).toBeNull();
    expect(sent("confirm-shown")).toEqual([]);
  });
});
