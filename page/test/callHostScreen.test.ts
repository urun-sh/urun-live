// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallNotice } from "../src/callHost";

type TrackHandler = (track: unknown) => void;
type FakeRoom = {
  grant: Record<string, unknown>;
  tracks: Map<string, TrackHandler>;
  negotiated: unknown[];
  refreshed: unknown[];
  disconnected: boolean;
};

const { rooms } = vi.hoisted(() => ({ rooms: [] as FakeRoom[] }));
vi.mock("@urun-sh/openai/realtime-video", () => ({
  joinRealtimeVideo: (grant: Record<string, unknown>) => {
    const room: FakeRoom = { grant, tracks: new Map(), negotiated: [], refreshed: [], disconnected: false };
    rooms.push(room);
    return {
      session: {
        negotiateMediaTransport: (options: unknown) => room.negotiated.push(options),
        refreshGrant: (next: unknown) => room.refreshed.push(next),
        onPhase: () => () => {},
      },
      stream: (name: string) => ({
        on: (_event: string, handler: TrackHandler) => {
          room.tracks.set(name, handler);
          return () => room.tracks.delete(name);
        },
      }),
      disconnect: () => {
        room.disconnected = true;
      },
    };
  },
}));

import { startCall } from "../src/callHost";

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

class FakeMediaStream {
  constructor(readonly tracks: unknown[] = []) {}
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return [];
  }
}

const grant = { url: "https://sfu.lax.example", token: "viewer-1", gen: 1, room: "voice-1" };
const screenTrack = { kind: "video", muted: false, addEventListener() {} };
let notices: CallNotice[];

function openCall() {
  notices = [];
  startCall({ hostUrl: "https://host", grant: "g", botId: "b", onNotice: (notice) => notices.push(notice) });
  const socket = FakeSocket.last;
  socket.readyState = FakeSocket.OPEN;
  socket.onopen?.();
  return socket;
}

const directFrames = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "screen-direct");
const lastScreen = () => notices.findLast((notice) => notice.type === "screen-stream");

beforeEach(() => {
  rooms.length = 0;
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.stubGlobal("RTCPeerConnection", function RTCPeerConnection() {});
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: () => new Promise(() => {}) } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("callHost screen direct", () => {
  it("plays the bot's screen from the voice session's room over WebRTC and tells the bot once it plays", () => {
    const socket = openCall();

    socket.receive({ type: "room", ...grant, expiresAt: 1_900_000_000 });
    expect(rooms).toHaveLength(1);
    expect(rooms[0].grant).toEqual(grant);
    expect(rooms[0].negotiated).toEqual([{ allowWebTransport: false }]);
    expect(directFrames(socket)).toEqual([]);

    rooms[0].tracks.get("screen")?.(screenTrack);
    expect(lastScreen()).toEqual({ type: "screen-stream", stream: new FakeMediaStream([screenTrack]) });
    expect(directFrames(socket)).toEqual([{ type: "screen-direct", room: "voice-1", on: true }]);
  });

  it("gives the screen back to the bridge when the room's screen stops", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("screen")?.(screenTrack);

    rooms[0].tracks.get("screen")?.(null);

    expect(lastScreen()).toEqual({ type: "screen-stream", stream: null });
    expect(directFrames(socket).at(-1)).toEqual({ type: "screen-direct", room: "voice-1", on: false });
    expect(rooms[0].disconnected).toBe(false);
  });

  it("hands a refreshed token to the joined leg, and moves to a new session's room", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("screen")?.(screenTrack);

    socket.receive({ type: "room", ...grant, token: "viewer-2", expiresAt: 2 });
    expect(rooms).toHaveLength(1);
    expect(rooms[0].refreshed).toEqual([{ ...grant, token: "viewer-2" }]);

    // A voice pick: the bot's new session has a new room.
    socket.receive({ type: "room", ...grant, room: "voice-2", token: "viewer-3", expiresAt: 3 });
    expect(rooms).toHaveLength(2);
    expect(rooms[0].disconnected).toBe(true);
    expect(directFrames(socket)).toEqual([
      { type: "screen-direct", room: "voice-1", on: true },
      { type: "screen-direct", room: "voice-1", on: false },
    ]);
    rooms[1].tracks.get("screen")?.(screenTrack);
    expect(directFrames(socket).at(-1)).toEqual({ type: "screen-direct", room: "voice-2", on: true });
  });

  it("leaves the room when the call ends", () => {
    const socket = openCall();
    socket.receive({ type: "room", ...grant, expiresAt: 1 });

    socket.receive({ type: "ended", reason: "bye" });

    expect(rooms[0].disconnected).toBe(true);
  });
});
