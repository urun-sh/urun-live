// @vitest-environment happy-dom
// ⚡ fast mode on the call socket: the bot's `fast` and `overlay` frames, and the page's toggle.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type CallNotice, startCall } from "../src/callHost";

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
  receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

let notices: CallNotice[];

function openCall() {
  notices = [];
  const call = startCall({ hostUrl: "https://host", grant: "g", botId: "b", onNotice: (notice) => notices.push(notice) });
  const socket = FakeSocket.last;
  socket.readyState = FakeSocket.OPEN;
  socket.onopen?.();
  return { call, socket };
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", FakeSocket);
  // The mic never comes: these frames need none.
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => new Promise(() => {}) } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("callHost fast mode", () => {
  it("asks the bot for fast mode and passes its answer on", () => {
    const { call, socket } = openCall();
    call.setFast(true);
    expect(socket.sent.at(-1)).toEqual({ type: "fast", on: true });

    socket.receive({ type: "fast", on: true });
    socket.receive({ type: "fast", on: "yes" });
    expect(notices.filter((notice) => notice.type === "fast")).toEqual([{ type: "fast", on: true }]);
  });

  it("passes on the bot's marks and their clearing, and drops a mark it cannot place", () => {
    const { socket } = openCall();
    socket.receive({ type: "overlay", id: "o1", shape: "box", x: 10, y: 20, w: 300, h: 40, style: { color: "#0f0" } });
    socket.receive({ type: "overlay", id: "o2", shape: "text", x: 5, y: 6, text: "Pay here", style: { size: 48 } });
    socket.receive({ type: "overlay", id: "o3", shape: "circle", y: 6 });
    socket.receive({ type: "overlay", id: "o4", shape: "star", x: 1, y: 1 });
    socket.receive({ type: "overlay", id: "o1", shape: "clear" });
    expect(notices.filter((notice) => notice.type === "overlay")).toEqual([
      { type: "overlay", id: "o1", overlay: { id: "o1", shape: "box", x: 10, y: 20, w: 300, h: 40, color: "#0f0" } },
      { type: "overlay", id: "o2", overlay: { id: "o2", shape: "text", x: 5, y: 6, text: "Pay here", size: 48 } },
      { type: "overlay", id: "o1", overlay: null },
    ]);
  });

  it("draws ⚡'s checklist as ☐/☑ lines from its items, and drops one with nothing to list", () => {
    const { socket } = openCall();
    socket.receive({ type: "overlay", id: "l1", shape: "checklist", x: 40, y: 60, items: ["Red second hand", "Bold bars"], done: [true, false], text: "stale" });
    socket.receive({ type: "overlay", id: "l2", shape: "checklist", x: 40, y: 60, items: [] });
    expect(notices.filter((notice) => notice.type === "overlay")).toEqual([
      { type: "overlay", id: "l1", overlay: { id: "l1", shape: "checklist", x: 40, y: 60, text: "☑ Red second hand\n☐ Bold bars" } },
    ]);
  });
});
