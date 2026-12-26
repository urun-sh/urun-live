// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CallNotice } from "../src/callHost";

type TrackHandler = (track: unknown) => void;
type FakeRoom = {
  grant: Record<string, unknown>;
  options: Record<string, unknown>;
  tracks: Map<string, TrackHandler>;
  /** Streams whose track is the SDK's QUIC bridge: the SDK plays their audio itself (`directOut`). */
  directOut: Set<string>;
  negotiated: unknown[];
  refreshed: unknown[];
  disconnected: boolean;
};

const { rooms } = vi.hoisted(() => ({ rooms: [] as FakeRoom[] }));
vi.mock("@urun-sh/openai/realtime-video", () => ({
  joinRealtimeVideo: (grant: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    const room: FakeRoom = { grant, options, tracks: new Map(), directOut: new Set(), negotiated: [], refreshed: [], disconnected: false };
    rooms.push(room);
    return {
      session: {
        negotiateMediaTransport: (options: unknown) => room.negotiated.push(options),
        refreshGrant: (next: unknown) => room.refreshed.push(next),
        onPhase: () => () => {},
      },
      stream: (name: string) => ({
        get directOut() {
          return room.directOut.has(name);
        },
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

/** The page's audio elements: the avatar's voice is one of them. */
class FakeAudio {
  static all: FakeAudio[] = [];
  muted = false;
  autoplay = false;
  attributes = new Set<string>();
  srcObject: unknown = null;
  constructor() {
    FakeAudio.all.push(this);
  }
  setAttribute(name: string) {
    this.attributes.add(name);
  }
  play() {
    return Promise.resolve();
  }
}

/** An AudioContext as far as the page's voice uses it: its gain stages, analysers and the destination. */
class FakeAudioContext {
  static all: FakeAudioContext[] = [];
  readonly gains: { gain: { value: number }; connected: unknown[] }[] = [];
  readonly sinks: { stream: FakeMediaStream }[] = [];
  destination: unknown = { speakers: true };
  closed = false;
  constructor(readonly options?: { sampleRate?: number }) {
    FakeAudioContext.all.push(this);
  }
  createGain() {
    const node = { gain: { value: 1 }, connected: [] as unknown[], connect: (to: unknown) => node.connected.push(to) };
    this.gains.push(node);
    return node;
  }
  createMediaStreamDestination() {
    const node = { stream: new FakeMediaStream() };
    this.sinks.push(node);
    return node;
  }
  createAnalyser() {
    return { fftSize: 32, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0.5) };
  }
  createMediaStreamSource() {
    return { connect: () => undefined };
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    this.closed = true;
    return Promise.resolve();
  }
}

const grant = { url: "https://sfu.lax.example", token: "viewer-1", gen: 4, room: "ltx-member" };
const videoTrack = { kind: "video", muted: false, addEventListener() {} };
let notices: CallNotice[];

function openCall() {
  notices = [];
  startCall({ hostUrl: "https://host", grant: "g", botId: "b", onNotice: (notice) => notices.push(notice) });
  const socket = FakeSocket.last;
  socket.readyState = FakeSocket.OPEN;
  socket.onopen?.();
  return socket;
}

const directFrames = (socket: FakeSocket) => socket.sent.filter((frame) => frame.type === "avatar-direct");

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

describe("callHost avatar direct", () => {
  it("plays the avatar's room on the SDK's own transport pick (QUIC first) and tells the bot once its video plays", () => {
    const socket = openCall();

    socket.receive({ type: "avatar", ...grant, expiresAt: 1_900_000_000 });
    expect(rooms).toHaveLength(1);
    expect(rooms[0].grant).toEqual(grant);
    expect(rooms[0].negotiated).toEqual([]);
    expect(directFrames(socket)).toEqual([]);

    rooms[0].tracks.get("video")?.(videoTrack);
    expect(notices.findLast((notice) => notice.type === "video-stream")).toEqual({
      type: "video-stream",
      stream: new FakeMediaStream([videoTrack]),
    });
    expect(directFrames(socket)).toEqual([{ type: "avatar-direct", room: "ltx-member", on: true }]);
  });

  it("hands a refreshed token for the same room to the joined leg instead of rejoining", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });

    socket.receive({ type: "avatar", ...grant, token: "viewer-2", expiresAt: 2 });

    expect(rooms).toHaveLength(1);
    expect(rooms[0].refreshed).toEqual([{ ...grant, token: "viewer-2" }]);
    expect(rooms[0].disconnected).toBe(false);
  });

  it("joins again when the same room comes back on a new generation or url", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });

    socket.receive({ type: "avatar", ...grant, gen: 5, token: "viewer-2", expiresAt: 2 });
    socket.receive({ type: "avatar", ...grant, gen: 5, url: "https://sfu.iad.example", token: "viewer-3", expiresAt: 3 });

    expect(rooms.map((room) => room.grant)).toEqual([
      grant,
      { ...grant, gen: 5, token: "viewer-2" },
      { ...grant, gen: 5, url: "https://sfu.iad.example", token: "viewer-3" },
    ]);
    expect(rooms.map((room) => room.disconnected)).toEqual([true, true, false]);
    expect(rooms.flatMap((room) => room.refreshed)).toEqual([]);
  });

  it("leaves the avatar on the bridge in a browser that cannot receive H.264 video", () => {
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/AV1" }] }) });
    const socket = openCall();

    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });

    expect(rooms).toEqual([]);
    expect(directFrames(socket)).toEqual([]);
  });

  it("joins in a browser that lists H.264 among its receive codecs", () => {
    vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/H264" }] }) });
    const socket = openCall();

    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });

    expect(rooms).toHaveLength(1);
  });

  it("leaves the room when the bot's video goes off, and gives the avatar back to the bridge", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("video")?.(videoTrack);

    socket.receive({ type: "state", mic: "on", camera: "off", botVideo: "off" });

    expect(rooms[0].disconnected).toBe(true);
    expect(notices.findLast((notice) => notice.type === "video-stream")).toEqual({ type: "video-stream", stream: null });
    expect(directFrames(socket).at(-1)).toEqual({ type: "avatar-direct", room: "ltx-member", on: false });
  });

  it("ignores a malformed avatar frame", () => {
    const socket = openCall();

    socket.receive({ type: "avatar", url: "https://sfu.lax.example", token: "", gen: 4, room: "ltx-member" });

    expect(rooms).toEqual([]);
  });
});

describe("callHost mic", () => {
  it("asks for the mic with echo cancellation, noise suppression and auto gain control on", () => {
    const constraints: MediaStreamConstraints[] = [];
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia: (wanted: MediaStreamConstraints) => (constraints.push(wanted), new Promise(() => {})) },
    });

    openCall();

    expect(constraints).toHaveLength(1);
    expect(constraints[0].audio).toMatchObject({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  });
});

describe("callHost avatar voice", () => {
  const audioTrack = { kind: "audio" };
  const voiceElement = () => FakeAudio.all.find((audio) => (audio.srcObject as FakeMediaStream | null)?.tracks[0] === audioTrack);

  beforeEach(() => {
    FakeAudio.all = [];
    FakeAudioContext.all = [];
    vi.stubGlobal("Audio", FakeAudio);
    vi.stubGlobal("AudioContext", FakeAudioContext);
  });

  /** The context the page handed the avatar's QUIC audio lane, and the gate in front of its speakers. */
  const playout = () => {
    const context = rooms[0].options.audioPlayout as { audioContext: FakeAudioContext } | undefined;
    const gate = context?.audioContext.gains[0];
    return { context: context?.audioContext, gate };
  };

  it("plays a QUIC avatar's voice once: the SDK plays it into the page's context and the element stays muted", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });
    const { context, gate } = playout();
    expect(context?.options).toEqual({ sampleRate: 48_000 });
    // The lane plays into the context's destination: the gate, which feeds the speakers.
    expect(context?.destination).toBe(gate);

    rooms[0].directOut.add("audio");
    rooms[0].tracks.get("audio")?.(audioTrack);

    expect(voiceElement()?.muted).toBe(true);
    expect(gate?.gain.value).toBe(1);
  });

  it("ends a QUIC avatar's playout in a media element, which the browser's echo canceller hears, not at the speakers", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });
    const { context, gate } = playout();

    // The gate feeds a MediaStreamAudioDestinationNode, never the context's own speakers (WebAudio output
    // bypasses the AEC reference on iOS Safari and Android Chrome); its stream is an unmuted autoplay <audio>.
    expect(context?.sinks).toHaveLength(1);
    expect(gate?.connected).toEqual([context?.sinks[0]]);
    const element = FakeAudio.all.find((audio) => audio.srcObject === context?.sinks[0].stream);
    expect(element?.muted).toBe(false);
    expect(element?.autoplay).toBe(true);
    expect(element?.attributes.has("playsinline")).toBe(true);
  });

  it("mutes a QUIC avatar's voice at its context on the bot's avatar-voice off, and plays it again on", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });
    rooms[0].directOut.add("audio");
    rooms[0].tracks.get("audio")?.(audioTrack);
    const { gate } = playout();

    socket.receive({ type: "avatar-voice", on: false });
    expect(gate?.gain.value).toBe(0);
    expect(voiceElement()?.muted).toBe(true);

    socket.receive({ type: "avatar-voice", on: true });
    expect(gate?.gain.value).toBe(1);
    expect(voiceElement()?.muted).toBe(true);
  });

  it("plays a WebRTC avatar's voice in its element, muted by the bot's avatar-voice off", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });
    rooms[0].tracks.get("audio")?.(audioTrack);
    expect(voiceElement()?.muted).toBe(false);

    socket.receive({ type: "avatar-voice", on: false });
    expect(voiceElement()?.muted).toBe(true);
  });

  it("closes the avatar's context when its room is left", () => {
    const socket = openCall();
    socket.receive({ type: "avatar", ...grant, expiresAt: 1 });

    socket.receive({ type: "state", mic: "on", camera: "off", botVideo: "off" });

    expect(playout().context?.closed).toBe(true);
  });
});
